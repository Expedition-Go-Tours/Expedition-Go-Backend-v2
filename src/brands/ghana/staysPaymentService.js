/**
 * Stays marketplace payments and refunds.
 *
 * Deliberately separate from the tour Booking payment stack: this module only
 * touches StayPayment / StayRefund / StayBooking. Provider accounts are shared,
 * but webhook endpoints and records are Stays-only.
 */
const crypto = require('crypto');
const prisma = require('../../core/services/prismaClient');
const AppError = require('../../core/services/appError');
const { getStripe, createRefund } = require('../../core/services/stripeHelpers');
const paypalPayments = require('../../core/services/payments/paypalPayments');
const { paypalAvailability } = require('../../core/services/payments/config');
const { enqueueNotification } = require('../../core/services/queue');
const { getBrand } = require('../../../config/brands');
const { emitStayEvent } = require('../../core/services/staysRealtime');

const STAYS_GHS_PER_USD = () => {
  const rate = Number(process.env.STAYS_GHS_PER_USD || 15.5);
  return Number.isFinite(rate) && rate > 0 ? rate : 15.5;
};

function round(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function toUsd(amount, currency, fxRate = STAYS_GHS_PER_USD()) {
  const value = Number(amount) || 0;
  return String(currency || 'GHS').toUpperCase() === 'USD'
    ? round(value)
    : round(value / fxRate);
}

function defaultPolicy() {
  return {
    type: 'Free cancellation',
    cancellation: 'Free cancellation',
    freeCancellationHours: 24,
    penalty: 'First night',
    noShow: 'Full stay',
  };
}

function policyForPlan(plan, data = {}) {
  const source = plan || {};
  const configured = data.cancellationPolicy || data.cancellation || {};
  const fallback = typeof configured === 'string' ? { cancellation: configured } : configured;
  const type = source.cancellation || fallback.cancellation || fallback.type || 'Free cancellation';
  return {
    type,
    cancellation: type,
    freeCancellationHours: Number(
      source.freeCancellationHours ?? fallback.freeCancellationHours ?? fallback.hours ?? 24,
    ),
    penalty: source.penalty || fallback.penalty || 'First night',
    noShow: source.noShow || fallback.noShow || 'Full stay',
    nonRefundable: /non[- ]?refund/i.test(type),
  };
}

function cancellationRefundFor(booking, now = new Date()) {
  const amount = Number(booking.amount) || 0;
  if (booking.paymentStatus !== 'SUCCEEDED' || amount <= 0) {
    return { amount: 0, kind: 'UNPAID', policy: booking.cancellationPolicy || defaultPolicy() };
  }
  const policy = booking.cancellationPolicy || defaultPolicy();
  if (/non[- ]?refund/i.test(policy.cancellation || policy.type || '')) {
    return { amount: 0, kind: 'NON_REFUNDABLE', policy };
  }
  const checkIn = new Date(booking.checkIn);
  const hours = Number(policy.freeCancellationHours ?? 24);
  const cutoff = new Date(checkIn.getTime() - hours * 60 * 60 * 1000);
  if (now.getTime() < cutoff.getTime()) {
    return { amount, kind: 'FULL', policy };
  }
  const penalty = String(policy.penalty || 'First night');
  if (/full stay/i.test(penalty)) {
    return { amount: 0, kind: 'NO_REFUND', policy };
  }
  const nights = Math.max(1, Number(booking.nights) || 1);
  const firstNight = round(amount / nights);
  return { amount: Math.max(0, round(amount - firstNight)), kind: 'PARTIAL', policy };
}

function sendSupplierStayNotification(booking, { type, title, message, data = {} }) {
  const supplierId = booking.supplierId || booking.property?.supplierId;
  if (!supplierId) return;
  enqueueNotification({
    userId: supplierId,
    type,
    title,
    message,
    domain: 'STAYS',
    data: {
      domain: 'STAYS',
      stayBookingId: booking.id,
      bookingId: booking.id,
      bookingNumber: booking.bookingNumber,
      propertyId: booking.propertyId,
      propertyName: booking.property?.name || '',
      ...data,
    },
  }).catch((err) => console.error('[Stays] notification failed:', err.message));
}

function dateOnly(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
}

function sendGuestStayNotification(booking, { type, title, message, data = {} }) {
  const customerId = booking.customerId;
  if (!customerId) return;
  enqueueNotification({
    userId: customerId,
    type,
    title,
    message,
    domain: 'STAYS',
    data: {
      domain: 'STAYS',
      stayBookingId: booking.id,
      bookingId: booking.id,
      bookingNumber: booking.bookingNumber,
      propertyId: booking.propertyId,
      propertyName: booking.property?.name || '',
      checkIn: dateOnly(booking.checkIn),
      checkOut: dateOnly(booking.checkOut),
      ...data,
    },
  }).catch((err) => console.error('[Stays] guest notification failed:', err.message));
}

async function loadBooking(bookingId) {
  const booking = await prisma.stayBooking.findUnique({
    where: { id: bookingId },
    include: {
      property: { select: { id: true, name: true, slug: true, supplierId: true } },
      payment: true,
      refunds: true,
    },
  });
  if (!booking) throw new AppError('Stay booking not found', 404);
  return booking;
}

function assertOwner(booking, userId) {
  if (!userId || booking.customerId !== userId) {
    throw new AppError('Stay booking not found or access denied', 404);
  }
}

async function settleStayPayment({ paymentId, bookingId, provider, captureId, capturePayload = null }) {
  const payment = await prisma.stayPayment.findFirst({
    where: paymentId ? { id: paymentId } : { stayBookingId: bookingId },
    include: { stayBooking: { include: { property: { select: { id: true, name: true, slug: true, supplierId: true } } } } },
  });
  if (!payment) throw new AppError('Stay payment not found', 404);
  if (payment.status === 'SUCCEEDED') return { payment, booking: payment.stayBooking, duplicate: true };

  const now = new Date();
  const result = await prisma.$transaction(async (tx) => {
    const updatedPayment = await tx.stayPayment.update({
      where: { id: payment.id },
      data: {
        status: 'SUCCEEDED',
        paidAt: now,
        provider: provider || payment.provider,
        ...(provider === 'PAYPAL'
          ? { paypalCaptureId: captureId || payment.paypalCaptureId || null }
          : {}),
      },
    });
    const updatedBooking = await tx.stayBooking.update({
      where: { id: payment.stayBookingId },
      data: {
        paymentStatus: 'SUCCEEDED',
        status: payment.stayBooking.status === 'NEW' ? 'CONFIRMED' : payment.stayBooking.status,
        holdExpiresAt: null,
      },
      include: { property: { select: { id: true, name: true, slug: true, supplierId: true } } },
    });
    return { payment: updatedPayment, booking: updatedBooking };
  });

  emitStayEvent({
    type: 'stays.booking.paid',
    propertyId: result.booking.propertyId,
    supplierId: result.booking.property?.supplierId,
    customerId: result.booking.customerId,
    bookingId: result.booking.id,
    status: result.booking.status,
    paymentStatus: 'SUCCEEDED',
  });
  sendSupplierStayNotification(result.booking, {
    type: 'BOOKING_CONFIRMED',
    title: 'Stay booking paid',
    message: `${result.booking.guestName} paid ${result.booking.bookingNumber} for ${result.booking.property?.name || 'a property'}.`,
  });
  sendGuestStayNotification(result.booking, {
    type: 'BOOKING_CONFIRMED',
    title: 'Stay booking confirmed',
    message: `${result.booking.property?.name || 'Your stay'} is confirmed for ${dateOnly(result.booking.checkIn) || 'your dates'} – ${dateOnly(result.booking.checkOut) || 'check-out'} (${result.booking.bookingNumber}).`,
    data: { paymentStatus: 'SUCCEEDED' },
  });
  return { ...result, duplicate: false, capturePayload };
}

async function markStayPaymentFailed({ paymentId, code = 'PAYMENT_FAILED' }) {
  const payment = await prisma.stayPayment.findUnique({ where: { id: paymentId } });
  if (!payment || payment.status === 'SUCCEEDED') return null;
  return prisma.stayPayment.update({
    where: { id: paymentId },
    data: { status: 'FAILED', failureCode: code },
  });
}

async function extendPaymentHold(booking) {
  if (booking.status !== 'NEW') return;
  // A guest who is actively paying must not lose the room to the sweep. This
  // includes a pay-later link opened around its deadline.
  await prisma.stayBooking.update({
    where: { id: booking.id },
    data: { holdExpiresAt: new Date(Date.now() + 30 * 60 * 1000) },
  }).catch(() => {});
}

async function createStripeIntentForBooking({ bookingId, userId }) {
  const booking = await loadBooking(bookingId);
  assertOwner(booking, userId);
  if (booking.status === 'CANCELLED') throw new AppError('This booking has been cancelled', 400);
  if (booking.paymentStatus === 'SUCCEEDED') return { alreadyPaid: true, booking };
  const payment = booking.payment;
  if (!payment) throw new AppError('Stay payment not found', 404);

  await extendPaymentHold(booking);

  let intent = null;
  if (payment.stripePaymentIntentId) {
    try {
      intent = await getStripe().paymentIntents.retrieve(payment.stripePaymentIntentId);
    } catch { /* create a fresh one below */ }
  }
  if (!intent) {
    intent = await getStripe().paymentIntents.create({
      amount: Math.round(Number(payment.amount) * 100),
      currency: String(payment.currency || 'USD').toLowerCase(),
      automatic_payment_methods: { enabled: true },
      receipt_email: booking.guestEmail || undefined,
      description: `Stay ${booking.bookingNumber} — ${booking.property?.name || 'property'}`,
      metadata: {
        stayBookingId: booking.id,
        stayPaymentId: payment.id,
        supplierId: booking.supplierId,
        purpose: 'STAY_BOOKING',
      },
    }, { idempotencyKey: `stay-pi-${booking.id}` });
    await prisma.stayPayment.update({
      where: { id: payment.id },
      data: { provider: 'STRIPE', stripePaymentIntentId: intent.id, status: 'REQUIRES_ACTION' },
    });
  } else {
    // The guest may switch provider after a failed/abandoned PayPal attempt;
    // the refund path keys off this row's provider.
    await prisma.stayPayment.update({
      where: { id: payment.id },
      data: { provider: 'STRIPE', status: 'REQUIRES_ACTION' },
    });
  }
  return {
    alreadyPaid: false,
    bookingId: booking.id,
    paymentId: payment.id,
    clientSecret: intent.client_secret,
    publishableKey: process.env.STRIPE_PUBLISHABLE_KEY || null,
  };
}

async function createPaypalOrderForBooking({ bookingId, userId }) {
  const booking = await loadBooking(bookingId);
  assertOwner(booking, userId);
  if (booking.status === 'CANCELLED') throw new AppError('This booking has been cancelled', 400);
  if (booking.paymentStatus === 'SUCCEEDED') return { alreadyPaid: true, booking };
  const payment = booking.payment;
  if (!payment) throw new AppError('Stay payment not found', 404);

  const availability = paypalAvailability({
    brand: 'ghana',
    currency: payment.currency || 'USD',
    paymentTiming: 'now',
  });
  if (!availability.available) {
    throw new AppError('PayPal is not available for this booking. Please pay by card.', 400);
  }

  await extendPaymentHold(booking);

  if (payment.paypalOrderId) {
    try {
      const current = await paypalPayments.getOrder(payment.paypalOrderId);
      if (current.order?.status === 'COMPLETED') {
        const { capture } = await paypalPayments.readCapture(payment.paypalOrderId);
        if (capture?.id) {
          await settleStayPayment({
            paymentId: payment.id,
            provider: 'PAYPAL',
            captureId: capture.id,
            capturePayload: capture,
          });
          return { alreadyPaid: true };
        }
      }
      const approval = (current.order?.links || []).find((l) => l.rel === 'payer-action' || l.rel === 'approve');
      if (approval?.href) {
        await prisma.stayPayment.update({
          where: { id: payment.id },
          data: { provider: 'PAYPAL', status: 'REQUIRES_ACTION' },
        });
        return { approvalUrl: approval.href, orderId: payment.paypalOrderId };
      }
    } catch { /* create a fresh order below */ }
  }

  const brand = getBrand('ghana');
  const base = String(brand.storefrontUrl || 'https://travioghana.com').replace(/\/+$/, '');
  const order = await paypalPayments.createOrder({
    draftId: booking.id,
    amountMinor: Math.round(Number(payment.amount) * 100),
    currency: payment.currency || 'USD',
    description: `Stay ${booking.bookingNumber} — ${booking.property?.name || 'property'}`,
    brandName: brand.brandName || 'Travio Ghana',
    returnUrl: `${base}/stays/payment/paypal/return?bookingId=${encodeURIComponent(booking.id)}`,
    cancelUrl: `${base}/stays/${encodeURIComponent(booking.property?.slug || booking.propertyId)}?payment=cancelled`,
    idempotencyKey: `stay-paypal-${booking.id}`,
  });
  await prisma.stayPayment.update({
    where: { id: payment.id },
    data: { provider: 'PAYPAL', paypalOrderId: order.orderId, status: 'REQUIRES_ACTION' },
  });
  return { approvalUrl: order.approvalUrl, orderId: order.orderId };
}

async function capturePaypalForBooking({ bookingId, userId }) {
  const booking = await loadBooking(bookingId);
  assertOwner(booking, userId);
  if (booking.status === 'CANCELLED') throw new AppError('This booking has been cancelled', 400);
  const payment = booking.payment;
  if (!payment?.paypalOrderId) throw new AppError('PayPal order not found for this booking', 404);
  if (payment.status === 'SUCCEEDED') return { alreadyPaid: true };
  await paypalPayments.captureOrder(payment.paypalOrderId, {
    idempotencyKey: `stay-capture-${booking.id}`,
  });
  const { capture } = await paypalPayments.readCapture(payment.paypalOrderId);
  if (!capture?.id) throw new AppError('PayPal capture was not completed', 400);
  return settleStayPayment({
    paymentId: payment.id,
    provider: 'PAYPAL',
    captureId: capture.id,
    capturePayload: capture,
  });
}

async function createStayRefund({ booking, payment, amount, reason, requestedBy }) {
  const refund = await prisma.stayRefund.create({
    data: {
      stayBookingId: booking.id,
      stayPaymentId: payment?.id || null,
      provider: payment?.provider || 'STRIPE',
      amount: round(amount),
      currency: 'USD',
      reason: reason || 'CUSTOMER_CANCELLATION',
      status: 'PENDING',
      idempotencyKey: `stay-refund-${booking.id}-${crypto.randomUUID()}`,
      requestedBy: requestedBy || null,
    },
  });

  try {
    let providerRefund = null;
    if (payment?.provider === 'PAYPAL' && payment.paypalCaptureId) {
      const result = await paypalPayments.refundCapture({
        captureId: payment.paypalCaptureId,
        amountMinor: Math.round(Number(amount) * 100),
        currency: 'USD',
        note: reason || 'Stay cancellation',
        invoiceId: booking.bookingNumber,
        idempotencyKey: refund.id,
      });
      providerRefund = result.normalized || result.refund || null;
      const status = String(providerRefund?.status || '').toUpperCase();
      const finalStatus = /COMPLETED|SUCCEEDED/.test(status) ? 'SUCCEEDED' : 'PENDING';
      return prisma.stayRefund.update({
        where: { id: refund.id },
        data: {
          status: finalStatus,
          providerRefundId: providerRefund?.id || null,
          completedAt: finalStatus === 'SUCCEEDED' ? new Date() : null,
        },
      });
    }
    if (payment?.stripePaymentIntentId) {
      const stripeRefund = await createRefund(payment.stripePaymentIntentId, Math.round(Number(amount) * 100), {
        metadata: {
          stayBookingId: booking.id,
          stayRefundId: refund.id,
          reason: reason || 'CUSTOMER_CANCELLATION',
        },
        idempotencyKey: refund.id,
      });
      const finalStatus = stripeRefund?.status === 'succeeded' ? 'SUCCEEDED' : 'PENDING';
      return prisma.stayRefund.update({
        where: { id: refund.id },
        data: {
          status: finalStatus,
          providerRefundId: stripeRefund?.id || null,
          completedAt: finalStatus === 'SUCCEEDED' ? new Date() : null,
        },
      });
    }
    return prisma.stayRefund.update({
      where: { id: refund.id },
      data: { status: 'FAILED', reason: 'No paid provider charge found' },
    });
  } catch (err) {
    await prisma.stayRefund.update({
      where: { id: refund.id },
      data: { status: 'FAILED', reason: `${reason || 'REFUND'}: ${err.message}`.slice(0, 500) },
    }).catch(() => {});
    throw err;
  }
}

async function cancelStayBooking({ bookingId, userId, cancelledBy = 'customer', reason = null, note = null }) {
  const booking = await loadBooking(bookingId);
  if (cancelledBy === 'customer') {
    assertOwner(booking, userId);
    // Offline/supplier-created reservations are not customer-cancellable from
    // the marketplace; their money never moved through Stays payments.
    if (booking.origin !== 'MARKETPLACE') throw new AppError('Stay booking not found', 404);
  }
  if (['CANCELLED', 'COMPLETED', 'CHECKED_IN', 'NO_SHOW'].includes(booking.status)) {
    throw new AppError('This booking can no longer be cancelled', 400);
  }

  const policy = booking.cancellationPolicy || defaultPolicy();
  const result = cancellationRefundFor(booking, new Date());
  const supplierCancelled = cancelledBy === 'supplier';
  const refundAmount = supplierCancelled && booking.paymentStatus === 'SUCCEEDED'
    ? Number(booking.amount)
    : result.amount;
  const refundKind = supplierCancelled ? 'SUPPLIER_FULL' : result.kind;

  const updated = await prisma.$transaction(async (tx) => {
    // Conditional update is the cancellation idempotency guard: a customer and
    // supplier (or two tabs) racing must not create two refunds.
    const cancelled = await tx.stayBooking.updateMany({
      where: { id: booking.id, status: { in: ['NEW', 'CONFIRMED'] } },
      data: {
        status: 'CANCELLED',
        paymentStatus: refundAmount > 0 ? booking.paymentStatus : (booking.paymentStatus === 'SUCCEEDED' ? 'SUCCEEDED' : 'CANCELLED'),
        cancelledAt: new Date(),
        cancelledBy,
        cancellationReason: reason || (supplierCancelled ? 'Cancelled by supplier' : 'Cancelled by guest'),
        cancellationNote: note || null,
        countsTowardRate: supplierCancelled,
        refundStatus: refundAmount > 0 ? 'PENDING' : (booking.paymentStatus === 'SUCCEEDED' ? 'NOT_APPLICABLE' : null),
        refundAmount: refundAmount > 0 ? round(refundAmount) : null,
        ...(refundAmount > 0 ? {} : { refundedAt: new Date() }),
        supplierPayout: refundAmount > 0
          ? Math.max(0, round(Number(booking.supplierPayout) * (1 - refundAmount / Math.max(Number(booking.amount), 0.01))))
          : booking.status === 'NEW' && booking.paymentStatus !== 'SUCCEEDED'
            ? 0
            : booking.supplierPayout,
      },
    });
    if (cancelled.count === 0) throw new AppError('This booking can no longer be cancelled', 400);
    if (tx.stayOfferRedemption?.findMany) {
      const redemptionRows = await tx.stayOfferRedemption.findMany({
        where: { bookingId: booking.id, active: true },
      });
      const redemptions = Array.isArray(redemptionRows) ? redemptionRows : [];
      for (const redemption of redemptions) {
        await tx.stayOfferRedemption.update({
          where: { id: redemption.id },
          data: { active: false, releasedAt: new Date() },
        });
        if (tx.stayOffer?.findFirst && tx.stayOffer?.updateMany) {
          const offer = await tx.stayOffer.findFirst({ where: { id: redemption.stayOfferId } });
          if (offer && String(offer.capacityType || '').toUpperCase() === 'CAPPED') {
            await tx.stayOffer.updateMany({
              where: { id: offer.id, spotsSold: { gt: 0 } },
              data: { spotsSold: { decrement: 1 } },
            });
          }
        }
      }
    }

    const row = await tx.stayBooking.findUnique({
      where: { id: booking.id },
      include: {
        property: { select: { id: true, name: true, slug: true, supplierId: true } },
        payment: true,
      },
    });
    if (!row) throw new AppError('Stay booking not found', 404);
    if (row.payment && row.payment.status !== 'SUCCEEDED') {
      await tx.stayPayment.update({ where: { id: row.payment.id }, data: { status: 'CANCELLED' } });
    }
    return row;
  });

  let refund = null;
  if (refundAmount > 0 && updated.payment) {
    try {
      refund = await createStayRefund({
        booking: updated,
        payment: updated.payment,
        amount: refundAmount,
        reason: reason || (supplierCancelled ? 'SUPPLIER_CANCELLATION' : `CUSTOMER_CANCELLATION_${refundKind}`),
        requestedBy: userId,
      });
      const finalStatus = refund.status === 'SUCCEEDED' ? 'REFUNDED' : 'PENDING';
      await prisma.stayBooking.update({
        where: { id: booking.id },
        data: {
          refundStatus: finalStatus,
          refundedAt: finalStatus === 'REFUNDED' ? new Date() : null,
        },
      });
      if (updated.payment && finalStatus === 'REFUNDED') {
        await prisma.stayPayment.update({
          where: { id: updated.payment.id },
          data: { status: refundAmount >= Number(booking.amount) ? 'REFUNDED' : 'PARTIALLY_REFUNDED' },
        });
      }
    } catch (err) {
      await prisma.stayBooking.update({
        where: { id: booking.id },
        data: { refundStatus: 'FAILED' },
      }).catch(() => {});
      console.error('[Stays] refund failed:', err.message);
    }
  }

  emitStayEvent({
    type: 'stays.booking.cancelled',
    propertyId: booking.propertyId,
    supplierId: booking.property?.supplierId,
    customerId: booking.customerId,
    bookingId: booking.id,
    status: 'CANCELLED',
    refundStatus: refund?.status || null,
    refundAmount: refundAmount || 0,
  });
  sendSupplierStayNotification(updated, {
    type: 'BOOKING_CANCELLED',
    title: supplierCancelled ? 'Stay booking cancelled' : 'Guest cancelled a stay booking',
    message: `${updated.guestName}'s booking ${updated.bookingNumber} was cancelled${refundAmount ? `; refund USD ${round(refundAmount).toFixed(2)}` : ''}.`,
  });
  sendGuestStayNotification(updated, {
    type: 'BOOKING_CANCELLED',
    title: 'Stay booking cancelled',
    message: `${updated.property?.name || 'Your stay'} booking ${updated.bookingNumber} was cancelled${refundAmount ? ` — refund USD ${round(refundAmount).toFixed(2)} ${refund?.status === 'SUCCEEDED' ? 'issued' : 'pending'}` : ''}.`,
    data: {
      refundAmount: refundAmount || 0,
      refundStatus: refund?.status || null,
    },
  });
  return { booking: updated, refund, refundAmount, refundKind, policy };
}

async function expireStayHolds(limit = 100) {
  const now = new Date();
  const holds = await prisma.stayBooking.findMany({
    where: {
      origin: 'MARKETPLACE',
      status: 'NEW',
      paymentStatus: 'PENDING',
      holdExpiresAt: { lt: now },
    },
    select: { id: true, bookingNumber: true, propertyId: true, supplierId: true, customerId: true },
    take: limit,
  });
  for (const hold of holds) {
    await prisma.$transaction(async (tx) => {
      await tx.stayBooking.update({
        where: { id: hold.id },
        data: {
          status: 'CANCELLED',
          paymentStatus: 'CANCELLED',
          cancelledAt: now,
          cancelledBy: 'system',
          cancellationReason: 'Payment hold expired',
          countsTowardRate: false,
        },
      });
      await tx.stayPayment.updateMany({
        where: { stayBookingId: hold.id, status: { in: ['PENDING', 'REQUIRES_ACTION'] } },
        data: { status: 'CANCELLED', failureCode: 'HOLD_EXPIRED' },
      });
    }).catch((err) => console.error('[Stays] hold expiry failed:', hold.id, err.message));
    emitStayEvent({
      type: 'stays.booking.cancelled',
      propertyId: hold.propertyId,
      supplierId: hold.supplierId,
      customerId: hold.customerId,
      bookingId: hold.id,
      status: 'CANCELLED',
      reason: 'HOLD_EXPIRED',
    });
  }
  return holds.length;
}

module.exports = {
  STAYS_GHS_PER_USD,
  round,
  toUsd,
  defaultPolicy,
  policyForPlan,
  cancellationRefundFor,
  settleStayPayment,
  markStayPaymentFailed,
  createStripeIntentForBooking,
  createPaypalOrderForBooking,
  capturePaypalForBooking,
  cancelStayBooking,
  expireStayHolds,
  loadBooking,
  assertOwner,
};
