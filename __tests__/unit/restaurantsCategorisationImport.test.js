jest.mock('../../src/core/services/prismaClient', () => ({
  restaurantVenue: { findMany: jest.fn(), update: jest.fn() },
  $transaction: jest.fn(),
  $disconnect: jest.fn(),
}));

const {
  parseCsv,
  readCatalogueCsv,
  importRestaurantsCategorisation,
} = require('../../src/core/services/restaurantsCategorisationImport');

describe('restaurantsCategorisationImport', () => {
  it('parses quoted CSV fields, escaped quotes and CRLF line endings', () => {
    const rows = parseCsv('\uFEFFCatalogue slug,Name,Listing Group\r\n"a-b","Place, One","Cafés & Coffee"\r\nc-d,Two,"Bars & Nightlife"\r\n');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ 'Catalogue slug': 'a-b', Name: 'Place, One', 'Listing Group': 'Cafés & Coffee' });
    expect(rows[1].Name).toBe('Two');
  });

  it('loads all 909 unique catalogue-slug rows with the three classification fields', () => {
    const rows = readCatalogueCsv();
    expect(rows).toHaveLength(909);
    expect(new Set(rows.map((row) => row.slug)).size).toBe(909);
    expect(rows.every((row) => row.slug && row.name && row.listingGroup && row.primaryCategory && row.venueType)).toBe(true);
  });

  it('imports every row idempotently by slug', async () => {
    const rows = readCatalogueCsv();
    const existing = rows.map((row, index) => ({
      id: `v${index}`,
      slug: row.slug,
      listingGroup: null,
      primaryCategory: null,
      venueType: null,
    }));
    const client = {
      restaurantVenue: {
        findMany: jest.fn().mockResolvedValue(existing),
        update: jest.fn(({ where, data }) => ({ where, data })),
      },
      $transaction: jest.fn((ops) => Promise.resolve(ops)),
    };

    const first = await importRestaurantsCategorisation({ client });
    expect(first).toMatchObject({ total: 909, matched: 909, updated: 909, unchanged: 0, unmatched: [] });
    expect(client.$transaction).toHaveBeenCalledTimes(19);
    expect(client.restaurantVenue.update).toHaveBeenCalledTimes(909);

    const populated = existing.map((row, index) => ({
      ...row,
      listingGroup: rows[index].listingGroup,
      primaryCategory: rows[index].primaryCategory,
      venueType: rows[index].venueType,
    }));
    client.restaurantVenue.findMany.mockResolvedValue(populated);
    const second = await importRestaurantsCategorisation({ client });
    expect(second).toMatchObject({ total: 909, matched: 909, updated: 0, unchanged: 909, unmatched: [] });
  });

  it('reports dry-run pending updates without writing', async () => {
    const rows = readCatalogueCsv();
    const client = {
      restaurantVenue: {
        findMany: jest.fn().mockResolvedValue(rows.map((row, i) => ({
          id: `v${i}`,
          slug: row.slug,
          listingGroup: null,
          primaryCategory: null,
          venueType: null,
        }))),
        update: jest.fn(),
      },
      $transaction: jest.fn(),
    };
    const out = await importRestaurantsCategorisation({ client, dryRun: true });
    expect(out).toMatchObject({ total: 909, matched: 909, updated: 0, pending: 909, unmatched: [] });
    expect(client.$transaction).not.toHaveBeenCalled();
  });
});
