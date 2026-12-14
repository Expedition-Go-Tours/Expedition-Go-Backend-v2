/**
 * Place review read path: native Travio reviews and imported paraphrases stay
 * separate, sample rows are never public, and the highlight travels with the
 * external list.
 */

jest.mock('../../src/core/services/prismaClient', () => ({
  attraction: { findUnique: jest.fn() },
  placeReview: { findMany: jest.fn() },
}));

const prisma = require('../../src/core/services/prismaClient');
const service = require('../../src/core/services/placeReviewService');

const ATTRACTION = {
  id: 'p1',
  reviewDistribution: { '5': 1, '4': 0, '3': 0, '2': 0, '1': 0 },
  reviewCount: 1,
  reviewAvgRating: 5,
};

function row(over = {}) {
  const createdAt = new Date('2026-01-01T00:00:00.000Z');
  return {
    id: 'r1',
    attractionId: 'p1',
    rating: 5,
    title: 'Title',
    body: 'Body text',
    photos: [],
    companions: [],
    visitedAt: null,
    source: 'TRAVIO_COMMUNITY',
    externalSource: null,
    externalPublishedOn: null,
    isHighlight: false,
    isSample: false,
    helpfulCount: 0,
    createdAt,
    author: { name: 'Ama', photoURL: null },
    ...over,
  };
}

describe('placeReviewService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prisma.attraction.findUnique.mockResolvedValue(ATTRACTION);
  });

  it('keeps native reviews and imported paraphrases in separate lists', async () => {
    const native = row({ id: 'native1', title: 'Travio review' });
    const external = row({
      id: 'ext1',
      source: 'IMPORTED',
      externalSource: 'TRIPADVISOR',
      externalPublishedOn: new Date('2017-09-23T00:00:00.000Z'),
      title: 'Paraphrased review',
      author: { name: 'Tripadvisor reviewer', photoURL: null },
    });
    const highlight = row({
      id: 'ext2',
      source: 'IMPORTED',
      externalSource: 'GOOGLE_MAPS',
      isHighlight: true,
      title: 'Highlighted',
      author: { name: 'Google Maps reviewer', photoURL: null },
    });

    prisma.placeReview.findMany
      .mockResolvedValueOnce([native])
      .mockResolvedValueOnce([highlight, external])
      .mockResolvedValueOnce([]);

    const result = await service.listReviews('p1', { limit: 10 });

    // Native query excludes imported and sample rows.
    const nativeCall = prisma.placeReview.findMany.mock.calls[0][0];
    expect(nativeCall.where).toMatchObject({
      attractionId: 'p1',
      status: 'APPROVED',
      isSample: false,
      source: { not: 'IMPORTED' },
    });

    // External query is imported + published only (no samples).
    const externalCall = prisma.placeReview.findMany.mock.calls[1][0];
    expect(externalCall.where).toEqual({
      attractionId: 'p1',
      status: 'APPROVED',
      isSample: false,
      source: 'IMPORTED',
    });

    expect(result.reviews.map((r) => r.id)).toEqual(['native1']);
    expect(result.externalReviews.map((r) => r.id)).toEqual(['ext2', 'ext1']);
    expect(result.highlight).toMatchObject({ id: 'ext2', isHighlight: true });
    expect(result.externalSummary).toEqual({
      rating: 5,
      reviewCount: 2,
      sources: { TRIPADVISOR: 1, GOOGLE_MAPS: 1 },
    });
    expect(result.reviews[0].verified).toBe(false);
    expect(result.externalReviews[1]).toMatchObject({
      source: 'IMPORTED',
      externalSource: 'TRIPADVISOR',
      isHighlight: false,
    });
    expect(result.externalReviews[1].externalPublishedOn.toISOString()).toBe('2017-09-23T00:00:00.000Z');
    expect(result.externalReviews[1].isSample).toBe(false);
  });

  it('returns no highlight and a zero external summary when only native reviews exist', async () => {
    prisma.placeReview.findMany
      .mockResolvedValueOnce([row()])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    const result = await service.listReviews('p1', { limit: 10 });

    expect(result.highlight).toBeNull();
    expect(result.externalReviews).toEqual([]);
    expect(result.sampleReviews).toEqual([]);
    expect(result.externalSummary).toEqual({
      rating: null,
      reviewCount: 0,
      sources: { TRIPADVISOR: 0, GOOGLE_MAPS: 0 },
    });
  });

  it('narrows the verified=false filter to community reviews only', async () => {
    prisma.placeReview.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    await service.listReviews('p1', { limit: 10, verified: false });

    expect(prisma.placeReview.findMany.mock.calls[0][0].where.source).toBe('TRAVIO_COMMUNITY');
  });

  it('returns fictional samples in a separate sampleReviews list, excluded only from externalSummary', async () => {
    const sample = row({
      id: 'sample1',
      source: 'IMPORTED',
      isSample: true,
      isHighlight: true,
      title: 'A sample title',
      rating: 4,
      author: { name: 'Sample review', photoURL: null },
    });
    prisma.placeReview.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([sample]);

    const result = await service.listReviews('p1', { limit: 10 });

    expect(prisma.placeReview.findMany.mock.calls[2][0].where).toMatchObject({
      attractionId: 'p1',
      status: 'APPROVED',
      isSample: true,
      source: 'IMPORTED',
    });
    expect(result.sampleReviews.map((r) => r.id)).toEqual(['sample1']);
    expect(result.sampleReviews[0]).toMatchObject({
      isSample: true,
      isHighlight: true,
      rating: 4,
    });
    expect(result.externalReviews).toEqual([]);
    expect(result.externalSummary).toEqual({
      rating: null,
      reviewCount: 0,
      sources: { TRIPADVISOR: 0, GOOGLE_MAPS: 0 },
    });
    expect(result.highlight).toMatchObject({ id: 'sample1', isSample: true });
  });

  it('lists imported and sample rows for the admin view', async () => {
    prisma.placeReview.findMany.mockResolvedValue([
      row({
        id: 'sample1',
        source: 'IMPORTED',
        isSample: true,
        status: 'APPROVED',
        externalKey: 'pdf238:kakum-national-park:01',
        attraction: { name: 'Kakum National Park', slug: 'kakum-national-park' },
      }),
    ]);

    const result = await service.listImportedReviews({ slug: 'kakum-national-park', sample: true });

    const call = prisma.placeReview.findMany.mock.calls[0][0];
    expect(call.where).toMatchObject({
      source: 'IMPORTED',
      isSample: true,
      attraction: { slug: { equals: 'kakum-national-park', mode: 'insensitive' } },
    });
    expect(result.reviews[0]).toMatchObject({
      id: 'sample1',
      isSample: true,
      status: 'APPROVED',
      externalKey: 'pdf238:kakum-national-park:01',
      attraction: { name: 'Kakum National Park', slug: 'kakum-national-park' },
    });
  });
});
