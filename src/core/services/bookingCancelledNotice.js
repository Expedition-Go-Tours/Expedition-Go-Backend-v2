/**
 * The platform's record that a reservation ended.
 *
 * Every cancel path — customer, supplier, support, or the platform itself —
 * notifies the customer. The supplier is told only about bookings they were
 * told existed, which in practice means bookings that reached payment: their
 * in-app copy is sent by the paths that own a confirmed reservation
 * (`BOOKING_CONFIRMED` / `BOOKING_AWAITING_CONFIRMATION` is what first tells
 * them a booking exists).
 *
 * That is deliberate, and it is how the market leader behaves. GetYourGuide
 * separates the temporary "reservation" (a hold, made before payment) from the
 * "booking", which only comes into existence once the customer pays; a hold
 * that expires is released silently. A declined card therefore produces no
 * supplier message, because from the supplier's point of view nothing was ever
 * booked. Pushing "your booking was cancelled" at somebody who was never told
 * it was booked reads as noise, and invites them to chase a customer who has
 * nothing.
 *
 * The admin bell is different: operations still needs to know. "My card was
 * declined — did my booking go through?" is a support question, and a
 * cancellation with no record anywhere is how an agent ends up rebuilding the
 * timeline from logs.
 *
 * This is best-effort and must run AFTER the cancel transaction commits. A
 * notification failure cannot un-cancel a booking, and holding an interactive
 * transaction open for a queue write is how the 5s budget gets blown.
 */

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
 * Record the cancellation in the platform's admin bell.
 *
 * Call sites: customer self-cancel (both storefronts and the legacy API),
 * supplier cancel, same-day customer-cancellation approval, unpaid expiry,
 * pay-later never collected, card decline, oversold revoke, expired session.
 *
 * @param {object} booking  Booking row; `tour.supplierId` is optional.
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
  }).catch((err) => console.error('[CancelNotice] admin notification failed:', err.message));
}

module.exports = { notifyAdminBookingCancelled };
