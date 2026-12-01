#!/usr/bin/env node
/**
 * Rebuild the Ghana restaurant import payload with the full photo galleries.
 *
 * Reads the November catalogue (`data/ghana-restaurants-2026-11-24.json`) and
 * the upload manifest produced by `scripts/upload-restaurant-photos.js`, then
 * rewrites each venue's `photos` / `coverPhoto` with every gallery photo the
 * December crawl captured. The result is a new dated payload that the regular
 * importer applies idempotently by slug.
 *
 * Matching venues to photos is two-tiered:
 *   1. Tripadvisor listing id — the venue's `external[].productId` against the
 *      photo index's listing id (exact).
 *   2. name + city — for duplicate listings of the same restaurant (the
 *      November import collapsed 940 rows to 909 venues, so one venue can own
 *      photos crawled under a sibling listing id).
 *
 * A venue whose photos all fail to match keeps the photos it already has, so
 * this can never leave a listing photo-less.
 *
 * Usage:
 *   node scripts/build-restaurant-photo-payload.js \
 *     [--base data/ghana-restaurants-2026-11-24.json] \
 *     [--manifest data/restaurant-photo-uploads.jsonl] \
 *     [--out data/ghana-restaurants-2026-12-01.json]
 */

const path = require('path');
const fs = require('fs');

const DEFAULT_BASE = path.join('data', 'ghana-restaurants-2026-11-24.json');
const DEFAULT_MANIFEST = path.join('data', 'restaurant-photo-uploads.jsonl');
const DEFAULT_OUT = path.join('data', 'ghana-restaurants-2026-12-01.json');

function parseArgs(argv) {
  const args = { base: DEFAULT_BASE, manifest: DEFAULT_MANIFEST, out: DEFAULT_OUT, order: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--base') args.base = argv[++i];
    else if (a === '--manifest') args.manifest = argv[++i];
    else if (a === '--order') args.order = argv[++i];
    else if (a === '--out') args.out = argv[++i];
    else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

/** Forgiving identity for name+city matching across crawls. */
function norm(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // accents
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '');
}

function nameCityKey(name, city) {
  return `${norm(name)}|${norm(city)}`;
}

function listingIdsOf(venue) {
  const ids = [];
  for (const row of Array.isArray(venue.external) ? venue.external : []) {
    if (row && String(row.source).toUpperCase() === 'TRIPADVISOR' && row.productId) {
      ids.push(String(row.productId));
    }
  }
  return ids;
}

function loadManifest(manifestFile) {
  const records = [];
  for (const line of fs.readFileSync(manifestFile, 'utf-8').split('\n')) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      continue; // torn trailing line from an interrupted run
    }
  }
  return indexManifestRecords(records);
}

/**
 * Index uploaded-photo records by listing id and by name+city. Insertion
 * order (the manifest appends in crawl order) is preserved in each bucket.
 */
function indexManifestRecords(records) {
  const byListing = new Map();
  const byNameCity = new Map();
  const seen = new Set();

  for (const rec of records) {
    if (!rec || !rec.url || seen.has(rec.key)) continue;
    seen.add(rec.key);

    const byId = byListing.get(rec.listingId) || [];
    byId.push(rec);
    byListing.set(rec.listingId, byId);

    const key = nameCityKey(rec.restaurant, rec.city);
    const byKey = byNameCity.get(key) || [];
    byKey.push(rec);
    byNameCity.set(key, byKey);
  }

  return { byListing, byNameCity };
}

function buildVenuePhotos(venue, { byListing, byNameCity }) {
  const picked = new Map(); // key -> rec, preserves insertion order

  const ownIds = listingIdsOf(venue);
  for (const id of ownIds) {
    for (const rec of byListing.get(id) || []) picked.set(rec.key, rec);
  }

  // Duplicate listings of the same restaurant share name + city but carry a
  // different listing id; attach whatever the venue's own ids did not cover.
  for (const rec of byNameCity.get(nameCityKey(venue.name, venue.city)) || []) {
    if (!picked.has(rec.key)) picked.set(rec.key, rec);
  }

  return [...picked.values()];
}

/**
 * Order picked photos by their looks-score (utils/rank_restaurant_photos.py),
 * best first — so the best photo becomes the cover. Photos the ranker never
 * scored keep crawl order behind the scored ones.
 */
function orderByScore(recs, scores) {
  if (!scores) return recs;
  const rank = (rec) => (Number.isFinite(scores[rec.key]?.score) ? scores[rec.key].score : -1);
  return [...recs].sort((a, b) => rank(b) - rank(a));
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const base = JSON.parse(fs.readFileSync(args.base, 'utf-8'));
  const rows = Array.isArray(base) ? base : base.venues || base.rows;
  if (!Array.isArray(rows)) throw new Error('Unexpected base payload shape');

  const { byListing, byNameCity } = loadManifest(args.manifest);
  // Optional looks-ranking (utils/rank_restaurant_photos.py): best photo first.
  const scores = args.order
    ? JSON.parse(fs.readFileSync(args.order, 'utf-8')).scores
    : null;

  const stats = { replaced: 0, keptExisting: 0, addedPhotos: 0, totalPhotos: 0 };
  const unmatched = [];

  for (const venue of rows) {
    const photos = orderByScore(buildVenuePhotos(venue, { byListing, byNameCity }), scores);
    if (photos.length > 0) {
      venue.photos = photos.map((rec) => rec.url);
      venue.coverPhoto = venue.photos[0];
      stats.replaced += 1;
      stats.addedPhotos += photos.length;
      stats.totalPhotos += photos.length;
    } else {
      // Never clobber: a venue with no matched crawl keeps what it has.
      stats.keptExisting += 1;
      stats.totalPhotos += (venue.photos || []).length;
      unmatched.push({ slug: venue.slug, name: venue.name, city: venue.city });
    }
  }

  fs.writeFileSync(args.out, `${JSON.stringify(base, null, 2)}\n`);

  console.log(`[photo-payload] wrote ${args.out}`);
  console.log(`[photo-payload] venues with new galleries: ${stats.replaced}`);
  console.log(`[photo-payload] venues keeping existing photos: ${stats.keptExisting}`);
  console.log(`[photo-payload] photos in payload: ${stats.totalPhotos}`);
  if (unmatched.length > 0) {
    console.log(`[photo-payload] venues with no matched crawl photos (${unmatched.length}):`);
    for (const row of unmatched.slice(0, 25)) console.log(`  ${row.slug} — ${row.name} (${row.city})`);
    if (unmatched.length > 25) console.log(`  … and ${unmatched.length - 25} more`);
  }
}

if (require.main === module) main();

module.exports = {
  norm,
  nameCityKey,
  listingIdsOf,
  indexManifestRecords,
  buildVenuePhotos,
  orderByScore,
};
