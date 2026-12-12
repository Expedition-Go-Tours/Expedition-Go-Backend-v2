/* eslint-disable no-console */
/**
 * Re-price ACTIVE sales onto their agent's commission plan.
 *
 * Dry run (default) prints what would change:
 *   node scripts/reprice-commission-plans.js
 * Apply:
 *   node scripts/reprice-commission-plans.js --apply
 *
 * Voided sales and any sale with commission already paid are skipped. The
 * plan tiers are fixed business definitions; a manager's per-sale override is
 * replaced here because the plan takes over completely (no payouts exist at
 * the time of the cutover).
 */
require('dotenv').config();

const prisma = require('../src/core/services/prismaClient');
const {
  DEFAULT_PLAN_KEY,
  commissionForAmount,
} = require('../src/core/services/commissionPlans');

const apply = process.argv.includes('--apply');

async function main() {
  const sales = await prisma.sale.findMany({
    where: { status: 'ACTIVE', commissionPaidUsd: 0 },
    select: {
      id: true,
      agentUid: true,
      bookingNumber: true,
      amountUsd: true,
      commissionAmount: true,
      commissionSource: true,
    },
    orderBy: { createdAt: 'asc' },
  });

  const assignments = await prisma.agentCommissionPlan.findMany();
  const planByAgent = new Map(assignments.map((row) => [row.agentUid, row.planKey]));

  let changed = 0;
  let skipped = 0;
  const sample = [];

  for (const sale of sales) {
    const planKey = planByAgent.get(sale.agentUid) || DEFAULT_PLAN_KEY;
    const priced = commissionForAmount(planKey, Number(sale.amountUsd));
    if (!priced) {
      skipped += 1;
      continue;
    }
    const next = priced.amountUsd.toFixed(2);
    const current = sale.commissionAmount === null ? null : Number(sale.commissionAmount).toFixed(2);
    if (current === next && sale.commissionSource === 'PLAN') {
      skipped += 1;
      continue;
    }

    if (sample.length < 10) {
      sample.push({
        bookingNumber: sale.bookingNumber,
        agentUid: sale.agentUid,
        amountUsd: Number(sale.amountUsd).toFixed(2),
        planKey,
        tier: priced.tierLabel,
        from: current,
        to: next,
      });
    }

    if (apply) {
      await prisma.sale.update({
        where: { id: sale.id },
        data: {
          commissionRate: priced.rate,
          commissionBaseUsd: Number(sale.amountUsd).toFixed(2),
          commissionAmount: next,
          commissionSource: 'PLAN',
          commissionTierLabel: priced.tierLabel,
          commissionSetByUid: 'plan',
          commissionSetAt: new Date(),
          commissionNeedsReview: false,
        },
      });
    }
    changed += 1;
  }

  console.log(JSON.stringify({ apply, scanned: sales.length, changed, skipped, sample }, null, 2));
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
