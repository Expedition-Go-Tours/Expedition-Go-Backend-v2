/**
 * Pay-Later Sweep — collects deferred payment for reserve-now-pay-later bookings.
 *
 * A reserve-now-pay-later booking is created PENDING with paymentStatus PENDING
 * and an unattached (unconfirmed) Stripe PaymentIntent: the card is validated at
 * checkout but never charged. This sweep runs on a schedule (every 30 min, see
 * server.js/queue.js) and, as the activity date approaches, confirms the
 * PaymentIntent to charge the card.
 *
 * Guarantees (edge-case hardening):
 *  - NEVER auto-charges after the activity date has begun — once `travelDate`
 *    (start of the activity day) has passed we stop attempting and the seat is
 *    released by the finalize pass instead of silently charging after the event.
 *  - 3DS (`requires_action`) and card problems (`requires_payment_method`,
 *    expired / declined cards) are escalated to the CUSTOMER as a manual
 *    "complete payment / update card" action (`requiresPaymentActionAt` is set
 *    and the booking leaves the auto-charge set). No silent auto-cancel while
 *    the activity is still ahead — the customer is emailed a deep link and the
 *    booking only finalizes if it is still unpaid after the activity day.
 *  - Transient declines are retried with exponential backoff (60/120/240 min),
 *    then escalated to manual payment rather than silently cancelled.
 *  - Settlement and cancellation are idempotent (guarded on paymentStatus/status),
 *    so re-runs and racing webhooks never double-settle or double-charge.
 *
 * Outcomes per booking:
 *  - charge succeeds      → settle the booking (idempotent handlePaymentSucceeded);
 *                           paymentStatus becomes SUCCEEDED, paidAt is set
 *  - already succeeded    → settle the booking (webhook was lost/raced)
 *  - requires_action (3DS) → flag for manual customer action (no auto-charge)
 *  - requires_payment_method / declined → retry w/ backoff, then flag for manual action
 *  - no PI on file        → flag for manual action (customer completes payment)
 *  - still unpaid after the activity day → cancel reservation, release capacity
 */

const { getStripe, handlePaymentSucceeded } = require('./stripeHelpers');
const { enqueueNotification, enqueueEvent, enqueueEmail } = require('./queue');
const { notifyAdmin } = require('./adminNotificationService');
const { notifyAdminBookingCancelled } = require('./bookingCancelledNotice');
const { notifyDiscord } = require('./discordNotifier');
const { logActivity } = require('./auditLogger');
const { chargeWindowEnd } = require('./payLaterCharge');

const SWEEP_LIMIT = 200;
const MAX_CHARGE_RETRIES = 3;
// After the activity day ends (travelDate + 24h) we allow a short grace for an
// in-flight webhook to settle before finalizing an unpaid reservation.
const FINALIZE_AFTER_GRACE_HOURS = 6;

// Discord caps embed field values at 1024 characters. Split a long provider
// message across fields instead of truncating it, so ops always sees the full
// Stripe error.
const DISCORD_FIELD_LIMIT = 1024;

function reasonFields(reason, name = 'Reason') {
  const text = String(reason || 'Unknown').trim() || 'Unknown';
  if (text.length <= DISCORD_FIELD_LIMIT) return [{ name, value: text, inline: false }];
  const chunks = [];
  for (let i = 0; i < text.length; i += DISCORD_FIELD_LIMIT) {
    chunks.push(text.slice(i, i + DISCORD_FIELD_LIMIT));
  }
  return chunks.map((value, index) => ({
    name: `${name} (${index + 1}/${chunks.length})`,
    value,
    inline: false,
  }));
}

/**
 * Human-readable Stripe failure detail for INTERNAL surfaces (admin bell,
 * Discord, logs). Never pass this straight into customer/supplier copy — use
 * the customer-safe `reason` for those.
 */
function stripeErrorDetail(err) {
  if (!err) return '';
  const source = err.raw && typeof err.raw === 'object' ? err.raw : err;
  const parts = [];
  const message = source.message || err.message;
  if (message) parts.push(message);
  const code = source.code || err.code;
  const declineCode = source.decline_code || err.decline_code;
  const type = source.type || err.type;
  const requestId = source.requestId || source.request_id || err.requestId || err.request_id;
  if (code) parts.push(`code: ${code}`);
  if (declineCode) parts.push(`decline_code: ${declineCode}`);
  if (type) parts.push(`type: ${type}`);
  if (requestId) parts.push(`request_id: ${requestId}`);
  return parts.join(' — ');
}

