#!/usr/bin/env node
/**
 * Import the Ghana attraction photo batch (Parts 1-2) into place media.
 *
 * Input: data/attraction-photos-batch.json — frozen from Photo-Credits.csv in
 *        both zips. One entry per file: attraction → slug, creator, source page,
 *        licence, modifications, input and output dimensions.
 *        Images themselves are the extracted zip tree (--photos).
 *
 * Every file in this batch is Wikimedia Commons material under CC BY / CC BY-SA
 * / CC0, so each row is written as `cc-attribution-required` with the creator in
 * `credit`, the human-readable licence in `license`, and the source page plus
 * the modification notice in `mappingNotes` — the licence requires both.
 *
 * Additive only: it never deletes a row or overwrites an asset. Numbering
 * continues after the place's existing media and skips any publicId already
 * present, so a re-run after a crash resumes instead of duplicating.
 *
 * Usage:
 *   node scripts/import-attraction-photo-batch.cjs                  # dry run
 *   node scripts/import-attraction-photo-batch.cjs --apply
 *   node scripts/import-attraction-photo-batch.cjs --apply --limit=5
 */

require('dotenv').config({ path: './.env' });

const fs = require('fs');
const path = require('path');
const prisma = require('../src/core/services/prismaClient');
const { cloudinary, isConfigured } = require('../config/cloudinary');

const has = (flag) => process.argv.includes(flag);
const argVal = (flag, fallback) => {
  const eq = process.argv.find((a) => a.startsWith(`${flag}=`));
  if (eq) return eq.slice(flag.length + 1);
  const i = process.argv.indexOf(flag);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback;
};

const APPLY = has('--apply');
const LIMIT = Number(argVal('--limit', '0')) || 0;
const MANIFEST = path.resolve(argVal('--manifest', 'data/attraction-photos-batch.json'));
const PHOTOS = path.resolve(argVal('--photos', '/tmp/travio-attraction-photos'));
const FOLDER = 'places/ghana';
const REPORT = path.resolve(argVal('--report', 'data/attraction-photos-import-report.json'));

const log = (...a) => console.log('[photos]', ...a);
const warn = (...a) => console.warn('[photos] ⚠', ...a);

const KNOWN_LICENCES = new Set([
  'CC BY 4.0', 'CC BY 3.0', 'CC BY 2.0',
  'CC BY-SA 4.0', 'CC BY-SA 3.0', 'CC BY-SA 2.0',
  'CC0 1.0',
]);


/**
 * Who to credit the file to. "Wikimedia Commons" is only correct when the file
 * really came from there — the supplement also cites journal articles, and
 * crediting those to Commons would be a false attribution.
 */
function sourceLabel(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    return host === 'commons.wikimedia.org' ? 'Wikimedia Commons' : host;
  } catch {
    return 'source';
  }
}

async function uploadOne(localPath, publicId) {
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      return await cloudinary.uploader.upload(localPath, {
        folder: FOLDER,
        public_id: publicId,
        overwrite: false,
        resource_type: 'image',
      });
    } catch (err) {
      const http = err?.http_code || err?.error?.http_code || 0;
      if (attempt === 4 || ![420, 429, 500, 502, 503].includes(http)) throw err;
      await new Promise((r) => setTimeout(r, attempt * 2000));
    }
  }
  return null;
}

function validate(payload) {
  const problems = [];
  if (!Array.isArray(payload.places) || !payload.places.length) problems.push('manifest has no places');

  const seenFiles = new Set();
  for (const place of payload.places || []) {
    if (!place.slug) problems.push('place without a slug');
    for (const file of place.files || []) {
      const label = `${place.slug} ${file.file}`;
      if (seenFiles.has(file.file)) problems.push(`${label}: listed twice`);
      seenFiles.add(file.file);
      if (!file.creator) problems.push(`${label}: no creator to attribute`);
      // Wikimedia Commons for the batches, but a supplement can legitimately
      // cite a journal article (CC BY figures). What matters is that a source
      // exists and the licence is named.
      if (!file.sourcePage || !/^https:\/\//.test(file.sourcePage)) {
        problems.push(`${label}: no https source page to cite`);
      }
      if (!KNOWN_LICENCES.has(file.licence)) problems.push(`${label}: unrecognised licence "${file.licence}"`);
      if (!fs.existsSync(path.join(PHOTOS, file.file))) problems.push(`${label}: file missing on disk`);
    }
  }
  return problems;
}

