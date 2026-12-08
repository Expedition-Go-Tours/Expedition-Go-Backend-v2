#!/usr/bin/env node
/**
 * Backfill public slugs for Stays properties created before the storefront
 * checkout migration. Safe to re-run: it only touches rows whose slug is null.
 *
 * Usage: npm run backfill:stays-slugs
 */
const prisma = require('../src/core/services/prismaClient');

function slugify(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'stay';
}

const RESERVED_STAY_SLUGS = new Set(['book', 'bookings', 'payment', 'payments', 'paypal']);

async function uniqueSlug(rawBase, excludeId) {
  const base = RESERVED_STAY_SLUGS.has(rawBase) ? `${rawBase}-stay` : rawBase;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const candidate = attempt === 0 ? base : `${base}-${attempt + 1}`;
    const hit = await prisma.stayProperty.findFirst({
      where: { slug: candidate, ...(excludeId ? { id: { not: excludeId } } : {}) },
      select: { id: true },
    });
    if (!hit) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}

async function main() {
  const rows = await prisma.stayProperty.findMany({
    where: { slug: null },
    select: { id: true, name: true },
    orderBy: { createdAt: 'asc' },
  });

  let updated = 0;
  for (const row of rows) {
    const slug = await uniqueSlug(slugify(row.name), row.id);
    await prisma.stayProperty.update({ where: { id: row.id }, data: { slug } });
    updated += 1;
    console.log(`${row.id} → ${slug}`);
  }

  console.log(`Backfilled ${updated} of ${rows.length} properties.`);
}

main()
  .catch((err) => {
    console.error('[stays-slug-backfill] failed:', err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