function intentErrorDetail(intent) {
  return stripeErrorDetail(intent?.last_payment_error);
}

/**
 * Customer-safe failure reason: the provider's human-readable message plus the
 * decline code when present. Excludes request ids / internal error types, and
 * is never truncated.
 */
function customerStripeReason(err) {
  if (!err) return '';
  const source = err.raw && typeof err.raw === 'object' ? err.raw : err;
  const message = String(source.message || err.message || '').trim();
  const declineCode = source.decline_code || err.decline_code;
  if (message && declineCode) return `${message} (decline code: ${declineCode})`;
  if (message) return message;
  if (declineCode) return `Card declined (decline code: ${declineCode})`;
  return '';
}

function intentCustomerReason(intent) {
  return customerStripeReason(intent?.last_payment_error);
}

function withStripeDetail(reason, detail) {
  return detail ? `${reason} (Stripe: ${detail})` : reason;
}

// Turn a provider sentence into a clean clause: drop a trailing period so it
// can sit inside our own sentence without producing "details.. We will...".
function customerReasonClause(customerDetail) {
  const text = String(customerDetail || '').trim().replace(/[.\s]+$/, '');
  return text ? ` Reason from your card provider: ${text}.` : '';
}

async function settleBooking(booking, intent) {
  let result;
  try {
    result = await handlePaymentSucceeded(intent);
  } catch (err) {
    console.error('[PayLater] Settlement failed for', booking.id, err.message);
    return false;
  }

  // A succeeded PaymentIntent is not enough: THIS booking must have been
  // claimable. If it was terminal/too-late/already paid, do not send a false
  // "payment collected" notification. Reconciliation handles the money.
  if (!result?.bookings?.some((b) => b.id === booking.id)) {
    console.warn(`[PayLater] Booking ${booking.id} was not settled by ${intent.id} (terminal or already claimed)`);
    return false;
  }

  // Reset retry counter + manual-action flag on successful charge
  const prisma = require('./prismaClient');
  await prisma.booking.update({
    where: { id: booking.id },
    data: {
      chargeRetries: 0,
      nextRetryAt: null,
      requiresPaymentActionAt: null,
      paymentLinkHoldAt: null,
      recoveryClosedAt: new Date(),
      recoveryClosedReason: 'PAYMENT_SETTLED',
    },
  }).catch(() => {});

  // handlePaymentSucceeded runs the pay-later-charged emails (customer +
  // supplier) and the #sales booking embed itself when it is the call that
  // claims the booking (standalone settle, no tx), so no separate
  // payment-successful email here. The webhook path runs them too — but only
  // from whichever side wins the claim, so nothing double-sends.

  enqueueNotification({
    userId: booking.customerId,
    type: 'PAYMENT_COMPLETED',
    title: 'Payment Completed',
    message: `Your card was charged for "${booking.tour?.title || 'your tour'}". Payment received — see you there!`,
    data: { bookingId: booking.id },
  }).catch(() => {});

  const amount = parseFloat(booking.grossAmount).toFixed(2);
  notifyAdmin({
    type: 'PAYMENT_COLLECTED',
    title: 'Pay-later payment collected',
    message: `Booking #${booking.bookingNumber} — $${amount} for "${booking.tour?.title || 'a tour'}" charged successfully`,
    data: { bookingId: booking.id, source: 'pay-later-sweep' },
  }).catch(() => {});

  enqueueEvent({
    name: 'booking.payment_collected',
    userId: booking.customerId,
    resource: 'Booking',
    resourceId: booking.id,
    properties: { tourId: booking.tourId, paymentTiming: 'later', source: 'system' },
  }).catch(() => {});

  return true;
}

/**
 * Escalate a pay-later booking to manual customer payment (3DS required, card
 * invalid/expired, or retries exhausted). Marks the row and emails the customer
 * once so the sweep never loops auto-confirm attempts on an un-actionable card.
 */
