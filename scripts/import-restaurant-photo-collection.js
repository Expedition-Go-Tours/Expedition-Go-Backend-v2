#!/usr/bin/env node
/**
 * Import the combined TravioGhana restaurant photo-gap collection
 * (TravioGhana-Six-Plus.zip + TravioGhana-Additional-Photos.zip).
 *
 * The two ZIPs overlap: 86 paths are byte-identical duplicates and only four
 * files in Additional are genuinely new. The prepared manifest
 * (data/restaurant-photo-collection-667-2026-12-16.csv) contains the 667
 * unique JPEGs across 56 restaurants, with source pages, image URLs, original
 * dimensions and review notes preserved per file.
 *
 * Upload first with scripts/upload-restaurant-photos.js using the same
 * manifest and a separate upload manifest:
 *
 *   node --env-file=.env scripts/upload-restaurant-photos.js \
 *     --photos-dir /path/to/extracted \
 *     --index data/restaurant-photo-collection-667-2026-12-16.csv \
 *     --manifest data/restaurant-photo-collection-667-uploads.jsonl \
 *     --concurrency 8
 *
 * Then preview and apply this script:
 *
 *   node --env-file=.env scripts/import-restaurant-photo-collection.js
 *   node --env-file=.env scripts/import-restaurant-photo-collection.js --apply
 *
 * Behaviour:
 * - Existing live photos are always kept first; new photos are appended.
 * - New photos are ordered best-first using the Pillow quality ranks from
 *   utils/rank_restaurant_photos.py (sharpness, exposure, contrast, aspect,
 *   saturation, textiness). For venues with no existing cover, the top-ranked
 *   photo becomes the cover; existing covers are never replaced.
 * - Idempotent: URLs already present on the venue are skipped, so a re-run
 *   after a partial failure resumes safely.
 * - Writes a backup of every affected venue row before the first update.
 * - Invalidates the restaurant list, feed, home and per-venue caches.
 */

const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const prisma = require('../src/core/services/prismaClient');
const cache = require('../src/core/services/cacheHelper');

const DEFAULT_MANIFEST = 'data/restaurant-photo-collection-667-2026-12-16.csv';
const DEFAULT_UPLOADS = 'data/restaurant-photo-collection-667-uploads.jsonl';
const DEFAULT_RANKS = 'data/restaurant-photo-collection-667-ranks.json';
const DEFAULT_REPORT = 'data/restaurant-photo-collection-667-import-report.json';
const FOLDER = 'restaurants/ghana';

function arg(name, fallback = null) {
  const prefix = `--${name}=`;
  const found = process.argv.find((value) => value.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

function parseCsv(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1; } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.length > 1 || row[0] !== '') rows.push(row);
  if (rows.length === 0) return [];
  const header = rows[0].map((h) => h.trim());
  return rows.slice(1).map((cells) => {
    const record = {};
    header.forEach((key, index) => { record[key] = (cells[index] || '').trim(); });
    return record;
  });
}

function photoHashFromFilename(jpegPath) {
  const base = path.basename(jpegPath, '.jpg');
  const idx = base.lastIndexOf(' - ');
  return idx === -1 ? base : base.slice(idx + 3);
}

function keyFor(row) {
  return `${row.ID}-${photoHashFromFilename(row.JPEG)}`;
}

function loadUploads(file) {
  const byKey = new Map();
  if (!fs.existsSync(file)) return byKey;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const text = line.trim();
    if (!text) continue;
    try {
      const entry = JSON.parse(text);
      if (entry.key) byKey.set(entry.key, entry);
    } catch { /* ignore torn final line */ }
  }
  return byKey;
}

function loadRanks(file) {
  if (!fs.existsSync(file)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed.scores || {};
  } catch {
    return {};
  }
}

function numericOrder(jpegPath) {
  const file = path.basename(jpegPath);
  const match = file.match(/(\d+)/);
  return (match ? Number(match[1]) : 99999) + file.toLowerCase();
}

