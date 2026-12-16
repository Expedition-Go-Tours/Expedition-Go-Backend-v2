const {
  canTransition,
  serializeDispute,
  validateDisputeInput,
} = require('../saleDisputes');

describe('saleDisputes validation', () => {
  it('validates a booking dispute', () => {
    const { data, errors } = validateDisputeInput({
      type: 'BOOKING',
      reasonCode: 'STOLEN_SALE',
      reasonDetails: 'I handled this booking and it was recorded under another agent.',
      bookingNumber: 'EGT-12345',
      evidenceNote: 'Customer confirmed by WhatsApp.',
    });
    expect(errors).toEqual([]);
    expect(data).toMatchObject({
      type: 'BOOKING',
      reasonCode: 'STOLEN_SALE',
      bookingNumber: 'EGT-12345',
      evidenceNote: 'Customer confirmed by WhatsApp.',
    });
  });

  it('validates a stripe dispute', () => {
    const { data, errors } = validateDisputeInput({
      type: 'STRIPE',
      reasonCode: 'WRONG_AGENT',
      reasonDetails: 'I sent this Stripe link to the client.',
      stripePaymentLink: 'https://buy.stripe.com/test_123',
    });
    expect(errors).toEqual([]);
    expect(data.stripePaymentLink).toBe('https://buy.stripe.com/test_123');
  });

  it('validates a cash dispute with required fields', () => {
    const { data, errors } = validateDisputeInput({
      type: 'CASH',
      reasonCode: 'STOLEN_SALE',
      reasonDetails: 'Cash was paid to me for this tour.',
      cashCustomerName: 'Ama Mensah',
      cashTourTitle: 'Cape Coast Tour',
      cashAmountUsd: '150.00',
      cashSaleDate: '2026-12-10',
      cashParticipants: 2,
      cashNote: 'Paid in person',
    });
    expect(errors).toEqual([]);
    expect(data.cashAmountUsd).toBe(150);
    expect(data.cashParticipants).toBe(2);
    expect(data.cashSaleDate).toBe('2026-12-10');
  });

  it('rejects missing/invalid fields', () => {
    expect(validateDisputeInput({ type: 'BOOKING', reasonCode: 'STOLEN_SALE', reasonDetails: 'x', bookingNumber: '' }).errors.join(' ')).toMatch(/explain what happened/i);
    expect(validateDisputeInput({ type: 'BOOKING', reasonCode: 'STOLEN_SALE', reasonDetails: 'long enough', bookingNumber: '' }).errors.join(' ')).toMatch(/booking reference/i);
    expect(validateDisputeInput({ type: 'STRIPE', reasonCode: 'STOLEN_SALE', reasonDetails: 'long enough', stripePaymentLink: '' }).errors.join(' ')).toMatch(/Stripe payment link/i);
    expect(validateDisputeInput({ type: 'CASH', reasonCode: 'STOLEN_SALE', reasonDetails: 'long enough', cashCustomerName: 'A', cashTourTitle: 'Tour', cashAmountUsd: 10, cashSaleDate: '2026-12-10', cashParticipants: 1 }).errors.join(' ')).toMatch(/customer name/i);
    expect(validateDisputeInput({ type: 'BOOKING', reasonCode: 'NOPE', reasonDetails: 'long enough', bookingNumber: 'EGT-1' }).errors.join(' ')).toMatch(/reason/i);
  });
});

describe('saleDisputes transitions', () => {
  it('allows expected transitions only', () => {
    expect(canTransition('OPEN', 'review')).toBe(true);
    expect(canTransition('OPEN', 'dismiss')).toBe(true);
    expect(canTransition('OPEN', 'resolve')).toBe(true);
    expect(canTransition('OPEN', 'withdraw')).toBe(true);
    expect(canTransition('UNDER_REVIEW', 'resolve')).toBe(true);
    expect(canTransition('UNDER_REVIEW', 'withdraw')).toBe(false);
    expect(canTransition('RESOLVED', 'resolve')).toBe(false);
    expect(canTransition('DISMISSED', 'dismiss')).toBe(false);
    expect(canTransition('WITHDRAWN', 'resolve')).toBe(false);
  });
});

describe('serializeDispute', () => {
  it('normalizes money/date fields', () => {
    const out = serializeDispute({
      id: 'd1',
      type: 'CASH',
      status: 'OPEN',
      reasonCode: 'OTHER',
      reasonDetails: 'details',
      evidenceNote: null,
      submittedByUid: 'u1',
      submittedByName: 'Ama',
      submittedByEmail: null,
      bookingNumber: null,
      bookingId: null,
      bookingSource: null,
      bookingSnapshot: null,
      stripePaymentLink: null,
      stripeLinkId: null,
      stripePaymentIntentId: null,
      stripeAmountUsd: null,
      stripeCurrency: null,
      stripeCustomerName: null,
      stripeCustomerEmail: null,
      stripeStatus: null,
      cashCustomerName: 'Guest',
      cashTourTitle: 'Tour',
      cashAmountUsd: 120,
      cashSaleDate: new Date('2026-12-10T00:00:00.000Z'),
      cashParticipants: 2,
      cashNote: null,
      existingSaleId: null,
      existingSaleAgentUid: null,
      existingSaleAgentName: null,
      matchedAt: null,
      resolutionType: null,
      resolutionNote: null,
      resolvedByUid: null,
      resolvedByName: null,
      resolvedAt: null,
      reassignedSaleId: null,
      withdrawnAt: null,
      createdAt: new Date('2026-12-16T10:00:00.000Z'),
      updatedAt: new Date('2026-12-16T10:00:00.000Z'),
    });
    expect(out.cashAmountUsd).toBe('120.00');
    expect(out.cashSaleDate).toBe('2026-12-10');
    expect(out.reasonLabel).toBe('Other');
    expect(out.resolutionTypeLabel).toBeNull();
  });
});