async function escalateToManual(
  booking,
  reason,
  failureCode = 'PAYMENT_ACTION_REQUIRED',
  stripeDetail = '',
  customerDetail = '',
) {
  const prisma = require('./prismaClient');
  // Provider detail: full version for ops, customer-safe version for the
  // customer email + in-app notification.
  const opsReason = withStripeDetail(reason, stripeDetail);
  const customerReasonText = customerDetail
    ? customerReasonClause(customerDetail)
    : ` ${String(reason || '').trim().replace(/[.\s]+$/, '')}.`;
  // updateMany guards: only escalates when still unpaid + not already flagged,
  // so re-runs never double-email.
  const updated = await prisma.booking.updateMany({
    where: {
      id: booking.id,
      status: { in: ['PENDING', 'CONFIRMED'] },
      paymentTiming: 'later',
      paymentStatus: 'PENDING',
      paidAt: null,
      requiresPaymentActionAt: null,
      paymentLinkHoldAt: null,
    },
    data: {
      requiresPaymentActionAt: new Date(),
      paymentFailureCode: failureCode,
      paymentFailureAt: new Date(),
      // A future retry must not survive the escalation that replaced it.
      // Recovery candidates require a clear retry slot; leaving a past value
      // here would still satisfy a "not future" check but misleadingly suggests
      // the sweep is still working the card.
      nextRetryAt: null,
    },
  });
  if (updated.count === 0) return false;

  console.log(`[PayLater] Booking ${booking.bookingNumber} needs manual payment action: ${opsReason}`);

  // Deep link points at the booking management page, which surfaces the
  // "Complete payment / update card" action on the storefront.
  enqueueEmail({
    type: 'payment-unsuccessful',
    bookingId: booking.id,
    data: {
      amount: booking.grossAmount,
      deadline: booking.travelDate,
      failureReason: customerDetail || reason,
    },
  }).catch((err) => console.error('[PayLater] Payment action email failed:', err.message));

  enqueueNotification({
    userId: booking.customerId,
    type: 'PAYMENT_ACTION_REQUIRED',
    title: 'Complete your payment',
    message: `We could not automatically charge your card for "${booking.tour?.title || 'your tour'}".${customerReasonText} Complete your payment to keep your spot.`,
    data: { bookingId: booking.id },
    dedupeKey: `booking:${booking.id}:payment-action-required`,
  }).catch(() => {});

  // The supplier needs a persistent, actionable signal. It is independent of
  // the customer recovery email: a failed email must not hide the booking, and
  // a notification retry must not resend the customer email.
  enqueueNotification({
    userId: booking.tour?.supplierId,
    type: 'PAYMENT_ACTION_REQUIRED',
    title: 'Payment not confirmed',
    message: `Payment is still unconfirmed for a booking for "${booking.tour?.title || 'your tour'}". A secure payment link can be sent to the customer.`,
    data: {
      bookingId: booking.id,
      reasonCode: failureCode,
    },
    dedupeKey: `booking:${booking.id}:supplier-payment-action:${failureCode}`,
  }).catch(() => {});

  // The supplier also gets a real email — the in-app bell is easy to miss and
  // the supplier is the one holding a seat they may not get paid for. Sent
  // from the same once-per-booking guard as the notification above.
  enqueueEmail({
    type: 'supplier-payment-action-required',
    bookingId: booking.id,
    data: { failureCode, failureReason: reason },
  }).catch((err) => console.error('[PayLater] Supplier payment-action email failed:', err.message));

  notifyAdmin({
    type: 'PAYMENT_COLLECTION_FAILED',
    title: 'Pay-later needs manual payment',
    message: `Booking #${booking.bookingNumber} — $${parseFloat(booking.grossAmount).toFixed(2)} for "${booking.tour?.title || 'a tour'}". Auto-charge not possible: ${opsReason}.`,
    data: { bookingId: booking.id, source: 'pay-later-sweep', stripeError: stripeDetail || undefined },
    // The rich embed below is the single #incidents signal; skip the generic
    // mirror so this event posts exactly once.
    mirrorDiscord: false,
  }).catch(() => {});

  notifyDiscord(
    'incidents',
    `Pay-later booking ${booking.bookingNumber} needs manual payment`,
    {
      title: 'Manual Payment Required',
      color: 0xffaa00,
      fields: [
        { name: 'Booking #', value: booking.bookingNumber, inline: true },
        { name: 'Amount', value: `$${parseFloat(booking.grossAmount).toFixed(2)}`, inline: true },
        { name: 'Tour', value: booking.tour?.title || '—', inline: true },
        ...reasonFields(opsReason),
      ],
      cooldownKey: `pay-later-manual:${booking.id}`,
    }
  ).catch(() => {});

  return true;
}

