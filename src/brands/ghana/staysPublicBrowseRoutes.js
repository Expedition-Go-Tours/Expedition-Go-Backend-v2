/**
 * Public Stays browse routes.
 *
 * Mounted by `apps/stays-api` at `/travioghana/stays` for both API prefixes.
 * Read-only; supplier routes live on the separate protected router.
 */

const express = require('express');
const controller = require('./staysPublicBrowseController');

const router = express.Router();

router.get('/', controller.listStays);

// Keep the dynamic property route last.
router.get('/:slug', controller.getStay);

module.exports = router;
