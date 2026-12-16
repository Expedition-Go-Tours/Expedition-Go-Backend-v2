const express = require('express');
const placeController = require('../src/core/domain/placeController');
const placeReviewController = require('../src/core/domain/placeReviewController');
const locationController = require('../src/core/domain/locationController');
const { protect } = require('../middleware/authMiddleware');
const { uploadReviewPhotos } = require('../middleware/uploadMiddleware');
const { createUserLimiter } = require('../middleware/dynamicRateLimiter');

// One limiter shared by both API prefixes: 30 review actions per user per hour.
const reviewWriteLimiter = createUserLimiter({
  name: 'place-reviews',
  defaultMax: 30,
  defaultWindowMs: 60 * 60 * 1000,
  message: { status: 'fail', message: 'Too many reviews submitted, please slow down.' },
});

const router = express.Router();

/**
 * @swagger
 * /places/suggest:
 *   get:
 *     summary: Grouped search suggestions (places to see + things to do)
 *     tags: [Places]
 *     parameters:
 *       - name: q
 *         in: query
 *         required: true
 *         schema:
 *           type: string
 *       - name: limit
 *         in: query
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Suggestions retrieved successfully
 */
router.get('/suggest', placeController.suggest);

/**
 * @swagger
 * /places/resolve:
 *   get:
 *     summary: Resolve a query to a canonical place (or null)
 *     tags: [Places]
 *     parameters:
 *       - name: q
 *         in: query
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Place resolved successfully
 */
router.get('/resolve', placeController.resolve);

/**
 * @swagger
 * /places/cities:
 *   get:
 *     summary: Curated major-city picklist (Ghana's region capitals)
 *     tags: [Places]
 *     responses:
 *       200:
 *         description: Cities retrieved successfully
 */
router.get('/cities', placeController.cities);

/**
 * @swagger
 * /places/search:
 *   get:
 *     summary: Searchable places autocomplete (cities, towns, attractions)
 *     tags: [Places]
 *     parameters:
 *       - name: q
 *         in: query
 *         schema:
 *           type: string
 *       - name: limit
 *         in: query
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Places retrieved successfully
 */
router.get('/search', placeController.search);

// Scored home rails — must stay ahead of /:slug so \"home\" is not a place.
router.get('/home', placeController.home);

// The caller's approximate position from their IP (city-level, ~25 km). No
// prompt and no consent question: this is the network's own idea of where the
// request came from, it is never stored, and the storefront labels every
// distance it feeds as approximate. Must stay ahead of /:slug.
router.get('/my-location', locationController.myLocation);

// Sitemap data — must stay ahead of /:slug so "sitemap" is not a place.
router.get('/sitemap', placeController.sitemap);

/**
 * @swagger
 * /places/{slug}:
 *   get:
 *     summary: One curated place + nearby places (Places detail page)
 *     tags: [Places]
 *     parameters:
 *       - name: slug
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Place retrieved successfully
 *       404:
 *         description: Place not found
 */
// ── Reviews ─────────────────────────────────────────────────────────────
// Declared before /:slug so "reviews" is never read as a place slug.
router.get('/:slug/reviews', placeReviewController.list);
router.post(
  '/:slug/review-photos',
  protect,
  reviewWriteLimiter,
  uploadReviewPhotos,
  placeReviewController.uploadPhotos,
);
router.post('/:slug/reviews', protect, reviewWriteLimiter, placeReviewController.create);
router.get('/:slug/reviews/:reviewId', protect, placeReviewController.myReview);
router.patch('/:slug/reviews/:reviewId', protect, reviewWriteLimiter, placeReviewController.replace);
router.delete('/:slug/reviews/:reviewId', protect, reviewWriteLimiter, placeReviewController.remove);
router.post('/:slug/reviews/:reviewId/report', protect, reviewWriteLimiter, placeReviewController.report);

router.get('/:slug/tours', placeController.tours);
router.get('/:slug', placeController.detail);

module.exports = router;
