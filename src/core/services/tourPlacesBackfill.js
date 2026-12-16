#!/usr/bin/env node
/**
 * CLI entry for the canonical TourPlace backfill. Lives under src/ so the
 * production platform-api image (which excludes scripts/ from the Docker
 * build context) can run it during the release migration job.
 */
require('dotenv').config();
const prisma = require('./prismaClient');
const { syncAllTourPlaces } = require('./tourPlaces');

async function runBackfillCli(argv = process.argv.slice(2)) {
  const dryRun = argv.includes('--dry-run');
  const ifEmpty = argv.includes('--if-empty');

  if (ifEmpty && !dryRun) {
    let existing = 0;
    try {
      existing = await prisma.tourPlace.count({});
    } catch {
      existing = 0;
    }
    if (existing > 0) {
      const skipped = { skipped: true, reason: 'TourPlace already populated', rows: existing };
      console.log(JSON.stringify(skipped));
      return skipped;
    }
  }

  const stats = await syncAllTourPlaces(prisma, { dryRun });
  const unresolvedTours = stats.unresolved.length;
  const summary = {
    dryRun,
    tours: stats.tours,
    linkedTours: stats.linkedTours,
    linkedPlaces: stats.linkedPlaces,
    unresolvedTours,
    unresolvedSample: stats.unresolved.slice(0, 15),
    errors: stats.errors,
  };
  console.log(JSON.stringify(summary, null, 2));
  return summary;
}

if (require.main === module) {
  runBackfillCli()
    .then(() => prisma.$disconnect().catch(() => {}))
    .then(() => process.exit(0))
    .catch(async (err) => {
      console.error('[backfill-tour-places] failed:', err);
      await prisma.$disconnect().catch(() => {});
      process.exit(1);
    });
}

module.exports = { runBackfillCli };
