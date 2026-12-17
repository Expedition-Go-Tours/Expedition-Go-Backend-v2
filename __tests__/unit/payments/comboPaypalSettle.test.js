const prisma = require('../../../src/core/services/prismaClient');
const { readCapture, refundCapture } = require('../../../src/core/services/payments/paypalPayments');
const { materializeComboGroupInTx } = require('../../../src/core/services/comboCheckout');
const { notifyBookingsSettled } = require('../../../src/core/services/stripeHelpers');
const { settlePaypalOrder } = require('../../../src/core/services/payments/settlePaypal');

jest.mock('../../../src/core/services/prismaClient', () => ({
  checkoutDraft: { findUnique: jest.fn(), updateMany: jest.fn() },
  checkoutGroup: { findUnique: jest.fn(), update: jest.fn() },
  booking: { findMany: jest.fn(), findUnique: jest.fn() },
  bookingPaymentReconciliation: { upsert: jest.fn() },
  $transaction: jest.fn(),
}));

jest.mock('../../../src/core/services/payments/paypalPayments', () => ({
  readCapture: jest.fn(),
  refundCapture: jest.fn(),
}));

jest.mock('../../../src/core/services/comboCheckout', () => ({
  materializeComboGroupInTx: jest.fn(),
}));

jest.mock('../../../src/core/services/stripeHelpers', () => ({
  notifyBookingsSettled: jest.fn(),
}));

jest.mock('../../../src/core/services/auditLogger', () => ({ logActivity: jest.fn(() => Promise.resolve()) }));
jest.mock('../../../src/core/services/discordNotifier', () => ({ notifyDiscord: jest.fn() }));
jest.mock('../../../src/core/services/channelEmbeds', () => ({
  salesRefundIssued: jest.fn(() => ({ content: 'refund', opts: {} })),
  salesUnmappedPayment: jest.fn(() => ({ content: 'unmapped', opts: {} })),
}));

const GROUP = {
  id: 'group-1',
  status: 'HOLDING',
  paymentProvider: 'PAYPAL',
  paypalOrderId: 'ORDER-1',
  currency: 'USD',
  total: '160.00',
  tier: 'COMBO',
};

const CAPTURE = {
  provider: 'PAYPAL',
  orderId: 'ORDER-1',
  captureId: 'CAP-1',
  status: 'SUCCEEDED',
  amountMinor: 16000,
  currency: 'USD',
  draftId: 'group-1',
  payerEmail: 'buyer@example.com',
  channel: 'CARD:VISA',
};

const BOOKINGS = [{ id: 'booking-1', comboGroupId: 'group-1' }];

beforeEach(() => {
  jest.clearAllMocks();
  prisma.$transaction.mockImplementation((fn) => fn(prisma));
  prisma.checkoutDraft.findUnique.mockResolvedValue(null);
  prisma.checkoutGroup.findUnique.mockImplementation(({ where }) => {
    if (where.paypalOrderId === 'ORDER-1') return Promise.resolve(GROUP);
    if (where.id === 'group-1') return Promise.resolve({ ...GROUP, status: 'PAID' });
    return Promise.resolve(null);
  });
  prisma.checkoutGroup.update.mockResolvedValue({});
  prisma.checkoutDraft.updateMany.mockResolvedValue({ count: 1 });
  prisma.booking.findMany.mockResolvedValue(BOOKINGS);
  prisma.bookingPaymentReconciliation.upsert.mockResolvedValue({});
  readCapture.mockResolvedValue({
    orderNormalized: { orderId: 'ORDER-1', status: 'COMPLETED' },
    capture: { ...CAPTURE },
  });
  refundCapture.mockResolvedValue({
    refund: { id: 'REF-1' },
    normalized: { refundId: 'REF-1', status: 'SUCCEEDED', amountMinor: 16000, currency: 'USD' },
  });
  materializeComboGroupInTx.mockResolvedValue({ ok: true, bookings: BOOKINGS, groupId: 'group-1' });
});

