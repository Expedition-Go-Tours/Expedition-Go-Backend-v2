#!/usr/bin/env node
/**
 * Import the TravioGhana-68-Places photo collection (places that had 0 or 1
 * image in the catalogue report).
 *
 * Two steps so uploads use the production Cloudinary account while the files
 * stay local:
 *
 *   1. --upload  uploads every image to Cloudinary under
 *                `places/ghana/<slug>/<basename>` and records the result in
 *                data/place-photo-collection-uploads.jsonl.
 *   2. --apply   creates the PlaceMedia rows from manifest.csv + the upload
 *                manifest and sets the hero for places that have none
 *                (preferring a sourced photo over an AI illustration).
 *
 * Idempotent: uploads skip files already in the upload manifest, DB apply
 * skips assets whose publicId already exists.
 */

const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const prisma = require('../src/core/services/prismaClient');
const cache = require('../src/core/services/cacheHelper');
const { cloudinary, isConfigured } = require('../config/cloudinary');

const DEFAULT_DIR = '/Users/expediton-gotours/Downloads/TravioGhana-68-Places';
const DEFAULT_UPLOADS = path.join(__dirname, '..', 'data', 'place-photo-collection-uploads.jsonl');

function arg(name, fallback = null) {
  const prefix = `--${name}=`;
  const found = process.argv.find((value) => value.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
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

function readUploads(file) {
  const map = new Map();
  if (!fs.existsSync(file)) return map;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const text = line.trim();
    if (!text) continue;
    try {
      const entry = JSON.parse(text);
      if (entry.file) map.set(entry.file, entry);
    } catch { /* ignore a torn final line */ }
  }
  return map;
}

function isAiConcept(record) {
  return /ai/i.test(record.type || '')
    || /generated with openai/i.test(record['source page or archive'] || '');
}

function creditFor(record) {
  if (isAiConcept(record)) return 'AI-generated illustration';
  const source = record['source page or archive'] || '';
  if (source.startsWith('http')) {
    try {
      return new URL(source).hostname.replace(/^www\./, '');
    } catch { /* fall through */ }
  }
  return source || 'Sourced image';
}

function licenseFor(record) {
  if (isAiConcept(record)) return 'Illustrative only';
  return record['archive credit or note'] || null;
}

function rightsStatusFor(record) {
  return isAiConcept(record) ? 'illustrative-only' : 'review';
}

async function uploadOne(localPath, folder, publicId) {
  const options = {
    folder,
    public_id: publicId,
    resource_type: 'image',
    overwrite: false,
    use_filename: false,
    unique_filename: false,
  };
  let lastError;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      return await cloudinary.uploader.upload(localPath, options);
    } catch (error) {
      const message = String(error?.message || '');
      if (/already exists/i.test(message)) {
        const existing = await cloudinary.api.resource(`${folder}/${publicId}`, { resource_type: 'image' });
        return {
          public_id: existing.public_id,
          secure_url: existing.secure_url,
          bytes: existing.bytes,
          width: existing.width,
          height: existing.height,
        };
      }
      lastError = error;
      const http = error?.http_code || error?.error?.http_code || 0;
      const rateLimited = http === 420 || http === 429;
      if (attempt === 4 || (!rateLimited && attempt === 2)) break;
      await new Promise((resolve) => setTimeout(resolve, rateLimited ? attempt * 3000 : attempt * 800));
    }
  }
  throw lastError;
}

function loadItems(dir, manifestPath = path.join(dir, 'manifest.csv')) {
  if (!fs.existsSync(manifestPath)) throw new Error(`Manifest not found: ${manifestPath}`);
  const records = parseCsv(fs.readFileSync(manifestPath, 'utf8'));
  const bySlug = new Map();
  for (const record of records) {
    if (!record.slug || !record.filename) continue;
    const list = bySlug.get(record.slug) || [];
    const ai = isAiConcept(record);
    const base = path.basename(record.filename, path.extname(record.filename))
      .replace(/[^a-zA-Z0-9._-]+/g, '-');
    list.push({
      ...record,
      slug: record.slug,
      isAi: ai,
      publicIdBase: base,
      folder: `places/ghana/${record.slug}`,
      localPath: path.join(dir, record.filename),
    });
    bySlug.set(record.slug, list);
  }
  for (const list of bySlug.values()) {
    // Sourced photos first (stable filename order), then AI illustrations.
    list.sort((a, b) => {
      if (a.isAi !== b.isAi) return a.isAi ? 1 : -1;
      return a.filename.localeCompare(b.filename);
    });
  }
  return bySlug;
}

async function uploadPhase(dir, uploadsFile, manifestPath) {
  if (!isConfigured) throw new Error('Cloudinary is not configured (CLOUDINARY_* env)');
  const bySlug = loadItems(dir, manifestPath);
  const uploads = readUploads(uploadsFile);
  fs.mkdirSync(path.dirname(uploadsFile), { recursive: true });
  const stream = fs.createWriteStream(uploadsFile, { flags: 'a' });
  let uploaded = 0;
  let skipped = 0;
  let missing = 0;

  for (const slug of [...bySlug.keys()].sort()) {
    for (const item of bySlug.get(slug)) {
      if (uploads.has(item.filename)) {
        skipped += 1;
        continue;
      }
      if (!fs.existsSync(item.localPath)) {
        console.log(`  ! missing file ${item.filename}`);
        missing += 1;
        continue;
      }
      const result = await uploadOne(item.localPath, item.folder, item.publicIdBase);
      const entry = {
        file: item.filename,
        slug: item.slug,
        type: item.type,
        publicId: result.public_id,
        url: result.secure_url,
        bytes: result.bytes || fs.statSync(item.localPath).size,
        width: result.width || Number(item.width) || null,
        height: result.height || Number(item.height) || null,
      };
      uploads.set(item.filename, entry);
      stream.write(`${JSON.stringify(entry)}\n`);
      uploaded += 1;
      if ((uploaded + skipped) % 25 === 0) {
        console.log(`[photo-collection] uploaded ${uploaded}, skipped ${skipped}`);
      }
    }
  }
  stream.end();
  console.log(`[photo-collection] upload done: uploaded ${uploaded}, already uploaded ${skipped}, missing ${missing}`);
}

