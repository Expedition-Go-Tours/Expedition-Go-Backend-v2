/**
 * Place review write path.
 *
 * Mirrors the restaurant review rules:
 *
 *   - provenance is decided by the server. A completed tour booking that
 *     visits the place is the verified proof; the request may never supply a
 *     `source`, `verified` flag or moderation status;
 *   - one review per visit (month bucket), 30-day cooldown, 12-month window;
 *   - a correction archives the old review and submits a replacement — never
 *     a silent edit;
 *   - only an upheld FAKE report removes a review; CONTESTED never does.
 *
 * Every status change writes the review row and the attraction aggregate in
 * one transaction, then invalidates the storefront caches once it commits.
 */

const crypto = require('crypto');
const prisma = require('./prismaClient');
const AppError = require('./appError');
const cache = require('./cacheHelper');
const logger = require('./logger');
const { enqueueNotification } = require('./queue');
const { logActivity } = require('./auditLogger');
const { notifyAdmin } = require('./adminNotificationService');
const { isValidCloudinaryUrl } = require('./cloudinaryHelper');
const { variantsFor } = require('./attractionMatch');
const { addApprovedRating, removeApprovedRating } = require('./placeReviewRatings');
const { encodeCursor, decodeCursor } = require('./placeReviewService');

const COOLDOWN_DAYS = 30;
const SUBMISSION_WINDOW_DAYS = 365;
const COOLDOWN_MS = COOLDOWN_DAYS * 24 * 60 * 60 * 1000;
const WINDOW_MS = SUBMISSION_WINDOW_DAYS * 24 * 60 * 60 * 1000;
const MAX_PHOTOS = 5;
const MAX_BODY = 3000;
const MIN_BODY = 20;
const COMPANIONS = ['SOLO', 'COUPLES', 'FAMILY', 'FRIENDS', 'BUSINESS'];
const VERIFIED_BOOKING_STATUSES = ['CONFIRMED', 'COMPLETED'];

/** HMAC fingerprints — hashed, with a retention window; never raw IPs. */
function hashFingerprint(value) {
  if (!value) return null;
  return crypto
    .createHmac('sha256', process.env.JWT_SECRET || 'insecure-dev-review-proof')
    .update(String(value))
    .digest('hex');
}

function requestFingerprints(req) {
  const forwarded = req && req.headers ? req.headers['x-forwarded-for'] : null;
  const ip =
    (typeof forwarded === 'string' && forwarded.split(',')[0].trim()) ||
    (req && req.ip) ||
    (req && req.socket && req.socket.remoteAddress) ||
    null;
  const agent = req && req.headers ? req.headers['user-agent'] : null;
  return { ipHash: hashFingerprint(ip), userAgentHash: hashFingerprint(agent) };
}

function uniqueTarget(error) {
  const target = error && error.meta && error.meta.target;
  return Array.isArray(target) ? target.join(',') : String(target || '');
}

function translateConstraint(error, { proof = false } = {}) {
  if (!error || error.code !== 'P2002') return error;
  const target = uniqueTarget(error);
  if (target.includes('proofRef')) {
    return new AppError('You have already reviewed this visit', 409, {
      code: 'PROOF_ALREADY_USED',
    });
  }
  if (target.includes('visitKey')) {
    return new AppError(
      proof
        ? 'You have already reviewed this visit'
        : 'You have already reviewed this place for that visit',
      409,
      { code: 'REVIEW_ALREADY_EXISTS' },
    );
  }
  return error;
}

function normalizeDateOnly(text) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(text))) {
    throw new AppError('Visit date must be YYYY-MM-DD', 400, { code: 'INVALID_VISIT_DATE' });
  }
  const at = new Date(`${text}T00:00:00.000Z`);
  return Number.isNaN(at.getTime()) ? null : at;
}

function parseVisitDate(value) {
  if (value === undefined || value === null || value === '') return new Date();
  const text = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const parsed = normalizeDateOnly(text);
    if (!parsed) throw new AppError('Visit date must be a valid date', 400, { code: 'INVALID_VISIT_DATE' });
    return parsed;
  }
  const at = new Date(text);
  if (Number.isNaN(at.getTime())) {
    throw new AppError('Visit date must be a valid date', 400, { code: 'INVALID_VISIT_DATE' });
  }
  return at;
}

