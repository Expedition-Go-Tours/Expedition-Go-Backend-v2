/**
 * Fixed commission plans, tiered by sale amount.
 *
 * A sale's default commission is a flat USD amount taken from the agent's
 * plan; the GHS figure is the agreed business amount and is stored with the
 * tier (not derived from a live FX rate). Managers may override one sale, but
 * they cannot edit the plans themselves.
 *
 * `maxUsd: null` means the final, open-ended tier.
 */

const STANDARD_TIERS = [
  { minUsd: 0, maxUsd: 29.99, amountUsd: 1.0, amountGhs: 10 },
  { minUsd: 30, maxUsd: 49.99, amountUsd: 1.5, amountGhs: 15 },
  { minUsd: 50, maxUsd: 99.99, amountUsd: 2.5, amountGhs: 25 },
  { minUsd: 100, maxUsd: 149.99, amountUsd: 3.5, amountGhs: 35 },
  { minUsd: 150, maxUsd: 199.99, amountUsd: 5.0, amountGhs: 50 },
  { minUsd: 200, maxUsd: 249.99, amountUsd: 6.0, amountGhs: 60 },
  { minUsd: 250, maxUsd: 299.99, amountUsd: 7.5, amountGhs: 75 },
  { minUsd: 300, maxUsd: 349.99, amountUsd: 9.0, amountGhs: 90 },
  { minUsd: 350, maxUsd: 399.99, amountUsd: 10.5, amountGhs: 105 },
  { minUsd: 400, maxUsd: 499.99, amountUsd: 12.0, amountGhs: 120 },
  { minUsd: 500, maxUsd: 599.99, amountUsd: 15.0, amountGhs: 150 },
  { minUsd: 600, maxUsd: 699.99, amountUsd: 18.0, amountGhs: 180 },
  { minUsd: 700, maxUsd: 799.99, amountUsd: 21.0, amountGhs: 210 },
  { minUsd: 800, maxUsd: 899.99, amountUsd: 24.0, amountGhs: 240 },
  { minUsd: 900, maxUsd: 999.99, amountUsd: 27.0, amountGhs: 270 },
  { minUsd: 1000, maxUsd: 1499.99, amountUsd: 30.0, amountGhs: 300 },
  { minUsd: 1500, maxUsd: 1999.99, amountUsd: 45.0, amountGhs: 450 },
  { minUsd: 2000, maxUsd: 2499.99, amountUsd: 60.0, amountGhs: 600 },
  { minUsd: 2500, maxUsd: 2999.99, amountUsd: 75.0, amountGhs: 750 },
  { minUsd: 3000, maxUsd: 3999.99, amountUsd: 90.0, amountGhs: 900 },
  { minUsd: 4000, maxUsd: 4999.99, amountUsd: 120.0, amountGhs: 1200 },
  { minUsd: 5000, maxUsd: null, amountUsd: 150.0, amountGhs: 1500 },
];

