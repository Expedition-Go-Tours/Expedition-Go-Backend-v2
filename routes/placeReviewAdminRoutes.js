/**
 * Admin surface for place reviews.
 *
 * Mounted at `/admin/places` ahead of the general admin router (same rule as
 * the restaurant admin router: the generic one applies a global `protect`).
 * Permissions are reused from the tour/restaurant review surface — an admin
 * who can moderate a tour review can moderate a place review.
 */

const express = require('express');
const { protect, restrictTo } = require('../middleware/authMiddleware');
const { requirePermission } = require('../middleware/permissionMiddleware');
const controller = require('../src/core/domain/placeReviewController');

const router = express.Router();

router.use(protect, restrictTo('admin'));

router.get(
  '/reviews/pending',
  requirePermission('reviews.view'),
  controller.pending,
);

// Imported collection: published paraphrases and the sample entries kept for
// staging reference. Admin-only; the public list endpoint never returns samples.
router.get(
  '/reviews/imported',
  requirePermission('reviews.view'),
  controller.listImported,
);

router.patch(
  '/reviews/:reviewId/moderate',
  requirePermission('reviews.moderate'),
  controller.moderate,
);

router.patch(
  '/reports/:reportId',
  requirePermission('reviews.moderate'),
  controller.resolveReport,
);

module.exports = router;
