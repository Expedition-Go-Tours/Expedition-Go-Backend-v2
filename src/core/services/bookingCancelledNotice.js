/**
 * Internal cancellation notices — the supplier's team and the platform's ops
 * bell.
 *
 * A booking ends in several ways: the customer cancels, the supplier cancels,
 * a payment never lands, an offer sells out while the customer is mid-checkout.
 * Every one of those paths has always emailed the customer. What varied was
 * whether anybody *internal* was told, so a reservation could leave a
 * supplier's calendar with no bell item and leave no trace in the admin feed
 * for support to answer "when did this cancel, and why" from.
 *
 * Two audiences, two sinks:
 *   - the supplier holds the seat and the relationship. Their in-app
 *     notification fans out to every accepted team member whose role covers
 *     `bookings` (see notificationService.fanOutToTeamMembers), which is how
 *     the customer-service team hears about it;
 *   - the admin bell is the durable operations record, permission-gated to
 *     `bookings.view` / `dashboard.*`.
 *
 * Both are best-effort and must run AFTER the cancel transaction commits. A
 * notification failure cannot un-cancel a booking, and holding an interactive
 * transaction open for a queue write is how the 5s budget gets blown.
 */

const { enqueueNotification } = require('./queue');
const { notifyAdmin } = require('./adminNotificationService');

/** Wording per cancellation origin, so the bell names who ended the booking. */
const ORIGIN_COPY = {
  CUSTOMER: { title: 'by Customer', verb: 'by the customer' },
  SUPPLIER: { title: 'by Supplier', verb: 'by the supplier' },
  ADMIN: { title: 'by Admin', verb: 'by an administrator' },
  SYSTEM: { title: 'by Platform', verb: 'automatically by the platform' },
};

/**
 * Cancellation codes worth spelling out in words. Anything unlisted is rendered
 * as the raw code, which is still better than dropping the only explanation the
 * booking carries.
 */
const CODE_TEXT = {
  PAYMENT_NOT_COMPLETED: 'payment was not completed',
  PAYMENT_NOT_COLLECTED: 'the pay-later charge was never collected',
  DUPLICATE_BOOKING: 'the booking duplicated another one',
  CUSTOMER_REQUESTED_CANCEL: 'the customer asked to cancel',
};

function copyFor(origin) {
  return ORIGIN_COPY[origin] || ORIGIN_COPY.SYSTEM;
}

function tourTitle(booking) {
  return booking?.tour?.title || 'the tour';
}

function supplierIdFor(booking, explicit) {
  return explicit || booking?.tour?.supplierId || booking?.tour?.supplier?.id || null;
}

function reasonText(ctx) {
  if (ctx?.code && CODE_TEXT[ctx.code]) return CODE_TEXT[ctx.code];
  if (ctx?.reason) return String(ctx.reason);
  return 'no reason was recorded';
}

/**
 * What happened to the money, in one clause. Support reads this before opening
 * the booking, so "nothing was charged" and "the refund failed" must never blur
 * into each other.
 */
function moneyText(booking, ctx) {
  const refundStatus = ctx?.refundStatus;
  const amount = Number(ctx?.refundAmount);
  if (refundStatus === 'SUCCEEDED') {
    return Number.isFinite(amount) && amount > 0
      ? `refunded ${amount.toFixed(2)}`
      : 'refunded in full';
  }
  if (refundStatus === 'PENDING') return 'refund pending';
  if (refundStatus === 'FAILED') return 'refund FAILED — needs manual retry';
  if (booking?.paymentStatus === 'REFUNDED') return 'refunded';
  if (refundStatus === 'NOT_APPLICABLE') return 'nothing was charged';
  if (booking?.paymentStatus === 'PENDING' || booking?.paymentStatus === 'FAILED') {
    return 'nothing was charged';
  }
  return 'no refund applies';
}

function sentence(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Tell the supplier (and, by fan-out, their team) that a booking is gone.
 *
 * @param {object} booking  Booking row; `tour.supplierId` (or `ctx.supplierId`)
 *                          identifies the recipient.
 * @param {{origin?: string, code?: string, reason?: string,
 *          refundStatus?: string, refundAmount?: number,
 *          supplierId?: string}} ctx
 */
async function notifySupplierBookingCancelled(booking, ctx = {}) {
  const supplierId = supplierIdFor(booking, ctx.supplierId);
  if (!supplierId) {
    console.warn('[CancelNotice] no supplier on booking', booking?.id, '— supplier notice skipped');
    return { skipped: 'no-supplier' };
  }
  const origin = ctx.origin || 'SYSTEM';
  const { title, verb } = copyFor(origin);
  const money = moneyText(booking, ctx);

  return enqueueNotification({
    userId: supplierId,
    type: 'BOOKING_CANCELLED',
    title: `Booking Cancelled ${title}: ${tourTitle(booking)}`,
    message: `Booking ${booking.bookingNumber} for "${tourTitle(booking)}" was cancelled ${verb} — ${reasonText(ctx)}. ${sentence(money)}.`,
    data: {
      bookingId: booking.id,
      cancellationOrigin: origin,
      cancellationCode: ctx.code || null,
      paymentStatus: booking.paymentStatus || null,
    },
  }).catch((err) => console.error('[CancelNotice] supplier notification failed:', err.message));
}

/**
 * Record the cancellation in the platform's admin bell.
 *
 * @param {object} booking
 * @param {{origin?: string, code?: string, reason?: string,
 *          refundStatus?: string, refundAmount?: number,
 *          supplierId?: string}} ctx
 */
async function notifyAdminBookingCancelled(booking, ctx = {}) {
  const origin = ctx.origin || 'SYSTEM';
  const { title, verb } = copyFor(origin);
  const money = moneyText(booking, ctx);
  const refundAmount = Number(ctx.refundAmount);

  return notifyAdmin({
    type: 'BOOKING_CANCELLED',
    title: `Booking Cancelled ${title}`,
    message: `Booking #${booking.bookingNumber} for "${tourTitle(booking)}" was cancelled ${verb} — ${reasonText(ctx)}. ${sentence(money)}.`,
    data: {
      bookingId: booking.id,
      bookingNumber: booking.bookingNumber,
      tourTitle: tourTitle(booking),
      supplierId: supplierIdFor(booking, ctx.supplierId) || undefined,
      cancellationOrigin: origin,
      cancellationCode: ctx.code || null,
      paymentStatus: booking.paymentStatus || null,
      refundStatus: ctx.refundStatus || null,
      refundAmount: Number.isFinite(refundAmount) && refundAmount > 0 ? refundAmount : undefined,
      amount: booking.grossAmount != null ? Number(booking.grossAmount) : undefined,
    },
  });
}

/**
 * Both notices at once — for cancel paths that had no supplier copy of their
 * own. Call sites that already send a tailored supplier message (the customer
 * self-service cancels) use `notifyAdminBookingCancelled` alone, so a single
 * cancellation never produces two supplier bell items.
 */
async function notifyBookingCancelled(booking, ctx = {}) {
  await Promise.allSettled([
    notifyAdminBookingCancelled(booking, ctx),
    notifySupplierBookingCancelled(booking, ctx),
  ]);
}

module.exports = {
  notifyBookingCancelled,
  notifyAdminBookingCancelled,
  notifySupplierBookingCancelled,
};
