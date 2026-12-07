#!/usr/bin/env node
/**
 * Rebuild the Ghana Places catalogue from the "Ghana Travel Master 4K" archive.
 *
 * The archive (8 zip parts) carries a researched directory of 194 attractions
 * + fun places, each with an editorial "about" text, region/town/category, a
 * photo manifest, and photo credits. This script replaces the existing places
 * data with that curated set.
 *
 * Phases (all guarded by --apply; default is a dry-run that prints a plan):
 *   0. parse    attractions, fun places, Tripadvisor listings (lat/lng), the
 *               photo manifest, and the credit files
 *   1. backup   dump Attraction + PlaceMedia to data/ as JSON
 *   2. delete   remove every PlaceMedia and Attraction row
 *   3. upload   each place's photos to Cloudinary (idempotent, resumable)
 *   4. create   Attraction rows (name/slug/about/region/town/category/hero)
 *               + PlaceMedia rows (credit/license/rights)
 *   5. relink   recompute Attraction.tourCount by name-matching tour stops
 *
 * Usage:
 *   node --env-file=.env scripts/import-ghana-places-archive.js            # dry run
 *   node --env-file=.env scripts/import-ghana-places-archive.js --apply    # do it
 *   node --env-file=.env scripts/import-ghana-places-archive.js --apply --limit 20
 *
 * The upload is resumable: each successful upload is appended to a JSONL
 * manifest, and re-runs skip rows already recorded there.
 */

const path = require('path');
const fs = require('fs');
const dotenv = require('dotenv');
dotenv.config({ path: './.env' });

const prisma = require('../src/core/services/prismaClient');
const { cloudinary, isConfigured } = require('../config/cloudinary');
const { normalizeName, variantsFor } = require('../src/core/services/attractionMatch');
const { GHANA_REGION_CAPITALS: REGION_CAPITALS } = require('../src/core/services/ghanaRegions');

const ARCHIVE_DIR = process.env.ARCHIVE_DIR
  || '/Users/expediton-gotours/Documents/Default Project/ghana-travel-master';
const APPLY = process.argv.includes('--apply');
const LIMIT_ARG = process.argv.find((a) => a.startsWith('--limit='));
const LIMIT = LIMIT_ARG ? parseInt(LIMIT_ARG.split('=')[1], 10) : 0;
const CONCURRENCY_ARG = process.argv.find((a) => a.startsWith('--concurrency='));
const CONCURRENCY = CONCURRENCY_ARG ? Math.max(1, parseInt(CONCURRENCY_ARG.split('=')[1], 10)) : 6;

const REGION_PRIORITY = {
  'Greater Accra': 'Very High', Ashanti: 'High', Central: 'High',
  Western: 'Medium', Eastern: 'Medium', Volta: 'Medium', Bono: 'Medium',
  Northern: 'Medium', Oti: 'Medium', 'Bono East': 'Medium',
  Ahafo: 'Standard', Savannah: 'Standard', 'North East': 'Standard',
  'Upper East': 'Standard', 'Upper West': 'Standard', 'Western North': 'Standard',
};

function slugify(name) {
  return String(name || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/** Quote-aware CSV parse: handles embedded commas, quotes, and newlines. */
function parseCsv(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // strip BOM
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field); field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.length > 1 || row[0] !== '') rows.push(row);

  if (rows.length === 0) return [];
  const header = rows[0];
  return rows.slice(1).map((r) => {
    const obj = {};
    header.forEach((h, idx) => { obj[h.trim()] = (r[idx] || '').trim(); });
    return obj;
  });
}

function loadArchive() {
  const read = (p) => fs.readFileSync(path.join(ARCHIVE_DIR, p), 'utf8');
  return {
    attractions: parseCsv(read('Directories/Ghana-Attractions-Directory.csv')),
    funPlaces: parseCsv(read('Directories/Ghana-Fun-Places-Directory.csv')),
    tripadvisor: parseCsv(read('Tripadvisor/Tripadvisor-Business-Listings.csv')),
    manifest: parseCsv(read('Directories/Place-Photo-Manifest.csv')),
    credits: [
      ...parseCsv(read('Directories/Additional-Photo-Credits.csv')),
      ...parseCsv(read('Directories/Previously-Collected-Photo-Credits.csv')),
    ],
  };
}

