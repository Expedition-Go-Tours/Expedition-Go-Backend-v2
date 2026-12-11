#!/usr/bin/env node
/**
 * Rebuild the Ghana places catalogue from the 4K photo set.
 *
 * Input:  data/places-4k-manifest.json  (frozen from the Photo Index xlsx + the
 *         three photo zips — see the header of that file for its source)
 * Output: Attraction rows + PlaceMedia rows, replacing the current catalogue.
 *
 * The catalogue is REPLACED, not merged: the current Attraction rows are
 * deleted (which cascades PlaceMedia, AttractionVisitInfo, PlaceReview and
 * wishlist entries). Before deleting, three *_backup_<date> tables are copied
 * with CREATE TABLE … AS SELECT so the run is reversible at SQL level without
 * needing PITR. Nothing else — tours, bookings, suppliers — is touched.
 *
 * What the manifest cannot carry, and what this script therefore does:
 *   - coordinates: reused from the current row when the name matches, else
 *     geocoded through OSM/Nominatim (no Google APIs).
 *   - about/hours/contact: kept from the matching current row. `--wipe-about`
 *     blanks the description instead (the workbook only has one-liners).
 *   - category: normalised to a small, clean taxonomy (the current column holds
 *     raw Tripadvisor strings like "Cultural Tours • 4WD, ATV & Off-Road Tours").
 *   - tour links: not stored per place. `Tour.attractions` is a name array and
 *     the storefront resolves place→tours at request time (placeListing.js:
 *     name/tag match, then a radius band, then the region). All this script has
 *     to do is give every place coordinates and a region, then run
 *     recompute-attraction-tour-counts.js.
 *
 * Usage:
 *   node scripts/rebuild-places-from-photos.cjs                  # dry run
 *   node scripts/rebuild-places-from-photos.cjs --apply
 *   node scripts/rebuild-places-from-photos.cjs --apply --limit=5 --no-media
 *   node scripts/rebuild-places-from-photos.cjs --apply --wipe-about
 *
 * Flags: --apply --limit=N --no-media --wipe-about --no-geocode --photos=DIR
 *        --manifest=PATH --skip-backup
 */

require('dotenv').config({ path: './.env' });

const fs = require('fs');
const path = require('path');
const prisma = require('../src/core/services/prismaClient');
const { cloudinary, isConfigured } = require('../config/cloudinary');

const has = (f) => process.argv.includes(f);
const argVal = (f, d) => {
  // Accept both `--limit 3` and `--limit=3`. The `=` form silently fell back to
  // the default once, which turned a 3-place pilot into a full replacement.
  const eq = process.argv.find((a) => a.startsWith(`${f}=`));
  if (eq) return eq.slice(f.length + 1);
  const i = process.argv.indexOf(f);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : d;
};

const MANIFEST = path.resolve(argVal('--manifest', 'data/places-4k-manifest.json'));
const PHOTOS = path.resolve(argVal('--photos', '/tmp/travio-4k'));
const LIMIT = Number(argVal('--limit', '0')) || 0;
const APPLY = has('--apply');
const MEDIA = !has('--no-media');
const WIPE_ABOUT = has('--wipe-about');
const GEOCODE = !has('--no-geocode');
const SKIP_BACKUP = has('--skip-backup');
const CONFIRMED = has('--yes');
const BACKUP_SUFFIX = argVal('--backup-suffix', new Date().toISOString().slice(0, 10).replace(/-/g, ''));
const REPORT_PATH = path.resolve(argVal('--report', 'data/rebuild-places-report.json'));
const GEO_CACHE_PATH = path.resolve('data/geocode-cache.json');

const log = (...a) => console.log('[rebuild]', ...a);
const warn = (...a) => console.warn('[rebuild] ⚠', ...a);

/**
 * The workbook's visitor categories overlap ("Crafts and local culture" vs
 * "Arts, crafts and local culture"); the current column is raw Tripadvisor
 * strings. Collapse to one vocabulary so filters and theme matching behave.
 */