async function recordPaymentFailure(booking, failureCode) {
  const prisma = require('./prismaClient');
  await prisma.booking.updateMany({
    where: {
      id: booking.id,
      paymentTiming: 'later',
      paymentStatus: 'PENDING',
      paidAt: null,
    },
    data: { paymentFailureCode: failureCode, paymentFailureAt: new Date() },
  }).catch(() => {});
}

async function notifyPaymentFailed(
  booking,
  reason,
  failureCode = 'PAYMENT_DECLINED',
  _stripeDetail = '',
  customerDetail = '',
) {
  await recordPaymentFailure(booking, failureCode);
  // Customer-safe version only. The provider detail (stripeDetail) is carried
  // by scheduleRetry/escalateToManual's own ops alerts; this function is the
  // customer/supplier "we will retry" signal and must not double-post admin
  // alerts for the same decline.
  const customerReasonText = customerReasonClause(customerDetail);
  enqueueEmail({
    type: 'payment-unsuccessful',
    bookingId: booking.id,
    data: {
      amount: booking.grossAmount,
      deadline: booking.travelDate,
      failureReason: customerDetail || reason,
    },
  }).catch((err) => console.error('[PayLater] Payment failed email failed:', err.message));

  enqueueNotification({
    userId: booking.customerId,
    type: 'PAYMENT_FAILED',
    title: 'Payment Declined',
    message: `We could not charge your card for "${booking.tour?.title || 'your tour'}".${customerReasonText} We will retry automatically.`,
    data: { bookingId: booking.id },
    dedupeKey: `booking:${booking.id}:payment-declined:${failureCode}`,
  }).catch(() => {});

  enqueueNotification({
    userId: booking.tour?.supplierId,
    type: 'BOOKING_PAYMENT_FAILED',
    title: 'Payment failed, retrying',
    message: `The saved card for a booking for "${booking.tour?.title || 'the tour'}" was declined. The system will retry automatically.`,
    data: { bookingId: booking.id, reasonCode: failureCode },
    dedupeKey: `booking:${booking.id}:supplier-payment-failed:${failureCode}`,
  }).catch(() => {});
}

/**
 * Schedule an automatic retry with exponential backoff. Returns true when a
 * retry was scheduled, false when retries are exhausted (caller escalates).
 */
async function scheduleRetry(booking, reason, stripeDetail = '') {
  const prisma = require('./prismaClient');
  if ((booking.chargeRetries || 0) >= MAX_CHARGE_RETRIES) return false;
  const opsReason = withStripeDetail(reason, stripeDetail);

  const retryCount = (booking.chargeRetries || 0) + 1;
  const backoffMinutes = Math.pow(2, retryCount) * 30; // 60min, 120min, 240min
  const nextRetry = new Date(Date.now() + backoffMinutes * 60 * 1000);

  await prisma.booking.update({
    where: { id: booking.id },
    data: { chargeRetries: retryCount, nextRetryAt: nextRetry },
  });

  console.log(`[PayLater] Booking ${booking.bookingNumber} charge failed — retry ${retryCount}/${MAX_CHARGE_RETRIES} scheduled at ${nextRetry.toISOString()}`);

  notifyAdmin({
    type: 'PAYMENT_COLLECTION_FAILED',
    title: `Pay-later charge failed (retry ${retryCount}/${MAX_CHARGE_RETRIES})`,
    message: `Booking #${booking.bookingNumber} — $${parseFloat(booking.grossAmount).toFixed(2)} charge failed: ${opsReason}. Next retry at ${nextRetry.toLocaleString()}.`,
    data: {
      bookingId: booking.id,
      retryCount,
      nextRetry: nextRetry.toISOString(),
      stripeError: stripeDetail || undefined,
    },
    // The rich embed below is the single #incidents signal; skip the generic
    // mirror so a decline posts exactly once.
    mirrorDiscord: false,
  }).catch(() => {});

  notifyDiscord(
    'incidents',
    `Pay-later charge failed — retry ${retryCount}/${MAX_CHARGE_RETRIES}`,
    {
      title: 'Payment Retry Scheduled',
      color: 0xffaa00,
      fields: [
        { name: 'Booking #', value: booking.bookingNumber, inline: true },
        { name: 'Amount', value: `$${parseFloat(booking.grossAmount).toFixed(2)}`, inline: true },
        { name: 'Tour', value: booking.tour?.title || '—', inline: true },
        { name: 'Next Retry', value: nextRetry.toLocaleString(), inline: true },
        ...reasonFields(opsReason),
      ],
      cooldownKey: `pay-later-retry:${booking.id}:${retryCount}`,
    }
  ).catch(() => {});

  return true;
}