async function applyPhase(dir, uploadsFile, manifestPath, collection) {
  const bySlug = loadItems(dir, manifestPath);
  const uploads = readUploads(uploadsFile);
  const slugs = [...bySlug.keys()].sort();
  const attractions = await prisma.attraction.findMany({
    where: { slug: { in: slugs } },
    select: { id: true, name: true, slug: true, heroImage: true, heroImageSource: true },
  });
  const byAttractionSlug = new Map(attractions.map((row) => [row.slug, row]));
  const missingAttractions = slugs.filter((slug) => !byAttractionSlug.has(slug));
  console.log(`[photo-collection] ${slugs.length} places, matched ${attractions.length}, missing ${missingAttractions.length}`);
  if (missingAttractions.length > 0) {
    throw new Error(`Attractions missing for slugs: ${missingAttractions.join(', ')}`);
  }

  const attractionIds = attractions.map((row) => row.id);
  const existingMedia = await prisma.placeMedia.findMany({
    where: { attractionId: { in: attractionIds } },
    select: { publicId: true, attractionId: true, url: true, sortOrder: true },
  });
  const existingByPublicId = new Map(existingMedia.map((row) => [row.publicId, row]));
  const maxSortByAttraction = new Map();
  for (const row of existingMedia) {
    const current = maxSortByAttraction.get(row.attractionId) || 0;
    maxSortByAttraction.set(row.attractionId, Math.max(current, row.sortOrder || 0));
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fs.mkdirSync(path.join(__dirname, '..', 'data', 'backups'), { recursive: true });
  const backupFile = path.join(__dirname, '..', 'data', 'backups', `place-photo-collection-${collection}-${stamp}.json`);
  fs.writeFileSync(backupFile, JSON.stringify({
    attractions,
    media: existingMedia,
  }, null, 2));
  console.log(`[photo-collection] backup -> ${backupFile}`);

  let created = 0;
  let skipped = 0;
  let missingUploads = 0;
  let heroesSet = 0;

  for (const slug of slugs) {
    const attraction = byAttractionSlug.get(slug);
    const items = bySlug.get(slug);
    let sortOrder = maxSortByAttraction.get(attraction.id) || 0;
    let firstUrl = null;

    for (const item of items) {
      const upload = uploads.get(item.filename);
      if (!upload) {
        console.log(`  ! no upload entry for ${item.filename}`);
        missingUploads += 1;
        continue;
      }
      const publicId = upload.publicId || `${item.folder}/${item.publicIdBase}`;
      if (existingByPublicId.has(publicId)) {
        skipped += 1;
        if (!firstUrl) firstUrl = existingByPublicId.get(publicId).url || upload.url;
        continue;
      }
      sortOrder += 1;
      await prisma.placeMedia.create({
        data: {
          attractionId: attraction.id,
          publicId,
          url: upload.url,
          sourceFile: item.filename,
          kind: 'library',
          credit: creditFor(item),
          license: licenseFor(item),
          rightsStatus: rightsStatusFor(item),
          bytes: upload.bytes || null,
          sortOrder,
          datasetPlace: item.place,
          datasetGroup: item.isAi ? `travio-${collection}-ai-concept` : `travio-${collection}-sourced`,
          mappingStatus: 'matched',
          mappingNotes: item['archive credit or note'] || item['source image or archive path'] || null,
        },
      });
      created += 1;
      if (!firstUrl) firstUrl = upload.url;
    }

    if (firstUrl && !attraction.heroImage) {
      await prisma.attraction.update({
        where: { id: attraction.id },
        data: { heroImage: firstUrl, heroImageSource: `photo-collection-${collection}` },
      });
      heroesSet += 1;
    }
  }

  if (created > 0 || heroesSet > 0) {
    await cache.invalidateKeys(['hp:place:*', 'hp:places:*']);
  }

  console.log('[photo-collection] apply done:', JSON.stringify({
    created,
    skipped,
    missingUploads,
    heroesSet,
  }, null, 1));
}

async function main() {
  const dir = path.resolve(arg('dir', DEFAULT_DIR));
  const uploadsFile = path.resolve(arg('uploads', DEFAULT_UPLOADS));
  const collection = arg('collection', '68');
  const manifestArg = arg('manifest', null);
  const manifestPath = path.resolve(manifestArg || path.join(dir, 'manifest.csv'));
  const doUpload = process.argv.includes('--upload');
  const doApply = process.argv.includes('--apply');
  if (!doUpload && !doApply) {
    console.log('Specify --upload (Cloudinary upload) and/or --apply (DB rows + hero).');
    process.exitCode = 1;
    return;
  }
  if (doUpload) await uploadPhase(dir, uploadsFile, manifestPath);
  if (doApply) await applyPhase(dir, uploadsFile, manifestPath, collection);
}

if (require.main === module) {
  main()
    .catch((error) => {
      console.error(`[photo-collection] failed: ${error.message}`);
      process.exitCode = 1;
    })
    .finally(async () => {
      await prisma.$disconnect();
      process.exit(process.exitCode || 0);
    });
}

module.exports = { parseCsv, isAiConcept, creditFor, licenseFor, rightsStatusFor };
