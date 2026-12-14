/**
 * Place review aggregates.
 *
 * The attraction columns are maintained incrementally from the stored count
 * and sum, so approving a review never scans the review table. Every change
 * runs inside the caller's transaction: a half-approved review must never
 * leave a half-updated rating behind.
 */

const BUCKETS = [5, 4, 3, 2, 1];

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

/** Add/remove one rating in the stored distribution, keeping all five buckets. */
function distributionWith(current, rating, delta) {
  const source = current && typeof current === 'object' ? current : {};
  const next = {};
  for (const bucket of BUCKETS) {
    const base = Number(source[bucket] ?? source[String(bucket)] ?? 0);
    next[String(bucket)] = Math.max(0, base + (bucket === rating ? delta : 0));
  }
  return next;
}

/** Recover the running sum for legacy rows that only stored the average. */
function storedSum(attraction) {
  if (Number.isFinite(attraction.ratingSum) && attraction.ratingSum > 0) return attraction.ratingSum;
  return Math.round((attraction.reviewAvgRating || 0) * (attraction.reviewCount || 0));
}

async function applyDelta(tx, attractionId, { rating, verified, delta }) {
  const attraction = await tx.attraction.findUnique({
    where: { id: attractionId },
    select: {
      id: true,
      reviewCount: true,
      ratingSum: true,
      reviewAvgRating: true,
      verifiedReviewCount: true,
      reviewDistribution: true,
    },
  });
  if (!attraction) return null;

  const count = Math.max(0, (attraction.reviewCount || 0) + delta);
  const sum = Math.max(0, storedSum(attraction) + delta * rating);
  const verifiedReviewCount = Math.max(
    0,
    (attraction.verifiedReviewCount || 0) + (verified ? delta : 0),
  );

  return tx.attraction.update({
    where: { id: attractionId },
    data: {
      reviewCount: count,
      ratingSum: sum,
      reviewAvgRating: count === 0 ? null : round4(sum / count),
      verifiedReviewCount,
      reviewDistribution: distributionWith(attraction.reviewDistribution, rating, delta),
      lastReviewAt: delta > 0 ? new Date() : undefined,
    },
  });
}

/** A review crossed into APPROVED (verified create, or a moderator's approval). */
async function addApprovedRating(tx, attractionId, { rating, verified = false }) {
  return applyDelta(tx, attractionId, { rating, verified, delta: 1 });
}

/** A review left APPROVED (archive, or a moderator's rejection/removal). */
async function removeApprovedRating(tx, attractionId, { rating, verified = false }) {
  return applyDelta(tx, attractionId, { rating, verified, delta: -1 });
}

/** Full rebuild from review rows — repair only, never on the normal write path. */
async function rebuildAttractionRating(tx, attractionId) {
  const groups = await tx.placeReview.groupBy({
    by: ['rating'],
    where: { attractionId, status: 'APPROVED', isSample: false, source: { not: 'IMPORTED' } },
    _count: { _all: true },
  });
  const verified = await tx.placeReview.count({
    where: { attractionId, status: 'APPROVED', source: 'TRAVIO_VERIFIED' },
  });

  let count = 0;
  let sum = 0;
  const distribution = { '5': 0, '4': 0, '3': 0, '2': 0, '1': 0 };
  for (const group of groups) {
    const bucketCount = group._count._all;
    count += bucketCount;
    sum += group.rating * bucketCount;
    distribution[String(group.rating)] = bucketCount;
  }

  return tx.attraction.update({
    where: { id: attractionId },
    data: {
      reviewCount: count,
      ratingSum: sum,
      reviewAvgRating: count === 0 ? null : round4(sum / count),
      verifiedReviewCount: verified,
      reviewDistribution: distribution,
    },
  });
}

module.exports = {
  addApprovedRating,
  removeApprovedRating,
  rebuildAttractionRating,
  distributionWith,
  round4,
};
