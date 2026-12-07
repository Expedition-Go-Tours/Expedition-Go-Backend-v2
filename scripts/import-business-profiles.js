#!/usr/bin/env node
/**
 * Import business profiles + photo sets for the remaining photo-less places.
 *
 * Inputs (from Travio-Business-Details-and-Photos.zip):
 *   - Travio-Business-Details.csv          one row per place (contact, hours,
 *     coordinates, Tripadvisor snapshot, about)
 *   - Travio-Business-Photo-Sources.csv    photoFile → listingRow + source
 *   - photos/<listingRow>/NN.jpg
 *
 * Details fill only EMPTY visit-info fields (never overwrite confirmed data).
 * Photos upload to Cloudinary (places/ghana/<slug>/<NN>) and link as matched
 * PlaceMedia with the source's reuse status; the first photo becomes the hero
 * when a place has none. Resumable via data/business-photo-uploads.jsonl.
 *
 * Usage:
 *   node scripts/import-business-profiles.js --dir=/tmp/biz            # dry run
 *   node scripts/import-business-profiles.js --dir=/tmp/biz --apply
 */

const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
dotenv.config({ path: './.env' });

const prisma = require('../src/core/services/prismaClient');
const { cloudinary, isConfigured } = require('../config/cloudinary');

const MANIFEST = path.join('data', 'business-photo-uploads.jsonl');

function parseCsv(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1; } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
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

function normaliseName(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function clean(value) {
  const text = String(value ?? '').trim();
  return text.length > 0 ? text : null;
}

function numeric(value) {
  if (!clean(value)) return null;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function integer(value) {
  if (!clean(value)) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return null; }
}

function rightsFor(status) {
  return /verified|permission granted|public domain|cc[- ]?by/i.test(status || '')
    ? 'cc-attribution-required'
    : 'review';
}

function readManifest() {
  const map = new Map();
  if (fs.existsSync(MANIFEST)) {
    for (const line of fs.readFileSync(MANIFEST, 'utf8').split('\n')) {
      const text = line.trim();
      if (text) { const record = JSON.parse(text); map.set(record.file, record); }
    }
  }
  return map;
}

async function uploadOne(localPath, folder, publicId) {
  let lastError;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      return await cloudinary.uploader.upload(localPath, { folder, public_id: publicId, overwrite: false, resource_type: 'image' });
    } catch (error) {
      lastError = error;
      const http = error?.http_code || error?.error?.http_code || 0;
      const limited = http === 420 || http === 429;
      if (attempt === 4 || (!limited && attempt === 2)) break;
      await new Promise((resolve) => setTimeout(resolve, limited ? attempt * 3000 : attempt * 800));
    }
  }
  throw lastError;
}