async function main() {
  if (!fs.existsSync(MANIFEST)) throw new Error(`manifest not found: ${MANIFEST}`);
  const payload = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));

  let places = payload.places;
  if (LIMIT) places = places.slice(0, LIMIT);

  const problems = validate({ ...payload, places });
  if (problems.length) {
    for (const p of problems.slice(0, 20)) warn(p);
    if (problems.length > 20) warn(`… and ${problems.length - 20} more`);
    throw new Error(`${problems.length} validation problem(s) — nothing written`);
  }

  const slugs = places.map((p) => p.slug);
  const rows = await prisma.attraction.findMany({
    where: { slug: { in: slugs } },
    select: { id: true, slug: true, name: true, heroImage: true, _count: { select: { media: true } } },
  });
  const bySlug = new Map(rows.map((r) => [r.slug, r]));

  const missingPlaces = slugs.filter((slug) => !bySlug.has(slug));
  if (missingPlaces.length) throw new Error(`not in the catalogue: ${missingPlaces.join(', ')}`);

  // Existing publicIds per slug tell us both the next free number and which
  // files are already imported.
  const existing = await prisma.placeMedia.findMany({
    where: { attractionId: { in: rows.map((r) => r.id) } },
    select: { publicId: true, attractionId: true, sortOrder: true },
  });
  const idsByPlace = new Map();
  for (const row of existing) {
    if (!idsByPlace.has(row.attractionId)) idsByPlace.set(row.attractionId, new Set());
    idsByPlace.get(row.attractionId).add(row.publicId);
  }

  const plan = [];
  for (const place of places) {
    const row = bySlug.get(place.slug);
    const taken = idsByPlace.get(row.id) || new Set();
    let next = row._count.media + 1;
    let added = 0;
    for (const file of place.files) {
      let publicId;
      do {
        publicId = `${FOLDER}/${place.slug}/${String(next).padStart(2, '0')}`;
        next += 1;
      } while (taken.has(publicId));

      plan.push({
        place,
        row,
        file,
        publicId,
        shortId: publicId.slice(FOLDER.length + 1),
        kind: place.heroFile === file.file ? 'hero' : 'library',
      });
      taken.add(publicId);
      added += 1;
    }
    place._added = added;
  }

  const heroCount = plan.filter((p) => p.kind === 'hero').length;
  const bytes = plan.reduce((n, p) => {
    try {
      return n + fs.statSync(path.join(PHOTOS, p.file.file)).size;
    } catch {
      return n;
    }
  }, 0);
  const biggestInput = Math.max(...plan.map((p) => p.file.inputWidth || 0), 0);

  log(`manifest            : ${MANIFEST}`);
  log(`places              : ${places.length}  (${places.filter((p) => bySlug.get(p.slug)._count.media === 0).length} currently empty)`);
  log(`files to import     : ${plan.length}`);
  log('resume safety      : a publicId already in the table is skipped, never overwritten');
  const upgrades = plan.filter((p) => p.kind === 'hero' && bySlug.get(p.place.slug).heroImage).length;
  log(`heroes to set       : ${heroCount - upgrades} new, ${upgrades} replacing a lower-resolution hero`);
  log(`largest source width: ${biggestInput} px  (below 1600 renders soft at hero size)`);
  log(`bundle size         : ${(bytes / 1e6).toFixed(1)} MB`);
  log(`target              : ${PHOTOS}`);
  log(`credit sample       : ${plan[0].file.creator} / ${sourceLabel(plan[0].file.sourcePage)} — ${plan[0].file.licence}`);

  if (!APPLY) {
    log('');
    log('dry run — nothing written. Re-run with --apply.');
    return;
  }
  if (!isConfigured) throw new Error('Cloudinary is not configured (CLOUDINARY_* env missing)');

  let uploaded = 0;
  let failed = 0;
  let skipped = 0;
  const heroUrls = new Map();
  const failures = [];

  for (const item of plan) {
    const exists = await prisma.placeMedia.findUnique({
      where: { publicId: item.publicId },
      select: { id: true, url: true },
    });
    if (exists) {
      skipped += 1;
      if (item.kind === 'hero') heroUrls.set(item.row.id, exists.url);
      continue;
    }

    const localPath = path.join(PHOTOS, item.file.file);
    try {
      const result = await uploadOne(localPath, item.shortId);
      if (!result) throw new Error('upload returned nothing');

      await prisma.placeMedia.create({
        data: {
          attractionId: item.row.id,
          publicId: result.public_id,
          url: result.secure_url,
          sourceFile: item.file.file,
          kind: item.kind,
          credit: `${item.file.creator} / ${sourceLabel(item.file.sourcePage)}`,
          license: item.file.licence,
          rightsStatus: 'cc-attribution-required',
          bytes: result.bytes || null,
          sortOrder: Number(item.publicId.split('/').pop()),
          mappingStatus: 'matched',
          datasetPlace: item.place.name,
          datasetGroup: item.place.region,
          // The licence needs the source page and the modification notice kept
          // with the image; PlaceMedia has no columns for them, so they live
          // here rather than being lost.
          mappingNotes: [
            `Source: ${item.file.sourcePage}`,
            `Licence: ${item.file.licence} (${item.file.licenceUrl})`,
            item.file.modifications,
            item.file.inputWidth
              ? `Source image ${item.file.inputWidth}×${item.file.inputHeight} px, delivered ${item.file.outputWidth}×${item.file.outputHeight} px`
              : `Delivered ${item.file.outputWidth}×${item.file.outputHeight} px`,
          ]
            .filter(Boolean)
            .join(' · '),
        },
      });

      if (item.kind === 'hero') heroUrls.set(item.row.id, result.secure_url);
      uploaded += 1;
      if (uploaded % 25 === 0) log(`  ${uploaded}/${plan.length} uploaded`);
    } catch (err) {
      failed += 1;
      failures.push({ place: item.place.slug, file: item.file.file, error: err.message });
      warn(`upload ${item.place.slug}/${path.basename(item.file.file)}: ${err.message}`);
    }
  }

  // Heroes are set from the stored URL, not looked up again — the publicId
  // carries the folder prefix and a lookup by bare id silently misses.
  for (const [attractionId, url] of heroUrls) {
    await prisma.attraction.update({
      where: { id: attractionId },
      data: { heroImage: url, heroImageSource: 'manual' },
    });
    // The gallery query only reads kind 'library', so the hero this one just
    // displaced would otherwise disappear from the page entirely.
    await prisma.placeMedia.updateMany({
      where: { attractionId, kind: 'hero', url: { not: url } },
      data: { kind: 'library' },
    });
  }

  const totals = await prisma.$queryRawUnsafe(`
    SELECT
      count(*)::int AS places,
      count(*) FILTER (WHERE m.n = 0)::int AS with_none,
      count(*) FILTER (WHERE m.n = 1)::int AS with_one,
      count(*) FILTER (WHERE m.n >= 5)::int AS with_five
    FROM "Attraction" a
    JOIN LATERAL (SELECT count(*)::int AS n FROM "PlaceMedia" pm
                  WHERE pm."attractionId" = a.id AND pm."mappingStatus" = 'matched') m ON true
  `);
  const heroes = await prisma.attraction.count({ where: { heroImage: { not: null } } });
  const media = await prisma.placeMedia.count();

  const summary = {
    mode: 'applied',
    placesTouched: places.length,
    uploaded,
    skipped,
    failed,
    heroesSet: heroUrls.size,
    cataloguePlaces: totals[0].places,
    placesWithNoImage: totals[0].with_none,
    placesWithOneImage: totals[0].with_one,
    placesWithFivePlus: totals[0].with_five,
    placesWithHero: heroes,
    mediaRows: media,
  };

  log('');
  for (const [key, value] of Object.entries(summary)) log(`  ${key.padEnd(20)} ${value}`);
  if (failures.length) warn(`${failures.length} upload(s) failed; re-run to retry them`);

  fs.mkdirSync(path.dirname(REPORT), { recursive: true });
  fs.writeFileSync(REPORT, JSON.stringify({ summary, failures }, null, 1));
  log(`report: ${REPORT}`);
}

main()
  .catch((err) => {
    console.error('[photos] FAILED:', err.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
