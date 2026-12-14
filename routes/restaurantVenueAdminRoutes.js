/**
 * Admin surface for restaurant reviews.
 *
 * Mounted at `/admin/restaurant-venues` ahead of the general admin router in
 * `apps/platform-api/app.js`. The generic router applies a global `protect`,
 * so mounting this later would put two auth stacks on the same requests and
 * hide these paths behind a catch-all.
 *
 * Permissions are borrowed from the tour review surface: an admin who can
 * moderate a tour review can moderate a restaurant review. Adding a separate
 * permission key would leave existing admin roles unable to clear the queue.
 */

const express = require('express');
const validate = require('../middleware/validate');
const { createUserLimiter } = require('../middleware/dynamicRateLimiter');
const { protect, restrictTo } = require('../middleware/authMiddleware');
const { requirePermission } = require('../middleware/permissionMiddleware');
const controller = require('../src/core/domain/restaurantVenueController');
const {
  moderateReviewSchema,
  pendingReviewsQuerySchema,
  resolveReportSchema,
  createInviteSchema,
  pendingClaimsQuerySchema,
  resolveClaimSchema,
  adminListVenuesQuerySchema,
  adminPublishVenueSchema,
  listVenueOffersSchema,
  createVenueOfferSchema,
  updateVenueOfferSchema,
  deleteVenueOfferSchema,
  moderateResponseSchema,
  pendingResponsesQuerySchema,
  moderatePhotoSchema,
  pendingPhotosQuerySchema,
} = require('../src/core/services/restaurantVenueSchemas');

const router = express.Router();

// Invites are credentials. Cap how many one admin can mint in an hour even
// though they are only issued to admins.
const inviteLimiter = createUserLimiter({
  name: 'restaurant-review-invites',
  defaultMax: 50,
  defaultWindowMs: 60 * 60 * 1000,
  message: {
    status: 'fail',
    message: 'Too many review invites issued, please slow down.',
  },
});

router.use(protect, restrictTo('admin'));

router.get(
  '/reviews/pending',
  requirePermission('reviews.view'),
  validate(pendingReviewsQuerySchema),
  controller.listPendingReviews,
);

// Imported collection: saved guest excerpts and the sample entries kept for
// staging reference. Admin-only; the public list endpoint never returns samples.
router.get(
  '/reviews/imported',
  requirePermission('reviews.view'),
  controller.listImportedReviews,
);

router.patch(
  '/reviews/:reviewId/moderate',
  requirePermission('reviews.moderate'),
  validate(moderateReviewSchema),
  controller.moderateReview,
);

router.patch(
  '/reports/:reportId',
  requirePermission('reviews.moderate'),
  validate(resolveReportSchema),
  controller.resolveReport,
);

/**
 * Owner replies and owner photos have their own queues. Both reuse the review
 * permissions for the same reason as above: an admin who can moderate a
 * restaurant review can moderate the venue's reply to it.
 */
router.get(
  '/responses/pending',
  requirePermission('reviews.view'),
  validate(pendingResponsesQuerySchema),
  controller.listPendingReviewResponses,
);

router.patch(
  '/responses/:responseId/moderate',
  requirePermission('reviews.moderate'),
  validate(moderateResponseSchema),
  controller.moderateReviewResponse,
);

router.get(
  '/photos/pending',
  requirePermission('reviews.view'),
  validate(pendingPhotosQuerySchema),
  controller.listPendingVenuePhotos,
);

router.patch(
  '/photos/:photoId/moderate',
  requirePermission('reviews.moderate'),
  validate(moderatePhotoSchema),
  controller.moderateVenuePhoto,
);

router.post(
  '/:slugOrId/review-invites',
  inviteLimiter,
  requirePermission('reviews.moderate'),
  validate(createInviteSchema),
  controller.createInvite,
);

/**
 * Offer CRUD reuses the review permissions: an admin who can curate a
 * restaurant's reviews can curate its offers. No new permission key, so
 * existing admin roles keep working.
 */
router.get(
  '/:venueId/offers',
  requirePermission('reviews.view'),
  validate(listVenueOffersSchema),
  controller.listVenueOffers,
);

router.post(
  '/:venueId/offers',
  requirePermission('reviews.moderate'),
  validate(createVenueOfferSchema),
  controller.createVenueOffer,
);

router.patch(
  '/:venueId/offers/:offerId',
  requirePermission('reviews.moderate'),
  validate(updateVenueOfferSchema),
  controller.updateVenueOffer,
);

router.delete(
  '/:venueId/offers/:offerId',
  requirePermission('reviews.moderate'),
  validate(deleteVenueOfferSchema),
  controller.deleteVenueOffer,
);

router.get(
  '/claims/pending',
  requirePermission('reviews.view'),
  validate(pendingClaimsQuerySchema),
  controller.listPendingClaims,
);

router.patch(
  '/claims/:claimId',
  requirePermission('reviews.moderate'),
  validate(resolveClaimSchema),
  controller.resolveClaim,
);

/**
 * Draft venue queue and publication. Publishing a DRAFT makes it publicly
 * visible and approves the owner's pending claim in one action.
 */
router.get(
  '/venues',
  requirePermission('reviews.view'),
  validate(adminListVenuesQuerySchema),
  controller.listAdminVenues,
);

router.patch(
  '/venues/:venueId/publish',
  requirePermission('reviews.moderate'),
  validate(adminPublishVenueSchema),
  controller.adminPublishVenue,
);

module.exports = router;