const REDUCED_TIERS = [
  { minUsd: 0, maxUsd: 29.99, amountUsd: 0.5, amountGhs: 5 },
  { minUsd: 30, maxUsd: 49.99, amountUsd: 1.0, amountGhs: 10 },
  { minUsd: 50, maxUsd: 99.99, amountUsd: 1.5, amountGhs: 15 },
  { minUsd: 100, maxUsd: 149.99, amountUsd: 2.0, amountGhs: 20 },
  { minUsd: 150, maxUsd: 199.99, amountUsd: 3.0, amountGhs: 30 },
  { minUsd: 200, maxUsd: 249.99, amountUsd: 4.0, amountGhs: 40 },
  { minUsd: 250, maxUsd: 299.99, amountUsd: 5.0, amountGhs: 50 },
  { minUsd: 300, maxUsd: 349.99, amountUsd: 6.0, amountGhs: 60 },
  { minUsd: 350, maxUsd: 399.99, amountUsd: 7.0, amountGhs: 70 },
  { minUsd: 400, maxUsd: 499.99, amountUsd: 8.0, amountGhs: 80 },
  { minUsd: 500, maxUsd: 599.99, amountUsd: 10.0, amountGhs: 100 },
  { minUsd: 600, maxUsd: 699.99, amountUsd: 12.0, amountGhs: 120 },
  { minUsd: 700, maxUsd: 799.99, amountUsd: 14.0, amountGhs: 140 },
  { minUsd: 800, maxUsd: 899.99, amountUsd: 16.0, amountGhs: 160 },
  { minUsd: 900, maxUsd: 999.99, amountUsd: 18.0, amountGhs: 180 },
  { minUsd: 1000, maxUsd: 1499.99, amountUsd: 20.0, amountGhs: 200 },
  { minUsd: 1500, maxUsd: 1999.99, amountUsd: 25.0, amountGhs: 250 },
  { minUsd: 2000, maxUsd: 2499.99, amountUsd: 35.0, amountGhs: 350 },
  { minUsd: 2500, maxUsd: 2999.99, amountUsd: 45.0, amountGhs: 450 },
  { minUsd: 3000, maxUsd: 3999.99, amountUsd: 55.0, amountGhs: 550 },
  { minUsd: 4000, maxUsd: 4999.99, amountUsd: 70.0, amountGhs: 700 },
  { minUsd: 5000, maxUsd: null, amountUsd: 100.0, amountGhs: 1000 },
];

const PLANS = {
  STANDARD: {
    key: 'STANDARD',
    name: 'Standard',
    description: 'Full commission scale for senior agents.',
    tiers: STANDARD_TIERS,
  },
  REDUCED: {
    key: 'REDUCED',
    name: 'Reduced',
    description: 'Reduced commission scale.',
    tiers: REDUCED_TIERS,
  },
};

const DEFAULT_PLAN_KEY = 'REDUCED';

function listPlans() {
  return Object.values(PLANS).map((plan) => ({
    key: plan.key,
    name: plan.name,
    description: plan.description,
    tiers: plan.tiers.map(serializeTier),
  }));
}

function planFor(key) {
  return PLANS[key] || PLANS[DEFAULT_PLAN_KEY];
}

function serializeTier(tier) {
  return {
    minUsd: tier.minUsd.toFixed(2),
    maxUsd: tier.maxUsd === null ? null : tier.maxUsd.toFixed(2),
    amountUsd: tier.amountUsd.toFixed(2),
    amountGhs: tier.amountGhs.toFixed(2),
  };
}

/** The tier covering this sale amount (lower bound inclusive). */
function tierForAmount(plan, amount) {
  const value = Number(amount);
  if (!Number.isFinite(value) || value < 0) return null;
  return (
    plan.tiers.find(
      (tier) => value >= tier.minUsd && (tier.maxUsd === null || value <= tier.maxUsd),
    ) || null
  );
}

/**
 * Default commission for a sale amount under a plan. The effective rate is
 * stored for reporting; the flat amount is what the ledger pays.
 */
function commissionForAmount(planKey, amount) {
  const plan = planFor(planKey);
  const tier = tierForAmount(plan, amount);
  if (!tier) return null;
  const value = Number(amount);
  return {
    planKey: plan.key,
    planName: plan.name,
    tierLabel: labelForTier(tier),
    amountUsd: tier.amountUsd,
    amountGhs: tier.amountGhs,
    rate: value > 0 ? Number((tier.amountUsd / value).toFixed(4)) : null,
  };
}

function labelForTier(tier) {
  const min = formatUsd(tier.minUsd);
  if (tier.maxUsd === null) return `${min} and above`;
  if (tier.minUsd === 0) return `Below ${formatUsd(tier.maxUsd + 0.01)}`;
  return `${min} – ${formatUsd(tier.maxUsd)}`;
}

function formatUsd(value) {
  return `$${Number(value).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

module.exports = {
  DEFAULT_PLAN_KEY,
  PLANS,
  listPlans,
  planFor,
  tierForAmount,
  commissionForAmount,
  labelForTier,
};
