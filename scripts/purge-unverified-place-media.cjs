#!/usr/bin/env node
/**
 * Clear the unverified end of the place media review queue.
 *
 * After the 4K rebuild, 261 of 578 uploaded photos were classed `unverified`:
 * no source page (so no licence can be proven) or a Tripadvisor URL (uploaded
 * by a contributor, not licensable for a commercial storefront). They are
 * already invisible — `mappingStatus: 'review'`, never rendered, never a hero —
 * but keeping the binaries costs storage and keeps the liability alive.
 *
 * This deletes those PlaceMedia rows and their Cloudinary assets. The original
 * photo zips remain the archive: if a source is cleared later, the file can be
 * re-uploaded and inserted as `matched`.
 *
 * Usage:
 *   node scripts/purge-unverified-place-media.cjs            # dry run
 *   node scripts/purge-unverified-place-media.cjs --apply
 */

require('dotenv').config({ path: './.env' });

const prisma = require('../src/core/services/prismaClient');
const { cloudinary, isConfigured } = require('../config/cloudinary');

const APPLY = process.argv.includes('--apply');
const BATCH = 100;

async function main() {
  const rows = await prisma.placeMedia.findMany({
    where: { rightsStatus: 'unverified' },
    select: { id: true, publicId: true, bytes: true, credit: true },
  });

  const bytes = rows.reduce((n, r) => n + (r.bytes || 0), 0);
  console.log(`[purge] unverified media: ${rows.length} rows · ${(bytes / 1e6).toFixed(1)} MB`);
  console.log(`[purge] with a credit but still unverified: ${rows.filter((r) => r.credit).length}`);

  if (!APPLY) {
    console.log('[purge] dry run — nothing deleted. Re-run with --apply.');
    return;
  }
  if (!isConfigured) throw new Error('Cloudinary is not configured (CLOUDINARY_* env missing)');

  let destroyed = 0;
  let rowsDeleted = 0;

  for (let i = 0; i < rows.length; i += BATCH) {
    const batch = rows.slice(i, i + BATCH);
    const publicIds = batch.map((r) => r.publicId).filter(Boolean);

    if (publicIds.length) {
      try {
        const result = await cloudinary.api.delete_resources(publicIds, { resource_type: 'image' });
        destroyed += Object.keys(result.deleted || {}).length;
      } catch (err) {
        // A Cloudinary failure must not leave the DB and the bucket disagreeing:
        // skip the rows for this batch and report them instead.
        console.warn(`[purge] Cloudinary batch ${i / BATCH + 1} failed: ${err.message}`);
        continue;
      }
    }

    const deleted = await prisma.placeMedia.deleteMany({ where: { id: { in: batch.map((r) => r.id) } } });
    rowsDeleted += deleted.count;
    process.stdout.write(`\r[purge] ${rowsDeleted}/${rows.length} rows · ${destroyed} assets`);
  }

  console.log('');
  const left = await prisma.placeMedia.count({ where: { rightsStatus: 'unverified' } });
  const total = await prisma.placeMedia.count();
  console.log(`[purge] deleted ${rowsDeleted} rows and ${destroyed} Cloudinary assets`);
  console.log(`[purge] place media now: ${total} rows · unverified left: ${left}`);
  if (left) console.warn('[purge] some rows remain — re-run to finish, or delete them by hand in Cloudinary');
}

main()
  .catch((err) => {
    console.error('[purge] FAILED:', err.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
