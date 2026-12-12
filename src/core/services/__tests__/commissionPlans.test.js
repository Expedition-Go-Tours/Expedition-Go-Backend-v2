const {
  DEFAULT_PLAN_KEY,
  PLANS,
  commissionForAmount,
  planFor,
  tierForAmount,
} = require('../commissionPlans');

describe('commission plans', () => {
  it('defaults to the reduced plan', () => {
    expect(DEFAULT_PLAN_KEY).toBe('REDUCED');
    expect(planFor('nope').key).toBe('REDUCED');
  });

  it('prices standard tier edges (lower bound inclusive)', () => {
    expect(commissionForAmount('STANDARD', 0.01).amountUsd).toBe(1);
    expect(commissionForAmount('STANDARD', 29.99).amountUsd).toBe(1);
    expect(commissionForAmount('STANDARD', 30).amountUsd).toBe(1.5);
    expect(commissionForAmount('STANDARD', 49.99).amountUsd).toBe(1.5);
    expect(commissionForAmount('STANDARD', 50).amountUsd).toBe(2.5);
    expect(commissionForAmount('STANDARD', 99.99).amountUsd).toBe(2.5);
    expect(commissionForAmount('STANDARD', 100).amountUsd).toBe(3.5);
    expect(commissionForAmount('STANDARD', 999.99).amountUsd).toBe(27);
    expect(commissionForAmount('STANDARD', 1000).amountUsd).toBe(30);
    expect(commissionForAmount('STANDARD', 4999.99).amountUsd).toBe(120);
    expect(commissionForAmount('STANDARD', 5000).amountUsd).toBe(150);
    expect(commissionForAmount('STANDARD', 25000).amountUsd).toBe(150);
  });

  it('prices reduced tier edges', () => {
    expect(commissionForAmount('REDUCED', 29.99).amountUsd).toBe(0.5);
    expect(commissionForAmount('REDUCED', 30).amountUsd).toBe(1);
    expect(commissionForAmount('REDUCED', 50).amountUsd).toBe(1.5);
    expect(commissionForAmount('REDUCED', 100).amountUsd).toBe(2);
    expect(commissionForAmount('REDUCED', 500).amountUsd).toBe(10);
    expect(commissionForAmount('REDUCED', 1000).amountUsd).toBe(20);
    expect(commissionForAmount('REDUCED', 5000).amountUsd).toBe(100);
  });

  it('carries the agreed GHS amount for the tier', () => {
    expect(commissionForAmount('STANDARD', 50).amountGhs).toBe(25);
    expect(commissionForAmount('REDUCED', 50).amountGhs).toBe(15);
    expect(commissionForAmount('STANDARD', 5000).amountGhs).toBe(1500);
  });

  it('labels the first and last tiers', () => {
    expect(commissionForAmount('STANDARD', 10).tierLabel).toBe('Below $30.00');
    expect(commissionForAmount('STANDARD', 6000).tierLabel).toBe('$5,000.00 and above');
    expect(commissionForAmount('STANDARD', 75).tierLabel).toBe('$50.00 – $99.99');
  });

  it('blocks negative amounts', () => {
    expect(tierForAmount(PLANS.STANDARD, -1)).toBeNull();
    expect(commissionForAmount('STANDARD', Number.NaN)).toBeNull();
  });

  // The two tables are business definitions; assert every row so a typo in a
  // range, USD amount or GHS amount fails the suite.
  const STANDARD_ROWS = [
    [0, 29.99, 1, 10],
    [30, 49.99, 1.5, 15],
    [50, 99.99, 2.5, 25],
    [100, 149.99, 3.5, 35],
    [150, 199.99, 5, 50],
    [200, 249.99, 6, 60],
    [250, 299.99, 7.5, 75],
    [300, 349.99, 9, 90],
    [350, 399.99, 10.5, 105],
    [400, 499.99, 12, 120],
    [500, 599.99, 15, 150],
    [600, 699.99, 18, 180],
    [700, 799.99, 21, 210],
    [800, 899.99, 24, 240],
    [900, 999.99, 27, 270],
    [1000, 1499.99, 30, 300],
    [1500, 1999.99, 45, 450],
    [2000, 2499.99, 60, 600],
    [2500, 2999.99, 75, 750],
    [3000, 3999.99, 90, 900],
    [4000, 4999.99, 120, 1200],
    [5000, null, 150, 1500],
  ];

  const REDUCED_ROWS = [
    [0, 29.99, 0.5, 5],
    [30, 49.99, 1, 10],
    [50, 99.99, 1.5, 15],
    [100, 149.99, 2, 20],
    [150, 199.99, 3, 30],
    [200, 249.99, 4, 40],
    [250, 299.99, 5, 50],
    [300, 349.99, 6, 60],
    [350, 399.99, 7, 70],
    [400, 499.99, 8, 80],
    [500, 599.99, 10, 100],
    [600, 699.99, 12, 120],
    [700, 799.99, 14, 140],
    [800, 899.99, 16, 160],
    [900, 999.99, 18, 180],
    [1000, 1499.99, 20, 200],
    [1500, 1999.99, 25, 250],
    [2000, 2499.99, 35, 350],
    [2500, 2999.99, 45, 450],
    [3000, 3999.99, 55, 550],
    [4000, 4999.99, 70, 700],
    [5000, null, 100, 1000],
  ];

  function rowsOf(plan) {
    return plan.tiers.map((tier) => [
      Number(tier.minUsd),
      tier.maxUsd === null ? null : Number(tier.maxUsd),
      tier.amountUsd,
      tier.amountGhs,
    ]);
  }

  it('matches the agreed Standard table row for row', () => {
    expect(rowsOf(PLANS.STANDARD)).toEqual(STANDARD_ROWS);
  });

  it('matches the agreed Reduced table row for row', () => {
    expect(rowsOf(PLANS.REDUCED)).toEqual(REDUCED_ROWS);
  });

  it('keeps ranges contiguous and ordered', () => {
    for (const plan of Object.values(PLANS)) {
      for (let index = 1; index < plan.tiers.length; index += 1) {
        const previous = plan.tiers[index - 1];
        const current = plan.tiers[index];
        expect(current.minUsd).toBeCloseTo(Number(previous.maxUsd) + 0.01, 2);
      }
      expect(plan.tiers[plan.tiers.length - 1].maxUsd).toBeNull();
    }
  });
});
