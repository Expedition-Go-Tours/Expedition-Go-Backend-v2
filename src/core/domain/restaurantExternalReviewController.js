const catchAsync = require('../services/catchAsync');
const AppError = require('../services/appError');
const logger = require('../services/logger');
const { syncRestaurantExternalReviewStats } = require('../services/restaurantExternalReviewStats');

function assertSyncToken(req) {
  const expected = process.env.EXTERNAL_REVIEW_SYNC_TOKEN;
  if (!expected) {
    throw new AppError('EXTERNAL_REVIEW_SYNC_TOKEN is not configured', 503);
  }
  const provided = req.headers['x-sync-token'] || req.headers['x-service-token'];
  if (!provided || String(provided) !== String(expected)) {
    throw new AppError('Unauthorized', 401);
  }
}

/**
 * Machine-to-machine endpoint for restaurant external review sync.
 *
 * Accepts a normalized product list (Google / TripAdvisor official totals),
 * matches each row to a venue by explicit identity (slug/id/googlePlaceId),
 * upserts RestaurantVenueExternalStat rows, and recomputes venue ranking
 * stats. Protected by EXTERNAL_REVIEW_SYNC_TOKEN.
 */
exports.syncRestaurantExternalReviews = catchAsync(async (req, res) => {
  assertSyncToken(req);
  const payload = req.body || {};

  if (!Array.isArray(payload.products)) {
    throw new AppError('Request body must include a "products" array', 400);
  }

  const summary = await syncRestaurantExternalReviewStats(payload);

  logger.info(
    `[RestaurantExternalReviews] sync${summary.dryRun ? ' (dry-run)' : ''} ` +
      `matched=${summary.matched} venues=${summary.venues} recomputed=${summary.recomputed || 0} ` +
      `sources=${(summary.sources || []).join(',') || 'none'} ` +
      `staleDeleted=${summary.staleDeleted || 0} ` +
      `unmatched=${summary.unmatched ? summary.unmatched.length : 0}`
  );

  res.status(200).json({ status: 'success', data: summary });
});
