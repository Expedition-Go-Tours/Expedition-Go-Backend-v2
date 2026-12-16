#!/usr/bin/env node
/**
 * Backfill canonical TourPlace links from each tour's structured itinerary
 * locations and refresh place tour counts.
 *
 * Usage:
 *   node scripts/backfill-tour-places.js [--dry-run]
 */
require('dotenv').config();
const prisma = require('../src/core/services/prismaClient');
const { syncAllTourPlaces } = require('../src/core/services/tourPlaces');

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const ifEmpty = process.argv.includes('--if-empty');

  if (ifEmpty && !dryRun) {
    const existing = await prisma.tourPlace.count().catch(() => 0);
    if (existing > 0) {
      console.log(JSON.stringify({ skipped: true, reason: 'TourPlace already populated', rows: existing }));
      return;
    }
  }

  const stats = await syncAllTourPlaces(prisma, { dryRun });

  const unresolvedTours = stats.unresolved.length;
  console.log(JSON.stringify({
    dryRun,
    tours: stats.tours,
    linkedTours: stats.linkedTours,
    linkedPlaces: stats.linkedPlaces,
    unresolvedTours,
    unresolvedSample: stats.unresolved.slice(0, 15),
    errors: stats.errors,
  }, null, 2));
}

main()
  .catch((err) => {
    console.error('[backfill-tour-places] failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => {});
    process.exit(process.exitCode || 0);
  });