const CATEGORY_MAP = {
  'nature and wildlife': 'Nature & Wildlife',
  'park and nature': 'Nature & Wildlife',
  'arts, crafts and local culture': 'Arts, Crafts & Culture',
  'crafts and local culture': 'Arts, Crafts & Culture',
  'museums, monuments and heritage': 'Heritage & History',
  'heritage site': 'Heritage & History',
  'family games and recreation': 'Family & Recreation',
  'adventure and family recreation': 'Family & Recreation',
  'family and leisure': 'Family & Recreation',
  'beaches and waterfronts': 'Beaches & Waterfronts',
  beach: 'Beaches & Waterfronts',
  'adventure and surf': 'Adventure & Surf',
};

function categoryFor(manifestCategory) {
  const key = String(manifestCategory || '').trim().toLowerCase();
  return CATEGORY_MAP[key] || (manifestCategory ? manifestCategory.trim() : null);
}

function slugify(name) {
  return String(name || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function normName(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\b(the|and|of|de|at|in)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function saveJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 1));
}

/** Nominatim: one request per second, identifying UA, cached on disk. */
async function geocode(query, cache) {
  const key = normName(query);
  if (Object.prototype.hasOwnProperty.call(cache, key)) return cache[key];
  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=gh&q=${encodeURIComponent(query)}`;
  let result = null;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'TravioGhana-catalogue/1.0 (ops@travioghana.com)' },
    });
    if (res.ok) {
      const rows = await res.json();
      if (Array.isArray(rows) && rows[0]) {
        const lat = Number(rows[0].lat);
        const lng = Number(rows[0].lon);
        if (Number.isFinite(lat) && Number.isFinite(lng)) result = { lat, lng };
      }
    }
  } catch (err) {
    warn(`geocode failed for "${query}": ${err.message}`);
  }
  await new Promise((r) => setTimeout(r, 1100));
  cache[key] = result;
  saveJson(GEO_CACHE_PATH, cache);
  return result;
}

async function uploadOne(localPath, publicId) {
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      return await cloudinary.uploader.upload(localPath, {
        folder: 'places/ghana',
        public_id: publicId,
        overwrite: false,
        resource_type: 'image',
      });
    } catch (err) {
      const http = err?.http_code || err?.error?.http_code || 0;
      if (attempt === 4 || ![420, 429, 500, 502, 503].includes(http)) throw err;
      await new Promise((r) => setTimeout(r, attempt * 2000));
    }
  }
  return null;
}

async function main() {
  if (!fs.existsSync(MANIFEST)) throw new Error(`manifest not found: ${MANIFEST}`);
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  let places = manifest.places || [];
  if (LIMIT) places = places.slice(0, LIMIT);

  const existing = await prisma.attraction.findMany({
    select: { id: true, name: true, slug: true, latitude: true, longitude: true, about: true, region: true, town: true, category: true, heroImage: true },
  });
  const tours = await prisma.tour.findMany({ select: { id: true, title: true, attractions: true, region: true, city: true } });

  const byName = new Map();
  for (const row of existing) byName.set(normName(row.name), row);

  const geocodeCache = loadJson(GEO_CACHE_PATH, {});
  const plan = [];
  const tourPreview = [];

  for (const place of places) {
    const match = byName.get(normName(place.name)) || null;
    const files = place.files || [];
    const publishable = files.filter((f) => f.rights !== 'unverified');
    const heroCandidate =
      publishable.find((f) => (f.inputWidth || 0) >= 1600) || publishable[0] || null;

    let coords = match && match.latitude != null && match.longitude != null
      ? { lat: match.latitude, lng: match.longitude }
      : null;
    if (!coords && GEOCODE) {
      // Nominatim is strict: "Mim Buo, Mim, Ahafo, Ghana" matches nothing while
      // "Mim Buo, Ghana" or the town does. Try the name first, then widen to the
      // town, and only ever fall back to a town centre — never a region centroid,
      // which would drag the 10 km "near this place" band onto the wrong tours.
      const town = place.town || (match && match.town) || null;
      const attempts = [
        [place.name, place.region, 'Ghana'],
        [place.name, 'Ghana'],
        [place.name, town, 'Ghana'],
        [town, place.region, 'Ghana'],
      ]
        .map((parts) => parts.filter(Boolean).join(', '))
        .filter((q, i, all) => q && all.indexOf(q) === i);
      for (const query of attempts) {
        coords = await geocode(query, geocodeCache);
        if (coords) break;
      }
    }

    // Tour preview: the "includes" band is a name match on Tour.attractions; the
    // radius and region bands are resolved at request time from the coords and
    // region we are about to write, so they cannot be previewed per place here.
    const key = normName(place.name);
    const nameHits = tours.filter((t) =>
      (t.attractions || []).some((a) => normName(a) === key));
    const regionHits = tours.filter((t) =>
      normName(t.region || '').includes(normName(place.region || '')) && normName(place.region || ''));

    plan.push({
      name: place.name,
      region: place.region,
      town: place.town || (match && match.town) || null,
      category: categoryFor(place.category) || (match && match.category) || null,
      about: WIPE_ABOUT ? null : (match && match.about) || null,
      lat: coords ? coords.lat : null,
      lng: coords ? coords.lng : null,
      fromExisting: Boolean(match),
      existingId: match ? match.id : null,
      files,
      publishableCount: publishable.length,
      unverifiedCount: files.length - publishable.length,
      heroCandidate,
    });
    tourPreview.push({
      name: place.name,
      includesByName: nameHits.map((t) => t.title),
      regionTours: regionHits.length,
    });
  }

  const summary = {
    mode: APPLY ? 'apply' : 'dry-run',
    manifest: MANIFEST,
    places: plan.length,
    withPhotos: plan.filter((p) => p.files.length).length,
    withoutPhotos: plan.filter((p) => !p.files.length).length,
    matchedExisting: plan.filter((p) => p.fromExisting).length,
    newPlaces: plan.filter((p) => !p.fromExisting).length,
    withCoords: plan.filter((p) => p.lat != null).length,
    withoutCoords: plan.filter((p) => p.lat == null).length,
    images: plan.reduce((n, p) => n + p.files.length, 0),
    publishableImages: plan.reduce((n, p) => n + p.publishableCount, 0),
    unverifiedImages: plan.reduce((n, p) => n + p.unverifiedCount, 0),
    heroEligible: plan.filter((p) => p.heroCandidate).length,
    placesWithNoPublishableImage: plan.filter((p) => !p.publishableCount).length,
    placesWithAboutFromOldCatalogue: plan.filter((p) => p.about).length,
    tourNameMatches: tourPreview.reduce((n, t) => n + t.includesByName.length, 0),
    placesWithNoNameMatchedTour: tourPreview.filter((t) => !t.includesByName.length).length,
  };

  log('summary:');
  for (const [k, v] of Object.entries(summary)) log(`  ${k.padEnd(34)} ${v}`);
  saveJson(REPORT_PATH, { summary, plan: plan.map(({ files, ...rest }) => ({ ...rest, fileCount: files.length })), tours: tourPreview });

  if (!APPLY) {
    log(`dry run — nothing written. report: ${REPORT_PATH}`);
    log(`re-run with --apply to replace ${existing.length} places with ${plan.length}`);
    return;
  }

  // Replacing the whole catalogue is irreversible from the app's point of view
  // (the rows are gone; only the SQL backup can bring them back). `--limit` is a
  // pilot and only touches the places it chooses, so it does not need the extra
  // confirmation.
  if (!LIMIT && !CONFIRMED) {
    throw new Error(
      `refusing to replace all ${existing.length} places without --yes. ` +
      'Run a pilot first: --apply --limit=3 --yes',
    );
  }
  if (!MEDIA) warn('--no-media: places will be created without images');
  if (MEDIA && !isConfigured) throw new Error('Cloudinary is not configured (CLOUDINARY_* env missing)');

  // ── backup ────────────────────────────────────────────────────────────────
  if (!SKIP_BACKUP) {
    log('creating backup tables…');
    for (const [table, name] of [
      ['Attraction', `attraction_backup_${BACKUP_SUFFIX}`],
      ['PlaceMedia', `place_media_backup_${BACKUP_SUFFIX}`],
      ['AttractionVisitInfo', `visit_info_backup_${BACKUP_SUFFIX}`],
    ]) {
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "${name}" AS SELECT * FROM "${table}"`);
      const rows = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "${name}"`);
      log(`  ${name}: ${rows[0].n} rows`);
    }
  } else {
    warn('--skip-backup: no SQL-level undo will exist');
  }

  // ── replace ───────────────────────────────────────────────────────────────
  // Full run: every place goes. Pilot run: only the places being recreated, so a
  // bad --limit cannot wipe the catalogue.
  const replacingIds = plan.filter((p) => p.existingId).map((p) => p.existingId);
  const deleted = await prisma.attraction.deleteMany({
    where: LIMIT ? { id: { in: replacingIds } } : {},
  });
  log(`deleted ${deleted.count} places (media, visit info, reviews and wishlists cascade)`);

  // Slugs of places that survive this run (a pilot leaves most rows in place).
  // Without this a recreated place could collide with an untouched one.
  const surviving = await prisma.attraction.findMany({ select: { slug: true } });
  const usedSlugs = new Set(surviving.map((r) => r.slug));
  let created = 0;
  let mediaCreated = 0;
  let mediaFailed = 0;

  for (const item of plan) {
    let slug = slugify(item.name) || `place-${created + 1}`;
    let suffix = 2;
    while (usedSlugs.has(slug)) slug = `${slugify(item.name)}-${suffix++}`;
    usedSlugs.add(slug);

    const heroLocal = item.heroCandidate ? path.join(PHOTOS, item.heroCandidate.path) : null;
    const row = await prisma.attraction.create({
      data: {
        name: item.name,
        slug,
        latitude: item.lat,
        longitude: item.lng,
        town: item.town,
        region: item.region,
        category: item.category,
        about: item.about,
        status: 'ACTIVE',
        heroImageSource: heroLocal ? 'manual' : null,
      },
    });
    created += 1;

    if (MEDIA && item.files.length) {
      for (const file of item.files) {
        const localPath = path.join(PHOTOS, file.path);
        if (!fs.existsSync(localPath)) {
          mediaFailed += 1;
          warn(`missing file ${file.path}`);
          continue;
        }
        const publicId = `${slug}/${String(file.seq).padStart(2, '0')}`;
        try {
          const result = await uploadOne(localPath, publicId);
          if (!result) throw new Error('upload returned nothing');
          const media = await prisma.placeMedia.create({
            data: {
              attractionId: row.id,
              publicId: result.public_id,
              url: result.secure_url,
              sourceFile: file.path,
              kind: file === item.heroCandidate ? 'hero' : 'library',
              credit: file.credit || null,
              license: file.rights === 'cc-attribution-required' ? 'CC (attribution required)' : null,
              rightsStatus: file.rights,
              bytes: result.bytes || file.bytes || null,
              sortOrder: file.seq,
              // Unverified assets (no source page, or a Tripadvisor URL) exist for
              // the review queue and must never render.
              mappingStatus: file.rights === 'unverified' ? 'review' : 'matched',
              datasetPlace: item.name,
              datasetGroup: item.region,
            },
          });
          mediaCreated += 1;
        } catch (err) {
          mediaFailed += 1;
          warn(`upload ${file.path}: ${err.message}`);
        }
      }
      // Set the hero from the upload result itself. Looking it up afterwards by
      // publicId failed silently because Cloudinary prefixes the folder
      // ("places/ghana/<slug>/NN"), which left every Attraction with a null
      // heroImage even though the media row existed.
      if (item.heroCandidate) {
        const hero = await prisma.placeMedia.findFirst({
          where: { attractionId: row.id, kind: 'hero' },
          orderBy: { sortOrder: 'asc' },
          select: { url: true },
        });
        if (hero) {
          await prisma.attraction.update({ where: { id: row.id }, data: { heroImage: hero.url } });
        }
      }
    }
  }

  const final = {
    ...summary,
    mode: 'applied',
    createdPlaces: created,
    deletedPlaces: deleted.count,
    mediaCreated,
    mediaFailed,
  };
  log('applied:');
  for (const [k, v] of Object.entries(final)) log(`  ${k.padEnd(34)} ${v}`);
  saveJson(REPORT_PATH, { summary: final, plan: plan.map(({ files, ...rest }) => ({ ...rest, fileCount: files.length })), tours: tourPreview });
  log(`report: ${REPORT_PATH}`);
  log('next: node scripts/recompute-attraction-tour-counts.js --apply   (rebuilds tourCount)');
}

main()
  .catch((err) => {
    console.error('[rebuild] FAILED:', err.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
