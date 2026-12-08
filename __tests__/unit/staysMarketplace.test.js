jest.mock('../../src/core/services/prismaClient', () => ({
  stayPayment: { findFirst: jest.fn(), update: jest.fn() },
  stayBooking: { update: jest.fn() },
  stayRefund: { create: jest.fn(), update: jest.fn() },
  $transaction: jest.fn(),
}));
jest.mock('../../src/core/services/stripeHelpers', () => ({
  getStripe: jest.fn(),
  createRefund: jest.fn(),
}));
jest.mock('../../src/core/services/payments/paypalPayments', () => ({
  refundCapture: jest.fn(),
  createOrder: jest.fn(),
  captureOrder: jest.fn(),
  readCapture: jest.fn(),
  getOrder: jest.fn(),
}));
jest.mock('../../src/core/services/queue', () => ({
  enqueueNotification: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../src/core/services/staysRealtime', () => ({
  emitStayEvent: jest.fn(),
}));

const {
  policyForPlan,
  cancellationRefundFor,
  toUsd,
} = require('../../src/brands/ghana/staysPaymentService');

describe('Stays marketplace refund policy', () => {
  const flexible = {
    amount: 300,
    paymentStatus: 'SUCCEEDED',
    checkIn: '2026-12-20T00:00:00.000Z',
    nights: 3,
    cancellationPolicy: {
      cancellation: 'Free cancellation',
      freeCancellationHours: 24,
      penalty: 'First night',
      noShow: 'Full stay',
    },
  };

  it('normalises a flexible rate plan into a policy snapshot', () => {
    expect(policyForPlan({
      cancellation: 'Free cancellation',
      freeCancellationHours: 336,
      penalty: 'First night',
      noShow: 'First night',
    })).toMatchObject({
      cancellation: 'Free cancellation',
      freeCancellationHours: 336,
      penalty: 'First night',
      nonRefundable: false,
    });
  });

  it('marks a non-refundable plan even with no explicit flag', () => {
    expect(policyForPlan({ cancellation: 'Non-refundable', freeCancellationHours: 0 }))
      .toMatchObject({ nonRefundable: true });
  });

  it('refunds in full before the free-cancellation cutoff', () => {
    const result = cancellationRefundFor(flexible, new Date('2026-12-18T00:00:00.000Z'));
    expect(result).toMatchObject({ amount: 300, kind: 'FULL' });
  });

  it('retains the first-night penalty after the cutoff', () => {
    const result = cancellationRefundFor(flexible, new Date('2026-12-19T12:00:00.000Z'));
    expect(result).toMatchObject({ amount: 200, kind: 'PARTIAL' });
  });

  it('never refunds a non-refundable or unpaid booking', () => {
    expect(cancellationRefundFor({
      ...flexible,
      cancellationPolicy: { cancellation: 'Non-refundable' },
    }, new Date('2026-12-01T00:00:00.000Z'))).toMatchObject({ amount: 0, kind: 'NON_REFUNDABLE' });

    expect(cancellationRefundFor({
      ...flexible,
      paymentStatus: 'PENDING',
    }, new Date('2026-12-01T00:00:00.000Z'))).toMatchObject({ amount: 0, kind: 'UNPAID' });
  });

  it('converts GHS totals to USD with a fixed snapshot rate', () => {
    expect(toUsd(155000, 'GHS', 15.5)).toBe(10000);
    expect(toUsd(155, 'USD', 15.5)).toBe(155);
  });
});
