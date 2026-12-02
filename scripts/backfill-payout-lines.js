/**
 * Backfill allocation lines for payouts created before the allocation ledger.
 *
 *   node scripts/backfill-payout-lines.js
 *
 * The script only touches payouts with no lines and status POSTED. It allocates
 * the payout amount FIFO across the agent's oldest payable sales, creates the
 * missing lines, and updates Sale.commissionPaidUsd. Safe to re-run.
 */
require('dotenv').config();

const prisma = require('../src/core/services/prismaClient');
const {
  commissionState,
  netCommission,
  roundMoney,
} = require('../src/core/services/salesHelpers');

async function main() {
  const payouts = await prisma.commissionPayout.findMany({
    where: { status: 'POSTED', lines: { none: {} } },
    orderBy: { paidAt: 'asc' },
  });

  console.log(`Found ${payouts.length} payout(s) without allocation lines.`);

  for (const payout of payouts) {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`payout:${payout.agentUid}`}))`;

      const sales = await tx.sale.findMany({
        where: { agentUid: payout.agentUid, status: 'ACTIVE' },
        include: {
          booking: {
            select: {
              status: true,
              paymentStatus: true,
              refundStatus: true,
              refundAmount: true,
              grossAmount: true,
              disputes: { where: { status: { in: ['OPEN', 'UNDER_REVIEW'] } }, select: { id: true } },
            },
          },
        },
        orderBy: [{ bookingDate: 'asc' }, { createdAt: 'asc' }],
      });

      let left = Number(payout.amount);
      let allocated = 0;

      for (const sale of sales) {
        if (left <= 0.001) break;
        const state = commissionState({ sale, booking: sale.booking || {} });
        if (state !== 'PAYABLE') continue;

        const net = netCommission({ sale, booking: sale.booking || {} });
        const paid = Number(sale.commissionPaidUsd || 0);
        const remaining = roundMoney(Math.max(0, net - paid));
        if (remaining <= 0) continue;

        const take = roundMoney(Math.min(remaining, left));
        await tx.commissionPayoutLine.create({
          data: {
            payoutId: payout.id,
            saleId: sale.id,
            amount: take.toFixed(2),
            note: 'Backfilled from the pre-allocation payout',
          },
        });
        await tx.sale.update({
          where: { id: sale.id },
          data: { commissionPaidUsd: roundMoney(paid + take).toFixed(2) },
        });
        left = roundMoney(left - take);
        allocated += take;
      }

      console.log(
        `${payout.id} (${payout.agentName}) $${Number(payout.amount).toFixed(2)}: allocated $${allocated.toFixed(2)}` +
          (left > 0.001 ? `, unallocated $${left.toFixed(2)}` : ''),
      );
    });
  }

  console.log('Done.');
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
