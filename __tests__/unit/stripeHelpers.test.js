jest.mock('../../src/core/services/prismaClient', () => ({
  user: { findUnique: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
  booking: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn(), updateMany: jest.fn(), count: jest.fn() },
  tour: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn() },
  notification: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), createMany: jest.fn() },
  supplierProfile: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
  stripeEvent: { findUnique: jest.fn(), upsert: jest.fn(), update: jest.fn() },
  $transaction: jest.fn(),
  $disconnect: jest.fn(),
}));

const prisma = require('../../src/core/services/prismaClient');
const { enqueueEmail, enqueueEvent, enqueueNotification } = require('../../src/core/services/queue');
const { notifyAdmin } = require('../../src/core/services/adminNotificationService');
jest.mock('../../src/core/services/queue', () => ({
  enqueueEmail: jest.fn(() => Promise.resolve()),
  enqueueEvent: jest.fn(() => Promise.resolve()),
  enqueueNotification: jest.fn(() => Promise.resolve()),
  enqueueWebhookRetry: jest.fn(() => Promise.resolve()),
}));
jest.mock('../../src/core/services/eventEmitter', () => ({
  emit: jest.fn(),
}));
jest.mock('../../src/core/services/adminNotificationService', () => ({
  notifyAdmin: jest.fn(async () => {}),
}));
jest.mock('../../src/core/services/redisClient', () => ({
  setnx: jest.fn(async () => null),
  del: jest.fn(async () => undefined),
}));
jest.mock('../../src/core/services/emailService', () => ({}));
jest.mock('../../src/core/services/supplierRefundRequest', () => ({
  reverseFailedRefund: jest.fn(() => Promise.resolve({ reversed: true })),
}));
jest.mock('../../src/core/services/getConfig', () => jest.fn((key, defaultValue) => Promise.resolve(defaultValue)));
jest.mock('../../src/core/services/discordNotifier', () => ({
  notifyDiscord: jest.fn(() => Promise.resolve()),
  sendViaBot: jest.fn(() => Promise.resolve()),
  updateWebhookUrl: jest.fn(() => Promise.resolve()),
  WEBHOOKS: {},
}));

const mockConstructEvent = jest.fn();
let mockStripeInstance;
jest.mock('stripe', () => {
  mockStripeInstance = {
    webhooks: { constructEvent: mockConstructEvent },
    accounts: { create: jest.fn(), createLoginLink: jest.fn() },
    accountLinks: { create: jest.fn() },
    customers: { create: jest.fn(), list: jest.fn() },
    paymentIntents: { create: jest.fn(), retrieve: jest.fn(), update: jest.fn(), cancel: jest.fn() },
    charges: { retrieve: jest.fn() },
    refunds: { list: jest.fn(async () => ({ data: [] })), create: jest.fn() },
    checkout: { sessions: { create: jest.fn(), list: jest.fn() } },
    paymentLinks: { retrieve: jest.fn() },
    customerSessions: { create: jest.fn() },
  };
  return jest.fn(() => mockStripeInstance);
});
beforeAll(() => {
  process.env.STRIPE_SECRET_KEY = 'sk_test_mock';
});

const {
  calculateCommission,
  processStripeWebhook,
  verifyWebhookSignature,
  cancelPaymentIntent,
  createPaymentIntent,
  createCustomCheckoutPaymentIntent,
  createCheckoutSession,
  createStripeCustomer,
  ensureStripeCustomer,
  createCustomerSession,
  handlePaymentSucceeded,
  createRefund,
  findExistingRefund,
  describeUnbookedPayment,
  refundIdempotencyKey,
} = require('../../src/core/services/stripeHelpers');
const redis = require('../../src/core/services/redisClient');
const getConfig = require('../../src/core/services/getConfig');
const { notifyDiscord } = require('../../src/core/services/discordNotifier');

const mockBooking = {
  id: 'booking-1',
  bookingNumber: 'BK-001',
  customerId: 'customer-1',
  tourId: 'tour-1',
  status: 'CONFIRMED',
  grossAmount: 385,
  currency: 'USD',
  commissionRate: 0.15,
  platformCommission: 57.75,
  supplierPayout: 327.25,
  stripePaymentIntentId: 'pi_123',
  subtotal: 350,
  taxes: 35,
  fees: 0,
  discounts: 0,
  paymentStatus: 'SUCCEEDED',
  paidAt: new Date(),
  travelers: { adults: 2, children: 0, infants: 0 },
  travelDate: new Date('2026-07-01'),
  selectedTime: null,
  cancellationReason: null,
  customer: {
    id: 'customer-1',
    name: 'John Doe',
    email: 'john@test.com',
  },
  tour: {
    id: 'tour-1',
    title: 'Grand Canyon Tour',
    supplierId: 'supplier-1',
    supplier: {
      id: 'supplier-1',
      name: 'Canyon Explorers',
      email: 'supplier@test.com',
    },
    supplierProfile: {

    },
  },
};

const mockStripeEvent = (type, data = {}) => ({
  id: `evt_${Date.now()}`,
  type,
  data: { object: { id: 'pi_123', metadata: { bookingIds: 'booking-1,booking-2' }, ...data } },
});

describe('calculateCommission', () => {
  it('applies the flat 15% rate (15% base, no surcharge) to every booking', async () => {
    const result = await calculateCommission(100);

    expect(result.rate).toBe(0.15);
    expect(result.amount).toBe(15);
    expect(result.supplierPayout).toBe(85);
  });

  it('keeps the same flat rate regardless of booking amount', async () => {
    const small = await calculateCommission(50);
    const large = await calculateCommission(1000);

    expect(small.rate).toBe(0.15);
    expect(small.amount).toBe(7.5);
    expect(large.rate).toBe(0.15);
    expect(large.amount).toBe(150);
    expect(large.supplierPayout).toBe(850);
  });

  it('honors a custom commission.surcharge_rate from config', async () => {
    getConfig
      .mockResolvedValueOnce('0.15') // commission.default_rate
      .mockResolvedValueOnce('0.04'); // commission.surcharge_rate
    const result = await calculateCommission(100);

    expect(result.rate).toBe(0.19);
    expect(result.amount).toBe(19);
    expect(result.supplierPayout).toBe(81);
  });

  it('handles zero booking amount', async () => {
    const result = await calculateCommission(0);

    expect(result.rate).toBe(0.15);
    expect(result.amount).toBe(0);
    expect(result.supplierPayout).toBe(0);
  });

  it('handles string amount input', async () => {
    const result = await calculateCommission('200');

    expect(result.rate).toBe(0.15);
    expect(result.amount).toBe(30);
    expect(result.supplierPayout).toBe(170);
  });

  it('tolerates percentage-style config (15 + 2 → 0.17)', async () => {
    getConfig
      .mockResolvedValueOnce('15') // commission.default_rate
      .mockResolvedValueOnce('2'); // commission.surcharge_rate
    const result = await calculateCommission(100);

    expect(result.rate).toBe(0.17);
    expect(result.amount).toBe(17);
    expect(result.supplierPayout).toBe(83);
  });

  it('clamps the combined rate to at most 100%', async () => {
    getConfig
      .mockResolvedValueOnce('0.95') // commission.default_rate
      .mockResolvedValueOnce('0.2'); // commission.surcharge_rate
    const result = await calculateCommission(100);

    expect(result.rate).toBe(1);
    expect(result.amount).toBe(100);
    expect(result.supplierPayout).toBe(0);
  });
});

