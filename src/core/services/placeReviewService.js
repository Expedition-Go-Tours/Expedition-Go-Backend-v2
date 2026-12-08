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
 * One page of approved reviews for a place, plus the summary everyone needs.
 * `rating` and `verified` filters narrow the list, never the distribution —
 * the bars always describe every approved review.
 */
async function listReviews(attractionId, { limit, cursor, rating, verified } = {}) {
  const attraction = await prisma.attraction.findUnique({
    where: { id: attractionId },
    select: { id: true, reviewDistribution: true, reviewCount: true, reviewAvgRating: true },
  });
  if (!attraction) return null;

  const take = clampLimit(limit);
  const where = { attractionId, status: 'APPROVED' };
  if (Number.isInteger(rating) && rating >= 1 && rating <= 5) where.rating = rating;
  if (verified === true) where.source = 'TRAVIO_VERIFIED';
  if (verified === false) where.source = { not: 'TRAVIO_VERIFIED' };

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
  return {
    attractionId,
    reviews: page.map(toPublicReview),
    summary: {
      rating: roundOne(attraction.reviewAvgRating),
      reviewCount: attraction.reviewCount || 0,
      distribution: attraction.reviewDistribution || null,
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

module.exports = {
  listReviews,
  getAuthorReview,
  toPublicReview,
  encodeCursor,
  decodeCursor,
  clampLimit,
  DEFAULT_LIMIT,
  MAX_LIMIT,
};
