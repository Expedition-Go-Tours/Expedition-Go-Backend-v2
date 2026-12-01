#!/usr/bin/env node
/**
 * Upload the Ghana restaurant photo collection to Cloudinary.
 *
 * The December crawl (`data/restaurant-photos-index-2026-12-01.csv`) carries
 * every gallery photo per Tripadvisor listing — 7,014 JPEGs across 691
 * listings — with the source page and image URL recorded for attribution.
 * The files land in the same `restaurants/ghana/` folder the November primary
 * photos used, named `{listingId}-{photoHash}` (the hash is the photo id the
 * crawler took from the source image URL), so an upload is deterministic.
 *
 * Idempotent and resumable:
 *   - `overwrite: false` means an already-uploaded asset is never replaced;
 *   - every success is appended to a JSONL manifest, and re-runs skip rows
 *     already recorded there — an interrupted run continues where it stopped.
 *
 * Usage:
 *   node --env-file=.env scripts/upload-restaurant-photos.js \
 *     --photos-dir /path/to/ghana-rest-photos-merged \
 *     [--index data/restaurant-photos-index-2026-12-01.csv] \
 *     [--manifest data/restaurant-photo-uploads.jsonl] \
 *     [--concurrency 8] [--limit 20] [--dry-run]
 */

const path = require('path');
const fs = require('fs');
const readline = require('readline');
const dotenv = require('dotenv');
dotenv.config({ path: './.env' });

const { cloudinary, isConfigured } = require('../config/cloudinary');

const DEFAULT_INDEX = path.join('data', 'restaurant-photos-index-2026-12-01.csv');
const DEFAULT_MANIFEST = path.join('data', 'restaurant-photo-uploads.jsonl');
const FOLDER = 'restaurants/ghana';

function parseArgs(argv) {
  const args = {
    index: DEFAULT_INDEX,
    manifest: DEFAULT_MANIFEST,
    photosDir: null,
    concurrency: 8,
    limit: Infinity,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--index') args.index = argv[++i];
    else if (a === '--manifest') args.manifest = argv[++i];
    else if (a === '--photos-dir') args.photosDir = argv[++i];
    else if (a === '--concurrency') args.concurrency = Math.max(1, Number(argv[++i]) || 8);
    else if (a === '--limit') args.limit = Math.max(1, Number(argv[++i]) || Infinity);
    else if (a === '--dry-run') args.dryRun = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!args.photosDir) throw new Error('--photos-dir is required (the extracted Photos/ tree)');
  return args;
}

/**
 * Minimal quote-aware CSV parse. The photo index is flat CSV, but source
 * URLs can contain commas inside quoted fields — never split naively.
 */
function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i += 1; } else inQuotes = false;
      } else cur += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

/** `Name - City [123] - 2e5d4157.jpg` -> `2e5d4157` (the source photo id). */
function photoHashFromFilename(jpegPath) {
  const base = path.basename(jpegPath, '.jpg');
  const idx = base.lastIndexOf(' - ');
  return idx === -1 ? base : base.slice(idx + 3);
}

function publicIdFor(row) {
  return `${row.ID}-${photoHashFromFilename(row.JPEG)}`;
}

/** Versionless delivery URL so the payload survives any later re-upload. */
function deliveryUrl(publicId) {
  return `https://res.cloudinary.com/dfpagrtoy/image/upload/${FOLDER}/${publicId}.jpg`;
}

async function readIndex(indexFile) {
  const rows = [];
  const rl = readline.createInterface({
    input: fs.createReadStream(indexFile, 'utf-8'),
    crlfDelay: Infinity,
  });
  let header = null;
  for await (const line of rl) {
    if (!line.trim()) continue;
    const cols = parseCsvLine(line.replace(/^\uFEFF/, ''));
    if (!header) { header = cols; continue; }
    const row = {};
    header.forEach((h, i) => { row[h] = cols[i] ?? ''; });
    rows.push(row);
  }
  return rows;
}

/** Set of `listingId-photoHash` keys already uploaded per the manifest. */
function readManifest(manifestFile) {
  const done = new Set();
  if (!fs.existsSync(manifestFile)) return done;
  for (const line of fs.readFileSync(manifestFile, 'utf-8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      if (rec.key) done.add(rec.key);
    } catch { /* ignore a torn trailing line from an interrupted run */ }
  }
  return done;
}

function appendManifest(manifestFile, rec) {
  fs.appendFileSync(manifestFile, `${JSON.stringify(rec)}\n`);
}

async function uploadOne(row, photosDir) {
  const file = path.join(photosDir, row.JPEG);
  const publicId = publicIdFor(row);
  const key = `${row.ID}-${photoHashFromFilename(row.JPEG)}`;

  if (!fs.existsSync(file)) {
    return { key, ok: false, reason: `missing file: ${row.JPEG}` };
  }

  try {
    const res = await cloudinary.uploader.upload(file, {
      folder: FOLDER,
      public_id: publicId,
      overwrite: false,
      unique_filename: false,
      use_filename: false,
      resource_type: 'image',
    });
    return { key, ok: true, url: res.secure_url.replace(/\/v\d+\//, '/') };
  } catch (err) {
    // Re-runs can race the manifest: the asset exists but wasn't recorded.
    // Treat that as success — the deterministic public_id is what matters.
    const msg = String(err?.error?.message || err?.message || err);
    if (/already exists/i.test(msg)) {
      return { key, ok: true, url: deliveryUrl(publicId), reused: true };
    }
    return { key, ok: false, reason: msg };
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (!args.dryRun && !isConfigured) {
    console.error('[photo-upload] Cloudinary is not configured. Set CLOUDINARY_* in .env.');
    process.exit(1);
  }

  const rows = await readIndex(args.index);
  const done = readManifest(args.manifest);
  const pending = rows
    .map((row) => ({ row, key: `${row.ID}-${photoHashFromFilename(row.JPEG)}` }))
    .filter(({ key }) => !done.has(key))
    .slice(0, args.limit);

  console.log(`[photo-upload] ${rows.length} indexed photos, ${done.size} already uploaded, ${pending.length} to go`);

  if (args.dryRun) {
    for (const { row, key } of pending.slice(0, 20)) {
      console.log(`  would upload ${key} <- ${row.JPEG}`);
    }
    return;
  }

  let uploaded = 0;
  let failed = 0;
  const queue = [...pending];

  async function worker() {
    for (;;) {
      const item = queue.shift();
      if (!item) return;
      const result = await uploadOne(item.row, args.photosDir);
      if (result.ok) {
        appendManifest(args.manifest, {
          key: result.key,
          listingId: item.row.ID,
          restaurant: item.row.Restaurant,
          city: item.row.City,
          source: item.row.Source,
          sourcePage: item.row['Source page'],
          imageUrl: item.row['Image URL'],
          jpeg: item.row.JPEG,
          url: result.url,
          reused: Boolean(result.reused),
          uploadedAt: new Date().toISOString(),
        });
        uploaded += 1;
      } else {
        failed += 1;
        console.error(`[photo-upload] FAILED ${item.key}: ${result.reason}`);
      }
      if ((uploaded + failed) % 50 === 0) {
        console.log(`[photo-upload] ${uploaded + failed}/${pending.length} processed (${uploaded} ok, ${failed} failed)`);
      }
    }
  }

  await Promise.all(Array.from({ length: args.concurrency }, worker));
  console.log(`[photo-upload] done: ${uploaded} uploaded, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('[photo-upload] fatal:', err);
  process.exit(1);
});