async function main() {
  const apply = hasFlag('apply');
  const manifestPath = path.resolve(arg('manifest', DEFAULT_MANIFEST));
  const uploadsPath = path.resolve(arg('uploads', DEFAULT_UPLOADS));
  const ranksPath = path.resolve(arg('ranks', DEFAULT_RANKS));
  const reportPath = path.resolve(arg('report', DEFAULT_REPORT));
  const collection = arg('collection', '667');
  const brand = arg('brand', 'ghana');

  if (!fs.existsSync(manifestPath)) throw new Error(`Manifest not found: ${manifestPath}`);
  if (!fs.existsSync(uploadsPath)) throw new Error(`Upload manifest not found: ${uploadsPath}`);

  const rows = parseCsv(fs.readFileSync(manifestPath, 'utf8')).filter((row) => row.ID && row.JPEG);
  const uploads = loadUploads(uploadsPath);
  const scores = loadRanks(ranksPath);

  const bySlug = new Map();
  for (const row of rows) {
    if (!bySlug.has(row.ID)) bySlug.set(row.ID, []);
    bySlug.get(row.ID).push(row);
  }
  const slugs = [...bySlug.keys()].sort();

  const missingUploads = [];
  for (const row of rows) {
    const key = keyFor(row);
    const upload = uploads.get(key);
    if (!upload || !upload.url) missingUploads.push(`${key} (${row.JPEG})`);
  }
  if (missingUploads.length > 0) {
    throw new Error(
      `${missingUploads.length} manifest row(s) have no uploaded URL. Upload first with upload-restaurant-photos.js. ` +
      `Examples: ${missingUploads.slice(0, 5).join(', ')}`,
    );
  }

  const venues = await prisma.restaurantVenue.findMany({
    where: { slug: { in: slugs } },
    select: {
      id: true,
      slug: true,
      name: true,
      status: true,
      photos: true,
      coverPhoto: true,
      listings: {
        where: { brand, isActive: true },
        select: { id: true },
      },
    },
  });
  const byVenueSlug = new Map(venues.map((venue) => [venue.slug, venue]));
  const missingVenues = slugs.filter((slug) => !byVenueSlug.has(slug));
  if (missingVenues.length > 0) {
    throw new Error(`RestaurantVenue missing for slug(s): ${missingVenues.join(', ')}`);
  }
  const inactive = venues.filter((venue) => venue.status !== 'ACTIVE' || venue.listings.length === 0);
  if (inactive.length > 0) {
    throw new Error(`RestaurantVenue not active on ${brand}: ${inactive.map((v) => v.slug).join(', ')}`);
  }

  const plan = [];
  let zeroBefore = 0;
  let oneBefore = 0;
  let coversSet = 0;
  let coversKept = 0;
  let photosAdded = 0;

  for (const slug of slugs) {
    const venue = byVenueSlug.get(slug);
    const items = [...bySlug.get(slug)].sort((a, b) => {
      const ka = keyFor(a);
      const kb = keyFor(b);
      const sa = Number.isFinite(scores[ka]?.score) ? scores[ka].score : -1;
      const sb = Number.isFinite(scores[kb]?.score) ? scores[kb].score : -1;
      if (sb !== sa) return sb - sa;
      return numericOrder(a.JPEG).localeCompare(numericOrder(b.JPEG));
    });

    const existingPhotos = Array.isArray(venue.photos) ? venue.photos.filter(Boolean) : [];
    if (existingPhotos.length === 0) zeroBefore += 1;
    if (existingPhotos.length === 1) oneBefore += 1;

    const newUrls = [];
    for (const item of items) {
      const upload = uploads.get(keyFor(item));
      if (!newUrls.includes(upload.url) && !existingPhotos.includes(upload.url)) {
        newUrls.push(upload.url);
      }
    }

    const merged = [...existingPhotos, ...newUrls];
    const coverPhoto = venue.coverPhoto || existingPhotos[0] || merged[0] || null;
    if (coverPhoto) {
      if (venue.coverPhoto) coversKept += 1;
      else coversSet += 1;
    }

    photosAdded += newUrls.length;
    plan.push({
      venue,
      orderedItems: items,
      newUrls,
      merged,
      coverPhoto,
      changed: newUrls.length > 0 || coverPhoto !== venue.coverPhoto || merged.length !== existingPhotos.length,
    });
  }

  const summary = {
    mode: apply ? 'apply' : 'dry-run',
    manifest: manifestPath,
    uploads: uploadsPath,
    ranks: ranksPath,
    collection,
    brand,
    venues: slugs.length,
    photosInManifest: rows.length,
    photosAdded,
    venuesWithZeroBefore: zeroBefore,
    venuesWithOneBefore: oneBefore,
    coversSet,
    coversKept,
    venuesChanged: plan.filter((p) => p.changed).length,
  };

  console.log('[restaurant-photo-collection] plan:', JSON.stringify(summary, null, 2));
  console.log('[restaurant-photo-collection] preview covers:');
  for (const item of plan.slice(0, 10)) {
    const top = item.orderedItems[0];
    console.log(
      `  ${item.venue.slug}: existing=${item.venue.photos?.length || 0} adding=${item.newUrls.length} ` +
      `cover=${item.coverPhoto ? (item.venue.coverPhoto ? 'kept existing' : path.basename(new URL(item.coverPhoto).pathname)) : 'none'} ` +
      `top=${keyFor(top)} score=${scores[keyFor(top)]?.score ?? 'n/a'}`,
    );
  }

  if (!apply) {
    console.log('[restaurant-photo-collection] dry run — nothing written. Re-run with --apply.');
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(__dirname, '..', 'data', 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const backupFile = path.join(backupDir, `restaurant-photo-collection-${collection}-${stamp}.json`);
  fs.writeFileSync(backupFile, JSON.stringify({
    venues: plan.map(({ venue }) => ({
      id: venue.id,
      slug: venue.slug,
      name: venue.name,
      status: venue.status,
      photos: venue.photos || [],
      coverPhoto: venue.coverPhoto || null,
    })),
    plan: plan.map(({ venue, orderedItems, newUrls, coverPhoto }) => ({
      slug: venue.slug,
      items: orderedItems.map((item) => ({
        key: keyFor(item),
        jpeg: item.JPEG,
        url: uploads.get(keyFor(item)).url,
        score: scores[keyFor(item)]?.score ?? null,
        sourcePage: item['Source page'] || null,
        sourceImage: item['Image URL'] || null,
        review: item.Review || null,
      })),
      newUrls,
      coverPhoto,
    })),
  }, null, 2));
  console.log(`[restaurant-photo-collection] backup -> ${backupFile}`);

  let updated = 0;
  let skipped = 0;
  for (const item of plan) {
    if (!item.changed) {
      skipped += 1;
      continue;
    }
    await prisma.restaurantVenue.update({
      where: { id: item.venue.id },
      data: { photos: item.merged, coverPhoto: item.coverPhoto },
    });
    updated += 1;
  }

  const patterns = ['rv:list:*', 'rv:feed:*', 'rv:home:*'];
  for (const item of plan) {
    patterns.push(`rv:detail:*:${item.venue.id}`);
    patterns.push(`rv:reviews:${item.venue.id}:*`);
    patterns.push(`rv:detail:*:${item.venue.slug}`);
  }
  await cache.invalidateKeys([...new Set(patterns)]);

  const verification = await prisma.restaurantVenue.findMany({
    where: { slug: { in: slugs } },
    select: { slug: true, photos: true, coverPhoto: true },
  });
  const counts = verification.map((venue) => (venue.photos || []).length);
  const finalSummary = {
    ...summary,
    updated,
    skipped,
    backupFile,
    verification: {
      venues: verification.length,
      totalPhotos: counts.reduce((sum, n) => sum + n, 0),
      minPhotos: Math.min(...counts),
      maxPhotos: Math.max(...counts),
      venuesWithCover: verification.filter((venue) => Boolean(venue.coverPhoto)).length,
      venuesWithSixPlus: counts.filter((n) => n >= 6).length,
    },
  };

  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify(finalSummary, null, 2));
  console.log('[restaurant-photo-collection] apply done:', JSON.stringify(finalSummary, null, 2));
  console.log(`[restaurant-photo-collection] report -> ${reportPath}`);
}

main()
  .catch((error) => {
    console.error(`[restaurant-photo-collection] failed: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    process.exit(process.exitCode || 0);
  });
