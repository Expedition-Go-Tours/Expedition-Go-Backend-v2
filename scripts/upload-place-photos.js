#!/usr/bin/env node
/**
 * Upload reviewed place hero images to Cloudinary.
 *
 * Input is a JSON plan generated from places-import-review.csv. This script
 * never changes the database and never publishes a heroImage on the storefront;
 * it only stages reviewed image files under places/ghana/heroes.
 *
 * Usage:
 *   node scripts/upload-place-photos.js --dry-run
 *   node scripts/upload-place-photos.js --limit 2
 *   node scripts/upload-place-photos.js
 *   node scripts/upload-place-photos.js --group Attractions
 */
require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });

const fs = require('fs');
const path = require('path');
const { cloudinary, isConfigured } = require('../config/cloudinary');

// Large 4K JPEGs can take longer than the shared 10s config timeout.
cloudinary.config({ timeout: 120000 });

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_PLAN = '/tmp/place-hero-upload-plan.json';
const DEFAULT_MANIFEST = path.join(ROOT, 'data', 'place-media-uploads.jsonl');

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')
    ? process.argv[i + 1]
    : fallback;
}
function flag(name) {
  return process.argv.includes(`--${name}`);
}

const dryRun = flag('dry-run');
const limit = Math.max(0, Number(arg('limit', '0')) || 0);
const concurrency = Math.min(8, Math.max(1, Number(arg('concurrency', '4')) || 4));
const groupFilter = arg('group', 'all');
const planPath = arg('plan', DEFAULT_PLAN);
const manifestPath = arg('manifest', DEFAULT_MANIFEST);
const folder = arg('folder', 'places/ghana/heroes');
const baseTag = arg('tag', 'place-hero');

function readManifest() {
  if (!fs.existsSync(manifestPath)) return { ids: new Set(), rows: [] };
  const lines = fs.readFileSync(manifestPath, 'utf8').split('\n').filter(Boolean);
  const rows = [];
  for (const line of lines) {
    try { rows.push(JSON.parse(line)); } catch { /* ignore a torn final line */ }
  }
  return { ids: new Set(rows.map((r) => r.publicId).filter(Boolean)), rows };
}

function appendManifest(entry) {
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.appendFileSync(manifestPath, `${JSON.stringify(entry)}\n`);
}

function mib(bytes) {
  return (Number(bytes || 0) / 1024 / 1024).toFixed(2);
}

async function uploadOne(item) {
  const source = item.sourceFile;
  if (!fs.existsSync(source)) throw new Error(`Source file missing: ${source}`);
  const options = {
    folder,
    public_id: item.publicId,
    resource_type: 'image',
    overwrite: false,
    use_filename: false,
    unique_filename: false,
    tags: [baseTag, 'ghana', item.group === 'Fun-Places' ? 'fun-place' : 'attraction'],
  };
  let result;
  try {
    result = await cloudinary.uploader.upload(source, options);
  } catch (err) {
    if (/already exists/i.test(String(err.message || ''))) {
      const existing = await cloudinary.api.resource(`${folder}/${item.publicId}`, { resource_type: 'image' });
      return {
        skipped: true,
        publicId: existing.public_id,
        url: existing.secure_url,
        bytes: existing.bytes,
        width: existing.width,
        height: existing.height,
        format: existing.format,
        version: existing.version,
      };
    }
    throw err;
  }
  return {
    skipped: false,
    publicId: result.public_id,
    url: result.secure_url,
    bytes: result.bytes,
    width: result.width,
    height: result.height,
    format: result.format,
    version: result.version,
  };
}

async function main() {
  if (!isConfigured) throw new Error('Cloudinary credentials are not configured');
  if (!fs.existsSync(planPath)) throw new Error(`Plan not found: ${planPath}`);
  const all = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  if (!Array.isArray(all) || all.length === 0) throw new Error('Plan is empty');

  const manifest = readManifest();
  // Manifest entries store the full Cloudinary public ID (folder + slug);
  // plan entries store only the slug. Compare both so a re-run is resumable.
  const fullPublicId = (item) => `${folder}/${item.publicId}`;
  let items = all.filter(
    (item) => !manifest.ids.has(fullPublicId(item)) && !manifest.ids.has(item.publicId)
  );
  if (groupFilter !== 'all') items = items.filter((item) => item.group === groupFilter);
  const totalBytes = items.reduce((sum, item) => sum + Number(item.bytes || 0), 0);
  const selected = limit > 0 ? items.slice(0, limit) : items;

  console.log(JSON.stringify({
    mode: dryRun ? 'dry-run' : 'upload',
    plan: planPath,
    manifest: manifestPath,
    folder,
    alreadyManifested: all.length - items.length,
    batchCount: selected.length,
    batchMiB: mib(selected.reduce((sum, item) => sum + Number(item.bytes || 0), 0)),
    totalRemainingCount: items.length,
    totalRemainingMiB: mib(totalBytes),
    groupFilter,
    limit,
    concurrency,
  }, null, 2));

  if (selected.length === 0) {
    console.log('Nothing to upload.');
    return { uploaded: 0, skipped: 0, failed: 0 };
  }

  if (dryRun) {
    for (const item of selected.slice(0, 20)) {
      console.log(`DRY  ${item.datasetPlace}  ${folder}/${item.publicId}  ${mib(item.bytes)} MiB  ${item.sourceRel}`);
    }
    if (selected.length > 20) console.log(`... ${selected.length - 20} more`);
    return { uploaded: 0, skipped: 0, failed: 0, dryRun: true };
  }

  let cursor = 0;
  let uploaded = 0;
  let skipped = 0;
  let failed = 0;
  const urls = [];

  async function runner() {
    while (true) {
      const index = cursor++;
      if (index >= selected.length) return;
      const item = selected[index];
      try {
        const result = await uploadOne(item);
        const entry = {
          sourceFile: item.sourceRel,
          publicId: result.publicId,
          url: result.url,
          bytes: result.bytes,
          resourceType: 'image',
          uploadedAt: new Date().toISOString(),
          datasetPlace: item.datasetPlace,
          group: item.group,
          matchedAttractionId: item.matchedAttractionId,
          width: result.width,
          height: result.height,
          format: result.format,
          version: result.version,
          skipped: result.skipped,
        };
        appendManifest(entry);
        urls.push(result.url);
        if (result.skipped) skipped += 1; else uploaded += 1;
        console.log(`[${index + 1}/${selected.length}] ${result.skipped ? 'SKIP' : 'OK'} ${item.datasetPlace} -> ${result.url}`);
      } catch (err) {
        failed += 1;
        console.error(`[${index + 1}/${selected.length}] FAIL ${item.datasetPlace}: ${err.message}`);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, selected.length) }, runner));

  console.log(JSON.stringify({ uploaded, skipped, failed, manifestPath, sampleUrls: urls.slice(0, 5) }, null, 2));
  if (failed > 0) process.exitCode = 1;
  return { uploaded, skipped, failed };
}

main().catch((err) => {
  console.error('UPLOAD FAILED:', err.message);
  process.exit(1);
});
