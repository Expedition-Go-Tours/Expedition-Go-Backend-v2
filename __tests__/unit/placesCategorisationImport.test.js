jest.mock('../../src/core/services/prismaClient', () => ({
  attraction: { findMany: jest.fn(), update: jest.fn() },
  $transaction: jest.fn(),
  $disconnect: jest.fn(),
}));

const {
  parseCsv,
  readCatalogueCsv,
  importPlacesCategorisation,
  NAME_ALIASES,
} = require('../../src/core/services/placesCategorisationImport');

describe('placesCategorisationImport', () => {
  it('parses quoted CSV fields, escaped quotes and CRLF line endings', () => {
    const rows = parseCsv('\uFEFFPlace,Listing Group,Note\r\n"Place, One","Shopping","He said ""hi"""\r\nPlace Two,Nature,"Line"\r\n');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ Place: 'Place, One', 'Listing Group': 'Shopping', Note: 'He said "hi"' });
    expect(rows[1].Place).toBe('Place Two');
  });

  it('loads all 356 official catalogue rows with the three classification fields', () => {
    const rows = readCatalogueCsv();
    expect(rows).toHaveLength(356);
    expect(rows.every((row) => row.name && row.listingGroup && row.primaryCategory && row.placeType)).toBe(true);
    expect(new Set(rows.map((row) => row.name)).size).toBe(356);
  });

  it('imports every row idempotently and resolves the two official name aliases', async () => {
    const rows = readCatalogueCsv();
    const aliasNames = new Set([...NAME_ALIASES.values()].map((name) => name.toLowerCase()));
    const existing = rows.map((row, index) => {
      const alias = [...NAME_ALIASES.entries()].find(([official]) => official === row.name.toLowerCase());
      return {
        id: `p${index}`,
        name: alias ? alias[1] : row.name,
        listingGroup: null,
        primaryCategory: null,
        placeType: null,
      };
    });
    expect(aliasNames.size).toBe(2);
    const client = {
      attraction: {
        findMany: jest.fn().mockResolvedValue(existing),
        update: jest.fn(({ where, data }) => ({ where, data })),
      },
      $transaction: jest.fn((ops) => Promise.resolve(ops)),
    };

    const first = await importPlacesCategorisation({ client });
    expect(first).toMatchObject({ total: 356, matched: 356, updated: 356, unchanged: 0, unmatched: [] });
    expect(client.$transaction).toHaveBeenCalledTimes(8);
    expect(client.attraction.update).toHaveBeenCalledTimes(356);

    const populated = existing.map((row, index) => ({
      ...row,
      listingGroup: rows[index].listingGroup,
      primaryCategory: rows[index].primaryCategory,
      placeType: rows[index].placeType,
    }));
    client.attraction.findMany.mockResolvedValue(populated);
    const second = await importPlacesCategorisation({ client });
    expect(second).toMatchObject({ total: 356, matched: 356, updated: 0, unchanged: 356, unmatched: [] });
  });

  it('reports dry-run pending updates without writing', async () => {
    const rows = readCatalogueCsv();
    const client = {
      attraction: {
        findMany: jest.fn().mockResolvedValue(rows.map((row, i) => ({
          id: `p${i}`,
          name: [...NAME_ALIASES.entries()].find(([official]) => official === row.name.toLowerCase())?.[1] || row.name,
          listingGroup: null,
          primaryCategory: null,
          placeType: null,
        }))),
        update: jest.fn(),
      },
      $transaction: jest.fn(),
    };
    const out = await importPlacesCategorisation({ client, dryRun: true });
    expect(out).toMatchObject({ total: 356, matched: 356, updated: 0, pending: 356, unmatched: [] });
    expect(client.$transaction).not.toHaveBeenCalled();
  });
});