describe('processStripeWebhook', () => {
  let tx;

  beforeEach(() => {
    tx = null;
    prisma.$transaction.mockImplementation(async (cb) => {
      tx = {
        stripeEvent: {
          findUnique: jest.fn().mockResolvedValue(null),
          upsert: jest.fn().mockResolvedValue({}),
          update: jest.fn().mockResolvedValue({}),
        },
        booking: {
          updateMany: jest.fn().mockResolvedValue({ count: 2 }),
          findMany: jest.fn().mockResolvedValue([mockBooking]),
        },
        notification: { create: jest.fn().mockResolvedValue({}) },
        payout: { create: jest.fn().mockResolvedValue({ id: 'payout-1', status: 'PENDING' }) },
        payoutMethod: { findFirst: jest.fn().mockResolvedValue({ id: 'pm-1', type: 'bank' }) },
        supplierProfile: { update: jest.fn().mockResolvedValue({}) },
        tour: { update: jest.fn().mockResolvedValue({}) },
        specialOffer: { update: jest.fn().mockResolvedValue({}) },
        checkoutDraft: { findUnique: jest.fn().mockResolvedValue(null), update: jest.fn().mockResolvedValue({}) },
      };
      await cb(tx);
    });
  });

  it('skips already processed events (idempotency)', async () => {
    const mockTx = {
      stripeEvent: {
        findUnique: jest.fn().mockResolvedValue({ processed: true }),
        upsert: jest.fn(),
        update: jest.fn(),
      },
    };
    tx = mockTx;
    prisma.$transaction.mockImplementation(async (cb) => {
      await cb(mockTx);
    });

    const event = mockStripeEvent('payment_intent.succeeded');
    const result = await processStripeWebhook(event);

    expect(result.success).toBe(true);
    expect(result.message).toContain('processed');
  });

  it('handles payment_intent.succeeded', async () => {
    const stripeEvent = mockStripeEvent('payment_intent.succeeded');
    await processStripeWebhook(stripeEvent);

    expect(tx.booking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ paymentStatus: { in: ['PENDING', 'PROCESSING'] } }),
      }),
    );
    expect(enqueueEmail).toHaveBeenCalled();
    expect(enqueueEvent).toHaveBeenCalledWith(expect.objectContaining({ name: 'booking.completed' }));
  });

  it('reports a paid Ghana booking as a confirmed booking, not a payout', async () => {
    notifyAdmin.mockClear();
    await processStripeWebhook(mockStripeEvent('payment_intent.succeeded'));

    // mockBooking has no `source`, so it is treated as a Ghana (non-Expedition)
    // booking. The payment webhook must notify admins about the booking itself;
    // the "payout awaiting approval" alert is reserved for real payout requests.
    expect(notifyAdmin).toHaveBeenCalledWith(expect.objectContaining({
      type: 'BOOKING_CONFIRMED',
      title: 'Booking Confirmed',
      message: expect.stringContaining('Booking #BK-001'),
      data: expect.objectContaining({
        bookingId: 'booking-1',
        supplierPayout: 327.25,
      }),
    }));
    expect(notifyAdmin).not.toHaveBeenCalledWith(expect.objectContaining({
      type: 'PAYOUT_NEEDS_APPROVAL',
    }));
  });

  it('reports a paid Expedition booking as an Expedition booking confirmation', async () => {
    notifyAdmin.mockClear();
    mockBooking.source = 'EXPEDITION';
    await processStripeWebhook(mockStripeEvent('payment_intent.succeeded'));
    mockBooking.source = undefined;

    expect(notifyAdmin).toHaveBeenCalledWith(expect.objectContaining({
      type: 'BOOKING_CONFIRMED',
      title: 'Expedition Booking Confirmed',
    }));
  });

  it('does not resurrect already-cancelled bookings on a late succeeded event', async () => {
    tx = {
      stripeEvent: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({}),
        update: jest.fn().mockResolvedValue({}),
      },
      booking: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      notification: { create: jest.fn().mockResolvedValue({}) },
      payout: { create: jest.fn().mockResolvedValue({ id: 'payout-1', status: 'PENDING' }) },
      payoutMethod: { findFirst: jest.fn().mockResolvedValue({ id: 'pm-1', type: 'bank' }) },
      supplierProfile: { update: jest.fn().mockResolvedValue({}) },
      tour: { update: jest.fn().mockResolvedValue({}) },
      specialOffer: { update: jest.fn().mockResolvedValue({}) },
      checkoutDraft: { findUnique: jest.fn().mockResolvedValue(null), update: jest.fn().mockResolvedValue({}) },
    };
    prisma.$transaction.mockImplementation(async (cb) => {
      await cb(tx);
    });
    enqueueEmail.mockClear();
    enqueueEvent.mockClear();

    await processStripeWebhook(mockStripeEvent('payment_intent.succeeded'));

    expect(tx.booking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ paymentStatus: { in: ['PENDING', 'PROCESSING'] } }),
      }),
    );
    // The activity-start prefilter is part of settlement now; it must not
    // settle through the updateMany guard or send a charge email.
    expect(tx.booking.findMany).toHaveBeenCalled();
    expect(enqueueEmail).not.toHaveBeenCalled();
  });

  it('handles payment_intent.payment_failed', async () => {
    const stripeEvent = mockStripeEvent('payment_intent.payment_failed');
    await processStripeWebhook(stripeEvent);

    expect(tx.booking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ paymentStatus: { in: ['PENDING', 'PROCESSING'] } }),
        data: expect.objectContaining({ paymentStatus: 'FAILED' }),
      }),
    );
  });

  it('handles payment_intent.succeeded with no booking IDs (falls back to PI ID lookup)', async () => {
    const stripeEvent = mockStripeEvent('payment_intent.succeeded', { metadata: {} });
    await processStripeWebhook(stripeEvent);

    expect(tx.booking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          stripePaymentIntentId: 'pi_123',
          paymentStatus: { in: ['PENDING', 'PROCESSING'] },
        }),
      }),
    );
  });

  it('expires the matching combo group and drafts on payment_intent.canceled', async () => {
    const cancelTx = {
      stripeEvent: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({}),
        update: jest.fn().mockResolvedValue({}),
      },
      checkoutGroup: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      checkoutDraft: {
        findMany: jest.fn().mockResolvedValue([{ id: 'draft-1' }]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      booking: { updateMany: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    };
    tx = cancelTx;
    prisma.$transaction.mockImplementation(async (cb) => { await cb(cancelTx); });

    await processStripeWebhook({
      id: 'evt_cancel',
      type: 'payment_intent.canceled',
      data: { object: { id: 'pi_combo', metadata: { comboGroupId: 'group-1' } } },
    });

    expect(cancelTx.checkoutGroup.updateMany).toHaveBeenCalledWith({
      where: { id: 'group-1', status: 'HOLDING' },
      data: { status: 'EXPIRED' },
    });
    expect(cancelTx.checkoutDraft.updateMany).toHaveBeenCalledWith({
      where: { groupId: 'group-1', status: 'HOLDING' },
      data: { status: 'EXPIRED' },
    });
    expect(cancelTx.booking.updateMany).not.toHaveBeenCalled();
  });

  it('handles unhandled event types gracefully', async () => {
    const stripeEvent = mockStripeEvent('charge.updated');
    await processStripeWebhook(stripeEvent);

    expect(tx.booking.updateMany).not.toHaveBeenCalled();
  });

  it('marks a refund settled on charge.refunded', async () => {
    mockStripeInstance.charges.retrieve.mockResolvedValue({ payment_intent: 'pi_123' });
    const stripeEvent = mockStripeEvent('charge.refunded', {
      id: 'ch_1',
      payment_intent: 'pi_123',
      amount_refunded: 18000,
      amount_captured: 18000,
    });

    await processStripeWebhook(stripeEvent);

    expect(tx.booking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'REFUNDED',
          paymentStatus: 'REFUNDED',
          refundStatus: 'SUCCEEDED',
          refundAmount: 180,
        }),
      }),
    );
  });

  it('reverses a supplier refund approval when the provider refund fails', async () => {
    const { reverseFailedRefund } = require('../../src/core/services/supplierRefundRequest');
    reverseFailedRefund.mockClear();
    const stripeEvent = mockStripeEvent('refund.failed', {
      id: 're_1',
      status: 'failed',
      failure_reason: 'insufficient_funds',
      metadata: { reason: 'supplier_refund_request', requestId: 'sr-1', bookingId: 'booking-1' },
    });

    await processStripeWebhook(stripeEvent);

    expect(reverseFailedRefund).toHaveBeenCalledWith({
      requestId: 'sr-1',
      refundId: 're_1',
      failureReason: 'insufficient_funds',
    });
    // The booking is the refund service's to restore, not the webhook's.
    expect(tx.booking.updateMany).not.toHaveBeenCalled();
  });

  it('ignores a failed refund that is not a supplier refund request', async () => {
    const { reverseFailedRefund } = require('../../src/core/services/supplierRefundRequest');
    reverseFailedRefund.mockClear();
    const stripeEvent = mockStripeEvent('refund.failed', {
      id: 're_2',
      status: 'failed',
      metadata: { reason: 'booking_modify' },
    });

    await processStripeWebhook(stripeEvent);

    expect(reverseFailedRefund).not.toHaveBeenCalled();
  });

  it('handles checkout.session.completed by attaching the PI and settling the booking', async () => {
    enqueueEmail.mockClear();
    enqueueEvent.mockClear();

    const stripeEvent = {
      id: `evt_${Date.now()}`,
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_test_123',
          payment_intent: 'pi_456',
          metadata: { bookingIds: 'booking-1', source: 'expedition' },
        },
      },
    };

    const result = await processStripeWebhook(stripeEvent);

    expect(result.success).toBe(true);
    // Attach the session's PaymentIntent to the booking.
    expect(tx.booking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: { in: ['booking-1'] } }),
        data: expect.objectContaining({ stripePaymentIntentId: 'pi_456', stripeCheckoutSessionId: 'cs_test_123' }),
      }),
    );
    // Settle the booking to CONFIRMED.
    expect(tx.booking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ paymentStatus: { in: ['PENDING', 'PROCESSING'] } }),
        data: expect.objectContaining({ status: 'CONFIRMED', paymentStatus: 'SUCCEEDED' }),
      }),
    );
    expect(enqueueEmail).toHaveBeenCalled();
    expect(enqueueEvent).toHaveBeenCalledWith(expect.objectContaining({ name: 'booking.completed' }));
  });

  it('handles checkout.session.expired by cancelling pending bookings', async () => {
    enqueueNotification.mockClear();
    enqueueEvent.mockClear();

    const stripeEvent = {
      id: `evt_${Date.now()}`,
      type: 'checkout.session.expired',
      data: {
        object: {
          id: 'cs_test_123',
          metadata: { bookingIds: 'booking-1', source: 'expedition' },
        },
      },
    };

    const result = await processStripeWebhook(stripeEvent);

    expect(result.success).toBe(true);
    expect(tx.booking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: { in: ['booking-1'] } }),
        data: expect.objectContaining({ status: 'CANCELLED', paymentStatus: 'FAILED' }),
      }),
    );
    expect(enqueueNotification).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'BOOKING_CANCELLED' }),
    );
    expect(enqueueEvent).toHaveBeenCalledWith(expect.objectContaining({ name: 'booking.expired' }));
  });

  it('leaves a tracked pay-later hold escalated when its hosted session expires', async () => {
    tx = {
      stripeEvent: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({}),
        update: jest.fn().mockResolvedValue({}),
      },
      booking: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([{
          id: 'booking-1',
          paymentTiming: 'later',
          status: 'CONFIRMED',
          paymentStatus: 'PENDING',
          paidAt: null,
        }]),
      },
      bookingPaymentAttempt: {
        findFirst: jest.fn().mockResolvedValue({ id: 'attempt-1' }),
      },
      checkoutDraft: { findUnique: jest.fn().mockResolvedValue(null) },
      notification: { create: jest.fn().mockResolvedValue({}) },
    };
    prisma.$transaction.mockImplementation(async (cb) => {
      await cb(tx);
    });
    prisma.bookingPaymentAttempt = {
      findFirst: jest.fn().mockResolvedValue({ id: 'attempt-1', bookingId: 'booking-1', status: 'ACTIVE' }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    };
    prisma.booking.updateMany = jest.fn().mockResolvedValue({ count: 1 });

    await processStripeWebhook({
      id: `evt_${Date.now()}`,
      type: 'checkout.session.expired',
      data: {
        object: {
          id: 'cs_hosted_1',
          metadata: { bookingIds: 'booking-1', source: 'ghana' },
        },
      },
    });

    const payLaterUpdate = tx.booking.updateMany.mock.calls
      .map(([arg]) => arg)
      .find((arg) => arg.where?.paymentTiming === 'later');
    expect(payLaterUpdate).toBeTruthy();
    expect(payLaterUpdate.data).not.toHaveProperty('requiresPaymentActionAt');
    expect(payLaterUpdate.data).not.toHaveProperty('nextRetryAt');
    expect(payLaterUpdate.data.paymentLinkHoldAt).toBeNull();
  });
});

