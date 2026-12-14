#!/usr/bin/env node
/**
 * Import the TravioGhana-238 review collection (reviews + highlights PDFs).
 *
 *   node --env-file=.env scripts/import-place-reviews.js [--file data/place-reviews-238-2026-12-14.json] [--dry-run] [--prune-stale]
 *
 * Production rules this script must hold:
 *
 *   - Published entries are paraphrased external reviews (Tripadvisor /
 *     Google Maps). They become `source = IMPORTED` rows with an explicit
 *     `externalSource`, are public as an attributed "From around the web"
 *     list, and NEVER enter the attraction's Travio rating aggregate.
 *   - Fictional entries are AI-written layout samples. They are stored and
 *     shown with `isSample = true` so the storefront can label them clearly;
 *     their scores count in the place rating aggregate like any other review.
 *   - The highlight is the one selected account per place (it is also one of
 *     that place's 20 full reviews) and is flagged `isHighlight = true`.
 *   - The 7 proposed additions in the dataset have no Attraction yet: they are
 *     staged (reported) and attach automatically once a place with that name
 *     exists in the catalogue.
 *   - Re-running is idempotent by `externalKey`; an admin's later moderation
 *     status is never overwritten on update.
 */

const fs = require('fs');
const path = require('path');
const prisma = require('../src/core/services/prismaClient');
const logger = require('../src/core/services/logger');

const DEFAULT_FILE = path.join(__dirname, '..', 'data', 'place-reviews-238-2026-12-14.json');
const COLLECTION = 'pdf238';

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

