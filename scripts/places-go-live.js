#!/usr/bin/env node
/**
 * Places go-live: turn the uploaded media into production content.
 *
 * Idempotent. Two things, both safe:
 *
 *   1. Editorial priority — media-backed places get `priority = 'High'` so the
 *      rails surface real catalogue entries instead of only the demo seed's
 *      placeholders.
 *   2. Hero repair — clearly-wrong heroes (tour-cover `user-photos` or generic
 *      Unsplash stock) are replaced with the uploaded hero, or the first
 *      rights-cleared gallery image when no dedicated hero exists. Wikimedia
 *      and uploaded place heroes are left alone.
 *
 * Descriptions (`about`) are intentionally NOT generated here: the Attraction
 * `placeType`/`category` fields are too inconsistent to template safely, and
 * real copy should come from the curated xlsx histories import.
 *
 * Usage:
 *   node scripts/places-go-live.js --dry-run
 *   node scripts/places-go-live.js --apply
 */

'use strict';

const DRY = !process.argv.includes('--apply');

const prisma = require('../src/core/services/prismaClient');

function isWrongHero(url) {
  if (!url) return false;
  return url.includes('/user-photos/') || url.includes('images.unsplash.com');
}

async function main() {
  const media = await prisma.placeMedia.findMany({
    where: { attractionId: { not: null }, mappingStatus: { in: ['matched', 'hero'] } },
    select: { attractionId: true },
    distinct: ['attractionId'],
  });
  const ids = media.map((m) => m.attractionId);
  console.log(`Media-backed places: ${ids.length}`);

  let updated = 0;
  let heroes = 0;
  let priorities = 0;

  for (const id of ids) {
    const place = await prisma.attraction.findUnique({
      where: { id },
      select: { id: true, name: true, priority: true, heroImage: true },
    });
    if (!place) continue;

    const data = {};

    if (!place.priority || place.priority.toLowerCase() === 'standard') {
      data.priority = 'High';
      priorities++;
    }

    if (!place.heroImage || isWrongHero(place.heroImage)) {
      const hero = await prisma.placeMedia.findFirst({
        where: { attractionId: id, kind: 'hero', mappingStatus: 'hero' },
        select: { url: true },
      });
      const gallery = await prisma.placeMedia.findFirst({
        where: { attractionId: id, kind: 'library', mappingStatus: 'matched', rightsStatus: 'cc-attribution-required' },
        orderBy: { sortOrder: 'asc' },
        select: { url: true },
      });
      if (hero) {
        data.heroImage = hero.url;
        data.heroImageSource = 'places-media';
        heroes++;
      } else if (gallery) {
        data.heroImage = gallery.url;
        data.heroImageSource = 'places-media';
        heroes++;
      }
    }

    if (Object.keys(data).length > 0) {
      updated++;
      if (!DRY) await prisma.attraction.update({ where: { id }, data });
      console.log(`${DRY ? '  would update' : '  updated'} ${place.name} — priority:${data.priority || 'keep'} hero:${data.heroImage ? 'y' : 'n'}`);
    }
  }

  console.log(`Summary: ${updated} updated (${priorities} priority, ${heroes} hero)`);
  if (DRY) console.log('(dry run — nothing written)');
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error('FATAL:', err.message);
  process.exit(1);
});
