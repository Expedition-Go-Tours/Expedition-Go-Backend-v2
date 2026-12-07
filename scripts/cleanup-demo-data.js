#!/usr/bin/env node
/**
 * Remove demo/seed data from production.
 *
 * The seed scripts created fake customers (…@gmail.com "seed" addresses), a
 * demo supplier (expdemo@gmail.com) with one demo tour, diner accounts for the
 * restaurant home, and SEED-DEMO-* bookings. These inflate real metrics and
 * pollute the catalogue, so they are removed here.
 *
 * Deletion order respects the FK graph:
 *   reviews → bookings (SEED-DEMO-* and demo users') → demo tour → demo users
 *
 * Usage:
 *   node scripts/cleanup-demo-data.js            # dry run (default)
 *   node scripts/cleanup-demo-data.js --apply    # delete
 */

const prisma = require('../src/core/services/prismaClient');

const DEMO_EMAILS = [
  'yaw.boateng.seed@gmail.com',
  'abena.osei.seed@gmail.com',
  'kofi.amoah.seed@gmail.com',
  'adwoa.frimpong.seed@gmail.com',
  'nana.agyeman.seed@gmail.com',
  'ama.serwaa.seed@gmail.com',
  'kwame.asante.seed@gmail.com',
  'efua.mensah.seed@gmail.com',
  'sarah.johnson.seed@gmail.com',
  'marcus.chen.seed@gmail.com',
  'isabella.rossi.seed@gmail.com',
  'david.kim.seed@gmail.com',
  'emma.williams.seed@gmail.com',
  'expdemo@gmail.com',
  'seed-home-diner-1@travio.test',
  'seed-home-diner-2@travio.test',
  'seed-home-diner-3@travio.test',
];

async function main() {
  const apply = process.argv.includes('--apply');

  const users = await prisma.user.findMany({
    where: { email: { in: DEMO_EMAILS } },
    select: { id: true, email: true },
  });
  const userIds = users.map((u) => u.id);

  const seedBookings = await prisma.booking.findMany({
    where: { bookingNumber: { startsWith: 'SEED-DEMO-' } },
    select: { id: true, bookingNumber: true },
  });
  const userBookings = await prisma.booking.findMany({
    where: { customerId: { in: userIds } },
    select: { id: true, bookingNumber: true },
  });
  const bookingIds = [...new Set([...seedBookings, ...userBookings].map((b) => b.id))];

  const expdemo = users.find((u) => u.email === 'expdemo@gmail.com');
  const demoTours = expdemo
    ? await prisma.tour.findMany({ where: { supplierId: expdemo.id }, select: { id: true, title: true } })
    : [];

  console.log('=== Demo data cleanup ===');
  console.log(`demo users:     ${users.length}`);
  console.log(`demo bookings:  ${bookingIds.length}`);
  console.log(`demo tours:     ${demoTours.length}`);

  if (!apply) {
    console.log('\n(dry run — pass --apply to delete)');
    return;
  }

  // 1. Reviews written against the demo bookings, by demo users, or on the demo tour.
  const reviews = await prisma.review.deleteMany({
    where: {
      OR: [
        { bookingId: { in: bookingIds } },
        { customerId: { in: userIds } },
        { tourId: { in: demoTours.map((t) => t.id) } },
      ],
    },
  });

  // 1b. Sale accounting rows reference bookings with RESTRICT, so tear down the
  //     payout-line → sale → booking chain before deleting the booking.
  const saleIds = (await prisma.sale.findMany({ where: { bookingId: { in: bookingIds } }, select: { id: true } })).map((s) => s.id);
  const payoutLines = await prisma.commissionPayoutLine.deleteMany({ where: { saleId: { in: saleIds } } });
  const sales = await prisma.sale.deleteMany({ where: { bookingId: { in: bookingIds } } });

  // 2. Bookings — cascades to payment attempts, refunds, reminders, etc.
  const bookings = await prisma.booking.deleteMany({ where: { id: { in: bookingIds } } });
  // 3. The demo tour — cascades to its images/stats/offers.
  const tours = await prisma.tour.deleteMany({ where: { id: { in: demoTours.map((t) => t.id) } } });
  // 4. Demo users — now clear of bookings (Booking.customer is Restrict).
  const deletedUsers = await prisma.user.deleteMany({ where: { id: { in: userIds } } });

  console.log(
    `\ndeleted ${reviews.count} reviews · ${payoutLines.count} payout lines · ${sales.count} sales · ` +
      `${bookings.count} bookings · ${tours.count} tours · ${deletedUsers.count} users`,
  );
}

main()
  .catch((err) => {
    console.error(`[cleanup-demo-data] failed: ${err.message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => {});
    process.exit(process.exitCode || 0);
  });