describe('handlePaymentSucceeded offer capacity guard', () => {
  /**
   * `booking.findMany` answers two different questions here: "which bookings
   * did this payment settle" (the loop) and "how many seats does this offer
   * hold" (consumedSeats). They are told apart by the where clause, and the
   * seat answers are consumed in order so a test can make the count change
   * after the revocation inside the same run.
   */
  function baseClient({ capacityType = 'CAPPED', maxSpots = 10, seatAnswers } = {}) {
    const settled = { ...mockBooking, appliedOfferId: 'offer-1' };
    const answers = (seatAnswers || [[{ travelers: { adults: 2 } }]]).map((rows) => rows);
    const client = {
      booking: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn(async (args) => {
          if (args?.where?.appliedOfferId) {
            return answers.length > 1 ? answers.shift() : answers[0];
          }
          return [settled];
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      specialOffer: { update: jest.fn().mockResolvedValue({}) },
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'offer-1', capacityType, maxSpots }]),
      notification: { create: jest.fn().mockResolvedValue({}) },
      supplierProfile: { update: jest.fn().mockResolvedValue({}) },
      tour: { update: jest.fn().mockResolvedValue({}) },
      payoutMethod: { findFirst: jest.fn().mockResolvedValue(null) },
      payout: { create: jest.fn().mockResolvedValue({}) },
    };
    return client;
  }

  it('counts the offer seats from the bookings rather than incrementing a counter', async () => {
    const client = baseClient();

    const result = await handlePaymentSucceeded({ id: 'pi_1', metadata: { bookingIds: 'booking-1' } }, client);

    expect(client.$queryRaw).toHaveBeenCalled();
    expect(client.specialOffer.update).toHaveBeenCalledWith({
      where: { id: 'offer-1' },
      data: { spotsSold: 2 },
    });
    expect(result.bookings).toHaveLength(1);
    expect(result.oversold).toHaveLength(0);
  });

  it('cancels the booking and flags it for refund when the recount exceeds the cap', async () => {
    // Two seats sold against a one-spot offer: the revocation must then give
    // the seat back, so the recount after it comes back empty.
    const client = baseClient({ maxSpots: 1, seatAnswers: [[{ travelers: { adults: 2 } }], []] });

    const result = await handlePaymentSucceeded({ id: 'pi_1', metadata: { bookingIds: 'booking-1' } }, client);

    expect(client.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'booking-1' },
        data: expect.objectContaining({ status: 'CANCELLED', paymentStatus: 'FAILED' }),
      })
    );
    // Once for the oversell, once for the release after revoking.
    expect(client.specialOffer.update).toHaveBeenCalledTimes(2);
    expect(client.specialOffer.update).toHaveBeenLastCalledWith({
      where: { id: 'offer-1' },
      data: { spotsSold: 0 },
    });
    expect(result.bookings).toHaveLength(0);
    expect(result.oversold).toHaveLength(1);
    expect(result.oversold[0].id).toBe('booking-1');
  });

  it('records the seats for uncapped offers too', async () => {
    const client = baseClient({ capacityType: 'UNLIMITED', maxSpots: null });

    const result = await handlePaymentSucceeded({ id: 'pi_1', metadata: { bookingIds: 'booking-1' } }, client);

    expect(client.specialOffer.update).toHaveBeenCalledWith({
      where: { id: 'offer-1' },
      data: { spotsSold: 2 },
    });
    expect(result.oversold).toHaveLength(0);
  });

  it('never revokes a capped offer that has no maxSpots', async () => {
    // The old conditional UPDATE compared against NULL, matched nothing, and
    // revoked every booking on such an offer.
    const client = baseClient({ capacityType: 'CAPPED', maxSpots: null });

    const result = await handlePaymentSucceeded({ id: 'pi_1', metadata: { bookingIds: 'booking-1' } }, client);

    expect(client.booking.update).not.toHaveBeenCalled();
    expect(result.oversold).toHaveLength(0);
  });
});

