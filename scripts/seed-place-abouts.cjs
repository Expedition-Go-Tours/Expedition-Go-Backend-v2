#!/usr/bin/env node
/**
 * Seed place descriptions ("abouts") from the Explore Ghana by Region booklet.
 *
 * The catalogue rebuild left 120 of 231 places with no description and 111
 * carrying text scraped off the old Tripadvisor rows. The booklet has a
 * purpose-written paragraph for every one of the 231, so this fills the gaps
 * and replaces the scraped copy in the same pass.
 *
 * Input: data/place-abouts.json — {slug, name, region, sourceIndex, about} per
 *        place, extracted from TravioGhana-Explore-Ghana-by-Region.pdf. The slug
 *        is resolved here so a drifting name cannot silently write to the wrong
 *        place.
 *
 * Reversible: before writing, the previous text goes into
 *   - the SQL table  attraction_about_backup_<date>  (id, slug, about)
 *   - the JSON file  data/place-abouts-previous.json
 * so a bad batch can be undone without a database restore.
 *
 * Usage:
 *   node scripts/seed-place-abouts.cjs            # dry run
 *   node scripts/seed-place-abouts.cjs --apply
 */

require('dotenv').config({ path: './.env' });

const fs = require('fs');
const path = require('path');
const prisma = require('../src/core/services/prismaClient');

const has = (flag) => process.argv.includes(flag);
const argVal = (flag, fallback) => {
  const eq = process.argv.find((a) => a.startsWith(`${flag}=`));
  if (eq) return eq.slice(flag.length + 1);
  const i = process.argv.indexOf(flag);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback;
};

const APPLY = has('--apply');
const INPUT = path.resolve(argVal('--input', 'data/place-abouts.json'));
const PREVIOUS = path.resolve(argVal('--previous', 'data/place-abouts-previous.json'));
const BACKUP_TABLE = `attraction_about_backup_${argVal('--backup-suffix', new Date().toISOString().slice(0, 10).replace(/-/g, ''))}`;
const MIN_LENGTH = 120; // shorter than this is not a paragraph, it is a fragment
const MAX_LENGTH = 2000;

const log = (...args) => console.log('[abouts]', ...args);
const warn = (...args) => console.warn('[abouts] ⚠', ...args);

function readPayload() {
  if (!fs.existsSync(INPUT)) throw new Error(`input not found: ${INPUT}`);
  const payload = JSON.parse(fs.readFileSync(INPUT, 'utf8'));
  const places = Array.isArray(payload.places) ? payload.places : [];
  if (!places.length) throw new Error(`no places in ${INPUT}`);
  return { payload, places };
}

/** Problems that must stop the run rather than be written past. */
function validate(places) {
  const problems = [];
  const seen = new Set();

  for (const place of places) {
    const label = `${place.slug || '(no slug)'} — ${place.name || '(no name)'}`;
    if (!place.slug) problems.push(`${label}: missing slug`);
    if (!place.name) problems.push(`${label}: missing name`);
    if (seen.has(place.slug)) problems.push(`${label}: duplicate slug in the input`);
    seen.add(place.slug);

    const about = String(place.about || '').trim();
    if (!about) problems.push(`${label}: empty about`);
    if (about && about.length < MIN_LENGTH) problems.push(`${label}: about is only ${about.length} chars`);
    if (about.length > MAX_LENGTH) problems.push(`${label}: about is ${about.length} chars (over ${MAX_LENGTH})`);
    if (/\s{2,}/.test(about)) problems.push(`${label}: about has doubled whitespace`);
    if (/[a-z]-$/.test(about)) problems.push(`${label}: about ends on a hyphen`);
  }

  return problems;
}

