const prisma = require('../../../src/core/services/prismaClient');
const paypalPayments = require('../../../src/core/services/payments/paypalPayments');
const { settlePaypalOrder } = require('../../../src/core/services/payments/settlePaypal');
const {
  startComboPaypalCheckout,
  captureComboAndSettlePaypal,
  getComboPaypalApproval,
} = require('../../../src/core/services/payments');

jest.mock('../../../src/core/services/prismaClient', () => ({
  checkoutGroup: { findUnique: jest.fn() },
  checkoutDraft: { findUnique: jest.fn() },
}));

jest.mock('../../../src/core/services/payments/paypalPayments', () => ({
  createOrder: jest.fn(),
  captureOrder: jest.fn(),
  getOrder: jest.fn(),
}));

jest.mock('../../../src/core/services/payments/settlePaypal', () => ({
  settlePaypalOrder: jest.fn(),
}));

jest.mock('../../../src/core/services/stripeHelpers', () => ({ createRefund: jest.fn() }));

const BRAND = { storefrontUrl: 'https://www.travioghana.com', brandName: 'TravioGhana', key: 'ghana' };
const GROUP = {
  id: 'group-1',
  customerId: 'cust-1',
  status: 'HOLDING',
  paymentProvider: 'PAYPAL',
  paypalOrderId: 'ORDER-1',
  currency: 'USD',
  total: '160.00',
  tier: 'COMBO',
  expiresAt: new Date('2026-12-20T12:00:00Z'),
};

beforeEach(() => {
  jest.clearAllMocks();
  prisma.checkoutGroup.findUnique.mockResolvedValue(GROUP);
  paypalPayments.createOrder.mockResolvedValue({
    orderId: 'ORDER-1',
    approvalUrl: 'https://www.sandbox.paypal.com/checkoutnow?token=ORDER-1',
  });
  paypalPayments.captureOrder.mockResolvedValue({});
  settlePaypalOrder.mockResolvedValue({ ok: true, groupId: 'group-1' });
  paypalPayments.getOrder.mockResolvedValue({
    order: {
      id: 'ORDER-1',
      status: 'CREATED',
      links: [{ rel: 'approve', href: 'https://www.sandbox.paypal.com/checkoutnow?token=ORDER-1' }],
    },
  });
});

describe('combo PayPal payment facade', () => {
  it('creates one order for the whole group with combo return/cancel URLs', async () => {
    const order = await startComboPaypalCheckout({
      groupId: 'group-1',
      amountMinor: 16000,
      currency: 'USD',
      description: 'December Deals combo',
      brand: BRAND,
      cancelPath: '/december-deals/checkout?tours=tour-a%2Ctour-b',
    });

    expect(order.orderId).toBe('ORDER-1');
    expect(paypalPayments.createOrder).toHaveBeenCalledWith(expect.objectContaining({
      draftId: 'group-1',
      amountMinor: 16000,
      currency: 'USD',
      idempotencyKey: 'paypal-order-combo-group-1',
      returnUrl: 'https://www.travioghana.com/december-deals/paypal/return?group=group-1',
      cancelUrl: 'https://www.travioghana.com/december-deals/checkout?tours=tour-a%2Ctour-b&paypal=cancelled&group=group-1',
    }));
  });

  it('captures the group order once and hands off to combo settlement', async () => {
    const result = await captureComboAndSettlePaypal('ORDER-1', {
      customerId: 'cust-1',
      groupId: 'group-1',
    });

    expect(result).toMatchObject({ ok: true });
    expect(paypalPayments.captureOrder).toHaveBeenCalledWith('ORDER-1', {
      idempotencyKey: 'paypal-capture-combo-group-1',
    });
    expect(settlePaypalOrder).toHaveBeenCalledWith('ORDER-1', { source: 'return' });
  });

  it('refuses to capture another provider\'s or another customer\'s group', async () => {
    expect(await captureComboAndSettlePaypal('ORDER-1', { customerId: 'other', groupId: 'group-1' }))
      .toEqual({ ok: false, reason: 'not_owner' });

    prisma.checkoutGroup.findUnique.mockResolvedValue({ ...GROUP, paymentProvider: 'STRIPE' });
    expect(await captureComboAndSettlePaypal('ORDER-1', { groupId: 'group-1' }))
      .toEqual({ ok: false, reason: 'provider_mismatch' });
    expect(paypalPayments.captureOrder).not.toHaveBeenCalled();
  });

  it('does not capture again when the group is already paid', async () => {
    prisma.checkoutGroup.findUnique.mockResolvedValue({ ...GROUP, status: 'PAID' });
    const result = await captureComboAndSettlePaypal('ORDER-1', { groupId: 'group-1' });

    expect(result).toMatchObject({ ok: true, alreadySettled: true });
    expect(paypalPayments.captureOrder).not.toHaveBeenCalled();
  });

  it('returns a fresh approval link for an open PayPal combo group', async () => {
    const result = await getComboPaypalApproval('group-1');

    expect(result).toMatchObject({
      ok: true,
      status: 'HOLDING',
      orderStatus: 'CREATED',
      approvalUrl: 'https://www.sandbox.paypal.com/checkoutnow?token=ORDER-1',
      groupId: 'group-1',
    });
    expect(paypalPayments.getOrder).toHaveBeenCalledWith('ORDER-1');
  });

  it('returns PAID without calling PayPal once the group is settled', async () => {
    prisma.checkoutGroup.findUnique.mockResolvedValue({ ...GROUP, status: 'PAID' });
    const result = await getComboPaypalApproval('group-1');

    expect(result).toMatchObject({ ok: true, status: 'PAID', approvalUrl: null });
    expect(paypalPayments.getOrder).not.toHaveBeenCalled();
  });
});
