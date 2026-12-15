const {
  commissionState,
  commissionDecisionFor,
  commissionDeduction,
  netCommission,
  dateOnly,
  isManager,
  isSafeHttpsUrl,
  isTerminalBookingStatus,
  money,
  normalizeReference,
  parseAmountUsd,
  roundMoney,
  tourTypeFrom,
} = require('../../src/core/services/salesHelpers');

describe('sales helpers', () => {
  it('normalises a pasted reference', () => {
    expect(normalizeReference('  #exp-30528783-2026-235 ')).toBe('EXP-30528783-2026-235');
    expect(normalizeReference(null)).toBe('');
  });

  it('recognises manager roles only', () => {
    expect(isManager(['MANAGER'])).toBe(true);
    expect(isManager(['ADMIN'])).toBe(true);
    expect(isManager(['AGENT'])).toBe(false);
    expect(isManager([])).toBe(false);
  });

  it('formats date-only values in UTC', () => {
    expect(dateOnly(new Date('2026-12-01T23:30:00.000Z'))).toBe('2026-12-01');
    expect(dateOnly('not-a-date')).toBe(null);
  });

  it('formats money to two decimals', () => {
    expect(money('158.4')).toBe('158.40');
    expect(money(0)).toBe('0.00');
    expect(money(null)).toBe(null);
  });

  it('extracts a tour type from categorization', () => {
    expect(tourTypeFrom({ category: 'day_tour' })).toBe('Day Tour');
    expect(tourTypeFrom({ category: { value: 'multi-day' } })).toBe('Multi Day');
    expect(tourTypeFrom({}, 'Cape Coast option')).toBe('Cape Coast option');
    expect(tourTypeFrom(null)).toBe('Tour');
  });

  it('validates USD amounts', () => {
    expect(parseAmountUsd('158.40')).toBe(158.4);
    expect(parseAmountUsd('0')).toBe(null);
    expect(parseAmountUsd('-5')).toBe(null);
    expect(parseAmountUsd('12.345')).toBe(null);
    expect(parseAmountUsd('abc')).toBe(null);
    expect(parseAmountUsd('')).toBe(null);
  });

  it('accepts only https payment links', () => {
    expect(isSafeHttpsUrl('https://buy.stripe.com/test')).toBe(true);
    expect(isSafeHttpsUrl('http://buy.stripe.com/test')).toBe(false);
    expect(isSafeHttpsUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeHttpsUrl('not a url')).toBe(false);
  });

  it('blocks terminal booking statuses', () => {
    expect(isTerminalBookingStatus('CANCELLED')).toBe(true);
    expect(isTerminalBookingStatus('REFUNDED')).toBe(true);
    expect(isTerminalBookingStatus('CONFIRMED')).toBe(false);
    expect(isTerminalBookingStatus('COMPLETED')).toBe(false);
  });

  it('rounds to cents', () => {
    expect(roundMoney(158.4 * 0.05)).toBe(7.92);
    expect(roundMoney(0.1 + 0.2)).toBe(0.3);
  });
});