async function main() {
  const { payload, places } = readPayload();
  const problems = validate(places);

  log(`input: ${INPUT}`);
  log(`source: ${payload.source || '(not stated)'}`);
  log(`places in file: ${places.length}`);

  if (problems.length) {
    for (const problem of problems.slice(0, 20)) warn(problem);
    if (problems.length > 20) warn(`… and ${problems.length - 20} more`);
    throw new Error(`${problems.length} validation problem(s) — nothing written`);
  }

  const slugs = places.map((p) => p.slug);
  const existing = await prisma.attraction.findMany({
    where: { slug: { in: slugs } },
    select: { id: true, slug: true, name: true, region: true, about: true },
  });

  const bySlug = new Map(existing.map((row) => [row.slug, row]));
  const missing = places.filter((p) => !bySlug.has(p.slug));
  const renamed = places.filter((p) => {
    const row = bySlug.get(p.slug);
    return row && row.name !== p.name;
  });

  const plan = [];
  for (const place of places) {
    const row = bySlug.get(place.slug);
    if (!row) continue;
    const next = place.about.trim();
    if ((row.about || '').trim() === next) continue;
    plan.push({ row, next, previous: row.about });
  }

  const fills = plan.filter((p) => !p.previous).length;
  const replaces = plan.length - fills;
  const lengths = plan.map((p) => p.next.length);
  const untouched = existing.length - plan.length;

  log('');
  log(`matched in catalogue : ${existing.length}/${places.length}`);
  if (missing.length) warn(`not in catalogue (skipped): ${missing.map((p) => p.slug).join(', ')}`);
  if (renamed.length) warn(`name differs from the input: ${renamed.map((p) => `${p.slug} → "${bySlug.get(p.slug).name}" vs "${p.name}"`).join('; ')}`);
  log(`to write             : ${plan.length}  (${fills} new, ${replaces} replacing scraped text)`);
  log(`already identical    : ${untouched}`);
  log(
    `about length         : min ${Math.min(...lengths)} · median ${lengths.sort((a, b) => a - b)[Math.floor(lengths.length / 2)]} · max ${Math.max(...lengths)} chars`
  );

  if (!plan.length) {
    log('nothing to do');
    return;
  }

  const sample = plan.find((p) => p.previous) || plan[0];
  log('');
  log(`sample — ${sample.row.name} (${sample.row.slug})`);
  log(`  was: ${sample.previous ? JSON.stringify(sample.previous.slice(0, 160)) : '(empty)'}`);
  log(`  now: ${JSON.stringify(sample.next.slice(0, 160))}`);

  if (!APPLY) {
    log('');
    log('dry run — nothing written. Re-run with --apply.');
    return;
  }

  // ── backup ────────────────────────────────────────────────────────────────
  log('');
  log(`backing up the current text → ${BACKUP_TABLE} and ${path.relative(process.cwd(), PREVIOUS)}`);
  await prisma.$executeRawUnsafe(
    `CREATE TABLE IF NOT EXISTS "${BACKUP_TABLE}" AS
     SELECT id, slug, name, about FROM "Attraction" WHERE slug = ANY($1::text[])`,
    slugs
  );
  const backedUp = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "${BACKUP_TABLE}"`);
  log(`  ${BACKUP_TABLE}: ${backedUp[0].n} rows`);

  fs.mkdirSync(path.dirname(PREVIOUS), { recursive: true });
  fs.writeFileSync(
    PREVIOUS,
    JSON.stringify(
      {
        takenAt: new Date().toISOString(),
        table: BACKUP_TABLE,
        places: plan.map((p) => ({ slug: p.row.slug, name: p.row.name, about: p.previous })),
      },
      null,
      1
    )
  );

  // ── write ─────────────────────────────────────────────────────────────────
  await prisma.$transaction(
    plan.map((p) =>
      prisma.attraction.update({
        where: { id: p.row.id },
        data: { about: p.next },
      })
    ),
    { timeout: 120000 }
  );

  const withAbout = await prisma.attraction.count({ where: { about: { not: null } } });
  const total = await prisma.attraction.count();
  const written = await prisma.attraction.count({ where: { slug: { in: slugs }, about: { not: null } } });

  log('');
  log(`updated ${plan.length} places`);
  log(`catalogue now has a description for ${withAbout}/${total} places (${written}/${places.length} from this file)`);
  if (written < places.length) warn('some input places still have no about — check the skipped list above');
  log('');
  log('next: node scripts/recompute-attraction-tour-counts.js  (no-op unless names changed)');
  log('      clear the place caches so the API serves the new text');
}

main()
  .catch((err) => {
    console.error('[abouts] FAILED:', err.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