describe('handlePaymentSucceeded cart amount guard', () => {
  function cartClient(bookings) {
    return {
      booking: {
        updateMany: jest.fn().mockResolvedValue({ count: bookings.length }),
        findMany: jest.fn().mockResolvedValue(bookings),
        update: jest.fn().mockResolvedValue({}),
      },
      specialOffer: {
        findUnique: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({}),
      },
      $executeRaw: jest.fn().mockResolvedValue(1),
      notification: { create: jest.fn().mockResolvedValue({}) },
      supplierProfile: { update: jest.fn().mockResolvedValue({}) },
      tour: { update: jest.fn().mockResolvedValue({}) },
    };
  }

  const cartBookings = [
    { ...mockBooking, id: 'booking-cart-1', trip: undefined, grossAmount: 100, paymentStatus: 'PENDING', status: 'PENDING' },
    { ...mockBooking, id: 'booking-cart-2', trip: undefined, grossAmount: 50, paymentStatus: 'PENDING', status: 'PENDING' },
  ];

  it('settles a multi-tour cart only when the intent equals the cart total', async () => {
    const client = cartClient(cartBookings);

    const result = await handlePaymentSucceeded({
      id: 'pi_cart',
      status: 'succeeded',
      amount: 15000,
      currency: 'usd',
      metadata: { bookingIds: 'booking-cart-1,booking-cart-2' },
    }, client);

    expect(result.bookings).toHaveLength(2);
    expect(client.booking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.not.objectContaining({ grossAmount: expect.anything() }),
      }),
    );
  });

  it('refuses to settle any cart booking when the intent total differs', async () => {
    const client = cartClient(cartBookings);

    const result = await handlePaymentSucceeded({
      id: 'pi_cart',
      status: 'succeeded',
      amount: 14900,
      currency: 'usd',
      metadata: { bookingIds: 'booking-cart-1,booking-cart-2' },
    }, client);

    expect(result.bookings).toEqual([]);
    expect(client.booking.updateMany).not.toHaveBeenCalled();
  });
});

describe('handlePaymentSucceeded manual confirmation', () => {
  function clientFor(booking) {
    return {
      booking: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([booking]),
        update: jest.fn().mockResolvedValue({}),
      },
      specialOffer: {
        findUnique: jest.fn().mockResolvedValue({ capacityType: 'UNLIMITED', maxSpots: null, spotsSold: 0 }),
        update: jest.fn().mockResolvedValue({}),
      },
      $executeRaw: jest.fn().mockResolvedValue(1),
      notification: { create: jest.fn().mockResolvedValue({}) },
      supplierProfile: { update: jest.fn().mockResolvedValue({}) },
      tour: { update: jest.fn().mockResolvedValue({}) },
      payoutMethod: { findFirst: jest.fn().mockResolvedValue(null) },
      payout: { create: jest.fn().mockResolvedValue({}) },
    };
  }

  it('holds the booking PENDING (paid) when the tour is manual-confirmation', async () => {
    const booking = {
      ...mockBooking,
      tour: { ...mockBooking.tour, bookingAndTickets: { instantConfirmation: false } },
    };
    const client = clientFor(booking);

    const result = await handlePaymentSucceeded({ id: 'pi_1', metadata: { bookingIds: 'booking-1' } }, client);

    // The corrective updateMany re-holds the paid booking as PENDING.
    expect(client.booking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: { in: ['booking-1'] } }),
        data: expect.objectContaining({ status: 'PENDING' }),
      })
    );
    expect(result.bookings[0].status).toBe('PENDING');
    // Customer notification reflects awaiting-confirmation, not confirmed.
    const notifCall = client.notification.create.mock.calls.find(
      (c) => c[0].data.userId === 'customer-1'
    );
    expect(notifCall[0].data.type).toBe('BOOKING_AWAITING_CONFIRMATION');
  });

  it('auto-confirms when instantConfirmation is unset (default instant)', async () => {
    const client = clientFor(mockBooking); // tour has no bookingAndTickets

    const result = await handlePaymentSucceeded({ id: 'pi_1', metadata: { bookingIds: 'booking-1' } }, client);

    const confirmCall = client.booking.updateMany.mock.calls.find(
      (c) => c[0].data && c[0].data.status === 'CONFIRMED'
    );
    expect(confirmCall).toBeTruthy();
    expect(result.bookings[0].status).toBe('CONFIRMED');
  });
});

describe('handlePaymentSucceeded direct settlement notifications (pay-later race)', () => {
  function directClient() {
    return {
      booking: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([{ ...mockBooking, paymentTiming: 'later' }]),
        update: jest.fn().mockResolvedValue({}),
      },
      notification: { create: jest.fn().mockResolvedValue({}) },
      supplierProfile: { update: jest.fn().mockResolvedValue({}) },
      tour: { update: jest.fn().mockResolvedValue({}) },
      specialOffer: {
        findUnique: jest.fn().mockResolvedValue({ capacityType: 'UNLIMITED', maxSpots: null, spotsSold: 0 }),
        update: jest.fn().mockResolvedValue({}),
      },
      $executeRaw: jest.fn().mockResolvedValue(1),
    };
  }

  const chargedCalls = () =>
    enqueueEmail.mock.calls.filter((c) => c[0] && c[0].type === 'pay-later-charged');
  const supplierChargedCalls = () =>
    enqueueEmail.mock.calls.filter((c) => c[0] && c[0].type === 'supplier-pay-later-charged');

  beforeEach(() => {
    enqueueEmail.mockClear();
    enqueueEvent.mockClear();
    enqueueNotification.mockClear();
    notifyAdmin.mockClear();
    notifyDiscord.mockClear();
  });

  it('runs the charged emails, #sales embed and booking.completed on a direct settle', async () => {
    const client = directClient();
    prisma.$transaction.mockImplementation(async (cb) => cb(client));

    await handlePaymentSucceeded({ id: 'pi_direct', metadata: { bookingIds: 'booking-1' } });

    expect(enqueueEmail).toHaveBeenCalledWith({ type: 'pay-later-charged', bookingId: 'booking-1' });
    expect(enqueueEmail).toHaveBeenCalledWith({ type: 'supplier-pay-later-charged', bookingId: 'booking-1' });
    expect(notifyDiscord).toHaveBeenCalledWith('sales', expect.any(String), expect.any(Object));
    expect(notifyAdmin).toHaveBeenCalledWith(expect.objectContaining({ type: 'BOOKING_CONFIRMED' }));
    expect(enqueueEvent).toHaveBeenCalledWith(expect.objectContaining({ name: 'booking.completed' }));
  });

  it('does not notify when a transaction client is supplied (the webhook owns that step)', async () => {
    const client = directClient();

    await handlePaymentSucceeded({ id: 'pi_web', metadata: { bookingIds: 'booking-1' } }, client);

    expect(enqueueEmail).not.toHaveBeenCalled();
    expect(notifyDiscord).not.toHaveBeenCalled();
    expect(enqueueEvent).not.toHaveBeenCalled();
  });

  it('notifies nobody when it claims no rows (already settled by another path)', async () => {
    const client = directClient();
    client.booking.updateMany.mockResolvedValue({ count: 0 });
    client.booking.findMany.mockResolvedValue([]);
    prisma.$transaction.mockImplementation(async (cb) => cb(client));

    const result = await handlePaymentSucceeded({ id: 'pi_none', metadata: { bookingIds: 'booking-1' } });

    expect(result.bookings).toHaveLength(0);
    expect(enqueueEmail).not.toHaveBeenCalled();
    expect(notifyDiscord).not.toHaveBeenCalled();
  });

  it('sends each charged email exactly once when a late webhook matches 0 rows', async () => {
    // 1) The sweep settles first and claims the row — notifications fire once.
    const client = directClient();
    prisma.$transaction.mockImplementation(async (cb) => cb(client));
    await handlePaymentSucceeded({ id: 'pi_race', metadata: { bookingIds: 'booking-1' } });

    expect(chargedCalls()).toHaveLength(1);
    expect(supplierChargedCalls()).toHaveLength(1);

    // 2) Stripe's payment_intent.succeeded webhook lands late and matches
    //    nothing (the row is already SUCCEEDED), so it must not re-send.
    const lateTx = {
      stripeEvent: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({}),
        update: jest.fn().mockResolvedValue({}),
      },
      booking: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      checkoutDraft: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    prisma.$transaction.mockImplementation(async (cb) => cb(lateTx));
    await processStripeWebhook({
      id: 'evt_race',
      type: 'payment_intent.succeeded',
      data: { object: { id: 'pi_race', metadata: { bookingIds: 'booking-1' } } },
    });

    expect(chargedCalls()).toHaveLength(1);
    expect(supplierChargedCalls()).toHaveLength(1);
    expect(notifyDiscord).toHaveBeenCalledTimes(1);
  });
});