function normalizeName(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function dateOnly(iso) {
  return iso ? new Date(`${iso}T00:00:00.000Z`) : null;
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

function buildReviewData(attraction, review, authorId, dataset) {
  const sample = review.kind !== 'PUBLISHED';
  const order = String(review.order).padStart(2, '0');
  const publishedOn = dateOnly(review.publishedOn);
  const visitedAt = dateOnly(review.visitedMonth ? `${review.visitedMonth}-01` : null);
  const createdAt = publishedOn || visitedAt || dateOnly(dataset.generatedAt) || new Date();
  const externalKey = `${COLLECTION}:${attraction.slug}:${order}`;
  return {
    externalKey,
    create: {
      attractionId: attraction.id,
      authorId,
      rating: review.rating,
      title: review.title || null,
      body: review.body || null,
      companions: review.tripType ? [review.tripType] : [],
      source: 'IMPORTED',
      externalSource: review.source || null,
      externalKey,
      externalPublishedOn: publishedOn,
      visitedAt,
      visitKey: `import-${COLLECTION}-${order}`,
      isSample: sample,
      isHighlight: Boolean(review.highlight),
      status: 'APPROVED',
      createdAt,
    },
    update: {
      rating: review.rating,
      title: review.title || null,
      body: review.body || null,
      companions: review.tripType ? [review.tripType] : [],
      externalSource: review.source || null,
      externalPublishedOn: publishedOn,
      visitedAt,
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
  console.log(`[place-reviews] dataset: ${file}`);
  console.log(`[place-reviews] totals: ${JSON.stringify(dataset.totals)}`);

  const attractions = await prisma.attraction.findMany({
    select: { id: true, slug: true, name: true },
  });
  const bySlug = new Map(attractions.map((a) => [a.slug, a]));
  const byName = new Map(attractions.map((a) => [normalizeName(a.name), a]));

  const users = {};
  if (!dryRun) {
    for (const [key, def] of Object.entries(USERS)) {
      users[key] = (await ensureUser(def)).id;
    }
  }

  const counts = {
    places: 0,
    mappedPlaces: 0,
    stagedPlaces: [],
    missingMapped: [],
    published: 0,
    samples: 0,
    highlights: 0,
    created: 0,
    updated: 0,
    stagedReviews: 0,
    rebuilt: 0,
    attractionIds: new Set(),
  };
  const seenKeys = [];

  for (const place of dataset.places) {
    counts.places += 1;
    const attraction =
      (place.slug && bySlug.get(place.slug))
      || byName.get(normalizeName(place.name));

    if (!attraction) {
      if (place.proposedAddition) {
        counts.stagedPlaces.push(place.name);
        counts.stagedReviews += place.reviews.length;
      } else {
        counts.missingMapped.push(place.slug || place.name);
      }
      continue;
    }
    counts.mappedPlaces += 1;
    counts.attractionIds.add(attraction.id);

    for (const review of place.reviews) {
      const sample = review.kind !== 'PUBLISHED';
      const authorKey = sample
        ? 'SAMPLE'
        : (review.source === 'GOOGLE_MAPS' ? 'GOOGLE_MAPS' : 'TRIPADVISOR');
      const data = buildReviewData(attraction, review, users[authorKey], dataset);
      seenKeys.push(data.externalKey);

      if (sample) counts.samples += 1;
      else counts.published += 1;
      if (review.highlight) counts.highlights += 1;

      if (dryRun) continue;

      const existing = await prisma.placeReview.findUnique({
        where: { externalKey: data.externalKey },
        select: { id: true },
      });
      if (existing) {
          await prisma.placeReview.update({
          where: { externalKey: data.externalKey },
          data: data.update,
        });
        counts.updated += 1;
      } else {
          await prisma.placeReview.create({ data: data.create });
        counts.created += 1;
      }
    }
  }

  if (!dryRun && pruneStale) {
    const removed = await prisma.placeReview.deleteMany({
      where: {
        source: 'IMPORTED',
        externalKey: { startsWith: `${COLLECTION}:` },
        ...(seenKeys.length ? { NOT: { externalKey: { in: seenKeys } } } : {}),
      },
    });
    counts.pruned = removed.count;
  }

  if (!dryRun) {
    const { rebuildAttractionRating } = require('../src/core/services/placeReviewRatings');
    const cache = require('../src/core/services/cacheHelper');
    let rebuilt = 0;
    for (const id of counts.attractionIds) {
      await prisma.$transaction((tx) => rebuildAttractionRating(tx, id), { timeout: 15000 });
      rebuilt += 1;
    }
    await cache.invalidateKeys(['hp:place:*', 'hp:places:*']);
    counts.rebuilt = rebuilt;
  }

  console.log('[place-reviews] result:', JSON.stringify({
    places: counts.places,
    mappedPlaces: counts.mappedPlaces,
    stagedPlaces: counts.stagedPlaces,
    missingMapped: counts.missingMapped,
    published: counts.published,
    samples: counts.samples,
    highlights: counts.highlights,
    created: counts.created,
    updated: counts.updated,
    stagedReviews: counts.stagedReviews,
    rebuilt: counts.rebuilt,
    pruned: counts.pruned || 0,
    dryRun,
  }, null, 1));

  const expected = dataset.totals || {};
  const expectedSamples = (expected.fictional || 0) - (counts.stagedReviews || 0);
  const expectedHighlights = (expected.highlights || 0) - (counts.stagedPlaces.length || 0);
  if (
    counts.published !== expected.published
    || counts.samples !== expectedSamples
    || counts.highlights !== expectedHighlights
  ) {
    logger.error(
      `[place-reviews] stored counts disagree with mapped dataset totals: `
      + `published ${counts.published}/${expected.published}, `
      + `samples ${counts.samples}/${expectedSamples}, `
      + `highlights ${counts.highlights}/${expectedHighlights}`,
    );
    process.exitCode = 1;
  }
  if (counts.missingMapped.length > 0) {
    logger.error('[place-reviews] mapped places missing from Attraction table:', counts.missingMapped);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main()
    .catch((error) => {
      console.error('[place-reviews] import failed:', error);
      process.exitCode = 1;
    })
    .finally(async () => {
      await prisma.$disconnect();
      process.exit(process.exitCode || 0);
    });
}

module.exports = { normalizeName, buildReviewData, dateOnly };
