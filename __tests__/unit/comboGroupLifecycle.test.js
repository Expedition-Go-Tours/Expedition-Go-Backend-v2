jest.mock('../../src/core/services/prismaClient', () => ({
  checkoutGroup: { findUnique: jest.fn(), findMany: jest.fn(), updateMany: jest.fn() },
  checkoutDraft: { findMany: jest.fn(), updateMany: jest.fn() },
  superSaleReward: { updateMany: jest.fn() },
  $transaction: jest.fn(),
}));

jest.mock('../../src/core/services/stripeHelpers', () => ({
  getStripe: jest.fn(),
  createRefund: jest.fn(),
  notifyBookingsSettled: jest.fn(),
}));

jest.mock('../../src/core/services/comboCheckout', () => ({
  materializeComboGroupInTx: jest.fn(),
}));

jest.mock('../../src/core/services/adminNotificationService', () => ({
  notifyAdmin: jest.fn(() => Promise.resolve()),
}));

const prisma = require('../../src/core/services/prismaClient');
const stripeHelpers = require('../../src/core/services/stripeHelpers');
const { materializeComboGroupInTx } = require('../../src/core/services/comboCheckout');
const {
  settleOrExpireStripeComboGroup,
  expireStaleStripeComboGroups,
} = require('../../src/core/services/comboGroupLifecycle');

const now = new Date('2026-12-17T11:00:00Z');
const holdingGroup = {
  id: 'group-1',
  status: 'HOLDING',
  paymentProvider: 'STRIPE',
  stripePaymentIntentId: 'pi_1',
  expiresAt: new Date('2026-12-17T10:00:00Z'),
};

let tx;
let stripe;

