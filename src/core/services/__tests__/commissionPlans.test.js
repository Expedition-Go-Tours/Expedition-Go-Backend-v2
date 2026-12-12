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
});