function validateVisitDate(at) {
  const now = Date.now();
  if (at.getTime() > now) {
    throw new AppError('A visit cannot be in the future', 400, { code: 'VISIT_IN_FUTURE' });
  }
  if (at.getTime() < now - WINDOW_MS) {
    throw new AppError('Reviews can only be submitted within a year of the visit', 400, {
      code: 'VISIT_TOO_OLD',
    });
  }
  return at;
}

function visitKeyFor(at) {
  return at.toISOString().slice(0, 7);
}

function cleanPhotos(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new AppError('Photos must be an array', 400, { code: 'INVALID_PHOTOS' });
  }
  const photos = [...new Set(value.map((item) => String(item).trim()).filter(Boolean))];
  if (photos.length > MAX_PHOTOS) {
    throw new AppError(`A review can include at most ${MAX_PHOTOS} photos`, 400, {
      code: 'TOO_MANY_PHOTOS',
    });
  }
  if (photos.some((url) => !isValidCloudinaryUrl(url))) {
    throw new AppError('Photos must be uploaded before the review is submitted', 400, {
      code: 'INVALID_PHOTOS',
    });
  }
  return photos;
}

function cleanCompanions(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new AppError('Companions must be an array', 400, { code: 'INVALID_COMPANIONS' });
  }
  const companions = [...new Set(value.map((item) => String(item).toUpperCase()))];
  if (companions.some((item) => !COMPANIONS.includes(item))) {
    throw new AppError(`Companions may only be ${COMPANIONS.join(', ')}`, 400, {
      code: 'INVALID_COMPANIONS',
    });
  }
  return companions;
}

function cleanSubRating(value, label) {
  if (value === undefined || value === null || value === 0) return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 5) {
    throw new AppError(`${label} must be 1-5`, 400, { code: 'INVALID_SUB_RATING' });
  }
  return parsed;
}

function cleanRating(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 5) {
    throw new AppError('Rating must be 1-5', 400, { code: 'INVALID_RATING' });
  }
  return parsed;
}

function cleanBody(value) {
  const body = String(value || '').trim();
  if (body.length < MIN_BODY) {
    throw new AppError(`Write at least ${MIN_BODY} characters`, 400, { code: 'BODY_TOO_SHORT' });
  }
  if (body.length > MAX_BODY) {
    throw new AppError(`Keep the review under ${MAX_BODY} characters`, 400, { code: 'BODY_TOO_LONG' });
  }
  return body;
}

/**
 * Verified visit = a booking by this author, on a tour that visits this place,
 * that is confirmed or completed and whose travel date has passed. Proof is
 * the booking id, unique on the review row so it redeems once.
 */
async function resolveBookingProof({ attraction, authorId }) {
  const variants = variantsFor({ name: attraction.name, aliases: attraction.aliases });
  if (!variants || variants.length === 0) return null;

  const tours = await prisma.tour.findMany({
    where: { attractions: { hasSome: variants } },
    select: { id: true },
  });
  if (tours.length === 0) return null;

  const booking = await prisma.booking.findFirst({
    where: {
      customerId: authorId,
      tourId: { in: tours.map((tour) => tour.id) },
      status: { in: VERIFIED_BOOKING_STATUSES },
      travelDate: { lte: new Date() },
    },
    orderBy: { travelDate: 'desc' },
    select: { id: true, travelDate: true },
  });
  if (!booking) return null;

  return {
    method: 'BOOKING',
    proofRef: `booking:${booking.id}`,
    visitedAt: booking.travelDate,
  };
}

/**
 * Fire-and-forget, exactly like the restaurant write path: a cache miss is
 * cheaper than a request that waits on Redis.
 */
function invalidatePlaceReviewCaches(attractionId, slug) {
  const keys = ['hp:place:*', 'hp:places:*', `hp:place:detail:${attractionId}`];
  if (slug) keys.push(`hp:place:detail:${slug}`);
  cache.invalidateKeys(keys).catch((err) => logger.warn('[cache] place review invalidation failed:', err && err.message));
}