/**
 * Build the canonical place list. Each entry:
 *   { key, name, slug, region, town, category, about, lat, lng, priority,
 *     placeType, photos: [{ file, number, credit, license }] }
 */
function buildPlaces(a) {
  const taById = new Map();
  for (const t of a.tripadvisor) {
    const id = t['Tripadvisor listing ID'];
    if (id) taById.set(id, t);
  }

  const creditByFile = new Map();
  for (const c of a.credits) {
    const f = c['Local JPEG file'];
    if (!f) continue;
    const credit = c['Publisher or host'];
    const license = c['Usage information'];
    if (credit || license) creditByFile.set(f, { credit, license });
  }

  const photosByKey = new Map();
  const seen = new Set();
  for (const m of a.manifest) {
    const key = m['Place ID'];
    const file = m['Local JPEG file'];
    if (!key || !file) continue;
    if (!photosByKey.has(key)) photosByKey.set(key, []);
    if (seen.has(file)) continue;
    seen.add(file);
    const c = creditByFile.get(file) || {};
    photosByKey.get(key).push({
      file,
      number: m['Photo number'],
      credit: c.credit || null,
      license: c.license || null,
    });
  }

  const places = [];

  const addAttraction = (row) => {
    const name = row['Attraction'];
    if (!name) return;
    const key = `Attractions-${row['ID']}`;
    const ta = taById.get(row['Tripadvisor listing ID']);
    const photos = photosByKey.get(key) || [];
    places.push(buildPlace({
      name, key, region: row['Region'], town: row['Town or area'],
      category: row['Category'], about: row['History or background'],
      lat: ta && ta['Latitude'] ? parseFloat(ta['Latitude']) : null,
      lng: ta && ta['Longitude'] ? parseFloat(ta['Longitude']) : null,
      photos,
    }));
  };

  const addFunPlace = (row) => {
    const name = row['Place'];
    if (!name) return;
    const key = `Fun-Places-${row['ID']}`;
    const ta = taById.get(row['Tripadvisor listing ID']);
    const photos = photosByKey.get(key) || [];
    places.push(buildPlace({
      name, key, region: row['Region'], town: row['Town or area'],
      category: row['Type'], about: row['What to do'],
      lat: ta && ta['Latitude'] ? parseFloat(ta['Latitude']) : null,
      lng: ta && ta['Longitude'] ? parseFloat(ta['Longitude']) : null,
      photos,
    }));
  };

  a.attractions.forEach(addAttraction);
  a.funPlaces.forEach(addFunPlace);
  return places;
}

function buildPlace({ name, key, region, town, category, about, lat, lng, photos }) {
  const slug = slugify(name);
  const townHead = String(town || '').split(/[,/]/)[0].replace(/^near\s+/i, '').trim().toLowerCase();
  const capital = REGION_CAPITALS[region] ? REGION_CAPITALS[region].toLowerCase() : null;
  const placeType = capital && townHead === capital ? 'Major City' : 'Town';
  return {
    key,
    name,
    slug,
    region: region || null,
    town: town || null,
    category: category || null,
    about: about || null,
    lat: Number.isFinite(lat) ? lat : null,
    lng: Number.isFinite(lng) ? lng : null,
    priority: REGION_PRIORITY[region] || 'Standard',
    placeType,
    photos,
  };
}

async function backup() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const [attractions, media] = await Promise.all([
    prisma.attraction.findMany(),
    prisma.placeMedia.findMany(),
  ]);
  const dir = path.join('data', 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `places-rebuild-${stamp}.json`);
  fs.writeFileSync(file, JSON.stringify({ attractions, media }, null, 2));
  console.log(`[backup] wrote ${attractions.length} attractions + ${media.length} media → ${file}`);
  return file;
}

