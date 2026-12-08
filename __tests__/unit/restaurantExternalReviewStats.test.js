jest.mock('../../src/core/services/prismaClient', () => ({
  restaurantVenue: { findMany: jest.fn() },
  restaurantVenueExternalStat: { findMany: jest.fn(), upsert: jest.fn(), deleteMany: jest.fn() },
  $transaction: jest.fn((ops) => Promise.all(ops)),
}));

jest.mock('../../src/core/services/cacheHelper', () => ({
  invalidateKeys: jest.fn(() => Promise.resolve()),
}));

jest.mock('../../src/core/services/restaurantVenueStats', () => ({
  VENUE_COUNTED_SOURCES: ['GOOGLE', 'TRIPADVISOR'],
  recomputeRecentStats: jest.fn(() => Promise.resolve(1)),
  recomputeVenueStats: jest.fn(() => Promise.resolve(1)),
  recomputeCityRanks: jest.fn(() => Promise.resolve(1)),
}));

const prisma = require('../../src/core/services/prismaClient');
const cache = require('../../src/core/services/cacheHelper');
const stats = require('../../src/core/services/restaurantVenueStats');
const {
  syncRestaurantExternalReviewStats,
  resolveVenue,
  buildVenueIndex,
} = require('../../src/core/services/restaurantExternalReviewStats');

const VENUE = {
  id: 'v1',
  slug: 'buka-restaurant-osu',
  googlePlaceId: 'gp-123',
  city: 'Accra',
  region: 'Greater Accra',
  name: 'Buka Restaurant',
};

