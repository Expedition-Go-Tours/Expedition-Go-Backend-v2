#!/usr/bin/env node
/**
 * Import the official TravioGhana 356-place catalogue classification into
 * Attraction (listingGroup, primaryCategory, placeType). Idempotent: rows whose
 * values already match are skipped; --dry-run reports without writing.
 *
 * Lives under src/ so the production platform-api image (which excludes
 * scripts/ from the Docker build context) can run it during the release
 * migration job.
 */
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const defaultPrisma = require('./prismaClient');

const CSV_PATH = path.resolve(__dirname, '../data/places-categorisation.csv');

// Two official catalogue names differ by a small spelling/qualifier from the
// existing Attraction rows. Keep the mapping explicit so the import is strict.
const NAME_ALIASES = new Map([
  ['cape three points and lighthouse', 'Cape Three Points'],
  ['gallerie saõk', 'Gallerie Sqok'],
]);

function normalizeName(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

/** RFC-4180-style parser (quoted fields, escaped quotes, CRLF/LF). */
function parseCsv(text) {
  const input = String(text || '').replace(/^\uFEFF/, '');
  const records = [];
  let record = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];
    if (inQuotes) {
      if (char === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') {
      inQuotes = true;
    } else if (char === ',') {
      record.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && input[i + 1] === '\n') i += 1;
      record.push(field);
      field = '';
      if (record.some((value) => value.length > 0)) records.push(record);
      record = [];
    } else {
      field += char;
    }
  }
  record.push(field);
  if (record.some((value) => value.length > 0)) records.push(record);

  if (records.length === 0) return [];
  const headers = records[0].map((header) => header.trim());
  return records.slice(1).map((row) => {
    const object = {};
    headers.forEach((header, index) => {
      object[header] = (row[index] ?? '').trim();
    });
    return object;
  });
}

function readCatalogueCsv(csvPath = CSV_PATH) {
  const text = fs.readFileSync(csvPath, 'utf8');
  return parseCsv(text)
    .map((row) => ({
      name: String(row.Place || '').trim(),
      listingGroup: String(row['Listing Group'] || '').trim(),
      primaryCategory: String(row['Primary Category'] || '').trim(),
      placeType: String(row['Place Type'] || '').trim(),
    }))
    .filter((row) => row.name);
}

async function importPlacesCategorisation({
  client = defaultPrisma,
  csvPath = CSV_PATH,
  dryRun = false,
} = {}) {
  const rows = readCatalogueCsv(csvPath);
  const existing = await client.attraction.findMany({
    select: {
      id: true,
      name: true,
      listingGroup: true,
      primaryCategory: true,
      placeType: true,
    },
  });
  const byName = new Map(existing.map((row) => [normalizeName(row.name), row]));

  const updates = [];
  const unmatched = [];
  let matched = 0;
  let unchanged = 0;

  for (const row of rows) {
    const aliasName = NAME_ALIASES.get(normalizeName(row.name));
    const target =
      byName.get(normalizeName(row.name)) ||
      (aliasName ? byName.get(normalizeName(aliasName)) : null);
    if (!target) {
      unmatched.push(row.name);
      continue;
    }
    matched += 1;
    const next = {
      listingGroup: row.listingGroup || null,
      primaryCategory: row.primaryCategory || null,
      placeType: row.placeType || null,
    };
    if (
      target.listingGroup === next.listingGroup &&
      target.primaryCategory === next.primaryCategory &&
      target.placeType === next.placeType
    ) {
      unchanged += 1;
      continue;
    }
    updates.push({ id: target.id, ...next });
  }

  if (!dryRun && updates.length > 0) {
    const chunkSize = 50;
    for (let index = 0; index < updates.length; index += chunkSize) {
      const chunk = updates.slice(index, index + chunkSize);
      await client.$transaction(
        chunk.map(({ id, ...data }) =>
          client.attraction.update({ where: { id }, data }),
        ),
      );
    }
  }

  return {
    total: rows.length,
    matched,
    updated: dryRun ? 0 : updates.length,
    pending: dryRun ? updates.length : 0,
    unchanged,
    unmatched,
  };
}

async function runImportCli(argv = process.argv.slice(2), { client = defaultPrisma } = {}) {
  const dryRun = argv.includes('--dry-run');
  const strict = argv.includes('--strict');
  const summary = await importPlacesCategorisation({ client, dryRun });
  console.log(JSON.stringify({ dryRun, strict, ...summary }, null, 2));
  if (strict && summary.unmatched.length > 0) {
    throw new Error(`Unmatched catalogue places: ${summary.unmatched.join(', ')}`);
  }
  return summary;
}

if (require.main === module) {
  runImportCli()
    .then(() => defaultPrisma.$disconnect().catch(() => {}))
    .then(() => process.exit(0))
    .catch(async (err) => {
      console.error('[import-places-categorisation] failed:', err.message);
      await defaultPrisma.$disconnect().catch(() => {});
      process.exit(1);
    });
}

module.exports = {
  CSV_PATH,
  NAME_ALIASES,
  parseCsv,
  readCatalogueCsv,
  importPlacesCategorisation,
  runImportCli,
};