/**
 * Finalize an unpaid pay-later booking whose activity day has fully passed
 * (travelDate + grace). The reservation is cancelled and capacity released —
 * this is the ONLY path that auto-cancels a pay-later booking, and it never
 * runs before the activity day is over.
 */
async function finalizeBooking(booking, reason) {
  const prisma = require('./prismaClient');
  const updated = await prisma.booking.updateMany({
    where: { id: booking.id, paymentTiming: 'later', paymentStatus: 'PENDING', paidAt: null },
    data: {
      status: 'CANCELLED',
      paymentStatus: 'FAILED',
      cancellationReason: reason,
      cancelledAt: new Date(),
      // Platform auto-cancel: never counted against the supplier's rate.
      cancellationOrigin: 'SYSTEM',
      cancellationCode: 'PAYMENT_NOT_COLLECTED',
      countsTowardRate: false,
      refundStatus: 'NOT_APPLICABLE',
      recoveryClosedAt: new Date(),
      recoveryClosedReason: 'BOOKING_TERMINAL',
    },
  });
  if (updated.count === 0) return;

  // The automatic sweep is a platform cancellation, not a late customer
  // cancellation: the card simply was never charged. Pass the explicit
  // context so both emails say "no payment was taken" instead of "late".
  const cancellationContext = {
    cancelledBy: 'SYSTEM',
    cancelledAt: new Date(),
    refundAmount: 0,
    refundStatus: 'NOT_APPLICABLE',
  };

  enqueueEmail({
    type: 'booking-cancellation',
    bookingId: booking.id,
    data: cancellationContext,
  }).catch((err) => console.error('[PayLater] Cancellation email failed:', err.message));

  enqueueEmail({
    type: 'supplier-cancellation',
    bookingId: booking.id,
    data: cancellationContext,
  }).catch((err) => console.error('[PayLater] Supplier cancellation email failed:', err.message));

  enqueueNotification({
    userId: booking.customerId,
    type: 'BOOKING_CANCELLED',
    title: 'Booking Cancelled',
    message: `Your booking for "${booking.tour?.title || 'the tour'}" was cancelled because payment could not be collected. You can rebook anytime.`,
    data: { bookingId: booking.id },
  }).catch(() => {});

  enqueueNotification({
    userId: booking.tour?.supplierId,
    type: 'BOOKING_CANCELLED',
    title: 'Booking Cancelled',
    message: `A reserve-now-pay-later booking for "${booking.tour?.title || 'the tour'}" was cancelled (payment not collected).`,
    data: { bookingId: booking.id },
  }).catch(() => {});

  // Ops bell. The Discord post above is a fire-hose; the bell is the durable
  // record that survives the channel's message window.
  notifyAdminBookingCancelled(booking, {
    origin: 'SYSTEM',
    code: 'PAYMENT_NOT_COLLECTED',
    reason: reason || null,
    refundStatus: 'NOT_APPLICABLE',
    refundAmount: 0,
  }).catch(() => {});

  enqueueEvent({
    name: 'booking.expired',
    userId: booking.customerId,
    resource: 'Booking',
    resourceId: booking.id,
    properties: { tourId: booking.tourId, reason, source: 'system' },
  }).catch(() => {});

  notifyDiscord(
    'incidents',
    `Pay-later booking ${booking.bookingNumber} cancelled — payment not collected`,
    {
      title: 'Pay-Later Booking Cancelled',
      color: 0xff4444,
      fields: [
        { name: 'Booking #', value: booking.bookingNumber, inline: true },
        { name: 'Amount', value: `$${parseFloat(booking.grossAmount).toFixed(2)}`, inline: true },
        { name: 'Tour', value: booking.tour?.title || '—', inline: true },
        ...reasonFields(reason || 'Payment not collected'),
      ],
      cooldownKey: `pay-later-cancel:${booking.id}`,
    }
  ).catch(() => {});

  logActivity({
    userId: booking.customerId,
    action: 'booking.pay_later_cancelled',
    resource: 'Booking',
    resourceId: booking.id,
    metadata: { reason, source: 'system' },
  }).catch(() => {});
}