describe('cancelPaymentIntent', () => {
  beforeEach(() => {
    mockStripeInstance.paymentIntents.retrieve.mockReset();
    mockStripeInstance.paymentIntents.cancel.mockReset();
  });

  it('reports ok when the intent is already canceled', async () => {
    mockStripeInstance.paymentIntents.retrieve.mockResolvedValue({ status: 'canceled' });

    await expect(cancelPaymentIntent('pi_x')).resolves.toEqual({ ok: true });
    expect(mockStripeInstance.paymentIntents.cancel).not.toHaveBeenCalled();
  });

  it('blocks when the intent already succeeded', async () => {
    mockStripeInstance.paymentIntents.retrieve.mockResolvedValue({ status: 'succeeded' });

    await expect(cancelPaymentIntent('pi_x')).resolves.toEqual({ ok: false, reason: 'status_succeeded' });
    expect(mockStripeInstance.paymentIntents.cancel).not.toHaveBeenCalled();
  });

  it('blocks when the intent is still processing', async () => {
    mockStripeInstance.paymentIntents.retrieve.mockResolvedValue({ status: 'processing' });

    await expect(cancelPaymentIntent('pi_x')).resolves.toEqual({ ok: false, reason: 'status_processing' });
  });

  it('cancels a cancelable intent and reports success', async () => {
    mockStripeInstance.paymentIntents.retrieve.mockResolvedValue({ status: 'requires_payment_method' });
    mockStripeInstance.paymentIntents.cancel.mockResolvedValue({ status: 'canceled' });

    await expect(cancelPaymentIntent('pi_x')).resolves.toEqual({ ok: true });
    expect(mockStripeInstance.paymentIntents.cancel).toHaveBeenCalledWith('pi_x');
  });

  it('reports cancel_failed when Stripe rejects the cancel', async () => {
    mockStripeInstance.paymentIntents.retrieve.mockResolvedValue({ status: 'requires_payment_method' });
    mockStripeInstance.paymentIntents.cancel.mockRejectedValue(new Error('cannot cancel this intent'));

    await expect(cancelPaymentIntent('pi_x')).resolves.toEqual({ ok: false, reason: 'cancel_failed' });
  });

  it('reports unavailable when the intent cannot be retrieved', async () => {
    mockStripeInstance.paymentIntents.retrieve.mockRejectedValue(new Error('network error'));

    await expect(cancelPaymentIntent('pi_x')).resolves.toEqual({ ok: false, reason: 'unavailable' });
  });

  it('treats missing id as nothing to cancel', async () => {
    await expect(cancelPaymentIntent(null)).resolves.toEqual({ ok: true });
    await expect(cancelPaymentIntent('')).resolves.toEqual({ ok: true });
  });
});

describe('verifyWebhookSignature', () => {
  it('throws on invalid signature', () => {
    mockConstructEvent.mockImplementation(() => { throw new Error('Invalid signature'); });
    expect(() => verifyWebhookSignature('payload', 'bad_sig', 'secret'))
      .toThrow('Invalid webhook signature');
  });

  it('returns event on valid signature', () => {
    const fakeEvent = { id: 'evt_valid', type: 'payment_intent.succeeded' };
    mockConstructEvent.mockReturnValue(fakeEvent);
    const result = verifyWebhookSignature('payload', 'good_sig', 'secret');
    expect(result).toEqual(fakeEvent);
    expect(mockConstructEvent).toHaveBeenCalledWith('payload', 'good_sig', 'secret');
  });
});

describe('createPaymentIntent customer guard', () => {
  beforeEach(() => {
    mockStripeInstance.paymentIntents.create.mockClear();
    mockStripeInstance.paymentIntents.create.mockResolvedValue({ id: 'pi_123', client_secret: 'secret_123' });
  });

  it('omits customer when customerId is an empty string', async () => {
    await createPaymentIntent({ amount: 1000, customerId: '' });
    const [data] = mockStripeInstance.paymentIntents.create.mock.calls[0];
    expect(data).not.toHaveProperty('customer');
  });

  it('omits customer when customerId is null', async () => {
    await createPaymentIntent({ amount: 1000, customerId: null });
    const [data] = mockStripeInstance.paymentIntents.create.mock.calls[0];
    expect(data).not.toHaveProperty('customer');
  });

  it('omits customer when customerId is undefined', async () => {
    await createPaymentIntent({ amount: 1000 });
    const [data] = mockStripeInstance.paymentIntents.create.mock.calls[0];
    expect(data).not.toHaveProperty('customer');
  });

  it('omits customer when customerId is not a cus_ id', async () => {
    await createPaymentIntent({ amount: 1000, customerId: 'not-a-customer' });
    const [data] = mockStripeInstance.paymentIntents.create.mock.calls[0];
    expect(data).not.toHaveProperty('customer');
  });

  it('includes customer when customerId is a valid cus_ id', async () => {
    await createPaymentIntent({ amount: 1000, customerId: 'cus_abc123' });
    const [data] = mockStripeInstance.paymentIntents.create.mock.calls[0];
    expect(data.customer).toBe('cus_abc123');
  });

  it('saves the card for future use when a customer is attached', async () => {
    await createPaymentIntent({ amount: 1000, customerId: 'cus_abc123' });
    const [data] = mockStripeInstance.paymentIntents.create.mock.calls[0];
    expect(data.setup_future_usage).toBe('off_session');
  });

  it('omits setup_future_usage without a customer (Stripe rejects it)', async () => {
    await createPaymentIntent({ amount: 1000, customerId: null });
    const [data] = mockStripeInstance.paymentIntents.create.mock.calls[0];
    expect(data).not.toHaveProperty('setup_future_usage');
  });

  it('still sends amount, payment method and metadata', async () => {
    await createPaymentIntent({ amount: 1000, currency: 'USD', paymentMethodId: 'pm_1', metadata: { tourId: 't1' } });
    const [data] = mockStripeInstance.paymentIntents.create.mock.calls[0];
    expect(data.amount).toBe(1000);
    expect(data.currency).toBe('usd');
    expect(data.payment_method).toBe('pm_1');
    expect(data.metadata).toEqual({ tourId: 't1' });
  });

  it('omits return_url when confirm is false (Stripe rejects it otherwise)', async () => {
    await createPaymentIntent({ amount: 1000, confirm: false });
    const [data] = mockStripeInstance.paymentIntents.create.mock.calls[0];
    expect(data).not.toHaveProperty('return_url');
  });

  it('includes return_url when confirm is true', async () => {
    process.env.CLIENT_URL = 'https://example.com';
    await createPaymentIntent({ amount: 1000, confirm: true });
    const [data] = mockStripeInstance.paymentIntents.create.mock.calls[0];
    expect(data.return_url).toBe('https://example.com/booking/complete');
  });

  it('uses the caller clientUrl for return_url when provided', async () => {
    process.env.CLIENT_URL = 'https://travioafrica.com';
    await createPaymentIntent({ amount: 1000, confirm: true, clientUrl: 'https://expeditiongotours.vercel.app/' });
    const [data] = mockStripeInstance.paymentIntents.create.mock.calls[0];
    expect(data.return_url).toBe('https://expeditiongotours.vercel.app/booking/complete');
  });
});

