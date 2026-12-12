#!/usr/bin/env node
/**
 * One-off: release the card holds left behind by cancellations that predate
 * releaseUnsettledPayment().
 *
 * Cancelling a reserve-now-pay-later booking used to flip the row to CANCELLED
 * and stop the sweep from ever charging it — while leaving the unconfirmed
 * PaymentIntent open on the customer's card for ever. Nothing was charged, so
 * no refund path noticed. The cancel handlers now release the hold themselves;
 * this script clears the backlog.
 *
 * Uses the same helper as the handlers, so the rules cannot diverge: retrieve
 * the intent, cancel it unless it already succeeded or is mid-flight, and never
 * touch a PayPal order (an uncaptured order holds no money and expires).
 *
 * Usage:
 *   node scripts/release-cancelled-holds.cjs            # dry run (default)
 *   node scripts/release-cancelled-holds.cjs --apply    # cancel the intents
 *
 * Safe to re-run: an already-cancelled intent reports `already_cancelled` and
 * nothing changes.
 */

require('dotenv').config({ path: './.env' });

const prisma = require('../src/core/services/prismaClient');
const { releaseUnsettledPayment } = require('../src/core/services/releaseUnsettledPayment');

const APPLY = process.argv.includes('--apply');

async function main() {
  const bookings = await prisma.booking.findMany({
    where: {
      status: 'CANCELLED',
      paymentStatus: { not: 'SUCCEEDED' },
      stripePaymentIntentId: { not: null },
    },
    select: {
      id: true,
      bookingNumber: true,
      paymentStatus: true,
      paymentProvider: true,
      stripePaymentIntentId: true,
      cancelledAt: true,
    },
    orderBy: { cancelledAt: 'desc' },
  });

  if (bookings.length === 0) {
    console.log('No cancelled bookings holding a PaymentIntent. Nothing to do.');
    return;
  }

  console.log(`${APPLY ? 'Applying' : 'Dry run —'} ${bookings.length} cancelled booking(s) with an intent\n`);

  const tally = {};
  for (const booking of bookings) {
    const when = booking.cancelledAt ? booking.cancelledAt.toISOString().slice(0, 10) : 'unknown';
    if (!APPLY) {
      // Nothing to report without asking Stripe, and the dry run must not touch
      // the API for every row — print the candidate list and stop.
      console.log(`  ${when}  ${booking.bookingNumber}  ${booking.stripePaymentIntentId}  ${booking.paymentStatus}`);
      continue;
    }

    const result = await releaseUnsettledPayment(booking);
    tally[result.reason] = (tally[result.reason] || 0) + 1;
    console.log(`  ${when}  ${booking.bookingNumber}  ${result.released ? 'RELEASED' : 'skipped'} (${result.reason})`);
  }

  if (!APPLY) {
    console.log('\nNothing released. Re-run with --apply to cancel these intents at Stripe.');
    return;
  }

  console.log('\nOutcomes:');
  for (const [reason, count] of Object.entries(tally).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(count).padStart(4)}  ${reason}`);
  }
}

main()
  .catch((err) => {
    console.error('\nHold release failed:', err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
