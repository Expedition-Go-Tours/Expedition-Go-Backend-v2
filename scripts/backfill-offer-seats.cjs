#!/usr/bin/env node
/**
 * One-off: put every SpecialOffer.spotsSold back in agreement with its bookings.
 *
 * `spotsSold` used to be a counter maintained by nine independent
 * increment/decrement sites. They disagreed — seats were added only when a
 * payment succeeded but removed whenever anything was cancelled, including
 * reservations that had never been paid for — and the column drifted:
 * 7 of 19 offers were wrong, the stored total was -5 where the truth was 3.
 *
 * The code no longer increments or decrements it; every mutation recounts from
 * the bookings (src/core/services/offerSeats.js). This script applies the same
 * recount to the rows that drifted before that change existed.
 *
 * Deliberately reuses consumedSeats() rather than re-expressing the rule in
 * SQL. A second implementation of "how many travellers is that booking" is
 * what drifted the column in the first place.
 *
 * Usage:
 *   node scripts/backfill-offer-seats.cjs            # dry run (default)
 *   node scripts/backfill-offer-seats.cjs --apply    # write the recount
 *
 * Safe to re-run: it writes an absolute count, never a delta, so running it
 * twice changes nothing the second time.
 */

require('dotenv').config({ path: './.env' });

const prisma = require('../src/core/services/prismaClient');
const { consumedSeats } = require('../src/core/services/offerSeats');

const APPLY = process.argv.includes('--apply');

async function main() {
  const offers = await prisma.specialOffer.findMany({
    select: {
      id: true,
      name: true,
      capacityType: true,
      maxSpots: true,
      spotsSold: true,
      isActive: true,
      supplierId: true,
    },
    orderBy: [{ spotsSold: 'asc' }, { name: 'asc' }],
  });

  if (offers.length === 0) {
    console.log('No special offers found. Nothing to do.');
    return;
  }

  const rows = [];
  for (const offer of offers) {
    const derived = await consumedSeats(prisma, offer.id);
    const drift = derived - offer.spotsSold;
    rows.push({ ...offer, derived, drift });
  }

  const drifting = rows.filter((row) => row.drift !== 0);

  console.log(`${APPLY ? 'Applying' : 'Dry run —'} ${offers.length} offer(s), ${drifting.length} disagree(s) with its bookings\n`);
  console.log(
    'stored → derived  drift  capacity     seeded  offer'
  );
  for (const row of rows) {
    const capacity = row.capacityType === 'CAPPED' ? `CAPPED/${row.maxSpots ?? '—'}` : 'UNLIMITED';
    const flag = row.drift === 0 ? ' ' : '!';
    console.log(
      `${flag} ${String(row.spotsSold).padStart(6)} → ${String(row.derived).padEnd(8)} `
      + `${String(row.drift > 0 ? `+${row.drift}` : row.drift).padStart(5)}  `
      + `${capacity.padEnd(12)} ${row.isActive ? 'yes' : 'no '}     ${row.name}  (${row.id})`
    );
  }

  const oversold = rows.filter((row) => row.capacityType === 'CAPPED' && row.spotsSold > (row.maxSpots ?? Infinity));
  if (oversold.length > 0) {
    console.log('\nOffers currently past their cap (these were gating as sold out while under-sold):');
    for (const row of oversold) {
      console.log(`  ${row.name}: ${row.spotsSold} sold of ${row.maxSpots}`);
    }
  }

  if (!APPLY) {
    console.log('\nNothing written. Re-run with --apply to store these counts.');
    return;
  }

  let written = 0;
  for (const row of drifting) {
    await prisma.specialOffer.update({
      where: { id: row.id },
      data: { spotsSold: row.derived },
    });
    written += 1;
  }
  console.log(`\nWrote ${written} row(s). Offers already correct were left untouched.`);
}

main()
  .catch((err) => {
    console.error('\nBackfill failed:', err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