describe('createPaymentIntent stale-customer repair', () => {
  beforeEach(() => {
    mockStripeInstance.paymentIntents.create.mockClear();
    mockStripeInstance.paymentIntents.update.mockClear();
    mockStripeInstance.customers.create.mockReset();
    prisma.user.update.mockReset();
  });

  const missingErr = () => {
    const e = new Error("No such customer: 'cus_stale'");
    e.raw = { code: 'resource_missing' };
    return e;
  };

  it('retries without a customer when the stored customer is missing', async () => {
    mockStripeInstance.paymentIntents.create
      .mockRejectedValueOnce(missingErr())
      .mockResolvedValueOnce({ id: 'pi_repaired', status: 'requires_confirmation' });

    const intent = await createPaymentIntent({
      amount: 1000,
      customerId: 'cus_stale',
      paymentMethodId: 'pm_1',
      confirm: false,
    });

    expect(intent.id).toBe('pi_repaired');
    const [firstData] = mockStripeInstance.paymentIntents.create.mock.calls[0];
    const [retryData] = mockStripeInstance.paymentIntents.create.mock.calls[1];
    expect(firstData.customer).toBe('cus_stale');
    expect(retryData).not.toHaveProperty('customer');
  });

  it('creates + attaches a fresh customer and persists it when user is provided', async () => {
    mockStripeInstance.paymentIntents.create
      .mockRejectedValueOnce(missingErr())
      .mockResolvedValueOnce({ id: 'pi_repaired', status: 'requires_confirmation' });
    mockStripeInstance.customers.create.mockResolvedValue({ id: 'cus_fresh' });
    mockStripeInstance.paymentIntents.update.mockResolvedValue({ id: 'pi_repaired', customer: 'cus_fresh' });
    prisma.user.update.mockResolvedValue({});

    const intent = await createPaymentIntent({
      amount: 1000,
      customerId: 'cus_stale',
      paymentMethodId: 'pm_1',
      confirm: false,
      user: { id: 'u1', email: 'a@b.com', name: 'A B' },
    });

    expect(intent.id).toBe('pi_repaired');
    expect(mockStripeInstance.customers.create).toHaveBeenCalled();
    expect(mockStripeInstance.paymentIntents.update).toHaveBeenCalledWith('pi_repaired', { customer: 'cus_fresh' });
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'u1' },
      data: { stripeCustomerId: 'cus_fresh' },
    });
  });

  it('returns the no-customer intent even when fresh-customer attach fails', async () => {
    mockStripeInstance.paymentIntents.create
      .mockRejectedValueOnce(missingErr())
      .mockResolvedValueOnce({ id: 'pi_repaired', status: 'requires_confirmation' });
    mockStripeInstance.customers.create.mockResolvedValue({ id: 'cus_fresh' });
    mockStripeInstance.paymentIntents.update.mockRejectedValue(new Error('update failed'));
    prisma.user.update.mockResolvedValue({});

    const intent = await createPaymentIntent({
      amount: 1000,
      customerId: 'cus_stale',
      paymentMethodId: 'pm_1',
      confirm: false,
      user: { id: 'u1', email: 'a@b.com', name: 'A B' },
    });

    expect(intent.id).toBe('pi_repaired');
    expect(prisma.user.update).toHaveBeenCalled(); // mapping still repaired on the user row
  });

  it('still throws for non-customer Stripe errors', async () => {
    mockStripeInstance.paymentIntents.create.mockRejectedValue(new Error('card declined'));

    await expect(
      createPaymentIntent({ amount: 1000, customerId: 'cus_stale', paymentMethodId: 'pm_1' })
    ).rejects.toThrow('card declined');
    expect(mockStripeInstance.paymentIntents.create).toHaveBeenCalledTimes(1);
  });
});

describe('createCheckoutSession redirect URLs', () => {
  beforeEach(() => {
    mockStripeInstance.checkout.sessions.create.mockClear();
    mockStripeInstance.checkout.sessions.create.mockResolvedValue({
      id: 'cs_123',
      url: 'https://checkout.stripe.com/c/pay/cs_123',
    });
    process.env.CLIENT_URL = 'https://travioafrica.com';
  });

  it('builds success_url/cancel_url from CLIENT_URL when no clientUrl', async () => {
    await createCheckoutSession({
      amount: 10000,
      bookingId: 'booking-1',
      successPath: '/booking/confirmation?session_id={CHECKOUT_SESSION_ID}',
    });
    const [data] = mockStripeInstance.checkout.sessions.create.mock.calls[0];
    expect(data.success_url).toBe('https://travioafrica.com/booking/confirmation?session_id={CHECKOUT_SESSION_ID}');
    expect(data.cancel_url).toBe('https://travioafrica.com/booking');
  });

  it('builds success_url/cancel_url from the caller clientUrl', async () => {
    await createCheckoutSession({
      amount: 10000,
      bookingId: 'booking-1',
      successPath: '/booking/confirmation?session_id={CHECKOUT_SESSION_ID}',
      clientUrl: 'https://expeditiongotours.vercel.app/',
    });
    const [data] = mockStripeInstance.checkout.sessions.create.mock.calls[0];
    expect(data.success_url).toBe('https://expeditiongotours.vercel.app/booking/confirmation?session_id={CHECKOUT_SESSION_ID}');
    expect(data.cancel_url).toBe('https://expeditiongotours.vercel.app/booking');
  });

  it('falls back to /booking/confirmation/:bookingId when successPath omitted', async () => {
    await createCheckoutSession({ amount: 10000, bookingId: 'booking-1', clientUrl: 'https://expeditiongotours.vercel.app' });
    const [data] = mockStripeInstance.checkout.sessions.create.mock.calls[0];
    expect(data.success_url).toBe('https://expeditiongotours.vercel.app/booking/confirmation/booking-1');
  });

  it('saves the card for future use when a customer is attached', async () => {
    await createCheckoutSession({ amount: 10000, bookingId: 'booking-1', customerId: 'cus_abc123' });
    const [data] = mockStripeInstance.checkout.sessions.create.mock.calls[0];
    expect(data.customer).toBe('cus_abc123');
    expect(data.payment_intent_data.setup_future_usage).toBe('off_session');
  });

  it('omits setup_future_usage when only an email is available', async () => {
    await createCheckoutSession({ amount: 10000, bookingId: 'booking-1', customerEmail: 'a@b.com' });
    const [data] = mockStripeInstance.checkout.sessions.create.mock.calls[0];
    expect(data).not.toHaveProperty('customer');
    expect(data.payment_intent_data).not.toHaveProperty('setup_future_usage');
  });
});

