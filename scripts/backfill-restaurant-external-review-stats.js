#!/usr/bin/env node
/**
 * Backfill restaurant external review aggregates.
 *
 *   node scripts/backfill-restaurant-external-review-stats.js [path/to/restaurantExternalReviews.json] [--dry-run]
 *
 * Reads a normalized dataset (Google / TripAdvisor official totals), matches
 * each row to a venue by explicit identity (venueSlug/venueId/googlePlaceId),
 * upserts restaurant_venue_external_stats, then recomputes venue stats and
 * city ranks. Safe to re-run (upsert + stale cleanup per touched source).
 *
 * The dataset file defaults to RESTAURANT_EXTERNAL_REVIEWS_FILE or
 * ./data/restaurantExternalReviews.json.
 */

const fs = require('fs');
const path = require('path');
const prisma = require('../src/core/services/prismaClient');
const logger = require('../src/core/services/logger');
const { syncRestaurantExternalReviewStats } = require('../src/core/services/restaurantExternalReviewStats');

const DEFAULT_PATHS = [
  process.env.RESTAURANT_EXTERNAL_REVIEWS_FILE,
  path.join(__dirname, '..', 'data', 'restaurantExternalReviews.json'),
].filter(Boolean);

function resolveFile(argPath) {
  const candidates = [argPath, ...DEFAULT_PATHS].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    `restaurantExternalReviews.json not found. Looked in:\n  ${candidates.join('\n  ') || '(none)'}\n` +
      'Pass a path as the first argument or set RESTAURANT_EXTERNAL_REVIEWS_FILE.'
  );
}

async function main() {
  const args = process.argv.slice(2).filter(Boolean);
  const dryRun = args.includes('--dry-run');
  // Default safe for partial datasets: only prune within venues touched by this run.
  // Pass --prune-stale when the dataset is the complete source-of-truth for the touched sources.
  const pruneStale = args.includes('--prune-stale');
  const fileArg = args.find((a) => a !== '--dry-run' && a !== '--prune-stale');
  const file = resolveFile(fileArg);
  logger.info(`[Backfill] Reading ${file}${dryRun ? ' (dry-run)' : ''}`);

  const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
  const products = Array.isArray(raw.products) ? raw.products : Array.isArray(raw) ? raw : [];
  if (products.length === 0) {
    logger.warn('[Backfill] Dataset has no products — nothing to do.');
    return;
  }

  // Guardrail: every row must carry an explicit venue identity. This is what
  // prevents the tour-style "plausible but wrong" fuzzy match.
  const missingIdentity = products.filter(
    (p) => !p || (!p.venueSlug && !p.slug && !p.venueId && !p.googlePlaceId)
  );
  if (missingIdentity.length > 0) {
    throw new Error(
      `[Backfill] ${missingIdentity.length} product(s) missing venue identity ` +
        '(need venueSlug, venueId, or googlePlaceId). Fix the dataset before syncing.'
    );
  }

  const summary = await syncRestaurantExternalReviewStats({ products, dryRun, pruneStale });
  const line =
    `[Backfill] matched=${summary.matched} venues=${summary.venues} recomputed=${summary.recomputed || 0} ` +
    `sources=${(summary.sources || []).join(',') || 'none'} ` +
    `staleDeleted=${summary.staleDeleted || 0} ` +
    `unmatched=${summary.unmatched ? summary.unmatched.length : 0}`;
  logger.info(line);
  console.log(line);
  if (summary.unmatched && summary.unmatched.length > 0) {
    logger.warn('[Backfill] Unmatched rows:');
    for (const item of summary.unmatched.slice(0, 25)) {
      const msg = `  - [${item.source || '?'}] ${item.venueSlug || item.googlePlaceId || '(no identity)'} (${item.reason})`;
      logger.warn(msg);
      console.log(msg);
    }
  }
}

main()
  .catch((err) => {
    logger.error(`[Backfill] Failed: ${err.message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => {});
    process.exit(process.exitCode || 0);
  });
