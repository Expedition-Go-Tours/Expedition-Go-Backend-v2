#!/usr/bin/env node
/**
 * Import the TravioGhana restaurant review collection (Reviews + Guest Comments
 * + Highlights PDFs).
 *
 *   node --env-file=.env scripts/import-restaurant-reviews.js [--file data/restaurant-reviews-909-2026-12-14.json] [--dry-run] [--prune-stale]
 *
 * Production rules:
 *
 *   - Saved guest excerpts are real quotes from Tripadvisor / Google Maps.
 *     They become `source = IMPORTED` rows with an explicit `externalSource`,
 *     are public as an attributed "From around the web" list, and NEVER enter
 *     the venue's Travio rating aggregate.
 *   - Fictional entries are generated layout samples. They are stored and
 *     shown with `isSample = true` so the storefront can label them clearly;
 *     their scores count in the venue rating aggregate like any other review.
 *   - The highlight is the one selected entry per restaurant (also one of that
 *     restaurant's 20 entries) and is flagged `isHighlight = true`.
 *   - One saved guest excerpt has no recorded score (`rating = null`); the
 *     column is nullable for that row only.
 *   - Re-running is idempotent by `externalKey`; an admin's later moderation
 *     status is never overwritten on update.
 */

const fs = require('fs');
const path = require('path');
const prisma = require('../src/core/services/prismaClient');
const logger = require('../src/core/services/logger');

const DEFAULT_FILE = path.join(__dirname, '..', 'data', 'restaurant-reviews-909-2026-12-14.json');
const COLLECTION = 'rpdf909';

const USERS = {
  TRIPADVISOR: { email: 'tripadvisor-reviews@import.travioghana.invalid', name: 'Tripadvisor reviewer' },
  GOOGLE_MAPS: { email: 'google-reviews@import.travioghana.invalid', name: 'Google Maps reviewer' },
  SAMPLE: { email: 'sample-reviews@import.travioghana.invalid', name: 'Sample review' },
};

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
}

function has(name) {
  return process.argv.includes(name);
}

async function ensureUser(def) {
  const existing = await prisma.user.findUnique({
    where: { email: def.email },
    select: { id: true },
  });
  if (existing) return existing;
  return prisma.user.create({
    data: {
      name: def.name,
      email: def.email,
      authProvider: 'import',
      passwordHash: null,
      active: false,
      emailVerified: false,
      wishlist: [],
      likes: [],
    },
    select: { id: true },
  });
}

function buildReviewData(venue, review, authorId, dataset) {
  const sample = review.kind !== 'GUEST';
  const order = String(review.order).padStart(2, '0');
  const createdAt = new Date(`${dataset.generatedAt}T00:00:00.000Z`);
  const externalKey = `${COLLECTION}:${venue.slug}:${order}`;
  return {
    externalKey,
    create: {
      venueId: venue.id,
      authorId,
      rating: review.rating == null ? null : review.rating,
      title: review.title || null,
      body: review.body || null,
      companions: [],
      source: 'IMPORTED',
      externalSource: review.source || null,
      externalKey,
      visitKey: `import-${COLLECTION}-${order}`,
      isSample: sample,
      isHighlight: Boolean(review.highlight),
      status: 'APPROVED',
      createdAt,
    },
    update: {
      rating: review.rating == null ? null : review.rating,
      title: review.title || null,
      body: review.body || null,
      externalSource: review.source || null,
      isSample: sample,
      isHighlight: Boolean(review.highlight),
    },
    sample,
    order,
  };
}

