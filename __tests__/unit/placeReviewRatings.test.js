/**
 * The attraction aggregate is a running counter: approval must never scan the
 * review table, and a removed last review must clear the average entirely.
 */

jest.mock('../../src/core/services/prismaClient', () => ({
  attraction: {
    findUnique: jest.fn(),
    update: jest.fn(),
  },
  placeReview: {
    groupBy: jest.fn(),
    count: jest.fn(),
  },
}));

const prisma = require('../../src/core/services/prismaClient');
const ratings = require('../../src/core/services/placeReviewRatings');

function attraction(over = {}) {
  return {
    id: 'p1',
    reviewCount: 0,
    ratingSum: 0,
    reviewAvgRating: null,
    verifiedReviewCount: 0,
    reviewDistribution: { '5': 0, '4': 0, '3': 0, '2': 0, '1': 0 },
    ...over,
  };
}

describe('placeReviewRatings', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prisma.attraction.findUnique.mockResolvedValue(attraction());
    prisma.attraction.update.mockImplementation((args) => Promise.resolve(args.data));
  });

  it('keeps all five distribution buckets and floors them at zero', () => {
    const next = ratings.distributionWith({ '5': 1 }, 5, 1);
    expect(next).toEqual({ '5': 2, '4': 0, '3': 0, '2': 0, '1': 0 });

    const floored = ratings.distributionWith({ '5': 0 }, 5, -1);
    expect(floored['5']).toBe(0);
  });

  it('adds an approved rating: count, sum, average, verified count, distribution', async () => {
    prisma.attraction.findUnique.mockResolvedValue(attraction({ reviewCount: 2, ratingSum: 7, reviewAvgRating: 3.5, reviewDistribution: { '5': 0, '4': 2, '3': 0, '2': 0, '1': 0 } }));

    const row = await ratings.addApprovedRating(prisma, 'p1', { rating: 5, verified: true });

    expect(row).toMatchObject({
      reviewCount: 3,
      ratingSum: 12,
      reviewAvgRating: 4,
      verifiedReviewCount: 1,
    });
    expect(row.reviewDistribution['5']).toBe(1);
    expect(row.reviewDistribution['4']).toBe(2);
    expect(row.lastReviewAt).toBeInstanceOf(Date);
  });

  it('recovers the running sum from a legacy average-only row', async () => {
    prisma.attraction.findUnique.mockResolvedValue(
      attraction({ reviewCount: 2, ratingSum: 0, reviewAvgRating: 4 }),
    );

    const row = await ratings.addApprovedRating(prisma, 'p1', { rating: 5, verified: false });

    // storedSum recovers 4 * 2 = 8, then +5 → 13 over 3 reviews.
    expect(row.ratingSum).toBe(13);
    expect(row.reviewAvgRating).toBe(4.3333);
  });

  it('clears the average when the last review is removed', async () => {
    prisma.attraction.findUnique.mockResolvedValue(
      attraction({ reviewCount: 1, ratingSum: 5, reviewAvgRating: 5, verifiedReviewCount: 1, reviewDistribution: { '5': 1, '4': 0, '3': 0, '2': 0, '1': 0 } }),
    );

    const row = await ratings.removeApprovedRating(prisma, 'p1', { rating: 5, verified: true });

    expect(row).toMatchObject({ reviewCount: 0, ratingSum: 0, reviewAvgRating: null, verifiedReviewCount: 0 });
  });

  it('rebuilds the aggregate from APPROVED rows (repair only)', async () => {
    prisma.placeReview.groupBy.mockResolvedValue([
      { rating: 5, _count: { _all: 3 } },
      { rating: 4, _count: { _all: 1 } },
    ]);
    prisma.placeReview.count.mockResolvedValue(2);

    const row = await ratings.rebuildAttractionRating(prisma, 'p1');

    expect(row).toMatchObject({ reviewCount: 4, ratingSum: 19, reviewAvgRating: 4.75, verifiedReviewCount: 2 });
    expect(row.reviewDistribution).toEqual({ '5': 3, '4': 1, '3': 0, '2': 0, '1': 0 });
    expect(prisma.placeReview.groupBy.mock.calls[0][0].where).toMatchObject({
      attractionId: 'p1',
      status: 'APPROVED',
      isSample: false,
      source: { not: 'IMPORTED' },
    });
  });
});