/**
 * Charge a single due booking. Assumes it has a stripePaymentIntentId.
 * Returns a bucket label for the sweep summary.
 */
async function chargeBooking(booking) {
  const now = new Date();

  // Charge-after-event guard (defense-in-depth; the sweep query already only
  // selects travelDate > now). If we somehow end up here past the activity day
  // end, never confirm — finalize instead.
  const activityDayEnd = new Date(
    new Date(booking.travelDate).getTime() + 24 * 60 * 60 * 1000
  );
  if (now >= activityDayEnd) {
    await finalizeBooking(booking, 'Payment not collected before the activity date');
    return 'cancelled';
  }

  // Never auto-charge a booking we have already asked the customer to settle.
  if (booking.requiresPaymentActionAt) return 'waiting';
  // A live hosted Checkout Session owns collection. Never confirm the original
  // reserved PaymentIntent while the customer may be paying the hosted link.
  if (booking.paymentLinkHoldAt) return 'waiting';

  let intent;
  try {
    intent = await getStripe().paymentIntents.retrieve(booking.stripePaymentIntentId);
  } catch (err) {
    console.error(
      '[PayLater] Could not retrieve PI',
      booking.stripePaymentIntentId,
      stripeErrorDetail(err) || err.message,
    );
    return 'failed';
  }

  switch (intent.status) {
    case 'succeeded':
      if (await settleBooking(booking, intent)) return 'settled';
      return 'failed';

    case 'requires_action':
      // 3DS — cannot complete server-side. Escalate to the customer once.
      await escalateToManual(
        booking,
        'Your bank requires extra verification (3D Secure) to complete the charge',
        'AUTHENTICATION_REQUIRED',
        intentErrorDetail(intent),
        intentCustomerReason(intent),
      );
      return 'manual';

    case 'requires_payment_method': {
      // Card invalid / expired / declined. Retry transient declines with
      // backoff; after MAX retries escalate to manual payment.
      const stripeDetail = intentErrorDetail(intent);
      const customerDetail = intentCustomerReason(intent);
      const retried = await scheduleRetry(
        booking,
        'Card could not be charged (invalid, expired or declined)',
        stripeDetail,
      );
      if (retried) {
        await notifyPaymentFailed(
          booking,
          'We could not charge your saved card. We will retry automatically.',
          'CARD_DECLINED_RETRYING',
          stripeDetail,
          customerDetail,
        );
        return 'retried';
      }
      await escalateToManual(
        booking,
        'We could not charge your saved card after several attempts',
        'CARD_DECLINED',
        stripeDetail,
        customerDetail,
      );
      return 'manual';
    }

    case 'processing':
      // In flight — the webhook will settle it; retry next sweep if it never lands.
      return 'processing';

    case 'canceled': {
      const stripeDetail = intentErrorDetail(intent);
      const customerDetail = intentCustomerReason(intent);
      const retried = await scheduleRetry(
        booking,
        'Payment could not be collected (intent canceled)',
        stripeDetail,
      );
      if (retried) return 'retried';
      await escalateToManual(
        booking,
        'Payment could not be collected',
        'PAYMENT_INTENT_CANCELLED',
        stripeDetail,
        customerDetail,
      );
      return 'manual';
    }

    case 'requires_confirmation':
    default: {
      let confirmed;
      try {
        // Accounts with dashboard-enabled payment methods require a
        // return_url on confirm. The captured card never redirects, so this
        // URL is only consumed by Stripe's validation.
        confirmed = await getStripe().paymentIntents.confirm(booking.stripePaymentIntentId, {
          return_url: `${process.env.CLIENT_URL}/booking/complete`,
        });
      } catch (err) {
        // Keep the provider detail on internal surfaces; customer/supplier
        // copy stays generic.
        const stripeDetail = stripeErrorDetail(err);
        const customerDetail = customerStripeReason(err);
        console.error('[PayLater] Confirm failed', booking.stripePaymentIntentId, stripeDetail || err.message);
        // Schedule first, so the customer is only told "we will retry" when a
        // retry actually exists. On the final attempt the booking escalates to
        // manual payment instead, and the customer gets "complete your payment".
        const retried = await scheduleRetry(booking, 'Automatic charge failed', stripeDetail);
        if (retried) {
          await notifyPaymentFailed(
            booking,
            'We could not charge your saved card. We will retry automatically.',
            'AUTO_CHARGE_FAILED',
            stripeDetail,
            customerDetail,
          );
          return 'retried';
        }
        await escalateToManual(
          booking,
          'We could not charge your saved card',
          'AUTO_CHARGE_FAILED',
          stripeDetail,
          customerDetail,
        );
        return 'manual';
      }

      if (confirmed.status === 'succeeded') {
        if (await settleBooking(booking, confirmed)) return 'charged';
        return 'failed';
      }
      if (confirmed.status === 'requires_action') {
        await escalateToManual(
          booking,
          'Your bank requires extra verification (3D Secure) to complete the charge',
          'AUTHENTICATION_REQUIRED',
          intentErrorDetail(confirmed),
          intentCustomerReason(confirmed),
        );
        return 'manual';
      }
      if (confirmed.status === 'requires_payment_method') {
        // Confirm returned control to the payment method (declined). Only tell
        // the customer "we will retry" once the retry is actually scheduled.
        const stripeDetail = intentErrorDetail(confirmed);
        const customerDetail = intentCustomerReason(confirmed);
        const retried = await scheduleRetry(booking, 'Card declined', stripeDetail);
        if (retried) {
          await notifyPaymentFailed(
            booking,
            'Your card was declined',
            'CARD_DECLINED_RETRYING',
            stripeDetail,
            customerDetail,
          );
          return 'retried';
        }
        await escalateToManual(
          booking,
          'Your card was declined after several attempts',
          'CARD_DECLINED',
          stripeDetail,
          customerDetail,
        );
        return 'manual';
      }
      if (confirmed.status === 'canceled') {
        const stripeDetail = intentErrorDetail(confirmed);
        const customerDetail = intentCustomerReason(confirmed);
        const retried = await scheduleRetry(booking, 'Payment could not be collected', stripeDetail);
        if (retried) return 'retried';
        await escalateToManual(
          booking,
          'Payment could not be collected',
          'PAYMENT_INTENT_CANCELLED',
          stripeDetail,
          customerDetail,
        );
        return 'manual';
      }
      // processing / requires_payment_method — retry on the next sweep.
      return 'processing';
    }
  }
}