describe('commissionState', () => {
  const baseSale = {
    status: 'ACTIVE',
    commissionAmount: '7.92',
    commissionBaseUsd: '158.40',
  };
  const paidBooking = {
    status: 'CONFIRMED',
    paymentStatus: 'SUCCEEDED',
    refundStatus: null,
    disputes: [],
  };

  it('is NOT_ELIGIBLE while the booking is unpaid', () => {
    expect(
      commissionState({
        sale: baseSale,
        booking: { ...paidBooking, paymentStatus: 'PENDING' },
      }),
    ).toBe('NOT_ELIGIBLE');
  });

  it('is UNSET when paid but no commission has been set', () => {
    expect(
      commissionState({
        sale: { ...baseSale, commissionAmount: null },
        booking: paidBooking,
      }),
    ).toBe('UNSET');
  });

  it('is PAYABLE when paid, set, and the tour is healthy', () => {
    expect(commissionState({ sale: baseSale, booking: paidBooking })).toBe('PAYABLE');
  });

  it('still counts a refunded booking as earned (not ineligible)', () => {
    expect(
      commissionState({
        sale: baseSale,
        booking: { ...paidBooking, status: 'REFUNDED', paymentStatus: 'REFUNDED' },
      }),
    ).toBe('AT_RISK');
  });

  it('is AT_RISK after a cancellation, refund or open dispute', () => {
    expect(
      commissionState({ sale: baseSale, booking: { ...paidBooking, status: 'CANCELLED' } }),
    ).toBe('AT_RISK');
    expect(
      commissionState({ sale: baseSale, booking: { ...paidBooking, refundStatus: 'SUCCEEDED' } }),
    ).toBe('AT_RISK');
    expect(
      commissionState({
        sale: baseSale,
        booking: { ...paidBooking, disputes: [{ id: 'd1' }] },
      }),
    ).toBe('AT_RISK');
  });

  it('is VOIDED when the sale was voided', () => {
    expect(
      commissionState({ sale: { ...baseSale, status: 'VOIDED' }, booking: paidBooking }),
    ).toBe('VOIDED');
  });
});

describe('commission deductions', () => {
  const sale = { commissionAmount: '8.00', commissionDeductionWaived: false };
  const paid = {
    status: 'CONFIRMED',
    paymentStatus: 'SUCCEEDED',
    refundStatus: null,
    grossAmount: '160.00',
    refundAmount: null,
  };

  it('deducts nothing while the booking is healthy', () => {
    expect(commissionDeduction({ sale, booking: paid })).toBe(0);
    expect(netCommission({ sale, booking: paid })).toBe(8);
  });

  it('deducts the full commission on a full refund', () => {
    const booking = { ...paid, status: 'REFUNDED', refundStatus: 'SUCCEEDED', refundAmount: '160.00' };
    expect(commissionDeduction({ sale, booking })).toBe(8);
    expect(netCommission({ sale, booking })).toBe(0);
  });

  it('prorates a partial refund by the refunded share', () => {
    const booking = { ...paid, refundStatus: 'SUCCEEDED', refundAmount: '80.00' };
    expect(commissionDeduction({ sale, booking })).toBe(4);
    expect(netCommission({ sale, booking })).toBe(4);
  });

  it('waits for a pending refund to settle', () => {
    const booking = { ...paid, refundStatus: 'PENDING', refundAmount: '160.00' };
    expect(commissionDeduction({ sale, booking })).toBe(0);
  });

  it('respects a manager waiver', () => {
    const booking = { ...paid, status: 'REFUNDED', refundStatus: 'SUCCEEDED', refundAmount: '160.00' };
    expect(
      commissionDeduction({ sale: { ...sale, commissionDeductionWaived: true }, booking }),
    ).toBe(0);
    expect(
      netCommission({ sale: { ...sale, commissionDeductionWaived: true }, booking }),
    ).toBe(8);
  });
});

describe('commissionState — manual Stripe payment link', () => {
  const paidSale = {
    status: 'ACTIVE',
    bookingId: null,
    booking: null,
    amountUsd: '75.00',
    commissionAmount: '2.50',
    commissionBaseUsd: '75.00',
  };

  it('is PAYABLE when a link-only sale is paid on Stripe', () => {
    expect(
      commissionState({
        sale: { ...paidSale, stripePaymentStatus: 'PAID' },
        booking: {},
      }),
    ).toBe('PAYABLE');
  });

  it('is NOT_ELIGIBLE while the Stripe link is still open', () => {
    expect(
      commissionState({
        sale: { ...paidSale, stripePaymentStatus: 'OPEN' },
        booking: {},
      }),
    ).toBe('NOT_ELIGIBLE');
  });

  it('counts a paid manual link on a booking sale only when it covers the amount', () => {
    const booking = { status: 'PENDING', paymentStatus: 'PENDING', disputes: [] };
    expect(
      commissionState({
        sale: {
          ...paidSale,
          bookingId: 'bk_1',
          stripePaymentStatus: 'PAID',
          stripeAmountUsd: '75.00',
        },
        booking,
      }),
    ).toBe('PAYABLE');
    expect(
      commissionState({
        sale: {
          ...paidSale,
          bookingId: 'bk_1',
          stripePaymentStatus: 'PAID',
          stripeAmountUsd: '20.00',
        },
        booking,
      }),
    ).toBe('NOT_ELIGIBLE');
  });
});


