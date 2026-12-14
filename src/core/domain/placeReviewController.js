/**
 * Place review endpoints — the storefront's face of `placeReviewService`
 * (reads) and `placeReviewWriteService` (writes). Mirrors the restaurant
 * controller: the place is resolved from the URL slug, the author always
 * comes from the token, and the service owns every rule.
 */

const prisma = require('../services/prismaClient');
const AppError = require('../services/appError');
const catchAsync = require('../services/catchAsync');
const reviews = require('../services/placeReviewService');
const write = require('../services/placeReviewWriteService');

async function attractionFor(slug) {
  const attraction = await prisma.attraction.findFirst({
    where: {
      status: 'ACTIVE',
      OR: [{ slug }, { slug: { equals: slug, mode: 'insensitive' } }],
    },
    select: { id: true, name: true, slug: true, aliases: true },
  });
  if (!attraction) throw new AppError('Place not found', 404, { code: 'PLACE_NOT_FOUND' });
  return attraction;
}

exports.list = catchAsync(async (req, res) => {
  const attraction = await attractionFor(req.params.slug);
  const rating = req.query.rating != null && req.query.rating !== '' ? Number(req.query.rating) : undefined;
  const verified = req.query.verified == null ? undefined : String(req.query.verified) === 'true';
  const data = await reviews.listReviews(attraction.id, {
    limit: req.query.limit,
    cursor: req.query.cursor,
    rating,
    verified,
  });
  res.status(200).json({ status: 'success', data });
});

exports.uploadPhotos = catchAsync(async (req, res) => {
  const photos = (req.files || [])
    .map((file) => file.path || file.secure_url || file.url)
    .filter(Boolean);
  if (photos.length === 0) {
    throw new AppError('Upload at least one photo', 400, { code: 'NO_PHOTOS' });
  }
  res.status(201).json({ status: 'success', data: { photos } });
});

exports.create = catchAsync(async (req, res) => {
  const attraction = await attractionFor(req.params.slug);
  const review = await write.createReview({
    attraction,
    author: req.user,
    input: req.body || {},
    req,
  });
  res.status(201).json({
    status: 'success',
    data: {
      review: {
        id: review.id,
        rating: review.rating,
        status: review.status,
        source: review.source,
        verified: review.source === 'TRAVIO_VERIFIED',
      },
    },
  });
});

exports.myReview = catchAsync(async (req, res) => {
  const attraction = await attractionFor(req.params.slug);
  const review = await reviews.getAuthorReview(attraction.id, req.params.reviewId, req.user.id);
  if (!review) throw new AppError('Review not found', 404, { code: 'REVIEW_NOT_FOUND' });
  res.status(200).json({ status: 'success', data: { review } });
});

async function reviewFor(attractionId, reviewId, authorId) {
  return prisma.placeReview.findFirst({
    where: { id: reviewId, attractionId, ...(authorId ? { authorId } : {}) },
  });
}

exports.replace = catchAsync(async (req, res) => {
  const attraction = await attractionFor(req.params.slug);
  const review = await reviewFor(attraction.id, req.params.reviewId, req.user.id);
  if (!review) throw new AppError('Review not found', 404, { code: 'REVIEW_NOT_FOUND' });
  const replacement = await write.replaceOwnReview({ review, author: req.user, input: req.body || {} });
  res.status(200).json({
    status: 'success',
    data: { review: { id: replacement.id, status: replacement.status } },
  });
});

exports.remove = catchAsync(async (req, res) => {
  const attraction = await attractionFor(req.params.slug);
  const review = await reviewFor(attraction.id, req.params.reviewId, req.user.id);
  if (!review) throw new AppError('Review not found', 404, { code: 'REVIEW_NOT_FOUND' });
  await write.deleteOwnReview({ review, author: req.user });
  res.status(200).json({ status: 'success', data: { deleted: true } });
});

exports.report = catchAsync(async (req, res) => {
  const attraction = await attractionFor(req.params.slug);
  const review = await reviewFor(attraction.id, req.params.reviewId, null);
  if (!review) throw new AppError('Review not found', 404, { code: 'REVIEW_NOT_FOUND' });
  const report = await write.submitReport({
    review,
    reporter: req.user,
    reason: req.body && req.body.reason,
    detail: req.body && req.body.detail,
  });
  res.status(201).json({ status: 'success', data: { report: { id: report.id, status: report.status } } });
});

// ── Admin ───────────────────────────────────────────────────────────────

exports.pending = catchAsync(async (req, res) => {
  const data = await write.listPendingReviews({
    limit: req.query.limit,
    cursor: req.query.cursor,
  });
  res.status(200).json({ status: 'success', data });
});

exports.listImported = catchAsync(async (req, res) => {
  const sample =
    req.query.sample == null || req.query.sample === ''
      ? undefined
      : String(req.query.sample) === 'true';
  const data = await reviews.listImportedReviews({
    slug: req.query.slug,
    sample,
    limit: req.query.limit,
    cursor: req.query.cursor,
  });
  res.status(200).json({ status: 'success', data });
});

exports.moderate = catchAsync(async (req, res) => {
  const review = await prisma.placeReview.findUnique({ where: { id: req.params.reviewId } });
  const updated = await write.moderateReview({
    review,
    action: req.body && req.body.action,
    reason: req.body && req.body.reason,
    adminId: req.user && req.user.id,
  });
  res.status(200).json({ status: 'success', data: { review: { id: updated.id, status: updated.status } } });
});

exports.resolveReport = catchAsync(async (req, res) => {
  const report = await prisma.placeReviewReport.findUnique({ where: { id: req.params.reportId } });
  const result = await write.resolveReport({
    report,
    classification: req.body && req.body.classification,
    outcome: req.body && req.body.outcome,
    adminId: req.user && req.user.id,
  });
  res.status(200).json({ status: 'success', data: result });
});