describe('combo group PayPal settlement', () => {
  it('materializes every booking in the group with the PayPal capture', async () => {
    const result = await settlePaypalOrder('ORDER-1');

    expect(result).toMatchObject({ ok: true, alreadySettled: false });
    expect(materializeComboGroupInTx).toHaveBeenCalledWith(
      prisma,
      'group-1',
      expect.objectContaining({
        provider: 'PAYPAL',
        orderId: 'ORDER-1',
        captureId: 'CAP-1',
        amount: 16000,
        currency: 'USD',
      }),
    );
    expect(notifyBookingsSettled).toHaveBeenCalledWith(BOOKINGS, {
      paymentIntentId: 'CAP-1',
      source: 'paypal',
    });
    expect(refundCapture).not.toHaveBeenCalled();
  });

  it('is a no-op when the combo group is already paid', async () => {
    prisma.checkoutGroup.findUnique.mockResolvedValue({ ...GROUP, status: 'PAID' });
    const result = await settlePaypalOrder('ORDER-1');

    expect(result).toMatchObject({ ok: true, alreadySettled: true });
    expect(materializeComboGroupInTx).not.toHaveBeenCalled();
    expect(notifyBookingsSettled).not.toHaveBeenCalled();
  });

  it('refunds a late capture for an expired combo group', async () => {
    prisma.checkoutGroup.findUnique.mockResolvedValue({ ...GROUP, status: 'EXPIRED' });
    const result = await settlePaypalOrder('ORDER-1');

    expect(result).toMatchObject({ ok: false, reason: 'refunded' });
    expect(refundCapture).toHaveBeenCalledWith(expect.objectContaining({
      captureId: 'CAP-1',
      amountMinor: null,
      idempotencyKey: 'paypal-auto-refund-combo-CAP-1',
    }));
    expect(prisma.checkoutGroup.update).toHaveBeenCalledWith({
      where: { id: 'group-1' },
      data: { status: 'REFUNDED' },
    });
    expect(materializeComboGroupInTx).not.toHaveBeenCalled();
  });

  it('refunds when the captured amount does not match the combo total', async () => {
    readCapture.mockResolvedValue({
      orderNormalized: { orderId: 'ORDER-1' },
      capture: { ...CAPTURE, amountMinor: 12000 },
    });
    const result = await settlePaypalOrder('ORDER-1');

    expect(result).toMatchObject({ ok: false, reason: 'amount_mismatch' });
    expect(refundCapture).toHaveBeenCalled();
    expect(materializeComboGroupInTx).not.toHaveBeenCalled();
  });

  it('refunds the whole capture if a tour sold out during materialization', async () => {
    materializeComboGroupInTx.mockResolvedValue({
      ok: false,
      oversold: true,
      groupId: 'group-1',
      total: 160,
      currency: 'USD',
    });
    const result = await settlePaypalOrder('ORDER-1');

    expect(result).toMatchObject({ ok: false, reason: 'oversold' });
    expect(refundCapture).toHaveBeenCalled();
    expect(notifyBookingsSettled).not.toHaveBeenCalled();
  });

  it('expires the combo group and drafts when PayPal declines the capture', async () => {
    readCapture.mockResolvedValue({
      orderNormalized: { orderId: 'ORDER-1' },
      capture: { ...CAPTURE, status: 'FAILED' },
    });
    const result = await settlePaypalOrder('ORDER-1');

    expect(result).toMatchObject({ ok: false, reason: 'declined' });
    expect(prisma.checkoutDraft.updateMany).toHaveBeenCalledWith({
      where: { groupId: 'group-1', status: 'HOLDING' },
      data: { status: 'EXPIRED' },
    });
    expect(prisma.checkoutGroup.update).toHaveBeenCalledWith({
      where: { id: 'group-1' },
      data: { status: 'EXPIRED' },
    });
    expect(materializeComboGroupInTx).not.toHaveBeenCalled();
  });
});