function readUploadManifest() {
  const p = path.join('data', 'ghana-places-uploads.jsonl');
  const seen = new Set();
  const byFile = new Map(); // file -> { url, publicId }
  if (fs.existsSync(p)) {
    for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
      const t = line.trim();
      if (!t) continue;
      const rec = JSON.parse(t);
      seen.add(rec.file);
      byFile.set(rec.file, { url: rec.url, publicId: rec.publicId });
    }
  }
  return { p, seen, byFile };
}

async function uploadPhotos(places) {
  if (!isConfigured) throw new Error('Cloudinary not configured (CLOUDINARY_* env)');
  const { p, seen, byFile } = readUploadManifest();
  const log = fs.createWriteStream(p, { flags: 'a' });

  const jobs = [];
  for (const place of places) {
    for (const photo of place.photos) {
      if (seen.has(photo.file)) continue;
      jobs.push({ place, photo });
    }
  }

  console.log(`[upload] ${jobs.length} photos to upload (${seen.size} already done)`);

  // Seed results with every previously-uploaded photo so the create phase links
  // ALL images, not just the ones uploaded this run.
  const results = new Map(byFile); // file -> { url, publicId }
  let done = 0;
  const queue = jobs.slice();

  async function uploadOne(localPath, folder, publicId) {
    // Cloudinary rate limits surface as HTTP 420/429 with the message on
    // err.error.message (err.message is undefined there). Retry with a backoff
    // that grows on rate-limit responses so an intermittent quota window
    // self-resolves instead of dropping the whole batch.
    let lastErr;
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      try {
        return await cloudinary.uploader.upload(localPath, {
          folder,
          public_id: publicId,
          overwrite: false,
          resource_type: 'image',
        });
      } catch (err) {
        lastErr = err;
        const http = err?.http_code || err?.error?.http_code || 0;
        const rateLimited = http === 420 || http === 429;
        if (attempt === 4 || (!rateLimited && attempt === 2)) break;
        const wait = rateLimited ? attempt * 3000 : attempt * 800;
        await new Promise((r) => setTimeout(r, wait));
      }
    }
    throw lastErr;
  }

  async function worker() {
    while (queue.length) {
      const { place, photo } = queue.shift();
      const localPath = path.join(ARCHIVE_DIR, photo.file);
      if (!fs.existsSync(localPath)) {
        console.warn(`  missing file: ${photo.file}`);
        continue;
      }
      try {
        const res = await uploadOne(localPath, `places/ghana/${place.slug}`, `${photo.number}`);
        results.set(photo.file, { url: res.secure_url, publicId: res.public_id });
        log.write(`${JSON.stringify({ file: photo.file, url: res.secure_url, publicId: res.public_id })}\n`);
        done += 1;
        if (done % 50 === 0) console.log(`  uploaded ${done}/${jobs.length}`);
      } catch (err) {
        const msg = err?.message || err?.error?.message || JSON.stringify(err);
        console.error(`  FAILED ${photo.file}: ${msg}`);
      }
    }
  }
  const workers = Array.from({ length: Math.min(CONCURRENCY, 8) }, worker);
  await Promise.all(workers);
  log.end();
  console.log(`[upload] done — ${done} uploaded this run`);
  return results;
}

async function recomputeTourCounts() {
  const [attractions, tours] = await Promise.all([
    prisma.attraction.findMany({ select: { id: true, name: true, aliases: true, tourCount: true } }),
    prisma.tour.findMany({ where: { status: 'ACTIVE' }, select: { attractions: true } }),
  ]);
  const tourStops = tours.map((t) => new Set((t.attractions || []).map(normalizeName).filter(Boolean)));
  let changed = 0;
  for (const a of attractions) {
    const variants = variantsFor(a).map(normalizeName).filter(Boolean);
    if (!variants.length) continue;
    let count = 0;
    for (const stops of tourStops) if (variants.some((v) => stops.has(v))) count += 1;
    if (count !== (a.tourCount || 0)) {
      await prisma.attraction.update({ where: { id: a.id }, data: { tourCount: count, lastComputedAt: new Date() } });
      changed += 1;
    }
  }
  console.log(`[relink] tourCount updated for ${changed} attractions`);
  return changed;
}