async function main() {
  const file = arg('--file') ? path.resolve(arg('--file')) : DEFAULT_FILE;
  const dryRun = has('--dry-run');
  const pruneStale = has('--prune-stale');

  const dataset = JSON.parse(fs.readFileSync(file, 'utf8'));
  console.log(`[restaurant-reviews] dataset: ${file}`);
  console.log(`[restaurant-reviews] totals: ${JSON.stringify(dataset.totals)}`);

  const venues = await prisma.restaurantVenue.findMany({
    select: { id: true, slug: true, name: true, city: true },
  });
  const bySlug = new Map(venues.map((v) => [v.slug, v]));

  const users = {};
  if (!dryRun) {
    for (const [key, def] of Object.entries(USERS)) {
      users[key] = (await ensureUser(def)).id;
    }
  }

  const counts = {
    restaurants: 0,
    mapped: 0,
    missing: [],
    guest: 0,
    samples: 0,
    highlights: 0,
    created: 0,
    updated: 0,
    ratingUnavailable: 0,
    rebuilt: 0,
    venueIds: new Set(),
  };
  const seenKeys = [];

  for (const restaurant of dataset.restaurants) {
    counts.restaurants += 1;
    const venue = bySlug.get(restaurant.slug);
    if (!venue) {
      counts.missing.push(restaurant.slug || restaurant.name);
      continue;
    }
    counts.mapped += 1;
    counts.venueIds.add(venue.id);

    for (const review of restaurant.reviews) {
      const sample = review.kind !== 'GUEST';
      const authorKey = sample
        ? 'SAMPLE'
        : (review.source === 'GOOGLE_MAPS' ? 'GOOGLE_MAPS' : 'TRIPADVISOR');
      const data = buildReviewData(venue, review, users[authorKey], dataset);
      seenKeys.push(data.externalKey);

      if (sample) counts.samples += 1;
      else counts.guest += 1;
      if (review.highlight) counts.highlights += 1;
      if (review.rating == null) counts.ratingUnavailable += 1;

      if (dryRun) continue;

      const existing = await prisma.restaurantVenueReview.findUnique({
        where: { externalKey: data.externalKey },
        select: { id: true },
      });
      if (existing) {
        await prisma.restaurantVenueReview.update({
          where: { externalKey: data.externalKey },
          data: data.update,
        });
        counts.updated += 1;
      } else {
        await prisma.restaurantVenueReview.create({ data: data.create });
        counts.created += 1;
      }
    }
  }

  if (!dryRun && pruneStale) {
    const removed = await prisma.restaurantVenueReview.deleteMany({
      where: {
        source: 'IMPORTED',
        externalKey: { startsWith: `${COLLECTION}:` },
        ...(seenKeys.length ? { NOT: { externalKey: { in: seenKeys } } } : {}),
      },
    });
    counts.pruned = removed.count;
  }

  if (!dryRun) {
    const { rebuildVenueRating } = require('../src/core/services/restaurantVenueRatings');
    const cache = require('../src/core/services/cacheHelper');
    let rebuilt = 0;
    for (const id of counts.venueIds) {
      await prisma.$transaction((tx) => rebuildVenueRating(tx, id), { timeout: 15000 });
      rebuilt += 1;
    }
    await cache.invalidateKeys(['rv:*']);
    counts.rebuilt = rebuilt;
  }

  console.log('[restaurant-reviews] result:', JSON.stringify({
    restaurants: counts.restaurants,
    mapped: counts.mapped,
    missing: counts.missing.slice(0, 20),
    missingCount: counts.missing.length,
    guest: counts.guest,
    samples: counts.samples,
    highlights: counts.highlights,
    ratingUnavailable: counts.ratingUnavailable,
    rebuilt: counts.rebuilt,
    created: counts.created,
    updated: counts.updated,
    pruned: counts.pruned || 0,
    dryRun,
  }, null, 1));

  const expected = dataset.totals || {};
  if (
    counts.guest !== expected.guest
    || counts.samples !== expected.fictional
    || counts.highlights !== expected.highlights
  ) {
    logger.error('[restaurant-reviews] stored counts disagree with dataset totals');
    process.exitCode = 1;
  }
  if (counts.missing.length > 0) {
    logger.error('[restaurant-reviews] restaurants missing from RestaurantVenue table:', counts.missing.slice(0, 20));
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main()
    .catch((error) => {
      console.error('[restaurant-reviews] import failed:', error);
      process.exitCode = 1;
    })
    .finally(async () => {
      await prisma.$disconnect();
      process.exit(process.exitCode || 0);
    });
}

module.exports = { buildReviewData };
