/**
 * PayPal branch of the booking-change top-up.
 *
 * The Stripe path minted a PaymentIntent; PayPal must mint a fresh order and
 * park the change until the browser return or the capture webhook settles it.
 * These tests pin the order shape, the amount guard, and idempotency without
 * touching the full capacity/pricing transaction.
 */

jest.mock('../../src/core/services/prismaClient', () => ({
  bookingChange: {
    findFirst: jest.fn(),
    findMany: jest.fn(),
    findUnique: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  },
  booking: { update: jest.fn() },
  $transaction: jest.fn(),
}));

jest.mock('../../src/core/services/payments/paypalPayments', () => ({
  createOrder: jest.fn(),
  readCapture: jest.fn(),
  captureOrder: jest.fn(),
  refundCapture: jest.fn(),
}));

const prisma = require('../../src/core/services/prismaClient');
const paypalPayments = require('../../src/core/services/payments/paypalPayments');
const {
  parkTopUpChange,
  capturePaypalTopUp,
  applyPaypalTopUpCapture,
  refundCancelledBooking,
} = require('../../src/core/services/bookingModify');

const booking = {
  id: 'b1',
  bookingNumber: 'TRG-1',
  paymentProvider: 'PAYPAL',
  paymentStatus: 'SUCCEEDED',
  currency: 'USD',
  source: 'GHANA',
};

const snapshot = {
  kind: 'MODIFY_PARTY',
  delta: 12.5,
  previous: { grossAmount: 100 },
  next: { newTotal: 112.5 },
  moneyMode: { kind: 'topup', delta: 12.5 },
};

describe('PayPal booking-change top-up', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prisma.bookingChange.findFirst.mockResolvedValue(null);
    prisma.bookingChange.findMany.mockResolvedValue([]);
    prisma.bookingChange.create.mockResolvedValue({ id: 'ch1' });
    prisma.bookingChange.update.mockResolvedValue({ id: 'ch1' });
    prisma.booking.update.mockResolvedValue({ id: 'b1' });
  });

  it('parks the change and mints a PayPal order for the delta', async () => {
    paypalPayments.createOrder.mockResolvedValue({
      orderId: 'PAYPAL-ORDER-1',
      approvalUrl: 'https://www.paypal.com/checkoutnow?token=PAYPAL-ORDER-1',
    });

    const result = await parkTopUpChange({
      booking,
      snapshot,
      customerId: 'c1',
      user: { id: 'u1' },
      brand: { storefrontUrl: 'https://travioghana.com', brandName: 'Travio Ghana' },
    });

    expect(paypalPayments.createOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        draftId: 'ch1',
        amountMinor: 1250,
        currency: 'USD',
        returnUrl: 'https://travioghana.com/booking/b1/modify/paypal/return',
      }),
    );
    expect(prisma.bookingChange.update).toHaveBeenCalledWith({
      where: { id: 'ch1' },
      data: { paypalOrderId: 'PAYPAL-ORDER-1' },
    });
    expect(result).toMatchObject({
      status: 'PENDING_PAYMENT',
      payment: {
        provider: 'paypal',
        orderId: 'PAYPAL-ORDER-1',
        approvalUrl: 'https://www.paypal.com/checkoutnow?token=PAYPAL-ORDER-1',
        amount: 1250,
        currency: 'USD',
      },
    });
  });

  it('refunds and fails a capture whose amount does not match the delta', async () => {
    paypalPayments.refundCapture.mockResolvedValue({ refund: { id: 'refund1' } });

    const outcome = await applyPaypalTopUpCapture(
      { id: 'ch1', bookingId: 'b1', status: 'PENDING_PAYMENT', delta: 12.5 },
      {
        status: 'SUCCEEDED',
        amountMinor: 1000,
        captureId: 'cap1',
        currency: 'USD',
      },
    );

    expect(outcome.applied).toBe(false);
    expect(outcome.refundRequired).toBe(true);
    expect(paypalPayments.refundCapture).toHaveBeenCalledWith(
      expect.objectContaining({ captureId: 'cap1', amountMinor: null }),
    );
    expect(prisma.bookingChange.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'FAILED' }) }),
    );
  });

  it('is a no-op when the change was already applied', async () => {
    await expect(
      applyPaypalTopUpCapture(
        { id: 'ch1', bookingId: 'b1', status: 'APPLIED', delta: 12.5 },
        null,
      ),
    ).resolves.toMatchObject({ applied: true, refundRequired: false });
    expect(paypalPayments.refundCapture).not.toHaveBeenCalled();
  });

  it('returns applied for an already-applied browser return without capturing again', async () => {
    prisma.bookingChange.findUnique.mockResolvedValue({
      id: 'ch1',
      bookingId: 'b1',
      status: 'APPLIED',
      booking: { id: 'b1', customerId: 'c1' },
    });

    const result = await capturePaypalTopUp({
      bookingId: 'b1',
      customerId: 'c1',
      orderId: 'PAYPAL-ORDER-1',
    });

    expect(result).toMatchObject({ applied: true, status: 'APPLIED' });
    expect(paypalPayments.readCapture).not.toHaveBeenCalled();
    expect(paypalPayments.captureOrder).not.toHaveBeenCalled();
  });

  it('refuses a capture for another customer', async () => {
    prisma.bookingChange.findUnique.mockResolvedValue({
      id: 'ch1',
      bookingId: 'b1',
      status: 'PENDING_PAYMENT',
      booking: { id: 'b1', customerId: 'someone-else' },
    });

    await expect(
      capturePaypalTopUp({ bookingId: 'b1', customerId: 'c1', orderId: 'PAYPAL-ORDER-1' }),
    ).rejects.toThrow('Pending change not found');
  });

  it('refunds a cancelled PayPal booking across top-up and primary captures', async () => {
    prisma.bookingChange.findMany.mockResolvedValue([
      { id: 'ch1', paypalCaptureId: 'cap-topup', delta: 12.5 },
    ]);
    paypalPayments.refundCapture.mockResolvedValue({
      normalized: { status: 'COMPLETED', refundId: 'refund1', amountMinor: 1250 },
    });
    prisma.booking.update.mockResolvedValue({});

    await refundCancelledBooking(
      {
        id: 'b1',
        bookingNumber: 'TRG-1',
        paymentProvider: 'PAYPAL',
        paymentStatus: 'SUCCEEDED',
        currency: 'USD',
        grossAmount: 112.5,
        paypalCaptureId: 'cap-primary',
      },
      11250,
    );

    expect(paypalPayments.refundCapture).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ captureId: 'cap-topup', amountMinor: 1250 }),
    );
    expect(paypalPayments.refundCapture).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ captureId: 'cap-primary', amountMinor: 10000 }),
    );
  });

  it('refunds the whole primary capture when there is no top-up', async () => {
    prisma.bookingChange.findMany.mockResolvedValue([]);
    paypalPayments.refundCapture.mockResolvedValue({
      normalized: { status: 'COMPLETED', refundId: 'refund1', amountMinor: 10000 },
    });
    prisma.booking.update.mockResolvedValue({});

    await refundCancelledBooking(
      {
        id: 'b1',
        bookingNumber: 'TRG-1',
        paymentProvider: 'PAYPAL',
        paymentStatus: 'SUCCEEDED',
        currency: 'USD',
        grossAmount: 100,
        paypalCaptureId: 'cap-primary',
      },
      10000,
    );

    expect(paypalPayments.refundCapture).toHaveBeenCalledWith(
      expect.objectContaining({ captureId: 'cap-primary', amountMinor: null }),
    );
  });
});