async function main() {
  const apply = process.argv.includes('--apply');
  const dirArg = process.argv.find((arg) => arg.startsWith('--dir='));
  const dir = path.resolve(dirArg ? dirArg.slice('--dir='.length) : '.');
  const detailsPath = path.join(dir, 'Travio-Business-Details.csv');
  const photosPath = path.join(dir, 'Travio-Business-Photo-Sources.csv');
  for (const file of [detailsPath, photosPath]) {
    if (!fs.existsSync(file)) throw new Error(`Missing input: ${file}`);
  }
  if (apply && !isConfigured) throw new Error('Cloudinary is not configured (CLOUDINARY_* env)');

  const details = parseCsv(fs.readFileSync(detailsPath, 'utf8'));
  const photos = parseCsv(fs.readFileSync(photosPath, 'utf8'));
  console.log(`[biz] ${details.length} detail rows, ${photos.length} photos (${apply ? 'APPLY' : 'dry run'})`);

  const attractions = await prisma.attraction.findMany({
    select: {
      id: true, name: true, slug: true, heroImage: true, about: true,
      latitude: true, longitude: true, avgRating: true,
      visitInfo: { select: { id: true } },
    },
  });
  const byName = new Map(attractions.map((row) => [normaliseName(row.name), row]));

  // Resolve detail rows + their photos to attractions.
  const plans = [];
  const unmatched = [];
  for (const row of details) {
    const attraction = byName.get(normaliseName(row.name));
    if (!attraction) { unmatched.push(row.name); continue; }
    plans.push({ row, attraction, photos: [] });
  }
  const planByRow = new Map(plans.map((plan) => [String(plan.row.listingRow), plan]));
  let photoCount = 0;
  let candidatesWithoutFile = 0;
  for (const photo of photos) {
    const plan = planByRow.get(String(photo.listingRow));
    if (!plan) continue;
    // Candidate rows without a downloaded file are image leads, not photos.
    if (!/\.(jpe?g|png|webp)$/i.test(photo.photoFile || "")) {
      candidatesWithoutFile += 1;
      continue;
    }
    plan.photos.push(photo);
    photoCount += 1;
  }
  if (candidatesWithoutFile > 0) console.log(`[biz] skipped ${candidatesWithoutFile} photo candidates with no downloaded file`);
  console.log(`[biz] matched ${plans.length} / ${details.length} places; ${photoCount} photos resolved to ${plans.filter((p) => p.photos.length > 0).length} places`);
  if (unmatched.length > 0) console.log(`[biz] unmatched: ${unmatched.slice(0, 8).join(' | ')}${unmatched.length > 8 ? ' …' : ''}`);

  const fillable = {
    phone: plans.filter((p) => clean(p.row.phone)).length,
    hours: plans.filter((p) => clean(p.row.openingHours)).length,
    address: plans.filter((p) => clean(p.row.address)).length,
    website: plans.filter((p) => clean(p.row.website)).length,
    coordinates: plans.filter((p) => numeric(p.row.latitude) != null && numeric(p.row.longitude) != null).length,
    rating: plans.filter((p) => numeric(p.row.tripadvisorRating) != null).length,
  };
  console.log('[biz] detail coverage:', JSON.stringify(fillable));

  if (!apply) {
    console.log('[biz] dry run — rerun with --apply to write');
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fs.mkdirSync(path.join('data', 'backups'), { recursive: true });
  const backupFile = path.join('data', 'backups', `business-profiles-${stamp}.json`);
  const backup = await prisma.attraction.findMany({
    where: { id: { in: plans.map((plan) => plan.attraction.id) } },
    select: { id: true, name: true, heroImage: true, latitude: true, longitude: true, avgRating: true, about: true, visitInfo: true },
  });
  fs.writeFileSync(backupFile, JSON.stringify(backup, null, 2));
  console.log(`[biz] backup → ${backupFile}`);

  // 1. Details — fill empty fields only.
  let profiled = 0;
  for (const { row, attraction } of plans) {
    const data = {
      phone: clean(row.phone),
      alternativePhone: clean(row.alternativePhone),
      email: clean(row.email),
      website: clean(row.website),
      address: clean(row.address),
      googleMapsUrl: clean(row.googleMapsUrl),
      hours: clean(row.openingHours),
      hoursStatus: clean(row.hoursStatus),
      tripadvisorRating: numeric(row.tripadvisorRating),
      tripadvisorReviewCount: integer(row.tripadvisorReviewCount),
      directoryCheckedOn: row.directoryCheckedOn ? new Date(row.directoryCheckedOn) : null,
    };
    const existing = attraction.visitInfo;
    if (existing) {
      // Only fill fields that are currently empty so confirmed data survives.
      const current = await prisma.attractionVisitInfo.findUnique({ where: { attractionId: attraction.id } });
      const patch = {};
      for (const [key, value] of Object.entries(data)) {
        if (value != null && (current?.[key] == null || current[key] === '')) patch[key] = value;
      }
      if (Object.keys(patch).length > 0) await prisma.attractionVisitInfo.update({ where: { attractionId: attraction.id }, data: patch });
    } else {
      const createData = Object.fromEntries(Object.entries(data).filter(([, value]) => value != null));
      await prisma.attractionVisitInfo.create({ data: { attractionId: attraction.id, ...createData } });
    }

    const attractionPatch = {};
    const lat = numeric(row.latitude);
    const lng = numeric(row.longitude);
    if (attraction.latitude == null && lat != null) attractionPatch.latitude = lat;
    if (attraction.longitude == null && lng != null) attractionPatch.longitude = lng;
    const rating = numeric(row.tripadvisorRating);
    if (attraction.avgRating == null && rating != null) attractionPatch.avgRating = rating;
    if (!clean(attraction.about) && clean(row.about)) attractionPatch.about = clean(row.about);
    if (Object.keys(attractionPatch).length > 0) {
      await prisma.attraction.update({ where: { id: attraction.id }, data: attractionPatch });
    }
    profiled += 1;
  }
  console.log(`[biz] profiles merged for ${profiled} places`);

  // 2. Photos — upload + PlaceMedia + hero gap-fill.
  const manifest = readManifest();
  const manifestStream = fs.createWriteStream(MANIFEST, { flags: 'a' });
  const existingMedia = new Map(
    (await prisma.placeMedia.findMany({ select: { publicId: true, url: true } })).map((row) => [row.publicId, row.url]),
  );
  let uploaded = 0;
  let created = 0;
  let skipped = 0;
  for (const plan of plans) {
    if (plan.photos.length === 0) continue;
    const sorted = [...plan.photos].sort((a, b) => a.photoFile.localeCompare(b.photoFile));
    let firstUrl = null;
    for (const photo of sorted) {
      const localPath = path.join(dir, photo.photoFile);
      if (!fs.existsSync(localPath)) { console.log(`  ! missing ${photo.photoFile}`); continue; }
      const number = path.basename(photo.photoFile, path.extname(photo.photoFile));
      const publicId = `places/ghana/${plan.attraction.slug}/${number}`;
      if (existingMedia.has(publicId)) {
        skipped += 1;
        firstUrl = firstUrl || existingMedia.get(publicId);
        continue;
      }
      let entry = manifest.get(photo.photoFile);
      if (!entry || !entry.url) {
        const result = await uploadOne(localPath, `places/ghana/${plan.attraction.slug}`, number);
        entry = { file: photo.photoFile, url: result.secure_url, publicId: result.public_id };
        manifest.set(photo.photoFile, entry);
        manifestStream.write(`${JSON.stringify(entry)}\n`);
        uploaded += 1;
      }
      if (!firstUrl) firstUrl = entry.url;
      await prisma.placeMedia.create({
        data: {
          attractionId: plan.attraction.id,
          publicId: entry.publicId,
          url: entry.url,
          sourceFile: photo.photoFile,
          kind: 'library',
          credit: hostOf(photo.photoSource),
          license: clean(photo.reuseStatus) || null,
          rightsStatus: rightsFor(photo.reuseStatus),
          mappingStatus: 'matched',
          datasetPlace: plan.row.name,
          datasetGroup: 'business-photos',
          sortOrder: Number(number) || 0,
        },
      });
      created += 1;
    }
    if (firstUrl && !plan.attraction.heroImage) {
      await prisma.attraction.update({
        where: { id: plan.attraction.id },
        data: { heroImage: firstUrl, heroImageSource: 'business-photos' },
      });
    }
  }
  manifestStream.end();
  console.log(`[biz] uploaded ${uploaded}, media rows ${created}, already present ${skipped}`);
}

main()
  .catch((error) => {
    console.error(`[biz] failed: ${error?.error?.message || error?.message || JSON.stringify(error)}`);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