describe('createCustomCheckoutPaymentIntent', () => {
  beforeEach(() => {
    mockStripeInstance.paymentIntents.create.mockClear();
    mockStripeInstance.paymentIntents.create.mockResolvedValue({ id: 'pi_pe', client_secret: 'secret_pe' });
  });

  it('enables automatic payment methods and saves the card for a customer', async () => {
    await createCustomCheckoutPaymentIntent({
      amount: 5000,
      currency: 'USD',
      customerId: 'cus_abc123',
      draftId: 'draft-1',
    });
    const [data] = mockStripeInstance.paymentIntents.create.mock.calls[0];
    expect(data.automatic_payment_methods).toEqual({ enabled: true });
    expect(data.customer).toBe('cus_abc123');
    expect(data.setup_future_usage).toBe('off_session');
  });

  it('omits customer and setup_future_usage when no customer is available', async () => {
    await createCustomCheckoutPaymentIntent({ amount: 5000, draftId: 'draft-1' });
    const [data] = mockStripeInstance.paymentIntents.create.mock.calls[0];
    expect(data).not.toHaveProperty('customer');
    expect(data).not.toHaveProperty('setup_future_usage');
  });

  it('forwards an explicit idempotency key alongside the combo metadata', async () => {
    await createCustomCheckoutPaymentIntent({
      amount: 16000,
      draftId: 'draft-1,draft-2',
      comboGroupId: 'group-1',
      source: 'ghana',
      idempotencyKey: 'combo-payment-intent:group-1',
    });
    const [data, options] = mockStripeInstance.paymentIntents.create.mock.calls[0];
    expect(data.metadata).toMatchObject({
      bookingIds: 'draft-1,draft-2',
      comboGroupId: 'group-1',
      source: 'ghana',
    });
    expect(options).toEqual({ idempotencyKey: 'combo-payment-intent:group-1' });
  });
});

describe('createPaymentIntent derived idempotency key', () => {
  beforeEach(() => {
    mockStripeInstance.paymentIntents.create.mockClear();
    mockStripeInstance.paymentIntents.create.mockResolvedValue({ id: 'pi_123', client_secret: 'secret_123' });
  });

  const keyOf = (call) => call[1]?.idempotencyKey;

  it('uses an explicit idempotencyKey verbatim', async () => {
    await createPaymentIntent({ amount: 1000, customerId: 'cus_abc123', idempotencyKey: 'client-key-1' });
    expect(keyOf(mockStripeInstance.paymentIntents.create.mock.calls[0])).toBe('client-key-1');
  });

  it('derives a stable key for identical requests', async () => {
    await createPaymentIntent({ amount: 1000, customerId: 'cus_abc123', paymentMethodId: 'pm_1' });
    await createPaymentIntent({ amount: 1000, customerId: 'cus_abc123', paymentMethodId: 'pm_1' });
    const [first, second] = mockStripeInstance.paymentIntents.create.mock.calls;
    expect(keyOf(first)).toBe(keyOf(second));
    expect(keyOf(first)).toMatch(/^pi-create:[0-9a-f]{64}$/);
  });

  it('derives a DIFFERENT key when a customer is attached on retry', async () => {
    // Regression: a retry whose customer attachment changed (async customer
    // creation completing in between) must not reuse the earlier key — Stripe
    // rejects a key reused with different parameters.
    await createPaymentIntent({ amount: 1000, customerId: null, paymentMethodId: 'pm_1' });
    await createPaymentIntent({ amount: 1000, customerId: 'cus_abc123', paymentMethodId: 'pm_1' });
    const [first, second] = mockStripeInstance.paymentIntents.create.mock.calls;
    expect(keyOf(first)).not.toBe(keyOf(second));
  });

  it('derives a different key when the amount or payment method changes', async () => {
    await createPaymentIntent({ amount: 1000, paymentMethodId: 'pm_1' });
    await createPaymentIntent({ amount: 2000, paymentMethodId: 'pm_1' });
    await createPaymentIntent({ amount: 1000, paymentMethodId: 'pm_2' });
    const keys = mockStripeInstance.paymentIntents.create.mock.calls.map(keyOf);
    expect(new Set(keys).size).toBe(3);
  });
});

describe('createStripeCustomer', () => {
  beforeEach(() => {
    mockStripeInstance.customers.create.mockReset();
    prisma.user.update.mockReset();
  });

  it('creates the customer in Stripe and persists the id on the user', async () => {
    mockStripeInstance.customers.create.mockResolvedValue({ id: 'cus_new' });
    prisma.user.update.mockResolvedValue({});

    const id = await createStripeCustomer({ userId: 'u1', email: 'a@b.com', name: 'A B' });

    expect(id).toBe('cus_new');
    expect(mockStripeInstance.customers.create).toHaveBeenCalledWith(
      { email: 'a@b.com', name: 'A B', metadata: { userId: 'u1', source: 'local_auth' } },
      { idempotencyKey: 'create-customer:u1' }
    );
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'u1' },
      data: { stripeCustomerId: 'cus_new' },
    });
  });

  it('propagates Stripe failures', async () => {
    mockStripeInstance.customers.create.mockRejectedValue(new Error('stripe down'));
    await expect(createStripeCustomer({ userId: 'u1', email: 'a@b.com' })).rejects.toThrow('stripe down');
    expect(prisma.user.update).not.toHaveBeenCalled();
  });
});

describe('ensureStripeCustomer', () => {
  beforeEach(() => {
    redis.setnx.mockReset();
    redis.del.mockReset();
    redis.setnx.mockResolvedValue(null);
    redis.del.mockResolvedValue(undefined);
    mockStripeInstance.customers.create.mockReset();
    prisma.user.update.mockReset();
    prisma.user.findUnique.mockReset();
  });

  it('returns the existing valid customer id without creating one', async () => {
    const user = { id: 'u1', stripeCustomerId: 'cus_existing', email: 'a@b.com' };
    await expect(ensureStripeCustomer(user)).resolves.toBe('cus_existing');
    expect(mockStripeInstance.customers.create).not.toHaveBeenCalled();
    expect(redis.setnx).not.toHaveBeenCalled();
  });

  it('creates a customer lazily when missing (Redis unavailable)', async () => {
    redis.setnx.mockResolvedValue(null);
    mockStripeInstance.customers.create.mockResolvedValue({ id: 'cus_new' });
    prisma.user.update.mockResolvedValue({});

    const user = { id: 'u1', email: 'a@b.com', name: 'A B', stripeCustomerId: null };
    await expect(ensureStripeCustomer(user)).resolves.toBe('cus_new');
    expect(mockStripeInstance.customers.create).toHaveBeenCalled();
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'u1' },
      data: { stripeCustomerId: 'cus_new' },
    });
  });

  it('releases the lock after creating', async () => {
    redis.setnx.mockResolvedValue(true);
    mockStripeInstance.customers.create.mockResolvedValue({ id: 'cus_new' });
    prisma.user.update.mockResolvedValue({});

    const user = { id: 'u1', email: 'a@b.com', stripeCustomerId: null };
    await ensureStripeCustomer(user);
    expect(redis.del).toHaveBeenCalledWith('stripe:customer-lock:u1');
  });

  it('returns null when creation fails (graceful, no throw)', async () => {
    redis.setnx.mockResolvedValue(true);
    mockStripeInstance.customers.create.mockRejectedValue(new Error('stripe down'));
    prisma.user.update.mockResolvedValue({});

    const user = { id: 'u1', email: 'a@b.com', stripeCustomerId: null };
    await expect(ensureStripeCustomer(user)).resolves.toBeNull();
  });

  it('waits for a concurrent creator and returns the persisted id', async () => {
    redis.setnx.mockResolvedValue(false);
    prisma.user.findUnique.mockResolvedValue({ stripeCustomerId: 'cus_persisted' });

    const user = { id: 'u1', email: 'a@b.com', stripeCustomerId: null };
    await expect(ensureStripeCustomer(user)).resolves.toBe('cus_persisted');
    expect(mockStripeInstance.customers.create).not.toHaveBeenCalled();
    expect(prisma.user.findUnique).toHaveBeenCalledWith({
      where: { id: 'u1' },
      select: { stripeCustomerId: true },
    });
  });

  it('returns null for a missing user', async () => {
    await expect(ensureStripeCustomer(null)).resolves.toBeNull();
    await expect(ensureStripeCustomer({})).resolves.toBeNull();
  });
});