async function chargePayLaterBookings() {
  const prisma = require('./prismaClient');

  // Release stale CREATING rows and expired hosted sessions before deciding
  // which bookings are due. A dead hold must never block collection forever.
  try {
    const { reapStalePaymentAttempts } = require('./paymentLinkService');
    await reapStalePaymentAttempts();
  } catch (err) {
    console.warn('[PayLater] Hosted-attempt reaper failed:', err.message);
  }
  // Email jobs that exhausted their retries leave a QUEUED send row. Reap it
  // here, independent of the recovery feature flag, so the supplier never sees
  // "Queued" for a message that will never be delivered.
  try {
    const { reapStalePaymentLinkSends } = require('./paymentLinkService');
    await reapStalePaymentLinkSends();
  } catch (err) {
    console.warn('[PayLater] Payment-link send reaper failed:', err.message);
  }

  // Confirm/retry refunds for late or duplicate charges. This is independent
  // of the recovery feature flag: money must be returned even when recovery is
  // disabled.
  try {
    const { reconcilePendingRefunds } = require('./paymentReconciliationService');
    await reconcilePendingRefunds();
  } catch (err) {
    console.warn('[PayLater] Refund reconciliation failed:', err.message);
  }

  // Same duty for PayPal, which settles some refunds asynchronously (PENDING).
  // A failure here must not stop the Stripe pass above or the sweep below.
  try {
    const { reconcilePendingPaypalRefunds } = require('./payments/paypalReconciliation');
    await reconcilePendingPaypalRefunds();
  } catch (err) {
    console.warn('[PayLater] PayPal refund reconciliation failed:', err.message);
  }

  const now = new Date();
  // Charge window: bookings whose charge moment (travelDate − before-hours) has
  // arrived. chargeWindowEnd() is the query form of payLaterChargeAt() <= now,
  // and it is the same "T − 24h" the customer is told about in the emails.
  const windowEnd = chargeWindowEnd(now);

  // Due: pay-later, unpaid, still reserved (PENDING or CONFIRMED), activity
  // date ahead and within the charge window. CONFIRMED is kept for legacy rows
  // created before pay-later bookings became PENDING. Skip bookings waiting for
  // retry and bookings already escalated to manual customer payment.
  const due = await prisma.booking.findMany({
    where: {
      paymentTiming: 'later',
      paymentStatus: 'PENDING',
      status: { in: ['CONFIRMED', 'PENDING'] },
      paidAt: null,
      travelDate: { lte: windowEnd, gt: now },
      requiresPaymentActionAt: null,
      paymentLinkHoldAt: null,
      OR: [
        { nextRetryAt: null },
        { nextRetryAt: { lte: now } },
      ],
    },
    include: {
      tour: { select: { id: true, title: true, supplierId: true } },
      customer: { select: { id: true, email: true } },
    },
    orderBy: { travelDate: 'asc' },
    take: SWEEP_LIMIT,
  });

  // Finalize: unpaid pay-later reservations whose activity day has fully ended
  // (plus a grace for a settling webhook). This releases held capacity and is
  // the ONLY auto-cancel path for pay-later bookings.
  const finalizeCutoff = new Date(now.getTime() - (24 + FINALIZE_AFTER_GRACE_HOURS) * 60 * 60 * 1000);
  const finalize = await prisma.booking.findMany({
    where: {
      paymentTiming: 'later',
      paymentStatus: 'PENDING',
      status: { in: ['CONFIRMED', 'PENDING'] },
      paidAt: null,
      travelDate: { lt: finalizeCutoff },
      paymentLinkHoldAt: null,
    },
    include: {
      tour: { select: { id: true, title: true, supplierId: true } },
      customer: { select: { id: true, email: true } },
    },
    orderBy: { travelDate: 'asc' },
    take: SWEEP_LIMIT,
  });

  let charged = 0;
  let settled = 0;
  let manual = 0;
  let processing = 0;
  let failed = 0;
  let cancelled = 0;
  let retried = 0;
  let waiting = 0;

  for (const booking of finalize) {
    await finalizeBooking(booking, 'Payment not collected before the activity date');
    cancelled += 1;
  }

  for (const booking of due) {
    if (!booking.stripePaymentIntentId) {
      await escalateToManual(booking, 'No payment method available to charge — please complete payment');
      manual += 1;
      continue;
    }

    const bucket = await chargeBooking(booking);
    if (bucket === 'charged') charged += 1;
    else if (bucket === 'settled') settled += 1;
    else if (bucket === 'manual') manual += 1;
    else if (bucket === 'processing') processing += 1;
    else if (bucket === 'failed') failed += 1;
    else if (bucket === 'cancelled') cancelled += 1;
    else if (bucket === 'retried') retried += 1;
    else waiting += 1; // 'waiting'
  }

  const summary = { checked: due.length, charged, settled, manual, processing, failed, cancelled, retried, waiting };
  console.log(
    `[PayLater] Sweep: ${due.length} due (${finalize.length} to finalize) → ${charged} charged, ${settled} settled, ${manual} manual action, ${processing} processing, ${failed} failed, ${cancelled} cancelled, ${retried} retried, ${waiting} waiting`
  );
  return summary;
}

module.exports = { chargePayLaterBookings };
