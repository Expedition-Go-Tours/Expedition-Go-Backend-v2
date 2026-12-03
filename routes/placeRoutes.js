const express = require('express');
const placeController = require('../src/core/domain/placeController');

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
router.get('/:slug', placeController.detail);

module.exports = router;
