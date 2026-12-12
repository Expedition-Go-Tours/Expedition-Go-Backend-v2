/**
 * Release the card hold on a booking that is being cancelled before payment.
 *
 * A reserve-now-pay-later booking stores a card against an unconfirmed
 * PaymentIntent. Cancelling the booking flipped our status to CANCELLED and
 * stopped the sweep from charging it — but the intent itself was left open for
 * ever. It costs nothing and charges nobody, yet it is a dangling authorisation
 * on the customer's card, and a future code path that "resumes" a pending
 * intent would find one for a booking we already cancelled.
 *
 * Deliberately tolerant: the cancellation has already committed by the time
 * this runs, so a Stripe error must not surface as a failed cancellation. It is
 * logged and the caller carries on.
 */

const { getStripe } = require('./stripeHelpers');

/** Intent states where cancelling would be meaningless or wrong. */
const SETTLED_OR_IN_FLIGHT = ['succeeded', 'processing', 'requires_capture'];

/**
 * @param {object} booking row with stripePaymentIntentId / paymentProvider / paymentStatus
 * @returns {Promise<{released: boolean, reason?: string}>}
 */
async function releaseUnsettledPayment(booking) {
  if (!booking) return { released: false, reason: 'no_booking' };

  // Money actually moved — the refund path owns it, not this.
  if (booking.paymentStatus === 'SUCCEEDED') return { released: false, reason: 'already_paid' };

  if (String(booking.paymentProvider || 'STRIPE').toUpperCase() === 'PAYPAL') {
    // An uncaptured PayPal order holds no money and expires on its own; there
    // is no void call for it, so there is nothing to release.
    return { released: false, reason: 'paypal_order_expires' };
  }

  if (!booking.stripePaymentIntentId) return { released: false, reason: 'nothing_held' };

  try {
    const intent = await getStripe().paymentIntents.retrieve(booking.stripePaymentIntentId);
    const status = intent && intent.status;
    if (!status) return { released: false, reason: 'intent_unreadable' };
    if (status === 'canceled') return { released: false, reason: 'already_cancelled' };
    if (SETTLED_OR_IN_FLIGHT.includes(status)) return { released: false, reason: status };

    await getStripe().paymentIntents.cancel(booking.stripePaymentIntentId, {
      cancellation_reason: 'requested_by_customer',
    });
    return { released: true, reason: status };
  } catch (err) {
    console.error(
      `[Cancel] Could not release PaymentIntent ${booking.stripePaymentIntentId} for booking ${booking.id}:`,
      err.message
    );
    return { released: false, reason: 'stripe_error' };
  }
}

module.exports = { releaseUnsettledPayment };
