#!/usr/bin/env node
/**
 * Import curated photo sets for places that had no images.
 *
 * Input: a folder of `<listingRow>-<slug>/NN.jpg` directories plus
 * `Travio-Six-Photo-Set-Sources.csv` (place, file, source page, permission).
 * Each photo is uploaded to Cloudinary (`places/ghana/<slug>/<NN>`) and gets a
 * PlaceMedia row (mappingStatus matched, rightsStatus from the source's reuse
 * permission). The first photo also becomes the place's hero when it has none,
 * so cards stop rendering the "photo coming soon" placeholder.
 *
 * Idempotent: uploads are logged to data/place-photo-set-uploads.jsonl and
 * existing PlaceMedia publicIds are skipped, so re-running an interrupted
 * batch (or adding a new batch) only handles what is missing.
 *
 * Usage:
 *   node scripts/import-place-photo-sets.js --dir=/tmp/places-4k            # dry run
 *   node scripts/import-place-photo-sets.js --dir=/tmp/places-4k --apply
 */

const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
dotenv.config({ path: './.env' });

const prisma = require('../src/core/services/prismaClient');
const { cloudinary, isConfigured } = require('../config/cloudinary');

const MANIFEST = path.join('data', 'place-photo-set-uploads.jsonl');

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

function normaliseName(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function rightsStatusFor(permission) {
  return /verified|permission granted|public domain|cc[- ]?by/i.test(permission || '')
    ? 'cc-attribution-required'
    : 'review';
}

function creditFor(sourcePage) {
  try {
    return new URL(sourcePage).hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
}

function readManifest() {
  const uploaded = new Map();
  if (fs.existsSync(MANIFEST)) {
    for (const line of fs.readFileSync(MANIFEST, 'utf8').split('\n')) {
      const text = line.trim();
      if (!text) continue;
      const record = JSON.parse(text);
      uploaded.set(record.file, record);
    }
  }
  return uploaded;
}

async function uploadOne(localPath, folder, publicId) {
  let lastError;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      return await cloudinary.uploader.upload(localPath, {
        folder,
        public_id: publicId,
        overwrite: false,
        resource_type: 'image',
      });
    } catch (error) {
      lastError = error;
      const http = error?.http_code || error?.error?.http_code || 0;
      const rateLimited = http === 420 || http === 429;
      if (attempt === 4 || (!rateLimited && attempt === 2)) break;
      await new Promise((resolve) => setTimeout(resolve, rateLimited ? attempt * 3000 : attempt * 800));
    }
  }
  throw lastError;
}

async function main() {
  const apply = process.argv.includes('--apply');
  const dirArg = process.argv.find((arg) => arg.startsWith('--dir='));
  const dir = path.resolve(dirArg ? dirArg.slice('--dir='.length) : '.');
  const csvPath = path.join(dir, 'Travio-Six-Photo-Set-Sources.csv');
  if (!fs.existsSync(csvPath)) throw new Error(`Source CSV not found: ${csvPath}`);
  if (apply && !isConfigured) throw new Error('Cloudinary is not configured (CLOUDINARY_* env)');

  console.log(`[photo-sets] ${dir} (${apply ? 'APPLY' : 'dry run'})`);
  const records = parseCsv(fs.readFileSync(csvPath, 'utf8'));
  console.log(`[photo-sets] ${records.length} photo records`);

  const attractions = await prisma.attraction.findMany({
    select: { id: true, name: true, slug: true, heroImage: true },
  });
  const byName = new Map(attractions.map((row) => [normaliseName(row.name), row]));

  const groups = new Map(); // place -> { record, files: [...] }
  for (const record of records) {
    if (!record.place || !record.file) continue;
    const group = groups.get(record.place) || { place: record.place, files: [] };
    group.files.push(record);
    groups.set(record.place, group);
  }

  const matched = [];
  const unmatched = [];
  for (const group of groups.values()) {
    const attraction = byName.get(normaliseName(group.place));
    if (attraction) matched.push({ group, attraction });
    else unmatched.push(group.place);
  }
  console.log(`[photo-sets] matched ${matched.length} / ${groups.size} places`);
  if (unmatched.length > 0) console.log(`[photo-sets] unmatched: ${unmatched.join(' | ')}`);
  console.log('[photo-sets] coverage:');
  for (const { group, attraction } of matched) {
    console.log(`  ${attraction.name} (${group.files.length} photos)${attraction.heroImage ? '' : '  ← new hero'}`);
  }

  if (!apply) {
    console.log('[photo-sets] dry run — rerun with --apply to upload and link');
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fs.mkdirSync(path.join('data', 'backups'), { recursive: true });
  const backupFile = path.join('data', 'backups', `place-photo-sets-${stamp}.json`);
  const [backupAttractions, backupMedia] = await Promise.all([
    prisma.attraction.findMany({ select: { id: true, name: true, heroImage: true, heroImageSource: true } }),
    prisma.placeMedia.findMany({ where: { attractionId: { in: matched.map(({ attraction }) => attraction.id) } } }),
  ]);
  fs.writeFileSync(backupFile, JSON.stringify({ attractions: backupAttractions, media: backupMedia }, null, 2));
  console.log(`[photo-sets] backup → ${backupFile}`);

  const manifest = readManifest();
  const manifestStream = fs.createWriteStream(MANIFEST, { flags: 'a' });
  const existingMedia = new Map(
    (await prisma.placeMedia.findMany({ select: { publicId: true, url: true } })).map((row) => [row.publicId, row.url]),
  );

  let uploaded = 0;
  let created = 0;
  let skipped = 0;
  for (const { group, attraction } of matched) {
    const files = [...group.files].sort((a, b) => a.file.localeCompare(b.file));
    let firstUrl = null;
    for (const record of files) {
      const filePath = path.join(dir, record.file);
      if (!fs.existsSync(filePath)) {
        console.log(`  ! missing file ${record.file}`);
        continue;
      }
      const number = path.basename(record.file, path.extname(record.file));
      const publicId = `places/ghana/${attraction.slug}/${number}`;
      if (existingMedia.has(publicId)) {
        skipped += 1;
        firstUrl = firstUrl || existingMedia.get(publicId);
        continue;
      }

      let entry = manifest.get(record.file);
      if (!entry || !entry.url) {
        const result = await uploadOne(filePath, `places/ghana/${attraction.slug}`, number);
        entry = { file: record.file, url: result.secure_url, publicId: result.public_id };
        manifest.set(record.file, entry);
        manifestStream.write(`${JSON.stringify(entry)}\n`);
        uploaded += 1;
      }
      if (!firstUrl) firstUrl = entry.url;

      await prisma.placeMedia.create({
        data: {
          attractionId: attraction.id,
          publicId: entry.publicId,
          url: entry.url,
          sourceFile: record.file,
          kind: 'library',
          credit: creditFor(record.sourcePage),
          license: record.reusePermission || null,
          rightsStatus: rightsStatusFor(record.reusePermission),
          mappingStatus: 'matched',
          datasetPlace: group.place,
          datasetGroup: 'six-photo-set',
          sortOrder: Number(number) || 0,
        },
      });
      created += 1;
    }

    if (firstUrl && !attraction.heroImage) {
      await prisma.attraction.update({
        where: { id: attraction.id },
        data: { heroImage: firstUrl, heroImageSource: 'photo-set' },
      });
    }
  }

  manifestStream.end();
  console.log(`[photo-sets] uploaded ${uploaded}, media rows ${created}, already present ${skipped}`);
}

main()
  .catch((error) => {
    console.error(`[photo-sets] failed: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
