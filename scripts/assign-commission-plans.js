/* eslint-disable no-console */
/**
 * Assign an agent to a fixed commission plan.
 *
 *   node scripts/assign-commission-plans.js --agent <uid> --plan STANDARD
 *   node scripts/assign-commission-plans.js --agent <uid> --plan REDUCED
 *
 * Uid is the agent's Firebase uid (the same value used as agentUid on sales).
 */
require('dotenv').config();

const prisma = require('../src/core/services/prismaClient');
const { PLANS } = require('../src/core/services/commissionPlans');

function arg(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? null : process.argv[index + 1] || null;
}

async function main() {
  const agentUid = arg('agent');
  const planKey = (arg('plan') || '').toUpperCase();

  if (!agentUid || !PLANS[planKey]) {
    console.error('Usage: node scripts/assign-commission-plans.js --agent <uid> --plan STANDARD|REDUCED');
    process.exitCode = 1;
    return;
  }

  const assignment = await prisma.agentCommissionPlan.upsert({
    where: { agentUid },
    update: { planKey },
    create: { agentUid, planKey },
  });

  console.log(`Assigned ${assignment.planKey} to ${assignment.agentUid}.`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