async function createReview({ attraction, author, input, req }) {
  const rating = cleanRating(input.rating);
  const body = cleanBody(input.body);
  const photos = cleanPhotos(input.photos);
  const companions = cleanCompanions(input.companions);
  const sceneryRating = cleanSubRating(input.sceneryRating, 'Scenery');
  const historyRating = cleanSubRating(input.historyRating, 'History');
  const valueRating = cleanSubRating(input.valueRating, 'Value');
  const title = input.title ? String(input.title).trim() : null;
  if (title && (title.length < 3 || title.length > 120)) {
    throw new AppError('Title must be 3-120 characters', 400, { code: 'INVALID_TITLE' });
  }

  const proof = await resolveBookingProof({ attraction, authorId: author.id });
  const visitedAt = proof
    ? validateVisitDate(proof.visitedAt)
    : validateVisitDate(parseVisitDate(input.visitedAt));

  const fingerprints = requestFingerprints(req);

  try {
    const review = await prisma.$transaction(async (tx) => {
      const latest = await tx.placeReview.findFirst({
        where: { attractionId: attraction.id, authorId: author.id, status: { in: ['APPROVED', 'PENDING', 'FLAGGED'] } },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      });
      if (latest && Date.now() - new Date(latest.createdAt).getTime() < COOLDOWN_MS) {
        throw new AppError('You can review this place again after 30 days', 409, {
          code: 'REVIEW_COOLDOWN',
        });
      }

      const created = await tx.placeReview.create({
        data: {
          attractionId: attraction.id,
          authorId: author.id,
          rating,
          sceneryRating,
          historyRating,
          valueRating,
          title,
          body,
          photos,
          companions,
          source: proof ? 'TRAVIO_VERIFIED' : 'TRAVIO_COMMUNITY',
          proofMethod: proof ? proof.method : null,
          proofRef: proof ? proof.proofRef : null,
          visitedAt,
          visitKey: visitKeyFor(visitedAt),
          status: proof ? 'APPROVED' : 'PENDING',
          ...fingerprints,
        },
      });

      if (proof) {
        await addApprovedRating(tx, attraction.id, { rating, verified: true });
      }
      return created;
    }, { timeout: 15000 });

    invalidatePlaceReviewCaches(attraction.id, attraction.slug);
    await logActivity({
      userId: author.id,
      action: 'placeReview.created',
      resource: 'PlaceReview',
      resourceId: review.id,
      metadata: { attractionId: attraction.id, source: review.source },
    }).catch(() => {});

    if (!proof) {
      await notifyAdmin({
        type: 'PLACE_REVIEW_NEEDS_MODERATION',
        title: 'New place review waiting',
        message: `${attraction.name}: ${rating}★ review from ${author.name || 'a traveller'} is waiting for moderation.`,
        data: { reviewId: review.id, attractionId: attraction.id, slug: attraction.slug },
        storefront: 'ghana',
      }).catch((err) => logger.warn(`[PlaceReview] admin notify failed: ${err.message}`));
    }

    return review;
  } catch (error) {
    throw translateConstraint(error, { proof: Boolean(proof) });
  }
}

async function deleteOwnReview({ review, author }) {
  if (!review || review.authorId !== author.id) {
    throw new AppError('Review not found', 404, { code: 'REVIEW_NOT_FOUND' });
  }
  if (!['APPROVED', 'PENDING', 'FLAGGED'].includes(review.status)) {
    throw new AppError('This review can no longer be removed', 409, { code: 'REVIEW_NOT_ACTIVE' });
  }

  const archived = await prisma.$transaction(async (tx) => {
    if (review.status === 'APPROVED') {
      await removeApprovedRating(tx, review.attractionId, {
        rating: review.rating,
        verified: review.source === 'TRAVIO_VERIFIED',
      });
    }
    // Suffixing the key releases the (attraction, author, visit) slot while the
    // audit row stays put — Prisma has no partial unique index.
    return tx.placeReview.update({
      where: { id: review.id },
      data: {
        status: 'ARCHIVED',
        visitKey: `${review.visitKey}:a:${review.id}`,
        flagReason: 'author_deleted',
      },
    });
  }, { timeout: 15000 });

  invalidatePlaceReviewCaches(review.attractionId);
  return archived;
}