beforeEach(() => {
  jest.clearAllMocks();
  stripe = {
    paymentIntents: {
      retrieve: jest.fn(),
      cancel: jest.fn(async () => ({ id: 'pi_1', status: 'canceled' })),
    },
  };
  stripeHelpers.getStripe.mockReturnValue(stripe);
  stripeHelpers.createRefund.mockResolvedValue({ id: 're_1' });
  tx = {
    checkoutDraft: {
      findMany: jest.fn(async () => [{ id: 'draft-1' }, { id: 'draft-2' }]),
      updateMany: jest.fn(async () => ({ count: 2 })),
    },
    checkoutGroup: {
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    superSaleReward: {
      updateMany: jest.fn(async () => ({ count: 0 })),
    },
  };
  prisma.$transaction.mockImplementation(async (cb) => cb(tx));
  prisma.checkoutGroup.findUnique.mockResolvedValue(holdingGroup);
  prisma.checkoutGroup.findMany.mockResolvedValue([]);
  materializeComboGroupInTx.mockResolvedValue(null);
});

describe('settleOrExpireStripeComboGroup', () => {
  it('cancels an abandoned unconfirmed PaymentIntent and expires drafts + group atomically', async () => {
    stripe.paymentIntents.retrieve.mockResolvedValue({ id: 'pi_1', status: 'requires_payment_method' });

    const result = await settleOrExpireStripeComboGroup('group-1', { now });

    expect(result.outcome).toBe('expired');
    expect(result.released).toBe(2);
    expect(stripe.paymentIntents.cancel).toHaveBeenCalledWith('pi_1');
    expect(tx.checkoutDraft.updateMany).toHaveBeenCalledWith({
      where: { groupId: 'group-1', status: 'HOLDING' },
      data: { status: 'EXPIRED' },
    });
    expect(tx.checkoutGroup.updateMany).toHaveBeenCalledWith({
      where: { id: 'group-1', status: 'HOLDING' },
      data: { status: 'EXPIRED' },
    });
    expect(stripeHelpers.notifyBookingsSettled).not.toHaveBeenCalled();
  });

  it('expires an already canceled intent without calling cancel again', async () => {
    stripe.paymentIntents.retrieve.mockResolvedValue({ id: 'pi_1', status: 'canceled' });

    const result = await settleOrExpireStripeComboGroup('group-1', { now });

    expect(result.outcome).toBe('expired');
    expect(stripe.paymentIntents.cancel).not.toHaveBeenCalled();
    expect(tx.checkoutGroup.updateMany).toHaveBeenCalled();
  });

  it('materializes a paid group when the webhook was lost', async () => {
    const intent = { id: 'pi_1', status: 'succeeded', amount: 32000, currency: 'usd' };
    stripe.paymentIntents.retrieve.mockResolvedValue(intent);
    materializeComboGroupInTx.mockResolvedValue({
      ok: true,
      groupId: 'group-1',
      bookings: [{ id: 'b1' }, { id: 'b2' }],
    });

    const result = await settleOrExpireStripeComboGroup('group-1', { now });

    expect(result.outcome).toBe('materialized');
    expect(stripe.paymentIntents.cancel).not.toHaveBeenCalled();
    expect(materializeComboGroupInTx).toHaveBeenCalledWith(tx, 'group-1', intent);
    expect(stripeHelpers.notifyBookingsSettled).toHaveBeenCalledWith(
      [{ id: 'b1' }, { id: 'b2' }],
      expect.objectContaining({ paymentIntentId: 'pi_1' }),
    );
    expect(tx.checkoutGroup.updateMany).not.toHaveBeenCalled();
  });

  it('refunds a paid but oversold group without expiring it as abandoned', async () => {
    stripe.paymentIntents.retrieve.mockResolvedValue({ id: 'pi_1', status: 'succeeded', amount: 32000 });
    materializeComboGroupInTx.mockResolvedValue({
      ok: false,
      oversold: true,
      groupId: 'group-1',
      total: 320,
      currency: 'USD',
    });

    const result = await settleOrExpireStripeComboGroup('group-1', { now });

    expect(result.outcome).toBe('refunded');
    expect(stripeHelpers.createRefund).toHaveBeenCalledWith('pi_1');
    expect(tx.checkoutGroup.updateMany).not.toHaveBeenCalled();
  });

  it('leaves a processing intent alone for the next sweep', async () => {
    stripe.paymentIntents.retrieve.mockResolvedValue({ id: 'pi_1', status: 'processing' });

    const result = await settleOrExpireStripeComboGroup('group-1', { now });

    expect(result.outcome).toBe('retry');
    expect(stripe.paymentIntents.cancel).not.toHaveBeenCalled();
    expect(tx.checkoutGroup.updateMany).not.toHaveBeenCalled();
  });

  it('retries without touching holds when Stripe cannot be reached', async () => {
    stripe.paymentIntents.retrieve.mockRejectedValue(new Error('network down'));

    const result = await settleOrExpireStripeComboGroup('group-1', { now });

    expect(result.outcome).toBe('retry');
    expect(tx.checkoutGroup.updateMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('handles a cancel race that actually succeeded by settling the paid group', async () => {
    stripe.paymentIntents.retrieve
      .mockResolvedValueOnce({ id: 'pi_1', status: 'requires_payment_method' })
      .mockResolvedValueOnce({ id: 'pi_1', status: 'succeeded', amount: 32000 });
    stripe.paymentIntents.cancel.mockRejectedValueOnce(new Error('already succeeded'));
    materializeComboGroupInTx.mockResolvedValue({ ok: true, groupId: 'group-1', bookings: [{ id: 'b1' }] });

    const result = await settleOrExpireStripeComboGroup('group-1', { now });

    expect(result.outcome).toBe('materialized');
    expect(materializeComboGroupInTx).toHaveBeenCalled();
    expect(tx.checkoutGroup.updateMany).not.toHaveBeenCalled();
  });

  it('skips non-HOLDING and non-Stripe groups', async () => {
    prisma.checkoutGroup.findUnique.mockResolvedValueOnce({ ...holdingGroup, status: 'EXPIRED' });
    expect((await settleOrExpireStripeComboGroup('group-1', { now })).outcome).toBe('skipped');

    prisma.checkoutGroup.findUnique.mockResolvedValueOnce({ ...holdingGroup, paymentProvider: 'PAYPAL' });
    expect((await settleOrExpireStripeComboGroup('group-1', { now })).outcome).toBe('skipped');
    expect(stripe.paymentIntents.retrieve).not.toHaveBeenCalled();
  });
});

describe('expireStaleStripeComboGroups', () => {
  it('queries Stripe HOLDING groups past expiresAt + grace and expires them', async () => {
    prisma.checkoutGroup.findMany.mockResolvedValue([
      { id: 'group-1', expiresAt: new Date('2026-12-17T10:00:00Z') },
    ]);
    prisma.checkoutGroup.findUnique.mockResolvedValue(holdingGroup);
    stripe.paymentIntents.retrieve.mockResolvedValue({ id: 'pi_1', status: 'requires_payment_method' });

    const result = await expireStaleStripeComboGroups({ now, graceMinutes: 2 });

    expect(prisma.checkoutGroup.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        status: 'HOLDING',
        paymentProvider: 'STRIPE',
        expiresAt: { lt: new Date('2026-12-17T10:58:00Z') },
      },
    }));
    expect(result).toEqual({
      stale: 1,
      expired: 1,
      materialized: 0,
      refunded: 0,
      skipped: 0,
      retried: 0,
    });
    expect(stripe.paymentIntents.cancel).toHaveBeenCalledWith('pi_1');
  });

  it('does nothing when there are no stale groups', async () => {
    const result = await expireStaleStripeComboGroups({ now });
    expect(result.stale).toBe(0);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