describe('restaurantExternalReviewStats', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prisma.restaurantVenueExternalStat.upsert.mockResolvedValue({});
    prisma.restaurantVenueExternalStat.deleteMany.mockResolvedValue({ count: 0 });
    prisma.restaurantVenueExternalStat.findMany.mockResolvedValue([]);
  });

  it('matches by venueSlug, upserts stats, recomputes venue + city rank, invalidates cache', async () => {
    prisma.restaurantVenue.findMany.mockResolvedValueOnce([VENUE]);

    const summary = await syncRestaurantExternalReviewStats({
      products: [
        { source: 'GOOGLE', venueSlug: 'buka-restaurant-osu', rating: 4.4, reviewCount: 1280, productUrl: 'https://maps.google.com/?cid=1' },
        { source: 'TRIPADVISOR', venueSlug: 'buka-restaurant-osu', rating: 4.5, reviewCount: 900, productId: 'ta-1' },
      ],
    });

    expect(summary).toMatchObject({ matched: 2, venues: 1, recomputed: 1, staleDeleted: 0 });
    expect(summary.sources.sort()).toEqual(['GOOGLE', 'TRIPADVISOR']);
    expect(prisma.restaurantVenueExternalStat.upsert).toHaveBeenCalledTimes(2);
    expect(prisma.restaurantVenueExternalStat.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { venueId_source: { venueId: 'v1', source: 'GOOGLE' } },
        create: expect.objectContaining({ venueId: 'v1', source: 'GOOGLE', rating: 4.4, reviewCount: 1280 }),
      })
    );
    expect(stats.recomputeRecentStats).toHaveBeenCalledWith(['v1']);
    expect(stats.recomputeVenueStats).toHaveBeenCalledWith(['v1']);
    expect(stats.recomputeCityRanks).toHaveBeenCalledWith('Accra');
    expect(cache.invalidateKeys).toHaveBeenCalledWith(['restaurant:*']);
  });

  it('matches a Google row by googlePlaceId when slug is absent', async () => {
    prisma.restaurantVenue.findMany.mockResolvedValueOnce([VENUE]);

    const summary = await syncRestaurantExternalReviewStats({
      products: [{ source: 'GOOGLE', googlePlaceId: 'gp-123', rating: 4.2, reviewCount: 50 }],
    });

    expect(summary.matched).toBe(1);
    expect(prisma.restaurantVenueExternalStat.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { venueId_source: { venueId: 'v1', source: 'GOOGLE' } } })
    );
  });

  it('does not fuzzy-match by name; unknown identity is unmatched', async () => {
    prisma.restaurantVenue.findMany.mockResolvedValueOnce([VENUE]);

    const summary = await syncRestaurantExternalReviewStats({
      products: [
        { source: 'GOOGLE', venueName: 'Buka Restaurant', rating: 4.4, reviewCount: 1280 }, // no identity key
      ],
    });

    expect(summary.matched).toBe(0);
    expect(summary.unmatched).toEqual([
      expect.objectContaining({ reason: 'no-venue-match', source: 'GOOGLE' }),
    ]);
    expect(prisma.restaurantVenueExternalStat.upsert).not.toHaveBeenCalled();
  });

  it('reports unsupported sources and missing totals as unmatched', async () => {
    prisma.restaurantVenue.findMany.mockResolvedValueOnce([VENUE]);

    const summary = await syncRestaurantExternalReviewStats({
      products: [
        { source: 'FACEBOOK', venueSlug: VENUE.slug, rating: 5, reviewCount: 10 },
        { source: 'GOOGLE', venueSlug: VENUE.slug, rating: 0, reviewCount: 0 },
      ],
    });

    expect(summary.matched).toBe(0);
    expect(summary.unmatched).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: 'unsupported-source', source: 'FACEBOOK' }),
        expect.objectContaining({ reason: 'no-official-totals', source: 'GOOGLE' }),
      ])
    );
  });

  it('keeps the larger total when two rows map to the same venue+source', async () => {
    prisma.restaurantVenue.findMany.mockResolvedValueOnce([VENUE]);

    await syncRestaurantExternalReviewStats({
      products: [
        { source: 'TRIPADVISOR', venueSlug: VENUE.slug, rating: 4.0, reviewCount: 50, productId: 'small' },
        { source: 'TRIPADVISOR', venueSlug: VENUE.slug, rating: 4.6, reviewCount: 500, productId: 'large' },
      ],
    });

    expect(prisma.restaurantVenueExternalStat.upsert).toHaveBeenCalledTimes(1);
    expect(prisma.restaurantVenueExternalStat.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: expect.objectContaining({ reviewCount: 500, productId: 'large' }) })
    );
  });

  it('does not globally prune other venues when pruneStale is false (partial sync)', async () => {
    prisma.restaurantVenue.findMany.mockResolvedValueOnce([VENUE, { id: 'v2', slug: 'old', googlePlaceId: null, city: 'Kumasi', region: 'Ashanti', name: 'Old' }]);

    const summary = await syncRestaurantExternalReviewStats({
      pruneStale: false,
      products: [{ source: 'GOOGLE', venueSlug: VENUE.slug, rating: 4.4, reviewCount: 100 }],
    });

    // Scoped to touched venue ids only, so no global wipe.
    expect(prisma.restaurantVenueExternalStat.findMany).toHaveBeenCalledWith({
      where: { source: { in: ['GOOGLE'] }, syncedAt: { lt: expect.any(Date) }, venueId: { in: ['v1'] } },
      select: { id: true, venueId: true, venue: { select: { city: true } } },
    });
    expect(summary.staleDeleted).toBe(0);
  });

  it('deletes stale rows for touched sources and recomputes orphaned venues', async () => {
    prisma.restaurantVenue.findMany.mockResolvedValueOnce([VENUE, { id: 'v2', slug: 'old', googlePlaceId: null, city: 'Kumasi', region: 'Ashanti', name: 'Old' }]);
    prisma.restaurantVenueExternalStat.findMany.mockResolvedValueOnce([
      { id: 'stale-1', venueId: 'v2', venue: { city: 'Kumasi' } },
    ]);

    const summary = await syncRestaurantExternalReviewStats({
      products: [{ source: 'GOOGLE', venueSlug: VENUE.slug, rating: 4.4, reviewCount: 100 }],
    });

    expect(prisma.restaurantVenueExternalStat.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['stale-1'] } },
    });
    expect(summary.staleDeleted).toBe(1);
    expect(summary.recomputed).toBe(2);
    expect(stats.recomputeRecentStats).toHaveBeenCalledWith(['v1', 'v2']);
    expect(stats.recomputeVenueStats).toHaveBeenCalledWith(['v1', 'v2']);
    expect(stats.recomputeCityRanks).toHaveBeenCalledWith('Accra');
    expect(stats.recomputeCityRanks).toHaveBeenCalledWith('Kumasi');
  });

  it('writes nothing in dry-run mode', async () => {
    prisma.restaurantVenue.findMany.mockResolvedValueOnce([VENUE]);

    const summary = await syncRestaurantExternalReviewStats({
      dryRun: true,
      products: [{ source: 'GOOGLE', venueSlug: VENUE.slug, rating: 4.4, reviewCount: 100 }],
    });

    expect(summary).toMatchObject({ dryRun: true, matched: 1, venues: 1 });
    expect(prisma.restaurantVenueExternalStat.upsert).not.toHaveBeenCalled();
    expect(prisma.restaurantVenueExternalStat.deleteMany).not.toHaveBeenCalled();
    expect(stats.recomputeVenueStats).not.toHaveBeenCalled();
    expect(cache.invalidateKeys).not.toHaveBeenCalled();
  });
});

describe('resolveVenue', () => {
  it('prefers venueId over slug over googlePlaceId', async () => {
    const index = buildVenueIndex([VENUE]);
    expect(resolveVenue({ venueId: 'v1', venueSlug: 'other' }, index).by).toBe('venueId');
    expect(resolveVenue({ venueSlug: 'buka-restaurant-osu' }, index).by).toBe('venueSlug');
    expect(resolveVenue({ googlePlaceId: 'gp-123' }, index).by).toBe('googlePlaceId');
  });
});