async function main() {
  console.log(`=== Ghana Places Rebuild (${APPLY ? 'APPLY' : 'DRY RUN'}) ===`);
  console.log(`Archive: ${ARCHIVE_DIR}`);

  const a = loadArchive();
  console.log(`parsed ${a.attractions.length} attractions, ${a.funPlaces.length} fun places, ` +
    `${a.tripadvisor.length} tripadvisor listings, ${a.manifest.length} manifest rows`);

  const places = buildPlaces(a);
  const totalPhotos = places.reduce((n, p) => n + p.photos.length, 0);
  const withAbout = places.filter((p) => p.about).length;
  const withPhotos = places.filter((p) => p.photos.length >= 6).length;
  const withLat = places.filter((p) => p.lat != null).length;
  console.log(`built ${places.length} places · ${totalPhotos} photos · ${withAbout} with about · ` +
    `${withPhotos} with 6+ photos · ${withLat} with coordinates`);

  if (LIMIT) {
    places.length = Math.min(LIMIT, places.length);
    console.log(`(limited to first ${LIMIT} places)`);
  }

  if (!APPLY) {
    // Preview the first few for sanity.
    for (const p of places.slice(0, 10)) {
      console.log(`  • ${p.name}  [${p.region}]  ${p.photos.length} photos  about=${p.about ? `${p.about.slice(0, 60)}…` : '(none)'}`);
    }
    console.log('\nRun with --apply to execute (backup → delete → upload → create → relink).');
    return;
  }

  const backupFile = await backup();

  const mediaDeleted = await prisma.placeMedia.deleteMany({});
  const attractionsDeleted = await prisma.attraction.deleteMany({});
  console.log(`[delete] removed ${attractionsDeleted.count} attractions + ${mediaDeleted.count} media`);

  const uploads = await uploadPhotos(places);

  let created = 0;
  let failedCreates = 0;
  for (const p of places) {
    // Only photos that actually uploaded get a media row — a photo whose upload
    // failed must not become a PlaceMedia row with an empty url / bogus publicId.
    const uploadedMedia = p.photos
      .map((ph) => ({ ph, up: uploads.get(ph.file) }))
      .filter(({ up }) => up && up.url);
    const hero = uploadedMedia.length ? uploadedMedia[0].up.url : null;
    try {
      await prisma.attraction.create({
        data: {
          name: p.name,
          slug: p.slug,
          region: p.region,
          town: p.town,
          category: p.category,
          about: p.about,
          latitude: p.lat,
          longitude: p.lng,
          priority: p.priority,
          placeType: p.placeType,
          heroImage: hero,
          heroImageSource: hero ? 'manual' : null,
          status: 'ACTIVE',
          media: {
            create: uploadedMedia.map(({ ph, up }, i) => ({
              publicId: up.publicId,
              url: up.url,
              sourceFile: ph.file,
              kind: 'library',
              credit: ph.credit,
              license: ph.license,
              rightsStatus: (!ph.license || /not been independently verified/i.test(ph.license)) ? 'review' : 'matched',
              sortOrder: i,
              mappingStatus: 'matched',
            })),
          },
        },
      });
      created += 1;
      if (created % 50 === 0) console.log(`  created ${created}/${places.length}`);
    } catch (err) {
      failedCreates += 1;
      console.error(`  CREATE FAILED ${p.name}: ${err.message}`);
    }
  }
  console.log(`[create] ${created} attractions created (${failedCreates} failed)`);

  const relinked = await recomputeTourCounts();

  console.log('\n=== Done ===');
  console.log(`backup: ${backupFile}`);
  console.log(`created ${created} places · ${relinked} tour-linked`);
}

main()
  .catch((err) => {
    console.error(`[import-ghana-places] failed: ${err.message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => {});
    process.exit(process.exitCode || 0);
  });