describe('createCustomerSession', () => {
  beforeEach(() => {
    mockStripeInstance.customerSessions.create.mockReset();
  });

  it('enables payment element redisplay/save/remove for the customer', async () => {
    mockStripeInstance.customerSessions.create.mockResolvedValue({ id: 'cuss_1', client_secret: 'cuss_sec_1' });

    const secret = await createCustomerSession('cus_abc123');

    expect(secret).toBe('cuss_sec_1');
    expect(mockStripeInstance.customerSessions.create).toHaveBeenCalledWith({
      customer: 'cus_abc123',
      components: {
        payment_element: {
          enabled: true,
          features: {
            payment_method_redisplay: 'enabled',
            payment_method_save: 'enabled',
            payment_method_remove: 'enabled',
            payment_method_save_usage: 'off_session',
          },
        },
      },
    });
  });

  it('returns null without calling Stripe for an invalid customer id', async () => {
    await expect(createCustomerSession('not-a-customer')).resolves.toBeNull();
    await expect(createCustomerSession(null)).resolves.toBeNull();
    expect(mockStripeInstance.customerSessions.create).not.toHaveBeenCalled();
  });

  it('returns null when Stripe rejects the session', async () => {
    mockStripeInstance.customerSessions.create.mockRejectedValue(new Error('stripe down'));
    await expect(createCustomerSession('cus_abc123')).resolves.toBeNull();
  });
});

describe('refund idempotency', () => {
  beforeEach(() => {
    mockStripeInstance.refunds.create.mockReset();
    mockStripeInstance.refunds.create.mockResolvedValue({ id: 're_1', status: 'succeeded' });
  });

  it('derives the same key for the same refund so a retry replays it', () => {
    const a = refundIdempotencyKey('pi_1', 2000, { reason: 'customer_refund_claim', claimId: 'rc_1' });
    const b = refundIdempotencyKey('pi_1', 2000, { reason: 'customer_refund_claim', claimId: 'rc_1' });
    expect(a).toBe(b);
    expect(a).toMatch(/^refund_[0-9a-f]{40}$/);
  });

  it('separates different amounts, claims and payment intents', () => {
    const base = { reason: 'customer_refund_claim', claimId: 'rc_1' };
    const keys = new Set([
      refundIdempotencyKey('pi_1', 2000, base),
      refundIdempotencyKey('pi_1', 2001, base),
      refundIdempotencyKey('pi_1', 2000, { ...base, claimId: 'rc_2' }),
      refundIdempotencyKey('pi_2', 2000, base),
      refundIdempotencyKey('pi_1', 2000, { reason: 'supplier_refund_request', claimId: 'rc_1' }),
    ]);
    expect(keys.size).toBe(5);
  });

  it('never sends a random key: repeated calls use the same key', async () => {
    await createRefund('pi_1', 2000, { metadata: { reason: 'dispute_release', bookingId: 'b1' } });
    await createRefund('pi_1', 2000, { metadata: { reason: 'dispute_release', bookingId: 'b1' } });

    const first = mockStripeInstance.refunds.create.mock.calls[0][1];
    const second = mockStripeInstance.refunds.create.mock.calls[1][1];
    expect(first.idempotencyKey).toBe(second.idempotencyKey);
    expect(first.idempotencyKey).toMatch(/^refund_/);
  });

  it('honours an explicit key', async () => {
    await createRefund('pi_1', null, { idempotencyKey: 'refund_claim_rc_1' });
    expect(mockStripeInstance.refunds.create).toHaveBeenCalledWith(
      { payment_intent: 'pi_1' },
      { idempotencyKey: 'refund_claim_rc_1' },
    );
  });
});

describe('findExistingRefund', () => {
  beforeEach(() => {
    mockStripeInstance.refunds.list.mockReset();
    mockStripeInstance.refunds.list.mockResolvedValue({ data: [] });
  });

  it('returns the live refund matching the caller’s predicate', async () => {
    mockStripeInstance.refunds.list.mockResolvedValue({
      data: [
        { id: 're_other', amount: 1000, status: 'succeeded', metadata: { claimId: 'other' } },
        { id: 're_mine', amount: 2000, status: 'succeeded', metadata: { claimId: 'rc_1' } },
      ],
    });

    const found = await findExistingRefund('pi_1', (r) => r.metadata?.claimId === 'rc_1');

    expect(found).toMatchObject({ id: 're_mine', amount: 2000 });
    expect(mockStripeInstance.refunds.list).toHaveBeenCalledWith({ payment_intent: 'pi_1', limit: 20 });
  });

  it('ignores failed and cancelled refunds', async () => {
    mockStripeInstance.refunds.list.mockResolvedValue({
      data: [
        { id: 're_failed', status: 'failed', metadata: { requestId: 'd1' } },
        { id: 're_cancelled', status: 'canceled', metadata: { requestId: 'd1' } },
      ],
    });

    expect(await findExistingRefund('pi_1', (r) => r.metadata?.requestId === 'd1')).toBeNull();
  });

  it('returns null when the provider lookup fails', async () => {
    mockStripeInstance.refunds.list.mockRejectedValue(new Error('network down'));

    expect(await findExistingRefund('pi_1', () => true)).toBeNull();
  });
});

describe('describeUnbookedPayment', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it('names the line item and the payment link that sold it', async () => {
    mockStripeInstance.checkout.sessions.list.mockResolvedValue({
      data: [{
        id: 'cs_1',
        payment_link: 'plink_1',
        line_items: { data: [{ description: '3 DAYS PRIVATE TOUR EXPERIENCE' }] },
      }],
    });
    mockStripeInstance.paymentLinks.retrieve.mockResolvedValue({
      id: 'plink_1',
      url: 'https://buy.stripe.com/abc',
      name: '3 Day Private Tour',
    });

    const result = await describeUnbookedPayment('pi_1');

    expect(result).toEqual({
      productName: '3 DAYS PRIVATE TOUR EXPERIENCE',
      paymentLinkUrl: 'https://buy.stripe.com/abc',
      paymentLinkName: '3 Day Private Tour',
    });
    expect(mockStripeInstance.checkout.sessions.list).toHaveBeenCalledWith({
      payment_intent: 'pi_1',
      limit: 1,
      expand: ['data.line_items'],
    });
  });

  it('joins several line items into one product label', async () => {
    mockStripeInstance.checkout.sessions.list.mockResolvedValue({
      data: [{
        payment_link: null,
        line_items: { data: [{ description: 'Cape Coast Tour' }, { description: 'Airport pickup' }] },
      }],
    });

    const result = await describeUnbookedPayment('pi_2');

    expect(result.productName).toBe('Cape Coast Tour, Airport pickup');
    expect(result.paymentLinkUrl).toBeNull();
    expect(mockStripeInstance.paymentLinks.retrieve).not.toHaveBeenCalled();
  });

  it('keeps the product name when the payment link lookup fails', async () => {
    mockStripeInstance.checkout.sessions.list.mockResolvedValue({
      data: [{ payment_link: 'plink_1', line_items: { data: [{ description: 'Accra City Tour' }] } }],
    });
    mockStripeInstance.paymentLinks.retrieve.mockRejectedValue(new Error('link deleted'));
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await describeUnbookedPayment('pi_3');

    expect(result.productName).toBe('Accra City Tour');
    expect(result.paymentLinkUrl).toBeNull();
    console.warn.mockRestore();
  });

  it('returns null when no checkout session exists', async () => {
    mockStripeInstance.checkout.sessions.list.mockResolvedValue({ data: [] });

    expect(await describeUnbookedPayment('pi_4')).toBeNull();
  });

  it('never throws when Stripe is unavailable', async () => {
    mockStripeInstance.checkout.sessions.list.mockRejectedValue(new Error('network down'));
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    expect(await describeUnbookedPayment('pi_5')).toBeNull();
    expect(await describeUnbookedPayment(null)).toBeNull();
    console.warn.mockRestore();
  });
});