describe('commissionState — cash sale approval', () => {
  const cashSale = {
    status: 'ACTIVE',
    bookingId: null,
    bookingSource: 'CASH',
    amountUsd: '75.00',
    commissionAmount: '2.50',
    commissionBaseUsd: '75.00',
  };

  it('is NOT_ELIGIBLE until a manager approves the cash sale', () => {
    expect(
      commissionState({ sale: { ...cashSale, approvalStatus: 'PENDING' }, booking: {} }),
    ).toBe('NOT_ELIGIBLE');
  });

  it('is PAYABLE once the cash sale is approved', () => {
    expect(
      commissionState({ sale: { ...cashSale, approvalStatus: 'APPROVED' }, booking: {} }),
    ).toBe('PAYABLE');
  });
});

describe('commission decision (ineligible / forfeited)', () => {
  const sale = {
    status: 'ACTIVE',
    commissionAmount: '7.92',
    commissionBaseUsd: '158.40',
  };
  const paidBooking = {
    status: 'CONFIRMED',
    paymentStatus: 'SUCCEEDED',
    refundStatus: null,
    disputes: [],
  };

  it('reads the decision from the sale, falling back to legacy forfeit columns', () => {
    expect(commissionDecisionFor({ commissionDecision: 'INELIGIBLE' })).toBe('INELIGIBLE');
    expect(commissionDecisionFor({ commissionDecision: 'FORFEITED' })).toBe('FORFEITED');
    expect(commissionDecisionFor({ commissionForfeited: true })).toBe('FORFEITED');
    expect(commissionDecisionFor({ commissionDecision: null, commissionForfeited: false })).toBe(
      null,
    );
  });

  it('is INELIGIBLE when a manager marked the sale ineligible', () => {
    expect(
      commissionState({
        sale: { ...sale, commissionDecision: 'INELIGIBLE' },
        booking: paidBooking,
      }),
    ).toBe('INELIGIBLE');
  });

  it('is INELIGIBLE when the commission was forfeited', () => {
    expect(
      commissionState({
        sale: { ...sale, commissionDecision: 'FORFEITED', commissionDecisionReason: 'No-show' },
        booking: paidBooking,
      }),
    ).toBe('INELIGIBLE');
  });

  it('pays nothing on a decided sale', () => {
    expect(
      netCommission({
        sale: { ...sale, commissionDecision: 'INELIGIBLE' },
        booking: paidBooking,
      }),
    ).toBe(0);
    expect(
      netCommission({ sale: { ...sale, commissionForfeited: true }, booking: paidBooking }),
    ).toBe(0);
  });
});

describe('commissionState — Stripe sale approval', () => {
  const stripeSale = {
    status: 'ACTIVE',
    bookingId: null,
    bookingSource: 'STRIPE',
    amountUsd: '158.00',
    stripePaymentStatus: 'PAID',
    stripeAmountUsd: '158.00',
    commissionAmount: '5.00',
    commissionBaseUsd: '158.00',
  };

  it('holds a paid Stripe sale back until a manager approves it', () => {
    expect(commissionState({ sale: { ...stripeSale, approvalStatus: 'PENDING' }, booking: {} })).toBe(
      'NOT_ELIGIBLE',
    );
  });

  it('is PAYABLE once the Stripe sale is approved', () => {
    expect(
      commissionState({ sale: { ...stripeSale, approvalStatus: 'APPROVED' }, booking: {} }),
    ).toBe('PAYABLE');
  });

  it('leaves sales recorded before approval existed payable', () => {
    expect(commissionState({ sale: { ...stripeSale, approvalStatus: null }, booking: {} })).toBe(
      'PAYABLE',
    );
  });
});
