/**
 * Place review read path.
 *
 * Public reviews are APPROVED rows only, keyset-paginated newest-first. The
 * distribution comes from the attraction's stored aggregate (single writer:
 * the review write path), so the summary never recounts rows per request.
 *
 * Redaction is deliberate: the row also carries proofRef/ipHash/userAgentHash
 * and none of those may leave the building. The author is name + avatar only.
 */

const prisma = require('./prismaClient');

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;

function roundOne(value) {
  return value == null ? null : Math.round(value * 10) / 10;
}

function encodeCursor(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeCursor(cursor) {
  if (!cursor || typeof cursor !== 'string') return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed.c !== 'string' || typeof parsed.id !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

/** The public DTO — field by field, so a new column cannot leak by accident. */
function toPublicReview(review) {
  return {
    id: review.id,
    rating: review.rating,
    sceneryRating: review.sceneryRating,
    historyRating: review.historyRating,
    valueRating: review.valueRating,
    title: review.title,
    body: review.body,
    photos: review.photos || [],
    companions: review.companions || [],
    visitedAt: review.visitedAt,
    source: review.source,
    verified: review.source === 'TRAVIO_VERIFIED',
    externalSource: review.externalSource || null,
    externalPublishedOn: review.externalPublishedOn || null,
    isHighlight: Boolean(review.isHighlight),
    isSample: Boolean(review.isSample),
    helpfulCount: review.helpfulCount || 0,
    author: {
      name: review.author ? review.author.name : 'Travio traveller',
      photoURL: review.author ? review.author.photoURL : null,
    },
    createdAt: review.createdAt,
  };
}

function clampLimit(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_LIMIT;
  return Math.max(1, Math.min(MAX_LIMIT, Math.round(parsed)));
}

/**
 * One page of approved Travio reviews for a place, plus the summary everyone
 * needs. `rating` and `verified` filters narrow the list, never the
 * distribution — the bars always describe every approved Travio review.
 *
 * Imported (paraphrased external) reviews stay out of `reviews` and out of the
 * Travio aggregate: they travel as a separate `externalReviews` list so the
 * storefront can attribute them and keep outside scores apart. Fictional
 * sample rows travel as `sampleReviews` (clearly labelled, never counted in
 * any rating or count aggregate).
 */
async function listReviews(attractionId, { limit, cursor, rating, verified } = {}) {
  const attraction = await prisma.attraction.findUnique({
    where: { id: attractionId },
    select: { id: true, reviewDistribution: true, reviewCount: true, reviewAvgRating: true },
  });
  if (!attraction) return null;

  const take = clampLimit(limit);
  const where = { attractionId, status: 'APPROVED', isSample: false, source: { not: 'IMPORTED' } };
  if (Number.isInteger(rating) && rating >= 1 && rating <= 5) where.rating = rating;
  if (verified === true) where.source = 'TRAVIO_VERIFIED';
  if (verified === false) where.source = 'TRAVIO_COMMUNITY';

  const decoded = decodeCursor(cursor);
  if (decoded) {
    where.OR = [
      { createdAt: { lt: new Date(decoded.c) } },
      { createdAt: new Date(decoded.c), id: { lt: decoded.id } },
    ];
  }

  const rows = await prisma.placeReview.findMany({
    where,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: take + 1,
    include: { author: { select: { name: true, photoURL: true } } },
  });

  const page = rows.slice(0, take);
  const last = page[page.length - 1];

  // Published imported reviews, highlight first. Samples are excluded.
  const externalRows = await prisma.placeReview.findMany({
    where: { attractionId, status: 'APPROVED', isSample: false, source: 'IMPORTED' },
    orderBy: [{ isHighlight: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
    take: 50,
    include: { author: { select: { name: true, photoURL: true } } },
  });
  const sampleRows = await prisma.placeReview.findMany({
    where: { attractionId, status: 'APPROVED', isSample: true, source: 'IMPORTED' },
    orderBy: [{ isHighlight: 'desc' }, { externalKey: 'asc' }],
    take: 50,
    include: { author: { select: { name: true, photoURL: true } } },
  });
  const highlightRow =
    externalRows.find((row) => row.isHighlight)
    || sampleRows.find((row) => row.isHighlight)
    || null;
  const externalSum = externalRows.reduce((sum, row) => sum + row.rating, 0);
  const sources = { TRIPADVISOR: 0, GOOGLE_MAPS: 0 };
  for (const row of externalRows) {
    if (row.externalSource && sources[row.externalSource] != null) sources[row.externalSource] += 1;
  }

  return {
    attractionId,
    reviews: page.map(toPublicReview),
    externalReviews: externalRows.map(toPublicReview),
    sampleReviews: sampleRows.map(toPublicReview),
    highlight: highlightRow ? toPublicReview(highlightRow) : null,
    summary: {
      rating: roundOne(attraction.reviewAvgRating),
      reviewCount: attraction.reviewCount || 0,
      distribution: attraction.reviewDistribution || null,
    },
    externalSummary: {
      rating: externalRows.length ? roundOne(externalSum / externalRows.length) : null,
      reviewCount: externalRows.length,
      sources,
    },
    distribution: attraction.reviewDistribution || null,
    pagination: {
      limit: take,
      hasMore: rows.length > take,
      nextCursor: rows.length > take && last
        ? encodeCursor({ c: new Date(last.createdAt).toISOString(), id: last.id })
        : null,
    },
  };
}

/** The author's own review (any status) for the correction form. */
async function getAuthorReview(attractionId, reviewId, authorId) {
  const review = await prisma.placeReview.findFirst({
    where: { id: reviewId, attractionId, authorId },
    select: {
      id: true,
      rating: true,
      sceneryRating: true,
      historyRating: true,
      valueRating: true,
      title: true,
      body: true,
      photos: true,
      companions: true,
      visitedAt: true,
      source: true,
      status: true,
      createdAt: true,
    },
  });
  if (!review) return null;
  return { ...review, verified: review.source === 'TRAVIO_VERIFIED' };
}

/**
 * Admin view of the imported collection: published paraphrases plus the sample
 * entries kept for staging reference. Never exposed on a public route.
 */
async function listImportedReviews({ slug, sample, limit = 20, cursor } = {}) {
  const take = Math.max(1, Math.min(50, Number(limit) || 20));
  const where = { source: 'IMPORTED' };
  if (slug) where.attraction = { slug: { equals: String(slug), mode: 'insensitive' } };
  if (sample === true) where.isSample = true;
  if (sample === false) where.isSample = false;

  const decoded = decodeCursor(cursor);
  if (decoded) {
    where.OR = [
      { createdAt: { lt: new Date(decoded.c) } },
      { createdAt: new Date(decoded.c), id: { lt: decoded.id } },
    ];
  }

  const rows = await prisma.placeReview.findMany({
    where,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: take + 1,
    include: {
      author: { select: { name: true, photoURL: true } },
      attraction: { select: { name: true, slug: true } },
    },
  });

  const page = rows.slice(0, take);
  const last = page[page.length - 1];
  return {
    reviews: page.map((row) => ({
      ...toPublicReview(row),
      status: row.status,
      isSample: Boolean(row.isSample),
      externalKey: row.externalKey,
      attraction: row.attraction ? { name: row.attraction.name, slug: row.attraction.slug } : null,
    })),
    pagination: {
      limit: take,
      hasMore: rows.length > take,
      nextCursor: rows.length > take && last
        ? encodeCursor({ c: new Date(last.createdAt).toISOString(), id: last.id })
        : null,
    },
  };
}

module.exports = {
  listReviews,
  getAuthorReview,
  listImportedReviews,
  toPublicReview,
  encodeCursor,
  decodeCursor,
  clampLimit,
  DEFAULT_LIMIT,
  MAX_LIMIT,
};
