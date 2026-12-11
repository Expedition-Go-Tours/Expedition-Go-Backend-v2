#!/usr/bin/env node
/**
 * Backfill the Tripadvisor snapshot on AttractionVisitInfo.
 *
 * The storefront's "Why travellers love this" block needs three columns that
 * the full directory merge never reached on this database: the rating, the
 * review count and — new — the listing URL the "Read on Tripadvisor" action
 * points at.
 *
 * `merge-ghana-places-directory.js` refuses to run while the directory and the
 * Attraction table have drifted (the export also carries tours and restaurants
 * that were never Attraction rows), and that gate must stay: it writes every
 * visit field at once. This script is the narrow, safe alternative — it writes
 * ONLY the three Tripadvisor columns, upserts a row when one is missing, and
 * never touches phone, hours, notes or social links.
 *
 * Dry run by default. Idempotent: source values overwrite, missing values are
 * left alone, so a re-run after the next directory export is the update path.
 *
 * Usage:
 *   node scripts/backfill-place-tripadvisor.js --file=~/Downloads/Ghana-Places-Current-Directory.json
 *   node scripts/backfill-place-tripadvisor.js --file=... --apply
 */

const path = require('path');
const fs = require('fs');
const dotenv = require('dotenv');
dotenv.config({ path: './.env' });

const prisma = require('../src/core/services/prismaClient');

/** Same join key the directory merge uses, so both stay consistent. */
function normaliseName(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function cleanString(value) {
  if (value == null) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function cleanFloat(value) {
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? n : null;
}

function cleanInt(value) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : null;
}

/**
 * One place can appear twice in the export (a curated record plus a raw
 * listing). Group on the curated name, curated record last, and merge every
 * non-empty field — the same rule the full merge applies.
 */
function mergeDirectory(places) {
  const groups = new Map();
  for (const record of places) {
    const key = normaliseName(record.curatedName || record.name);
    if (!key) continue;
    const group = groups.get(key) || { key, records: [] };
    group.records.push(record);
    groups.set(key, group);
  }

  const merged = new Map();
  for (const [key, group] of groups) {
    const ordered = [...group.records].sort(
      (a, b) => Number(Boolean(a.curatedIds)) - Number(Boolean(b.curatedIds)),
    );
    const fields = {};
    for (const record of ordered) {
      for (const [field, value] of Object.entries(record)) {
        if (value != null && String(value).trim() !== '') fields[field] = value;
      }
    }
    merged.set(key, fields);
  }
  return merged;
}

async function main() {
  const apply = process.argv.includes('--apply');
  const fileArg = process.argv.find((arg) => arg.startsWith('--file='));
  const positional = process.argv.slice(2).find((arg) => !arg.startsWith('--'));
  const filePath = path.resolve(
    fileArg
      ? fileArg.slice('--file='.length).replace(/^~(?=$|\/)/, process.env.HOME || '~')
      : positional || path.join(process.env.HOME || '.', 'Downloads', 'Ghana-Places-Current-Directory.json'),
  );

  if (!fs.existsSync(filePath)) {
    throw new Error(`Directory file not found: ${filePath}\nPass --file=<path to Ghana-Places-Current-Directory.json>`);
  }

  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const places = Array.isArray(raw) ? raw : raw.places || [];
  console.log(`[tripadvisor] directory: ${filePath}`);
  console.log(`[tripadvisor] mode: ${apply ? 'APPLY' : 'dry run'}`);
  console.log(`[tripadvisor] ${places.length} records`);

  const directory = mergeDirectory(places);

  const attractions = await prisma.attraction.findMany({
    where: { status: 'ACTIVE' },
    select: { id: true, name: true, slug: true },
  });

  const rows = [];
  const unmatched = [];
  for (const attraction of attractions) {
    const record = directory.get(normaliseName(attraction.name));
    const data = record
      ? {
        tripadvisorRating: cleanFloat(record.tripadvisorRating),
        tripadvisorReviewCount: cleanInt(record.tripadvisorReviewCount),
        tripadvisorUrl: cleanString(record.tripadvisorUrl),
      }
      : null;

    // Drop nulls so an update never blanks a value the directory omitted.
    const fields = data
      ? Object.fromEntries(Object.entries(data).filter(([, value]) => value != null))
      : {};

    if (Object.keys(fields).length === 0) {
      unmatched.push(attraction.name);
      continue;
    }
    rows.push({ attraction, fields });
  }

  const withUrl = rows.filter((row) => row.fields.tripadvisorUrl).length;
  const withRating = rows.filter((row) => row.fields.tripadvisorRating != null).length;
  const both = rows.filter(
    (row) => row.fields.tripadvisorUrl && row.fields.tripadvisorRating != null,
  ).length;

  console.log(`[tripadvisor] ${attractions.length} active attractions`);
  console.log(`[tripadvisor] will write: ${rows.length}`);
  console.log(`[tripadvisor]   with listing URL: ${withUrl}`);
  console.log(`[tripadvisor]   with rating:      ${withRating}`);
  console.log(`[tripadvisor]   with both:        ${both}`);
  console.log(`[tripadvisor] no snapshot: ${unmatched.length}`);

  if (!apply) {
    const sample = rows.find((row) => row.fields.tripadvisorUrl && row.fields.tripadvisorRating != null) || rows[0];
    if (sample) {
      console.log(`[tripadvisor] sample: ${sample.attraction.name}`);
      console.log(JSON.stringify(sample.fields, null, 2));
    }
    console.log('[tripadvisor] dry run — rerun with --apply to write');
    return;
  }

  let written = 0;
  for (const row of rows) {
    await prisma.attractionVisitInfo.upsert({
      where: { attractionId: row.attraction.id },
      create: { attractionId: row.attraction.id, ...row.fields },
      update: row.fields,
    });
    written += 1;
  }
  console.log(`[tripadvisor] wrote ${written} visit-info rows`);
}

main().catch((err) => {
  console.error('[tripadvisor] failed:', err.message);
  process.exitCode = 1;
});
