#!/usr/bin/env node
/**
 * Fetch Google review aggregates for restaurant venues and emit/sync them.
 *
 * Usage:
 *   node scripts/sync-restaurant-google-reviews.js --out data/restaurantExternalReviews.json
 *   node scripts/sync-restaurant-google-reviews.js --sync
 *   node scripts/sync-restaurant-google-reviews.js --dry-run
 *
 * Source of truth for identity is RestaurantVenue.googlePlaceId. This uses the
 * Google Places Details API (official, stable) — no scraping.
 *
 * Env:
 *   GOOGLE_PLACES_API_KEY (or GOOGLE_MAPS_API_KEY)
 */

const fs = require('fs');
const path = require('path');
const prisma = require('../src/core/services/prismaClient');
const logger = require('../src/core/services/logger');
const { syncRestaurantExternalReviewStats } = require('../src/core/services/restaurantExternalReviewStats');

const API_KEY = process.env.GOOGLE_PLACES_API_KEY || process.env.GOOGLE_MAPS_API_KEY || '';

function arg(name) {
  const i = process.argv.indexOf(name);
  if (i === -1) return null;
  return process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : true;
}
function has(name) {
  return process.argv.includes(name);
}

async function fetchPlace(placeId) {
  const url = new URL('https://maps.googleapis.com/maps/api/place/details/json');
  url.searchParams.set('place_id', placeId);
  url.searchParams.set('fields', 'place_id,name,rating,user_ratings_total,url');
  url.searchParams.set('key', API_KEY);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Google Places HTTP ${res.status} for ${placeId}`);
  const body = await res.json();
  if (body.status !== 'OK') {
    throw new Error(`Google Places ${body.status} for ${placeId}: ${body.error_message || 'no message'}`);
  }
  return body.result || {};
}

async function main() {
  if (!API_KEY) throw new Error('GOOGLE_PLACES_API_KEY (or GOOGLE_MAPS_API_KEY) is required');

  const dryRun = has('--dry-run');
  const doSync = has('--sync');
  const pruneStale = has('--prune-stale'); // default false (safe for partial/Google-only runs)
  const outPath = arg('--out');
  const limit = arg('--limit') ? Number(arg('--limit')) : null;

  const venues = await prisma.restaurantVenue.findMany({
    where: { status: 'ACTIVE', googlePlaceId: { not: null } },
    select: { id: true, slug: true, name: true, googlePlaceId: true, city: true },
    orderBy: { name: 'asc' },
    ...(limit ? { take: limit } : {}),
  });

  logger.info(`[RestaurantGoogle] Found ${venues.length} active venues with googlePlaceId`);
  const products = [];
  const failures = [];

  for (const venue of venues) {
    try {
      const result = await fetchPlace(venue.googlePlaceId);
      const reviewCount = Number(result.user_ratings_total || 0);
      const rating = Number(result.rating || 0);
      if (reviewCount <= 0 || rating <= 0) {
        failures.push({ venueSlug: venue.slug, googlePlaceId: venue.googlePlaceId, reason: 'no-official-totals' });
        continue;
      }
      products.push({
        source: 'GOOGLE',
        venueSlug: venue.slug,
        venueId: venue.id,
        googlePlaceId: venue.googlePlaceId,
        productId: result.place_id || venue.googlePlaceId,
        productUrl: result.url || null,
        rating,
        reviewCount,
        fetchedAt: new Date().toISOString(),
      });
      logger.info(`[RestaurantGoogle] ${venue.slug}: ${rating} (${reviewCount})`);
    } catch (err) {
      failures.push({ venueSlug: venue.slug, googlePlaceId: venue.googlePlaceId, reason: err.message });
      logger.warn(`[RestaurantGoogle] ${venue.slug}: ${err.message}`);
    }
  }

  const payload = { generatedAt: new Date().toISOString(), source: 'GOOGLE', products, failures };

  if (outPath) {
    const resolved = path.resolve(process.cwd(), outPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, JSON.stringify(payload, null, 2));
    logger.info(`[RestaurantGoogle] Wrote ${products.length} rows to ${resolved}`);
  }

  if (doSync) {
    const summary = await syncRestaurantExternalReviewStats({ products, dryRun, pruneStale });
    logger.info(
      `[RestaurantGoogle] sync${dryRun ? ' (dry-run)' : ''} matched=${summary.matched} venues=${summary.venues} recomputed=${summary.recomputed || 0} staleDeleted=${summary.staleDeleted || 0} pruneStale=${pruneStale}`
    );
    if (summary.unmatched && summary.unmatched.length) {
      logger.warn(`[RestaurantGoogle] unmatched: ${JSON.stringify(summary.unmatched.slice(0, 10))}`);
    }
  }

  if (!outPath && !doSync) {
    console.log(JSON.stringify(payload, null, 2));
  }
}

main()
  .catch((err) => {
    logger.error(`[RestaurantGoogle] Failed: ${err.message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => {});
    process.exit(process.exitCode || 0);
  });
