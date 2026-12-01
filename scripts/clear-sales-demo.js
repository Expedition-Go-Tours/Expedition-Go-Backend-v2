/* eslint-disable no-console */
/**
 * Remove everything `seed-sales-demo.js` created. Real rows are never matched:
 * demo sales/payouts use `seed-` agent uids and demo bookings use
 * `SEED-DEMO-` numbers.
 */
require('dotenv').config();

const prisma = require('../src/core/services/prismaClient');

async function main() {
  const sales = await prisma.sale.deleteMany({ where: { agentUid: { startsWith: 'seed-' } } });
  const payouts = await prisma.commissionPayout.deleteMany({
    where: { agentUid: { startsWith: 'seed-' } },
  });
  const bookings = await prisma.booking.deleteMany({
    where: { bookingNumber: { startsWith: 'SEED-DEMO-' } },
  });
  console.log(
    `Removed ${sales.count} sales, ${payouts.count} payouts, ${bookings.count} demo bookings.`,
  );
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
