#!/usr/bin/env node
/**
 * Backfill canonical TourPlace links from each tour's structured itinerary
 * locations and refresh place tour counts.
 *
 * Usage:
 *   node scripts/backfill-tour-places.js [--dry-run] [--if-empty]
 */
const { runBackfillCli } = require('../src/core/services/tourPlacesBackfill');

runBackfillCli()
  .catch((err) => {
    console.error('[backfill-tour-places] failed:', err);
    process.exitCode = 1;
  });
