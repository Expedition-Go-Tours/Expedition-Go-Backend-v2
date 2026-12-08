/**
 * Stays-only provider webhooks.
 *
 * These are intentionally separate from /api/webhooks/stripe and
 * /api/webhooks/paypal: a tour event must never be interpreted as a stay event,
 * and vice versa.
 *
 *   Stripe: POST /api/webhooks/stays/stripe
 *   PayPal: POST /api/webhooks/stays/paypal
 */
const prisma = require('../../core/services/prismaClient');
const logger = require('../../core/services/logger');
const { verifyWebhookSignature } = require('../../core/services/stripeHelpers');
const paypalPayments = require('../../core/services/payments/paypalPayments');
const { settleStayPayment, markStayPaymentFailed } = require('./staysPaymentService');

async function applyRefundState(refundId, providerStatus, providerRefundId = null) {
  if (!refundId) return;
  const status = /succeeded|completed/i.test(String(providerStatus || ''))
    ? 'SUCCEEDED'
    : /failed|cancel/i.test(String(providerStatus || ''))
      ? 'FAILED'
      : 'PENDING';
  const refund = await prisma.stayRefund.update({
    where: { id: refundId },
    data: {
      status,
      providerRefundId: providerRefundId || undefined,
      completedAt: status === 'SUCCEEDED' ? new Date() : null,
    },
  }).catch(() => null);
  if (!refund) return;
  const total = await prisma.stayRefund.aggregate({
    where: { stayBookingId: refund.stayBookingId, status: 'SUCCEEDED' },
    _sum: { amount: true },
  });
  const booking = await prisma.stayBooking.findUnique({
    where: { id: refund.stayBookingId },
    select: { amount: true, paymentStatus: true },
  });
  if (booking) {
    const refunded = Number(total._sum.amount || 0);
    const fullyRefunded = refunded >= Number(booking.amount);
    await prisma.stayBooking.update({
      where: { id: refund.stayBookingId },
      data: {
        refundAmount: refunded,
        refundStatus: status === 'FAILED' ? 'FAILED' : fullyRefunded ? 'REFUNDED' : 'PENDING',
        refundedAt: fullyRefunded && status === 'SUCCEEDED' ? new Date() : null,
      },
    }).catch(() => {});
    if (refund.stayPaymentId && status === 'SUCCEEDED') {
      await prisma.stayPayment.update({
        where: { id: refund.stayPaymentId },
        data: { status: fullyRefunded ? 'REFUNDED' : 'PARTIALLY_REFUNDED' },
      }).catch(() => {});
    }
  }
}

exports.stripeWebhook = async (req, res) => {
  const secret = process.env.STAYS_STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    logger.error('[StaysWebhook] STAYS_STRIPE_WEBHOOK_SECRET is not configured');
    return res.status(503).json({ status: 'error', message: 'Stays Stripe webhook is not configured' });
  }
  let event;
  try {
    event = verifyWebhookSignature(req.body, req.headers['stripe-signature'], secret);
  } catch (err) {
    logger.warn('[StaysWebhook] Stripe signature rejected:', err.message);
    return res.status(400).json({ status: 'error', message: 'Invalid Stripe signature' });
  }

  try {
    if (event.type === 'payment_intent.succeeded') {
      const intent = event.data.object;
      const payment = await prisma.stayPayment.findUnique({ where: { stripePaymentIntentId: intent.id } });
      if (payment) await settleStayPayment({ paymentId: payment.id, provider: 'STRIPE' });
    } else if (event.type === 'payment_intent.payment_failed') {
      const intent = event.data.object;
      const payment = await prisma.stayPayment.findUnique({ where: { stripePaymentIntentId: intent.id } });
      if (payment) await markStayPaymentFailed({ paymentId: payment.id, code: intent.last_payment_error?.code || 'PAYMENT_FAILED' });
    } else if (
      event.type === 'refund.updated'
      || event.type === 'refund.created'
      || event.type === 'refund.failed'
      || event.type === 'charge.refund.updated'
    ) {
      const refund = event.data.object;
      await applyRefundState(refund.metadata?.stayRefundId, refund.status, refund.id);
    }
    return res.status(200).json({ received: true });
  } catch (err) {
    logger.error('[StaysWebhook] Stripe handling failed:', err.message);
    // 500 makes Stripe retry; settlement is idempotent.
    return res.status(500).json({ status: 'error' });
  }
};

exports.paypalWebhook = async (req, res) => {
  try {
    const verified = await paypalPayments.verifyWebhookSignature(
      req.headers,
      req.body,
      process.env.STAYS_PAYPAL_WEBHOOK_ID || process.env.PAYPAL_WEBHOOK_ID,
    );
    if (!verified.verified) {
      logger.warn('[StaysWebhook] PayPal verification rejected:', verified.reason || verified.status);
      return res.status(400).json({ status: 'error', message: 'Invalid PayPal webhook signature' });
    }
    const event = req.body || {};
    const type = event.event_type;
    const resource = event.resource || {};
    const orderId = resource?.supplementary_data?.related_ids?.order_id || null;
    const captureId = resource?.id || null;

    if (type === 'PAYMENT.CAPTURE.COMPLETED' && (orderId || captureId)) {
      const payment = orderId
        ? await prisma.stayPayment.findUnique({ where: { paypalOrderId: orderId } })
        : await prisma.stayPayment.findUnique({ where: { paypalCaptureId: captureId } });
      if (payment) {
        if (captureId) {
          await prisma.stayPayment.update({ where: { id: payment.id }, data: { paypalCaptureId: captureId } }).catch(() => {});
        }
        await settleStayPayment({ paymentId: payment.id, provider: 'PAYPAL', captureId });
      }
    } else if (type === 'PAYMENT.CAPTURE.DENIED' || type === 'PAYMENT.CAPTURE.DECLINED') {
      const payment = orderId
        ? await prisma.stayPayment.findUnique({ where: { paypalOrderId: orderId } })
        : captureId
          ? await prisma.stayPayment.findUnique({ where: { paypalCaptureId: captureId } })
          : null;
      if (payment) await markStayPaymentFailed({ paymentId: payment.id, code: type });
    } else if ((type === 'PAYMENT.CAPTURE.REFUNDED' || type === 'PAYMENT.CAPTURE.REVERSED') && captureId) {
      const payment = await prisma.stayPayment.findUnique({ where: { paypalCaptureId: captureId } });
      if (payment) {
        const pending = await prisma.stayRefund.findFirst({
          where: { stayPaymentId: payment.id, status: 'PENDING' },
          orderBy: { createdAt: 'desc' },
        });
        if (pending) await applyRefundState(pending.id, 'SUCCEEDED', null);
        const [total, booking] = await Promise.all([
          prisma.stayRefund.aggregate({
            where: { stayBookingId: payment.stayBookingId, status: 'SUCCEEDED' },
            _sum: { amount: true },
          }),
          prisma.stayBooking.findUnique({
            where: { id: payment.stayBookingId },
            select: { amount: true },
          }),
        ]);
        const refunded = Number(total._sum.amount || 0);
        const status = refunded >= Number(booking?.amount || 0) ? 'REFUNDED' : 'PARTIALLY_REFUNDED';
        await prisma.stayPayment.update({ where: { id: payment.id }, data: { status } }).catch(() => {});
      }
    }
    return res.status(200).json({ received: true });
  } catch (err) {
    logger.error('[StaysWebhook] PayPal handling failed:', err.message);
    return res.status(500).json({ status: 'error' });
  }
};
