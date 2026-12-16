/**
 * Backfill Stays pricing graphs and special-offer rules.
 *
 * Dry run (default): prints properties whose pricing graph/from price would
 * change and normalises offers without writing.
 * Apply: node scripts/backfill-stays-pricing.js --apply
 */
const prisma = require('../src/core/services/prismaClient');
const {
  normalizePricingData,
  normalizeOfferDataInput,
} = require('../src/brands/ghana/staysPricing');

async function main() {
  const apply = process.argv.includes('--apply');
  const rows = await prisma.stayProperty.findMany({ select: { id: true, name: true, data: true } });
  let changedProperties = 0;
  let changedOffers = 0;

  for (const row of rows) {
    const before = row.data && typeof row.data === 'object' ? row.data : {};
    const after = normalizePricingData(before);
    const changed = JSON.stringify(before.rooms || []) !== JSON.stringify(after.rooms || [])
      || JSON.stringify(before.ratePlans || []) !== JSON.stringify(after.ratePlans || [])
      || String(before.pricePerNight || '') !== String(after.pricePerNight || '');
    if (!changed) continue;
    changedProperties += 1;
    console.log(
      `${apply ? 'UPDATE' : 'DRY RUN'} property ${row.id} (${row.name}): `
      + `from ${before.pricePerNight || '—'} → ${after.pricePerNight}`,
    );
    if (apply) {
      await prisma.stayProperty.update({ where: { id: row.id }, data: { data: after } });
    }
  }

  const offers = await prisma.stayOffer.findMany();
  for (const offer of offers) {
    const before = {
      promoCode: offer.promoCode,
      promotionConfig: offer.promotionConfig,
      minQuantity: offer.minQuantity,
      offerType: offer.offerType,
      earlyBirdAdvanceDays: offer.earlyBirdAdvanceDays,
      lastMinuteWindowHours: offer.lastMinuteWindowHours,
    };
    const after = normalizeOfferDataInput(before);
    const promoChanged = String(before.promoCode || '') !== String(after.promoCode || '');
    const configChanged = JSON.stringify(before.promotionConfig || {}) !== JSON.stringify(after.promotionConfig || {});
    if (!promoChanged && !configChanged) continue;
    changedOffers += 1;
    console.log(
      `${apply ? 'UPDATE' : 'DRY RUN'} offer ${offer.id} (${offer.name}): `
      + `${promoChanged ? 'normalise promo code; ' : ''}${configChanged ? 'normalise rules' : ''}`,
    );
    if (apply) {
      await prisma.stayOffer.update({
        where: { id: offer.id },
        data: { promoCode: after.promoCode, promotionConfig: after.promotionConfig },
      });
    }
  }

  console.log(`\n${apply ? 'Applied' : 'Would update'} ${changedProperties} propert(ies) and ${changedOffers} offer(s).`);
  if (!apply) console.log('Re-run with --apply after reviewing the report. Active offers were not enabled or disabled.');
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
