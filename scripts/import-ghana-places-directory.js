#!/usr/bin/env node
/**
 * Import the full Ghana Places Current Directory (1,214 records) as Places.
 *
 * The original catalogue rebuild only took the 4K archive's 194 curated
 * attractions; the current directory is the complete places layer — every
 * record already carries name/town/region/category/about plus checked contact
 * details. This script creates the missing Attraction rows and backfills
 * coordinates/ratings on rows that exist but lack them. It never overwrites
 * data that is already present, so it is safe to re-run after each export.
 *
 * Visit info (hours, contact, notes) is NOT written here — run
 * `scripts/merge-ghana-places-directory.js --apply` afterwards; that script
 * owns the directory → AttractionVisitInfo mapping.
 *
 * Usage:
 *   node scripts/import-ghana-places-directory.js --file=~/Downloads/Ghana-Places-Current-Directory.json
 *   node scripts/import-ghana-places-directory.js --file=... --apply
 */

const path = require('path');
const fs = require('fs');
const dotenv = require('dotenv');
dotenv.config({ path: './.env' });

const prisma = require('../src/core/services/prismaClient');

const REGION_PRIORITY = {
  'Greater Accra': 'Very High', Ashanti: 'High', Central: 'High',
  Western: 'Medium', Eastern: 'Medium', Volta: 'Medium', Bono: 'Medium',
  Northern: 'Medium', Oti: 'Medium', 'Bono East': 'Medium',
  Ahafo: 'Standard', Savannah: 'Standard', 'North East': 'Standard',
  'Upper East': 'Standard', 'Upper West': 'Standard', 'Western North': 'Standard',
};

function normaliseName(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function slugify(name) {
  return String(name || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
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

function cleanRegion(value) {
  const text = cleanString(value);
  return text ? text.replace(/\s+Region$/i, '').trim() : null;
}

/**
 * The directory holds both a curated record and a raw listing for some places
 * ("Cape Coast Castle" appears twice). One place = one row: group by name and
 * let non-null fields merge, curated record last so it wins conflicts.
 */
function groupByName(records) {
  const groups = new Map();
  for (const record of records) {
    const key = normaliseName(record.curatedName || record.name);
    if (!key) continue;
    const group = groups.get(key) || { key, records: [] };
    group.records.push(record);
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => {
    const ordered = [...group.records].sort(
      (a, b) => Number(Boolean(a.curatedIds)) - Number(Boolean(b.curatedIds)),
    );
    const merged = {};
    for (const record of ordered) {
      for (const [field, value] of Object.entries(record)) {
        if (value != null && String(value).trim() !== '') merged[field] = value;
      }
    }
    return { key: group.key, merged, duplicates: group.records.length };
  });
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

  console.log(`[import] directory: ${filePath}`);
  console.log(`[import] mode: ${apply ? 'APPLY' : 'dry run'}`);

  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const records = Array.isArray(raw) ? raw : raw.places;
  const groups = groupByName(records);
  const dupes = groups.filter((g) => g.duplicates > 1).length;
  console.log(`[import] ${records.length} records → ${groups.length} distinct places (${dupes} with duplicate rows)`);

  const existing = await prisma.attraction.findMany({
    select: { id: true, name: true, slug: true, latitude: true, longitude: true, avgRating: true },
  });
  const byName = new Map(existing.map((row) => [normaliseName(row.name), row]));
  const usedSlugs = new Set(existing.map((row) => row.slug));

  const create = [];
  const enrich = [];
  for (const group of groups) {
    const match = byName.get(group.key);
    const row = {
      name: cleanString(group.merged.curatedName || group.merged.name),
      town: cleanString(group.merged.town),
      region: cleanRegion(group.merged.region),
      category: cleanString(group.merged.category),
      about: cleanString(group.merged.about),
      latitude: cleanFloat(group.merged.latitude),
      longitude: cleanFloat(group.merged.longitude),
      avgRating: cleanFloat(group.merged.tripadvisorRating),
    };
    if (match) {
      const fills = {};
      if (match.latitude == null && row.latitude != null) fills.latitude = row.latitude;
      if (match.longitude == null && row.longitude != null) fills.longitude = row.longitude;
      if (match.avgRating == null && row.avgRating != null) fills.avgRating = row.avgRating;
      if (Object.keys(fills).length > 0) enrich.push({ id: match.id, name: match.name, fills });
      continue;
    }
    let slug = slugify(row.name);
    while (usedSlugs.has(slug)) slug = `${slug}-${usedSlugs.size}`;
    usedSlugs.add(slug);
    create.push({
      name: row.name,
      slug,
      town: row.town,
      region: row.region,
      category: row.category,
      about: row.about,
      latitude: row.latitude,
      longitude: row.longitude,
      avgRating: row.avgRating,
      priority: REGION_PRIORITY[row.region] || 'Standard',
      placeType: null,
      status: 'ACTIVE',
    });
  }

  console.log(`[import] to create: ${create.length} | to enrich (coords/rating gaps): ${enrich.length}`);
  const coverage = ['town', 'region', 'category', 'about', 'latitude', 'avgRating'];
  for (const field of coverage) {
    console.log(`  ${field.padEnd(10)} ${create.filter((row) => row[field] != null).length} / ${create.length}`);
  }
  const sample = create.slice(0, 5);
  for (const row of sample) console.log(`  + ${row.name} (${row.town || '—'}, ${row.region || '—'}) [${row.category || '—'}]`);

  if (!apply) {
    console.log('[import] dry run — rerun with --apply to write');
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join('data', 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const backupFile = path.join(backupDir, `places-directory-import-${stamp}.json`);
  const [attractions, visitInfo] = await Promise.all([
    prisma.attraction.findMany(),
    prisma.attractionVisitInfo.findMany(),
  ]);
  fs.writeFileSync(backupFile, JSON.stringify({ attractions, visitInfo }, null, 2));
  console.log(`[import] backup: ${attractions.length} attractions + ${visitInfo.length} visit-info → ${backupFile}`);

  let created = 0;
  for (const row of create) {
    await prisma.attraction.create({ data: row });
    created += 1;
    if (created % 200 === 0) console.log(`[import] created ${created} / ${create.length}`);
  }
  let enriched = 0;
  for (const item of enrich) {
    await prisma.attraction.update({ where: { id: item.id }, data: item.fills });
    enriched += 1;
  }
  console.log(`[import] created ${created} places, enriched ${enriched}`);
  console.log('[import] next: node scripts/merge-ghana-places-directory.js --file=... --apply');
}

main()
  .catch((error) => {
    console.error(`[import] failed: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