async function replaceOwnReview({ review, author, input }) {
  if (!review || review.authorId !== author.id) {
    throw new AppError('Review not found', 404, { code: 'REVIEW_NOT_FOUND' });
  }
  if (!['APPROVED', 'PENDING', 'FLAGGED'].includes(review.status)) {
    throw new AppError('This review can no longer be corrected', 409, { code: 'REVIEW_NOT_ACTIVE' });
  }

  const rating = cleanRating(input.rating);
  const body = cleanBody(input.body);
  const photos = cleanPhotos(input.photos);
  const companions = cleanCompanions(input.companions);
  const sceneryRating = cleanSubRating(input.sceneryRating, 'Scenery');
  const historyRating = cleanSubRating(input.historyRating, 'History');
  const valueRating = cleanSubRating(input.valueRating, 'Value');
  const title = input.title ? String(input.title).trim() : null;
  if (title && (title.length < 3 || title.length > 120)) {
    throw new AppError('Title must be 3-120 characters', 400, { code: 'INVALID_TITLE' });
  }

  try {
    const replacement = await prisma.$transaction(async (tx) => {
      if (review.status === 'APPROVED') {
        await removeApprovedRating(tx, review.attractionId, {
          rating: review.rating,
          verified: review.source === 'TRAVIO_VERIFIED',
        });
      }
      await tx.placeReview.update({
        where: { id: review.id },
        data: {
          status: 'ARCHIVED',
          visitKey: `${review.visitKey}:u:${review.id}`,
          proofRef: review.proofRef ? `${review.proofRef}:u:${review.id}` : null,
          flagReason: 'author_corrected',
        },
      });
      // The signed proof/booking was consumed on the first submission; the
      // replacement keeps the visit slot but waits for moderation.
      return tx.placeReview.create({
        data: {
          attractionId: review.attractionId,
          authorId: author.id,
          rating,
          sceneryRating,
          historyRating,
          valueRating,
          title,
          body,
          photos,
          companions,
          source: review.source,
          proofMethod: review.proofMethod,
          proofRef: null,
          visitedAt: review.visitedAt,
          visitKey: review.visitKey,
          status: 'PENDING',
        },
      });
    }, { timeout: 15000 });

    invalidatePlaceReviewCaches(review.attractionId);
    await logActivity({
      userId: author.id,
      action: 'placeReview.replaced',
      resource: 'PlaceReview',
      resourceId: replacement.id,
      metadata: { replacedId: review.id },
    }).catch(() => {});

    await notifyAdmin({
      type: 'PLACE_REVIEW_NEEDS_MODERATION',
      title: 'Updated place review waiting',
      message: `A corrected place review is waiting for moderation (${rating}★).`,
      data: { reviewId: replacement.id, attractionId: review.attractionId },
      storefront: 'ghana',
    }).catch(() => {});

    return replacement;
  } catch (error) {
    throw translateConstraint(error);
  }
}

const MODERATION_ACTIONS = { approve: 'APPROVED', reject: 'REJECTED', flag: 'FLAGGED' };

async function moderateReview({ review, action, reason, adminId }) {
  const nextStatus = MODERATION_ACTIONS[action];
  if (!nextStatus) {
    throw new AppError('Unknown moderation action', 400, { code: 'INVALID_ACTION' });
  }
  if (!review) throw new AppError('Review not found', 404, { code: 'REVIEW_NOT_FOUND' });
  if (!['PENDING', 'FLAGGED', 'APPROVED'].includes(review.status)) {
    throw new AppError('This review is no longer active', 409, { code: 'REVIEW_NOT_ACTIVE' });
  }

  // Aggregate moves only on an APPROVED crossing, and only for native Travio
  // reviews: imported paraphrases and sample rows must never enter the mean.
  const native = (review) => review.source !== 'IMPORTED' && !review.isSample;
  const leavingApproved = review.status === 'APPROVED' && nextStatus !== 'APPROVED' && native(review);
  const enteringApproved = review.status !== 'APPROVED' && nextStatus === 'APPROVED' && native(review);

  const updated = await prisma.$transaction(async (tx) => {
    if (leavingApproved) {
      await removeApprovedRating(tx, review.attractionId, {
        rating: review.rating,
        verified: review.source === 'TRAVIO_VERIFIED',
      });
    }
    if (enteringApproved) {
      await addApprovedRating(tx, review.attractionId, {
        rating: review.rating,
        verified: review.source === 'TRAVIO_VERIFIED',
      });
    }
    return tx.placeReview.update({
      where: { id: review.id },
      data: {
        status: nextStatus,
        moderatedBy: adminId || null,
        moderatedAt: new Date(),
        flagReason: reason || null,
      },
    });
  }, { timeout: 15000 });

  invalidatePlaceReviewCaches(review.attractionId);

  await enqueueNotification({
    userId: review.authorId,
    type: 'REVIEW_STATUS_UPDATE',
    title: nextStatus === 'APPROVED' ? 'Your place review is live' : 'Your place review was reviewed',
    message: nextStatus === 'APPROVED'
      ? 'Your review is now published on the place page.'
      : `Your review was ${nextStatus.toLowerCase()}.${reason ? ` ${reason}` : ''}`,
    data: { reviewId: review.id, status: nextStatus },
  }).catch(() => {});

  return updated;
}

