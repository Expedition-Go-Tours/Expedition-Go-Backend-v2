#!/usr/bin/env node
/**
 * Merge the Ghana Places Directory into Attraction.visitInfo (AttractionVisitInfo).
 *
 * The rebuilt Places catalogue only carries name/about/region/category/photos.
 * The directory export adds the visit layer the detail page was missing:
 * phone, website, address, opening hours, social links, editorial notes and
 * the Tripadvisor listing. Records are joined on the directory's curated layer
 * (`curatedName`), which maps 1:1 to the 194 curated Attraction rows.
 *
 * Usage:
 *   node scripts/merge-ghana-places-directory.js --file=~/Downloads/Ghana-Places-Current-Directory.json
 *   node scripts/merge-ghana-places-directory.js --file=... --apply
 *
 * Dry run by default. Safe to re-run: source values overwrite, fields the
 * source is missing are left untouched, and the script aborts unless every
 * curated directory record matches exactly one Attraction.
 */

const path = require('path');
const fs = require('fs');
const dotenv = require('dotenv');
dotenv.config({ path: './.env' });

const prisma = require('../src/core/services/prismaClient');

const SOCIAL_KEYS = ['facebook', 'instagram', 'tiktok', 'youtube', 'x', 'linkedin'];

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

function cleanDate(value) {
  const text = cleanString(value);
  if (!text) return null;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

function loadDirectory(filePath) {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const places = Array.isArray(raw) ? raw : raw.places;
  if (!Array.isArray(places)) {
    throw new Error(`Unrecognised directory shape in ${filePath}: expected { places: [...] }`);
  }
  return {
    checkedOn: cleanString(raw.checkedOn) || cleanString(places[0]?.checkedOn),
    places,
  };
}

/** Directory record for one curated place, reduced to the columns we store. */
function toVisitInfo(record) {
  const social = record.socialMedia || {};
  const data = {
    phone: cleanString(record.phone) || cleanString(record.alternativePhone),
    alternativePhone: cleanString(record.phone) ? cleanString(record.alternativePhone) : null,
    email: cleanString(record.email),
    website: cleanString(record.website),
    address: cleanString(record.address),
    postalCode: cleanString(record.postalCode),
    googleMapsUrl: cleanString(record.googleMapsUrl),

    hours: cleanString(record.hours),
    alternativeHours: cleanString(record.alternativeHours),
    hoursAdvisory: cleanString(record.hoursAdvisory),
    hoursStatus: cleanString(record.hoursStatus),

    background: cleanString(record.background),
    visitorNotes: cleanString(record.visitorNotes),
    accessNote: cleanString(record.accessNote),
    bookingNotes: cleanString(record.bookingNotes),

    tripadvisorRating: cleanFloat(record.tripadvisorRating),
    tripadvisorReviewCount: cleanInt(record.tripadvisorReviewCount),
    tripadvisorUrl: cleanString(record.tripadvisorUrl),

    curatedId: Array.isArray(record.curatedIds) ? cleanString(record.curatedIds[0]) : cleanString(record.curatedIds),
    directoryCheckedOn: cleanDate(record.checkedOn),
  };

  for (const key of SOCIAL_KEYS) {
    const value = cleanString(social[key]);
    if (value) data[key] = value;
  }

  // Drop every null so an update never blanks a field the directory omitted.
  return Object.fromEntries(Object.entries(data).filter(([, value]) => value != null));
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

  console.log(`[merge] directory: ${filePath}`);
  console.log(`[merge] mode: ${apply ? 'APPLY' : 'dry run'}`);

  const { checkedOn, places } = loadDirectory(filePath);
  console.log(`[merge] ${places.length} records, checkedOn=${checkedOn || 'unknown'}`);

  // One place can appear twice (a curated record plus a raw listing — "Cape
  // Coast Castle"). Group by name and merge non-null fields, curated record
  // last so it wins conflicts.
  const groups = new Map();
  for (const record of places) {
    const key = normaliseName(record.curatedName || record.name);
    if (!key) continue;
    const group = groups.get(key) || { key, name: record.curatedName || record.name, records: [] };
    group.records.push(record);
    groups.set(key, group);
  }
  const byName = new Map();
  for (const [key, group] of groups) {
    const ordered = [...group.records].sort(
      (a, b) => Number(Boolean(a.curatedIds)) - Number(Boolean(b.curatedIds)),
    );
    const merged = {};
    for (const record of ordered) {
      for (const [field, value] of Object.entries(record)) {
        if (value != null && String(value).trim() !== '') merged[field] = value;
      }
    }
    byName.set(key, merged);
  }
  console.log(`[merge] ${byName.size} distinct places`);

  const attractions = await prisma.attraction.findMany({
    where: { status: 'ACTIVE' },
    select: { id: true, name: true, slug: true },
  });
  console.log(`[merge] ${attractions.length} active attractions`);

  const matched = new Map(); // attractionId -> { attraction, record }
  const unmatchedAttractions = [];
  for (const attraction of attractions) {
    const record = byName.get(normaliseName(attraction.name));
    if (record) matched.set(attraction.id, { attraction, record });
    else unmatchedAttractions.push(attraction.name);
  }

  const matchedNames = new Set([...matched.values()].map(({ attraction }) => normaliseName(attraction.name)));
  const unmatchedRecords = [...byName.entries()]
    .filter(([key]) => !matchedNames.has(key))
    .map(([, record]) => record.curatedName || record.name);

  console.log(`[merge] matched ${matched.size} / ${byName.size} directory places`);
  if (unmatchedAttractions.length > 0) {
    console.log(`[merge] attractions with no directory record (${unmatchedAttractions.length}): ${unmatchedAttractions.slice(0, 10).join(' | ')}${unmatchedAttractions.length > 10 ? ' …' : ''}`);
  }
  if (unmatchedRecords.length > 0) {
    console.log(`[merge] directory records with no attraction (${unmatchedRecords.length}): ${unmatchedRecords.slice(0, 10).join(' | ')}${unmatchedRecords.length > 10 ? ' …' : ''}`);
  }

  if (matched.size !== byName.size) {
    throw new Error(
      `Refusing to write: ${matched.size} of ${byName.size} directory places matched. ` +
        'The directory and the Attraction table have drifted — run ' +
        'scripts/import-ghana-places-directory.js first.',
    );
  }

  const rows = [...matched.values()].map(({ attraction, record }) => ({
    attractionId: attraction.id,
    attractionName: attraction.name,
    data: toVisitInfo(record),
  }));

  // Fill report — what the detail page will actually be able to render.
  const fields = [
    'phone', 'email', 'website', 'address', 'hours', 'background',
    'visitorNotes', 'accessNote', 'bookingNotes', 'tripadvisorRating',
    'tripadvisorUrl',
    'facebook', 'instagram', 'tiktok', 'youtube', 'x', 'linkedin',
  ];
  console.log('[merge] field coverage:');
  for (const field of fields) {
    const count = rows.filter((row) => row.data[field] != null).length;
    console.log(`  ${field.padEnd(20)} ${String(count).padStart(3)} / ${rows.length}`);
  }

  if (!apply) {
    const sample = rows.find((row) => row.data.hours && row.data.phone) || rows[0];
    console.log(`[merge] sample: ${sample.attractionName}`);
    console.log(JSON.stringify(sample.data, null, 2));
    console.log('[merge] dry run — rerun with --apply to write');
    return;
  }

  let written = 0;
  for (const row of rows) {
    await prisma.attractionVisitInfo.upsert({
      where: { attractionId: row.attractionId },
      create: { attractionId: row.attractionId, ...row.data },
      update: row.data,
    });
    written += 1;
  }
  console.log(`[merge] wrote ${written} visit-info rows`);
}

main()
  .catch((error) => {
    console.error(`[merge] failed: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