async function submitReport({ review, reporter, reason, detail }) {
  if (!review) throw new AppError('Review not found', 404, { code: 'REVIEW_NOT_FOUND' });
  if (review.status !== 'APPROVED') {
    throw new AppError('Only published reviews can be reported', 409, { code: 'REVIEW_NOT_REPORTABLE' });
  }
  if (review.authorId === reporter.id) {
    throw new AppError('You cannot report your own review', 400, { code: 'OWN_REVIEW' });
  }
  const open = await prisma.placeReviewReport.findFirst({
    where: { reviewId: review.id, reporterUserId: reporter.id, status: 'OPEN' },
    select: { id: true },
  });
  if (open) {
    throw new AppError('You have already reported this review', 409, { code: 'REPORT_ALREADY_EXISTS' });
  }

  const report = await prisma.$transaction(async (tx) => {
    const created = await tx.placeReviewReport.create({
      data: {
        reviewId: review.id,
        reporterUserId: reporter.id,
        reporterRole: 'CUSTOMER',
        reason: String(reason || '').trim() || 'No reason given',
        detail: detail ? String(detail).trim().slice(0, 1000) : null,
      },
    });
    await tx.placeReview.update({
      where: { id: review.id },
      data: { reportCount: { increment: 1 } },
    });
    return created;
  });

  await notifyAdmin({
    type: 'PLACE_REVIEW_REPORTED',
    title: 'A place review was reported',
    message: `A published place review was reported: ${report.reason}.`,
    data: { reportId: report.id, reviewId: review.id },
    storefront: 'ghana',
  }).catch(() => {});

  return report;
}

async function resolveReport({ report, classification, outcome, adminId }) {
  if (!report) throw new AppError('Report not found', 404, { code: 'REPORT_NOT_FOUND' });
  if (report.status !== 'OPEN') {
    throw new AppError('This report is already closed', 409, { code: 'REPORT_ALREADY_RESOLVED' });
  }
  const removeReview = classification === 'FAKE' && outcome === 'UPHELD';

  await prisma.$transaction(async (tx) => {
    if (removeReview) {
      const review = await tx.placeReview.findUnique({ where: { id: report.reviewId } });
      if (
        review
        && review.status === 'APPROVED'
        && review.source !== 'IMPORTED'
        && !review.isSample
      ) {
        await removeApprovedRating(tx, review.attractionId, {
          rating: review.rating,
          verified: review.source === 'TRAVIO_VERIFIED',
        });
      }
      await tx.placeReview.update({
        where: { id: report.reviewId },
        data: {
          status: 'REMOVED',
          flagReason: 'upheld FAKE report',
          moderatedBy: adminId || null,
          moderatedAt: new Date(),
        },
      });
    }
    await tx.placeReviewReport.update({
      where: { id: report.id },
      data: {
        status: outcome === 'UPHELD' ? 'UPHELD' : 'DISMISSED',
        classification,
        reviewedBy: adminId || null,
        reviewedAt: new Date(),
      },
    });
  });

  const review = await prisma.placeReview.findUnique({
    where: { id: report.reviewId },
    select: { attractionId: true, authorId: true },
  });
  if (review) invalidatePlaceReviewCaches(review.attractionId);
  return { removed: removeReview };
}

/** Admin moderation queue — newest-first keyset. */
async function listPendingReviews({ limit = 20, cursor } = {}) {
  const take = Math.max(1, Math.min(50, Number(limit) || 20));
  const where = { status: 'PENDING' };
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
      author: { select: { name: true, email: true } },
      attraction: { select: { name: true, slug: true } },
    },
  });
  const page = rows.slice(0, take);
  const last = page[page.length - 1];
  return {
    reviews: page,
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
  createReview,
  deleteOwnReview,
  replaceOwnReview,
  moderateReview,
  submitReport,
  resolveReport,
  listPendingReviews,
  resolveBookingProof,
  visitKeyFor,
  COOLDOWN_DAYS,
  SUBMISSION_WINDOW_DAYS,
  MAX_PHOTOS,
};
