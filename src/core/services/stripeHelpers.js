/**
 * Stripe Integration Helpers - Production Ready
 * Handles Stripe payments, Connect accounts, and webhooks
 * 
 * Features:
 * - Payment Intent creation with commission splits
 * - Stripe Connect account management
 * - Webhook signature verification
 * - Commission calculations
 * 
 * @author Tour Platform Team
 * @version 1.0.0
 */

const crypto = require('crypto');
const Stripe = require('stripe');
const { notifyDiscord } = require('./discordNotifier');

let _stripe = null;
function getStripe() {
  if (!_stripe) {
    if (!process.env.STRIPE_SECRET_KEY) {
      throw new Error('STRIPE_SECRET_KEY is required to use Stripe.');
    }
    _stripe = new Stripe(process.env.STRIPE_SECRET_KEY, {
      apiVersion: '2025-02-24.acacia',
      maxNetworkRetries: 2,
      timeout: 15000,
    });
  }
  return _stripe;
}
const prisma = require('./prismaClient');
const { enqueueEmail, enqueueEvent, enqueueNotification } = require('./queue');
const { notifyAdmin } = require('./adminNotificationService');
const { notifyAdminBookingCancelled } = require('./bookingCancelledNotice');
const { sendWebSocketNotification } = require('./notificationService');
const getConfig = require('./getConfig');
const { normalizeCommissionRate, DEFAULT_SURCHARGE_RATE } = require('./commission');
const redis = require('./redisClient');
const { invalidateUserCache } = require('../../../middleware/authMiddleware');
const { parseBlob, activityStartExactUtc } = require('./availabilityCore');
const { syncOfferSeats, lockOffer } = require('./offerSeats');

/**
 * A valid Stripe Customer ID is a non-empty `cus_...` string.
 */
function isValidStripeCustomerId(id) {
  return typeof id === 'string' && /^cus_[A-Za-z0-9]{3,}$/.test(id);
}

/**
 * Deterministic string form of a JSON value (recursive key sort) so identical
 * logical objects always serialize identically regardless of key insertion
 * order.
 */
function canonicalStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalStringify).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Create a Payment Intent with commission split.
 *
 * If a stored Stripe Customer id no longer exists on the current account (a
 * test↔live key switch, an account migration, or a customer deleted from the
 * dashboard), Stripe rejects the create with "No such customer". A
 * PaymentIntent does NOT require a customer, so on that specific error we
 * retry without one and then repair the user's mapping by attaching a freshly
 * created customer to the intent — exactly what the custom Payment Element
 * checkout path already does, so reserve-now/pay-later no longer 400s for
 * users whose customer predates the key switch.
 */
async function createPaymentIntent({
  amount,
  currency = 'USD',
  customerId,
  paymentMethodId,
  metadata = {},
  idempotencyKey,
  confirm = true,
  clientUrl,
  user = null
}) {
  const customerMissing = (err) =>
    err && (err.raw?.code === 'resource_missing' || /No such customer/i.test(String(err.message || '')));

  // Build the create call so both the original attempt and the no-customer
  // repair retry share one code path. A forced unique idempotency key keeps the
  // repair retry from colliding with the failed original (Stripe rejects a
  // reused key with different parameters).
  const create = async (cust, retry = false) => {
    // Only attach a customer when we have a real Stripe Customer ID. Stripe
    // rejects an empty string for 'customer' and a PaymentIntent is valid
    // without one, so a user whose async customer creation never completed
    // can still check out.
    const baseUrl = String(clientUrl || process.env.CLIENT_URL || '').replace(/\/$/, '');
    const paymentIntentData = {
      amount,
      currency: currency.toLowerCase(),
      payment_method: paymentMethodId,
      confirmation_method: 'manual',
      confirm,
      // Stripe only allows return_url when confirm=true — omit it otherwise
      // (expedition creates with confirm:false and charges via a later
      // confirm() call, where redirects are handled through client_secret).
      ...(confirm && baseUrl ? { return_url: `${baseUrl}/booking/complete` } : {}),
      metadata
    };
    if (isValidStripeCustomerId(cust)) {
      paymentIntentData.customer = cust;
      // Save the card to the customer so it appears in the Payment Element on
      // the next checkout. Requires a customer — Stripe rejects
      // setup_future_usage on an intent with no customer attached.
      paymentIntentData.setup_future_usage = 'off_session';
    }

    // Idempotency: an explicit key wins, otherwise derive one from the FINAL
    // request body so the key changes iff the request changes. A hand-picked
    // field list would silently break whenever a body field is added or
    // removed between retries (e.g. a customer attached once async creation
    // completes) — Stripe rejects a reused key with different parameters.
    const key = retry && idempotencyKey
      ? `${idempotencyKey}:no-customer`
      : idempotencyKey;
    const options = key
      ? { idempotencyKey: key }
      : { idempotencyKey: `pi-create:${crypto.createHash('sha256').update(canonicalStringify(paymentIntentData)).digest('hex')}` };

    const paymentIntent = await getStripe().paymentIntents.create(paymentIntentData, options);
    console.log(` Payment Intent created: ${paymentIntent.id} for amount: ${amount}`);
    return paymentIntent;
  };

  try {
    return await create(customerId);
  } catch (error) {
    // A stored customer id can outlive its Stripe account (test ↔ live keys or
    // a deleted customer). Retry without a customer, then repair the mapping by
    // attaching a freshly created customer so the next checkout works first try.
    if (customerId && customerMissing(error)) {
      console.warn(`[Stripe] Stored customer ${customerId} not found on this account; repairing for user ${user?.id || 'unknown'}.`);
      const paymentIntent = await create(null, true);

      if (user && user.id) {
        try {
          const fresh = await createStripeCustomer({ userId: user.id, email: user.email, name: user.name });
          await getStripe().paymentIntents.update(paymentIntent.id, { customer: fresh });
          console.log(`[Stripe] Re-linked PaymentIntent ${paymentIntent.id} to fresh customer ${fresh}`);
        } catch (linkErr) {
          console.warn('[Stripe] Could not attach fresh customer to repaired PaymentIntent:', linkErr.message);
        }
      }
      return paymentIntent;
    }
    console.error(' Payment Intent creation failed:', error);
    throw new Error(`Failed to create payment: ${error.message}`);
  }
}

/**
 * Create an unconfirmed PaymentIntent for the custom Payment Element checkout
 * (branded page with our own Pay button). The amount is ALWAYS computed
 * server-side from the frozen CheckoutDraft pricing — never from the browser.
 *
 * The customer confirms it client-side via stripe.confirmPayment(); success is
 * still reconciled exclusively by the payment_intent.succeeded webhook, which
 * materializes the HOLDING CheckoutDraft into a Booking (same idempotent path
 * as checkout.session.completed).
 *
 * @param {object} opts
 * @param {number} opts.amount - total in minor units
 * @param {string} [opts.currency] - ISO code (default USD)
 * @param {string} [opts.customerId] - Stripe Customer id (optional)
 * @param {string} [opts.draftId] - CheckoutDraft id → metadata.bookingIds
 * @param {string} [opts.source] - 'expedition' | 'ghana' (metadata)
 * @param {string} [opts.idempotencyKey] - Optional Stripe idempotency key
 * @returns {Promise<object>} the unconfirmed PaymentIntent
 */
async function createCustomCheckoutPaymentIntent({
  amount,
  currency = 'USD',
  customerId = null,
  draftId,
  source = 'expedition',
  user = null,
  comboGroupId = null,
  idempotencyKey = null,
}) {
  if (!draftId) throw new Error('draftId is required to create the checkout PaymentIntent');
  if (!amount || amount <= 0) throw new Error('amount must be a positive value in minor units');

  const create = (cust, retry = false) => {
    const options = idempotencyKey
      ? { idempotencyKey: retry ? `${idempotencyKey}:no-customer` : idempotencyKey }
      : undefined;
    const payload = {
      amount: Math.round(amount),
      currency: currency.toLowerCase(),
      // Payment Element + confirmPayment requires automatic payment methods
      // enabled; Stripe keeps card data inside its iframe — never our server.
      automatic_payment_methods: { enabled: true },
      // Save the card to the customer on success so it shows as a saved card on
      // the next checkout. Only valid alongside a customer.
      ...(isValidStripeCustomerId(cust) ? { customer: cust, setup_future_usage: 'off_session' } : {}),
      metadata: {
        bookingIds: draftId,
        source,
        paymentTiming: 'now',
        ...(comboGroupId ? { comboGroupId } : {}),
      },
    };
    return options
      ? getStripe().paymentIntents.create(payload, options)
      : getStripe().paymentIntents.create(payload);
  };

  const customerMissing = (err) =>
    err && (err.raw?.code === 'resource_missing' || /No such customer/i.test(String(err.message || '')));

  try {
    return await create(customerId);
  } catch (err) {
    // A stored customer id can outlive its Stripe account (test ↔ live keys or
    // a deleted customer). A PaymentIntent doesn't strictly require a customer —
    // retry without it, then repair the mapping by attaching a freshly created
    // customer so the next checkout works first try.
    if (customerId && customerMissing(err)) {
      console.warn(`[Stripe] Stored customer ${customerId} not found on this account; repairing for user ${user?.id || 'unknown'}.`);
      const intent = await create(null, true);

      if (user && user.id) {
        try {
          const fresh = await createStripeCustomer({ userId: user.id, email: user.email, name: user.name });
          await getStripe().paymentIntents.update(intent.id, { customer: fresh });
          console.log(`[Stripe] Re-linked PaymentIntent ${intent.id} to fresh customer ${fresh}`);
        } catch (linkErr) {
          console.warn('[Stripe] Could not attach fresh customer to repaired PaymentIntent:', linkErr.message);
        }
      }
      return intent;
    }
    throw err;
  }
}

/**
 * Create a hosted Stripe Checkout Session for an expedition booking.
 *
 * Pay-now bookings redirect the customer to Stripe's hosted payment page; the
 * `checkout.session.completed` webhook reconciles the booking (attaches the
 * session's PaymentIntent and settles it through the same idempotent path as
 * PaymentIntents). Pay-later payment links reuse this with an `expiresAt`.
 *
 * @param {object} opts
 * @param {number} opts.amount - total in minor units (e.g. cents)
 * @param {string} [opts.currency] - ISO currency code (default 'USD')
 * @param {string} opts.bookingId - Booking id (client_reference_id + metadata)
 * @param {string} [opts.tourTitle] - product name shown on the payment page
 * @param {string} [opts.tourDescription] - product description shown on the payment page (max 500 chars)
 * @param {string} [opts.tourCoverPhoto] - product image URL shown on the payment page
 * @param {string} [opts.customerId] - Stripe Customer id (optional)
 * @param {string} [opts.customerEmail] - fallback email when no customer
 * @param {Date} [opts.expiresAt] - session expiry (pay-later payment links)
 * @param {string} [opts.clientUrl] - the caller's frontend origin (allow-listed);
 *   Stripe success/cancel redirects are built from this instead of CLIENT_URL
 * @param {string} [opts.cancelPath] - where Stripe returns on cancel (default /booking)
 * @param {string} [opts.idempotencyKey] - Stripe idempotency key for the create call
 * @param {object} [opts.metadata] - extra metadata to copy onto the session and PI
 * @returns {Promise<object>} the Stripe Checkout Session
 */
async function createCheckoutSession({
  amount,
  currency = 'USD',
  bookingId,
  tourTitle,
  tourDescription,
  tourCoverPhoto,
  customerId,
  customerEmail,
  expiresAt,
  successPath,
  cancelPath,
  clientUrl,
  source = 'expedition',
  idempotencyKey,
  metadata = {},
}) {
  if (!bookingId) throw new Error('bookingId is required to create a Checkout Session');
  if (!amount || amount <= 0) throw new Error('amount must be a positive value in minor units');

  // `successPath` lets callers customize where Stripe redirects after payment.
  // When omitted, falls back to the legacy /booking/confirmation/:bookingId.
  // Use {CHECKOUT_SESSION_ID} for the Stripe-generated session id template.
  const baseUrl = String(clientUrl || process.env.CLIENT_URL || '').replace(/\/$/, '');
  const successUrl = successPath
    ? `${baseUrl}${successPath}`
    : `${baseUrl}/booking/confirmation/${bookingId}`;
  const cancelUrl = `${baseUrl}${cancelPath || '/booking'}`;

  const request = {
    mode: 'payment',
    client_reference_id: bookingId,
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: currency.toLowerCase(),
          unit_amount: amount,
          product_data: {
            name: tourTitle || 'Expedition booking',
            ...(tourDescription ? { description: tourDescription.slice(0, 500) } : {}),
            ...(tourCoverPhoto ? { images: [tourCoverPhoto] } : {}),
          },
        },
      },
    ],
    success_url: successUrl,
    cancel_url: cancelUrl,
    metadata: { bookingIds: bookingId, source, paymentTiming: 'now', ...(metadata || {}) },
    payment_intent_data: {
      metadata: { bookingIds: bookingId, source, paymentTiming: 'now', ...(metadata || {}) },
      // Persist the card to the customer so Stripe can offer it as a saved
      // card on the next checkout. Only valid when a customer is attached.
      ...(customerId ? { setup_future_usage: 'off_session' } : {}),
    },
    ...(customerId ? { customer: customerId } : {}),
    ...((!customerId && customerEmail) ? { customer_email: customerEmail } : {}),
    ...(expiresAt ? { expires_at: Math.floor(expiresAt.getTime() / 1000) } : {}),
  };

  const options = idempotencyKey ? { idempotencyKey } : undefined;
  return options
    ? getStripe().checkout.sessions.create(request, options)
    : getStripe().checkout.sessions.create(request);
}

/**
 * Resolve the booking id(s) a Checkout Session belongs to. Sessions created by
 * this app set `metadata.bookingIds`; `client_reference_id` is the fallback.
 */
function resolveSessionBookingIds(session) {
  const meta = session?.metadata?.bookingIds;
  if (typeof meta === 'string') return meta.split(',').map((s) => s.trim()).filter(Boolean);
  if (session?.client_reference_id) return [session.client_reference_id];
  return [];
}

/**
 * Resolve the PaymentIntent id a Charge or Dispute belongs to.
 *
 * `charge.refunded` events carry a Charge whose `payment_intent` field is a
 * plain id. Dispute objects only carry an expandable `charge` id, so we fetch
 * the Charge to learn its PaymentIntent (best-effort — the app resolves
 * bookings by `stripePaymentIntentId`).
 *
 * @param {string|object} chargeOrId - Charge object or `ch_...` id
 * @returns {Promise<string|null>}
 */
async function resolvePaymentIntentForCharge(chargeOrId) {
  if (!chargeOrId) return null;
  try {
    if (typeof chargeOrId === 'string') {
      const charge = await getStripe().charges.retrieve(chargeOrId);
      return charge?.payment_intent || null;
    }
    if (chargeOrId.payment_intent) return chargeOrId.payment_intent;
    if (chargeOrId.charge && typeof chargeOrId.charge === 'string') {
      const charge = await getStripe().charges.retrieve(chargeOrId.charge);
      return charge?.payment_intent || null;
    }
    return null;
  } catch (err) {
    console.error(`[Stripe] Could not resolve PaymentIntent for ${typeof chargeOrId === 'string' ? chargeOrId : chargeOrId?.charge}:`, err.message);
    return null;
  }
}

/** Shared include so refund/dispute side effects can notify + email. */
const WEBHOOK_BOOKING_INCLUDE = {
  customer: { select: { id: true, name: true, email: true, phone: true } },
  tour: { select: { id: true, title: true, supplierId: true } },
};

/**
 * Create a Stripe Customer for a user and persist the ID on the User row.
 *
 * Idempotent per user for 24h via the idempotency key — concurrent checkouts
 * and queue retries resolve to the same Customer instead of duplicating it.
 *
 * @param {{ userId: string, email?: string, name?: string }} data
 * @returns {Promise<string>} the Stripe customer ID
 */
async function createStripeCustomer({ userId, email, name }) {
  const customer = await getStripe().customers.create(
    {
      email,
      name,
      metadata: { userId, source: 'local_auth' },
    },
    { idempotencyKey: `create-customer:${userId}` }
  );

  await prisma.user.update({
    where: { id: userId },
    data: { stripeCustomerId: customer.id },
  });

  return customer.id;
}

/**
 * Create a short-lived Customer Session for the Payment Element.
 *
 * The Payment Element only offers a customer's saved payment methods when the
 * Elements instance is initialised with a Customer Session client secret.
 * Features mirror the app: redisplay saved cards, allow saving new ones
 * (off-session reuse) and allow removing them.
 *
 * @param {string} customerId - Stripe Customer id (cus_...)
 * @returns {Promise<string|null>} the session client secret, or null on failure
 */
async function createCustomerSession(customerId) {
  if (!isValidStripeCustomerId(customerId)) return null;
  try {
    const session = await getStripe().customerSessions.create({
      customer: customerId,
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
    return session?.client_secret || null;
  } catch (err) {
    console.warn('[Stripe] Could not create customer session:', err.message);
    return null;
  }
}

/**
 * Ensure a user has a Stripe Customer, creating one lazily if missing.
 *
 * Returns the existing/created customer ID, or `null` when one could not be
 * produced — the caller may then charge WITHOUT a customer (graceful
 * degradation), since a PaymentIntent does not require one.
 *
 * Concurrency: a short-lived Redis lock (SET NX) serializes creation per user
 * so two simultaneous checkouts cannot create duplicate customers. When Redis
 * is unavailable the lock is skipped and creation is attempted directly (the
 * idempotency key still guards duplicates). If another request holds the lock,
 * we poll briefly for the freshly persisted ID before giving up.
 */
async function ensureStripeCustomer(user) {
  if (!user || !user.id) return null;
  if (isValidStripeCustomerId(user.stripeCustomerId)) {
    return user.stripeCustomerId;
  }

  const lockKey = `stripe:customer-lock:${user.id}`;
  const acquired = await redis.setnx(lockKey, 10);

  const createAndPersist = async () => {
    try {
      const customerId = await createStripeCustomer({
        userId: user.id,
        email: user.email,
        name: user.name,
      });
      invalidateUserCache(user.id);
      return customerId;
    } catch (err) {
      console.error(`[Stripe] Failed to create customer for user ${user.id}:`, err.message);
      notifyAdmin({
        type: 'STRIPE_CUSTOMER_CREATE_FAILED',
        title: 'Stripe customer creation failed',
        message: `Could not create a Stripe customer for user ${user.id} (${user.email || 'no email'}). Checkout proceeded without a customer.`,
        data: { userId: user.id },
      }).catch(() => {});
      return null;
    }
  };

  if (acquired === true) {
    try {
      return await createAndPersist();
    } finally {
      await redis.del(lockKey).catch(() => {});
    }
  }

  if (acquired === null) {
    // Redis unavailable — cannot lock. Attempt creation directly (best-effort).
    return createAndPersist();
  }

  // Lock held by a concurrent request — wait for it to persist the customer.
  for (let i = 0; i < 10; i += 1) {
    await new Promise((r) => setTimeout(r, 150));
    try {
      const fresh = await prisma.user.findUnique({
        where: { id: user.id },
        select: { stripeCustomerId: true },
      });
      if (fresh && isValidStripeCustomerId(fresh.stripeCustomerId)) {
        return fresh.stripeCustomerId;
      }
    } catch {
      // transient read failure — keep polling
    }
  }

  return null;
}

/**
 * A deterministic idempotency key for a refund.
 *
 * Stripe replays the stored response for a key it has already seen, so a retry
 * after a timeout, a crash between the Stripe call and our commit, or a webhook
 * race returns the SAME refund instead of moving money twice. Partial refunds
 * are the dangerous case: Stripe caps a second full refund at what is left on
 * the charge, but it will happily issue two 20% refunds.
 *
 * The key is derived from the payment intent plus whoever asked for the refund
 * (claim / request / reconciliation / modification) and the amount. Two
 * genuinely different refunds differ in at least one of those, so the key never
 * blocks legitimate money.
 */
function refundIdempotencyKey(paymentIntentId, amount, metadata = {}) {
  const scope =
    metadata.claimId ||
    metadata.requestId ||
    metadata.reconciliationId ||
    metadata.disputeId ||
    metadata.changeId ||
    null;
  const basis = [
    'refund',
    paymentIntentId,
    amount === null || amount === undefined ? 'full' : amount,
    metadata.reason || 'custom',
    scope || metadata.bookingId || '',
    metadata.previousTotal ?? '',
    metadata.newTotal ?? '',
  ].join(':');
  return `refund_${crypto.createHash('sha256').update(basis).digest('hex').slice(0, 40)}`;
}

/**
 * Create a Stripe refund for a PaymentIntent.
 *
 * @param {string} paymentIntentId
 * @param {number|null} amount - minor units; null = full refund
 * @param {object} [opts]
 * @param {object} [opts.metadata] - attached to the refund. The
 *   `charge.refunded` webhook reads `metadata.reason === 'booking_modify'` to
 *   skip reconciling the booking to REFUNDED (modify-triggered partial refunds
 *   are accounted for by the modify service, not by a status flip).
 * @param {string} [opts.idempotencyKey] - explicit key; otherwise derived
 *   deterministically (see `refundIdempotencyKey`). Never random: a retry must
 *   replay the original refund, not create a second one.
 */
async function createRefund(paymentIntentId, amount = null, opts = {}) {
  try {
    const refundData = { payment_intent: paymentIntentId };
    if (amount !== null) {
      refundData.amount = amount;
    }
    if (opts && opts.metadata && typeof opts.metadata === 'object') {
      refundData.metadata = opts.metadata;
    }
    const hasMetadata = !!(opts && opts.metadata && Object.keys(opts.metadata).length > 0);
    const idempotencyKey =
      (opts && opts.idempotencyKey) ||
      (hasMetadata
        ? refundIdempotencyKey(paymentIntentId, amount, opts.metadata)
        // The pre-existing shape for a plain refund. Kept verbatim so a retry
        // that started on the previous release still resolves to the same key.
        : `refund_${paymentIntentId}_${amount ?? 'full'}`);
    const refund = await getStripe().refunds.create(refundData, { idempotencyKey });
    console.log(` Refund created: ${refund.id} for PaymentIntent: ${paymentIntentId}`);
    return refund;
  } catch (error) {
    console.error(' Refund creation failed:', error);
    throw new Error(`Failed to create refund: ${error.message}`);
  }
}

/**
 * Find a refund already issued against a PaymentIntent that matches `match`.
 *
 * Stripe keeps an idempotency key for roughly 24 hours. Any process that can
 * sit unresolved for longer than that (a crashed release, an admin retrying the
 * next day) would otherwise issue a second refund on retry, because the key no
 * longer resolves to the first one. Every refund this app issues carries its
 * owner in `metadata` (`claimId`, `requestId`, …), so the provider itself is
 * the durable record: callers check here first and reuse what they find.
 *
 * @param {string} paymentIntentId
 * @param {(refund: object) => boolean} match
 * @param {{limit?: number}} [opts]
 * @returns {Promise<object|null>} the matching refund, or null
 */
async function findExistingRefund(paymentIntentId, match, opts = {}) {
  if (!paymentIntentId || typeof match !== 'function') return null;
  try {
    const list = await getStripe().refunds.list({
      payment_intent: paymentIntentId,
      limit: opts.limit || 20,
    });
    return (list?.data || []).find(
      (r) => r && r.status !== 'failed' && r.status !== 'canceled' && match(r),
    ) || null;
  } catch (err) {
    console.warn('[Stripe] Could not list existing refunds for', paymentIntentId, err.message);
    return null;
  }
}

/**
 * Describe what a PaymentIntent bought when no booking owns it.
 *
 * Money also arrives through standalone Stripe Payment Links created in the
 * dashboard, where there is no Booking row to name. The refund alert could
 * only say "Booking # —", which leaves support guessing which sale was
 * refunded. The Checkout Session still knows the line item that was paid for
 * and which link sold it, so read that and let the alert name the sale.
 *
 * Never throws: a missing description must not suppress the refund notice.
 *
 * @param {string} paymentIntentId
 * @returns {Promise<{productName: string|null, paymentLinkUrl: string|null,
 *   paymentLinkName: string|null}|null>}
 */
async function describeUnbookedPayment(paymentIntentId) {
  if (!paymentIntentId) return null;
  try {
    const stripe = getStripe();
    const sessions = await stripe.checkout.sessions.list({
      payment_intent: paymentIntentId,
      limit: 1,
      expand: ['data.line_items'],
    });
    const session = (sessions && sessions.data && sessions.data[0]) || null;
    if (!session) return null;

    const productName = ((session.line_items && session.line_items.data) || [])
      .map((item) => item && item.description)
      .filter(Boolean)
      .join(', ') || null;

    let paymentLinkUrl = null;
    let paymentLinkName = null;
    const linkId = typeof session.payment_link === 'string'
      ? session.payment_link
      : (session.payment_link && session.payment_link.id) || null;
    if (linkId) {
      try {
        const link = await stripe.paymentLinks.retrieve(linkId);
        paymentLinkUrl = (link && link.url) || null;
        paymentLinkName = (link && link.name) || null;
      } catch (err) {
        console.warn('[Stripe] Could not read payment link', linkId, err.message);
      }
    }

    if (!productName && !paymentLinkUrl) return null;
    return { productName, paymentLinkUrl, paymentLinkName };
  } catch (err) {
    console.warn('[Stripe] Could not describe unbooked payment', paymentIntentId, err.message);
    return null;
  }
}

/**
 * Try to cancel a PaymentIntent before deleting a tour.
 *
 * Returns:
 *   { ok: true }            — intent is canceled (or was already canceled)
 *   { ok: false, reason }   — cannot prove it is cancelable, caller must block:
 *                             'status_succeeded' | 'status_processing' |
 *                             'cancel_failed' | 'unavailable'
 *
 * Never throws. If we cannot PROVE the intent is canceled we report failure,
 * because the alternative is silently cancelling a booking whose money may
 * be in flight.
 */
async function cancelPaymentIntent(paymentIntentId) {
  if (!paymentIntentId) return { ok: true };

  let intent;
  try {
    intent = await getStripe().paymentIntents.retrieve(paymentIntentId);
  } catch (error) {
    console.error('[Stripe] PaymentIntent retrieve failed:', paymentIntentId, error.message);
    return { ok: false, reason: 'unavailable' };
  }

  if (intent.status === 'canceled') return { ok: true };
  if (intent.status === 'succeeded' || intent.status === 'processing') {
    return { ok: false, reason: `status_${intent.status}` };
  }

  try {
    await getStripe().paymentIntents.cancel(paymentIntentId);
    return { ok: true };
  } catch (error) {
    console.error('[Stripe] PaymentIntent cancel failed:', paymentIntentId, error.message);
    return { ok: false, reason: 'cancel_failed' };
  }
}

/**
 * Calculate the platform commission for a booking — a flat rate for every
 * supplier: rate = commission.default_rate + commission.surcharge_rate
 * (defaults 0.15 + 0.00 = 15% — flat 15% since the commission change; an
 * environment can still set a surcharge via SystemConfig). The
 * performance-tier discounts (12–14%) were retired with the v3 invoice
 * migration, so totalBookings/averageRating no longer influence the rate.
 * The rate is written to Booking.commissionRate at creation, freezing each
 * booking's commission at booking time (forward-only: bookings taken under
 * the old 17% keep their frozen rate).
 *
 * @param {number|string} bookingAmount - gross booking amount
 * @returns {Promise<{rate: number, amount: number, supplierPayout: number}>}
 */
async function calculateCommission(bookingAmount) {
  const amount = parseFloat(bookingAmount);

  // Normalize each config value: tolerates both "0.15" and "15" so a
  // percentage-style config can never overflow Decimal(5,4).
  const baseRate = normalizeCommissionRate(await getConfig('commission.default_rate', '0.15'));
  const surchargeRate = normalizeCommissionRate(
    await getConfig('commission.surcharge_rate', String(DEFAULT_SURCHARGE_RATE)),
    DEFAULT_SURCHARGE_RATE
  );
  // Round to the Decimal(5,4) column precision, then clamp at 1 so the
  // supplier payout can never go negative.
  const commissionRate = Math.min(Math.round((baseRate + surchargeRate) * 10000) / 10000, 1);

  const commissionAmount = amount * commissionRate;
  const supplierPayout = amount - commissionAmount;

  return {
    rate: commissionRate,
    amount: commissionAmount,
    supplierPayout: supplierPayout
  };
}

/**
 * Detect whether the most recent refund on a PaymentIntent was issued by the
 * booking-modify service (partial price-drop refund). Refunds list newest
 * first, so a later full cancellation refund on the same intent is never
 * mistaken for ours.
 */
async function isLatestRefundBookingModify(paymentIntentId) {
  try {
    const list = await getStripe().refunds.list({ payment_intent: paymentIntentId, limit: 3 });
    const newest = (list && list.data && list.data[0]) || null;
    return !!(newest && newest.metadata && newest.metadata.reason === 'booking_modify');
  } catch (err) {
    console.warn('[Stripe] Could not inspect refund metadata for', paymentIntentId, err.message);
    return false;
  }
}

/**
 * A supplier refund request owns its own booking state (see
 * `services/supplierRefundRequest.js`).
 *
 * This webhook cancels the supplier payout for EVERY refund, partial included.
 * Left to run, a 10% goodwill refund would wipe out the whole payout on top of
 * the proportional SupplierCharge the service raises. The refund is tagged
 * `metadata.reason = 'supplier_refund_request'`, so the newest refund is the
 * signal — same technique as the booking-modify skip above.
 */
async function isLatestRefundSupplierRequest(paymentIntentId) {
  try {
    const list = await getStripe().refunds.list({ payment_intent: paymentIntentId, limit: 3 });
    const newest = (list && list.data && list.data[0]) || null;
    return !!(newest && newest.metadata && newest.metadata.reason === 'supplier_refund_request');
  } catch (err) {
    console.warn('[Stripe] Could not inspect refund metadata for', paymentIntentId, err.message);
    return false;
  }
}

/**
 * A customer's completed-trip claim owns its own booking state
 * (`domain/refundClaimController.js`).
 *
 * The claim service writes the cumulative refunded amount, the terminal status
 * for a full refund, the payout freeze/release and — when the payout already
 * left — the supplier debit. This webhook cancels the payout for EVERY refund;
 * left to run it would zero a payout the supplier is still owed on a partial
 * claim, on top of the proportional debit. Same metadata signal as above.
 */
async function isLatestRefundCustomerClaim(paymentIntentId) {
  try {
    const list = await getStripe().refunds.list({ payment_intent: paymentIntentId, limit: 3 });
    const newest = (list && list.data && list.data[0]) || null;
    return !!(newest && newest.metadata && newest.metadata.reason === 'customer_refund_claim');
  } catch (err) {
    console.warn('[Stripe] Could not inspect refund metadata for', paymentIntentId, err.message);
    return false;
  }
}

/**
 * The newest refund on a Charge object (by `created`), or null.
 *
 * `charge.amount_refunded` is cumulative across every refund on the intent, so
 * using it for the GA `refund` value would report a second partial refund as
 * the sum of both. The triggering refund's own `amount` is the honest value.
 */
function latestChargeRefund(charge) {
  const refunds = (charge && charge.refunds && charge.refunds.data) || [];
  if (!refunds.length) return null;
  return refunds.reduce(
    (newest, r) => (r && (r.created || 0) > (newest.created || 0) ? r : newest),
    refunds[0]
  );
}

/**
 * Post-commit side effects for bookings claimed by a successful payment.
 *
 * EXACTLY-ONCE GUARANTEE: the `booking.updateMany` in handlePaymentSucceeded
 * that flips PENDING/PROCESSING → SUCCEEDED is the *claim*; only the caller
 * that claimed the row(s) runs these notifications. That means a settling
 * Stripe webhook and a direct settle that race each other (pay-later sweep,
 * admin "charge now", booking cleanup) can never both send the emails or the
 * Discord embed — the loser sees `count === 0` and notifies nobody.
 *
 * Before this helper existed the notifications lived only inside
 * processStripeWebhook's post-transaction block, so a pay-later sweep that
 * confirmed the PaymentIntent itself (winning the race) left the customer and
 * supplier without their "reservation charged" emails and #sales without the
 * booking embed.
 *
 * @param {Array} bookings settled bookings (customer + tour.supplier included)
 * @param {{ paymentIntentId?: string, source?: string }} [opts]
 */
function notifyBookingsSettled(bookings, { paymentIntentId, source = 'system' } = {}) {
  for (const booking of bookings) {
    const isExpedition = booking.source === 'EXPEDITION';
    const chargedReservation = booking.paymentTiming === 'later';
    // Manual-confirmation tour: customer gets "payment received — awaiting
    // confirmation" instead of a confirmation email.
    const manualHold = (parseBlob(booking.tour?.bookingAndTickets) || {}).instantConfirmation === false;

    // A reserve-now-pay-later booking being charged gets a distinct "your
    // reservation was charged" email for the customer and supplier instead of
    // the pay-now "new confirmed booking" confirmation.
    enqueueEmail(manualHold
      ? { type: 'awaiting-confirmation', bookingId: booking.id }
      : chargedReservation
        ? { type: 'pay-later-charged', bookingId: booking.id }
        : { type: 'booking-confirmed', bookingId: booking.id })
      .catch((err) => console.error(`[Email] ${manualHold ? 'Awaiting confirmation' : chargedReservation ? 'Reservation charge' : 'Booking confirmation'} failed:`, err.message));
    enqueueEmail(chargedReservation
      ? { type: 'supplier-pay-later-charged', bookingId: booking.id }
      : { type: 'supplier-new-booking', bookingId: booking.id })
      .catch((err) => console.error(`[Email] ${chargedReservation ? 'Supplier reservation charge' : 'Supplier notification'} failed:`, err.message));

    // Deliberately no "supplier-pickup-updated" here. The two emails queued
    // above already render pickupLocation and pickupRequiredLabel, and for a
    // deferred pickup — the customer chose "I don't know yet", so every
    // address field is empty — pickupLocation resolves to ''. Sending this on
    // payment produced a "Pickup information has changed" notice whose
    // "New location" row was blank, on every successful payment. A genuine
    // edit is reported by the pickup-update endpoint instead.

    // Discord: new confirmed booking (fire-and-forget, never affects booking state)
    const { salesBookingConfirmed } = require('./channelEmbeds');
    const bookingEmbed = salesBookingConfirmed(booking);
    notifyDiscord('sales', bookingEmbed.content, bookingEmbed.opts);

    if (isExpedition) {
      notifyAdmin({
        type: 'BOOKING_CONFIRMED',
        title: 'Expedition Booking Confirmed',
        message: `Booking #${booking.bookingNumber} — $${parseFloat(booking.grossAmount).toFixed(2)} for "${booking.tour.title}" has been confirmed`,
        data: { bookingId: booking.id, tourTitle: booking.tour?.title, amount: booking.grossAmount, source: 'expedition' },
      }).catch((err) => console.error('[AdminNotification] Expedition notification failed:', err.message));
    } else {
      // Ghana (non-Expedition) booking paid: report the booking itself, not a
      // payout. A per-booking "New Payout Pending — awaiting approval" fired
      // the instant a customer paid, before any payout request existed; admins
      // read it as a booking notification misfiled under payouts. The truthful
      // "needs approval" alert comes from payoutRuns when a real payout
      // request is formed from eligible bookings.
      notifyAdmin({
        type: 'BOOKING_CONFIRMED',
        title: 'Booking Confirmed',
        message: `Booking #${booking.bookingNumber} — $${parseFloat(booking.grossAmount).toFixed(2)} for "${booking.tour.title}" has been confirmed. Supplier payout: $${parseFloat(booking.supplierPayout).toFixed(2)}.`,
        data: { bookingId: booking.id, tourTitle: booking.tour?.title, amount: booking.grossAmount, supplierPayout: booking.supplierPayout, supplierId: booking.tour?.supplierId },
      }).catch((err) => console.error('[AdminNotification] Booking notification failed:', err.message));
    }

    enqueueEvent({
      name: isExpedition ? 'expedition.booking_completed' : 'booking.completed',
      userId: booking.customerId,
      resource: 'Booking',
      resourceId: booking.id,
      properties: {
        tourId: booking.tourId,
        total: parseFloat(booking.grossAmount),
        currency: booking.currency,
        supplierPayout: parseFloat(booking.supplierPayout),
        commissionAmount: parseFloat(booking.platformCommission),
        supplierId: booking.tour?.supplierId,
        paymentIntentId: paymentIntentId || booking.stripePaymentIntentId,
      },
      source: isExpedition ? 'expedition' : source,
    });

    // GA4 Measurement Protocol: report the money event server-side. This hook is
    // the exactly-once post-commit path, so a booking is reported once whichever
    // way it settled (Webhook, pay-later sweep, admin "charge now"). The service
    // no-ops unless the visitor granted analytics consent at checkout and a GA4
    // client_id was captured — see ga4Measurement.js.
    const { sendPurchase } = require('./ga4Measurement');
    sendPurchase(booking);
  }
}

/**
 * Process Stripe webhook events
 *
 * Idempotency is guaranteed by wrapping the entire flow in a single
 * $transaction.  The stripeEvent upsert + business logic + processed
 * flag update happen atomically.  If the transaction rolls back,
 * the event remains un-processed and a retry is safe.
 *
 * Side-effects (emails, admin notifications, analytics) run AFTER
 * the transaction commits so they are never emitted for a rolled-back
 * event.
 */
async function processStripeWebhook(event) {
  console.log(` Processing Stripe webhook: ${event.type}`);

  let bookings = [];
  let oversoldBookings = [];
  let cancelledBookings = [];
  let failedPaymentBookings = [];
  let refundedBookings = [];
  let disputedBookings = [];
  // GA4 refunds to report after commit. Kept separate from `refundedBookings`
  // (which drives emails/admin alerts) because an app-initiated refund flips the
  // booking to REFUNDED before this webhook arrives, so `updateMany` matches 0
  // rows — yet the money did move and must be reported to GA exactly once.
  const gaRefundBookings = [];
  let reconciledPaymentIntentId = null;
  // Hosted payment-attempt lifecycle, applied after the booking transaction
  // commits. Kept out of the transaction because paymentLinkService writes the
  // attempt/send tables through the global client.
  let settledPaymentIntentForAttempt = null;
  let settledHostedSessionForAttempt = null;
  let expiredHostedSessionForAttempt = null;
  // A success event that claimed no booking may still be real money. The
  // money-side reconciliation runs after commit and never settles a booking.
  let unclaimedPayment = null;
  // Set when a booking-topup PaymentIntent is settled (parked change applied);
  // its side-effect emails run after the transaction like every other branch.
  let modifyApplied = null;
  // Multi-tour combo group oversold at settlement: the transaction marked the
  // group/drafts EXPIRED|REFUNDED; after commit the whole PaymentIntent is
  // refunded and ops is alerted.
  let comboOversold = null;
  // Provider refunds that failed asynchronously (refund.failed). Reversed after
  // commit, because the reversal itself is a separate, idempotent transaction.
  const failedSupplierRefunds = [];

  await prisma.$transaction(async (tx) => {
    // Re-check inside the transaction — serialized by Postgres, no race
    const existingEvent = await tx.stripeEvent.findUnique({
      where: { stripeEventId: event.id }
    });

    if (existingEvent && existingEvent.processed) {
      console.log(` Event ${event.id} already processed, skipping`);
      return;
    }

    // Upsert event record (creates on first call, updates on concurrent duplicate)
    await tx.stripeEvent.upsert({
      where: { stripeEventId: event.id },
      update: { data: event },
      create: {
        stripeEventId: event.id,
        eventType: event.type,
        data: event,
        processed: false
      }
    });

    switch (event.type) {
      case 'payment_intent.succeeded': {
        const intent = event.data.object;
        // ── Booking-modification top-up (pay the price delta on an existing,
        // paid booking) ───────────────────────────────────────────────────
        // The customer pays the delta with the Payment Element; once it lands
        // we apply the previously parked BookingChange atomically (capacity is
        // re-checked here; if it vanished the change is failed and the delta
        // auto-refunded). Idempotent: only a PENDING_PAYMENT change row whose
        // paymentIntentId matches is actionable.
        if (intent.metadata?.action === 'booking-topup' && tx.bookingChange) {
          const changeId = intent.metadata?.changeId;
          const bookingId = intent.metadata?.bookingId;
          let outcome = { applied: false, refundRequired: false };
          if (changeId) {
            const change = await tx.bookingChange
              .findUnique({ where: { id: changeId } })
              .catch(() => null);
            if (
              change &&
              change.bookingId === bookingId &&
              change.paymentIntentId === intent.id &&
              change.status === 'PENDING_PAYMENT'
            ) {
              const { finalizeTopUpChangeInTx } = require('./bookingModify');
              outcome = await finalizeTopUpChangeInTx(tx, change, intent);
            }
          }
          modifyApplied = {
            changeId,
            bookingId,
            applied: !!(outcome && outcome.applied),
            refundRequired: !!(outcome && outcome.refundRequired),
            paymentIntentId: intent.id,
            payload: (outcome && outcome.payload) || null,
          };
          reconciledPaymentIntentId = intent.id;
          console.log(
            outcome && outcome.applied
              ? ` booking-topup ${intent.id} → modification applied`
              : outcome && outcome.refundRequired
                ? ` booking-topup ${intent.id} → capacity/state lost; change failed, delta will be refunded`
                : ` booking-topup ${intent.id} → no actionable parked change (ignored/duplicate)`
          );
          break;
        }
        // ── Multi-tour combo checkout (December Deals) ──────────────
        // One PaymentIntent covers every per-tour hold in a CheckoutGroup.
        // Materialize all drafts atomically; if any tour is oversold, no
        // booking is created and the whole payment is refunded after commit.
        const comboGroupId = intent.metadata?.comboGroupId;
        if (comboGroupId && tx.checkoutGroup) {
          const { materializeComboGroupInTx } = require('./comboCheckout');
          const combo = await materializeComboGroupInTx(tx, comboGroupId, intent);
          if (combo) {
            if (combo.oversold) {
              comboOversold = {
                groupId: combo.groupId,
                paymentIntentId: intent.id,
                total: combo.total,
                currency: combo.currency,
              };
            } else if (combo.ok) {
              bookings = combo.bookings;
            }
            reconciledPaymentIntentId = intent.id;
            break;
          }
          // null → group missing or already settled; fall through to the
          // single-draft / legacy reconciliation below.
        }
        // ── Custom Payment Element flow (pay-now) ───────────────────
        // The frontend confirms a server-created PaymentIntent whose
        // metadata.bookingIds points at a HOLDING CheckoutDraft. Materialize it
        // exactly like checkout.session.completed does — same amount guard and
        // idempotent no-op if the draft is already settled. (Hosted sessions
        // fire payment_intent.succeeded before checkout.session.completed, so
        // this also settles those faster; the later session event is a no-op.)
        const draftCandidates = ((intent.metadata?.bookingIds) || '').split(',').filter(Boolean);
        let settledDraft = null;
        // Legacy test mocks (booking settlement without the draft model) pass a
        // transaction client without checkoutDraft — skip draft reconciliation.
        if (tx.checkoutDraft) {
          for (const id of draftCandidates) {
            const row = id
              ? await tx.checkoutDraft.findUnique({ where: { id } }).catch(() => null)
              : null;
            if (row && row.status === 'HOLDING') { settledDraft = row; break; }
          }
          if (!settledDraft && intent.id) {
            const byPi = await tx.checkoutDraft
              .findUnique({ where: { stripeSessionId: intent.id } })
              .catch(() => null);
            if (byPi && byPi.status === 'HOLDING') settledDraft = byPi;
          }
        }
        if (settledDraft) {
          const { materializeHold } = require('./checkoutHold');
          const materialized = await materializeHold(
            settledDraft.id,
            { id: null, amount_total: intent.amount },
            intent.id
          );
          if (materialized.ok) {
            bookings = [materialized.booking];
          } else if (materialized.oversold) {
            // Capacity vanished mid-hold — collect the PI for auto-refund.
            oversoldBookings = [{
              stripePaymentIntentId: intent.id,
              id: settledDraft.id,
              bookingNumber: `DRAFT-${settledDraft.id}`,
            }];
          }
          reconciledPaymentIntentId = intent.id;
          break;
        }
        // ── Legacy / pay-later bookings: settle existing booking rows ──
        const result = await handlePaymentSucceeded(intent, tx);
        bookings = result.bookings;
        oversoldBookings = result.oversold;
        reconciledPaymentIntentId = intent.id;
        if (intent.metadata?.paymentAttemptId) {
          settledPaymentIntentForAttempt = intent.id;
        }
        if (
          bookings.length === 0
          && !result.oversold?.length
          && (intent.metadata?.paymentTiming === 'later' || intent.metadata?.paymentAttemptId)
        ) {
          unclaimedPayment = {
            paymentIntentId: intent.id,
            bookingIds: ((intent.metadata?.bookingIds) || '').split(',').filter(Boolean),
            source: 'payment_intent.succeeded',
          };
        }
        break;
      }

      case 'payment_intent.payment_failed': {
        const intent = event.data.object;
        await handlePaymentFailed(intent, tx);
        // Capture the bookings we just cancelled so the post-commit side
        // effects (in-app + email + socket notification) run exactly once.
        const failedIds = ((intent.metadata?.bookingIds) || '').split(',').filter(Boolean);
        // Resolve the affected booking(s) even when they have not been flipped to
        // FAILED yet (e.g. a transient decline the customer retries moments later)
        // so "Payment failed" alerts always carry the booking reference. Only
        // skip bookings that are already settled as SUCCEEDED/REFUNDED.
        const unsettled = { notIn: ['SUCCEEDED', 'REFUNDED'] };
        // Pay-later failures are handled by the pay-later sweep (retry then
        // manual action). Sending the pay-now "booking cancelled" email here
        // would be false, because the reservation is deliberately retained.
        failedPaymentBookings = await tx.booking.findMany({
          where: {
            ...(failedIds.length > 0
              ? { id: { in: failedIds } }
              : { stripePaymentIntentId: intent.id }),
            paymentStatus: unsettled,
            paymentTiming: { not: 'later' },
          },
          include: WEBHOOK_BOOKING_INCLUDE,
        });
        break;
      }

      case 'payment_intent.canceled': {
        const intent = event.data.object;
        const comboGroupId = intent.metadata?.comboGroupId;
        if (comboGroupId && tx.checkoutGroup) {
          const drafts = tx.checkoutDraft?.findMany
            ? await tx.checkoutDraft.findMany({
                where: { groupId: comboGroupId, status: 'HOLDING' },
                select: { id: true },
              }).catch(() => [])
            : [];
          if (tx.checkoutDraft?.updateMany) {
            await tx.checkoutDraft.updateMany({
              where: { groupId: comboGroupId, status: 'HOLDING' },
              data: { status: 'EXPIRED' },
            });
          }
          if (tx.checkoutGroup.updateMany) {
            await tx.checkoutGroup.updateMany({
              where: { id: comboGroupId, status: 'HOLDING' },
              data: { status: 'EXPIRED' },
            });
          } else if (tx.checkoutGroup.update) {
            await tx.checkoutGroup.update({
              where: { id: comboGroupId },
              data: { status: 'EXPIRED' },
            }).catch(() => {});
          }
          if (tx.superSaleReward && drafts.length > 0) {
            const { releaseSuperSaleRewardForDraft } = require('../../brands/ghana/superSaleReward');
            for (const draft of drafts) {
              await releaseSuperSaleRewardForDraft(tx, draft.id).catch(() => {});
            }
          }
        }
        if (tx.checkoutDraft?.updateMany) {
          await tx.checkoutDraft.updateMany({
            where: { stripeSessionId: intent.id, status: 'HOLDING' },
            data: { status: 'EXPIRED' },
          });
        }
        break;
      }

      case 'charge.refunded': {
        const charge = event.data.object;
        const paymentIntentId = await resolvePaymentIntentForCharge(charge);
        if (!paymentIntentId) {
          console.log(' charge.refunded — no resolvable PaymentIntent, skipping');
          break;
        }
        // A modification price-drop refund is accounted for by the modify
        // service (audit + totals already updated when it was issued); flipping
        // the booking to REFUNDED / cancelling the payout here would corrupt a
        // still-active booking. Only skip when the NEWEST refund is ours.
        if (await isLatestRefundBookingModify(paymentIntentId)) {
          console.log(' charge.refunded — booking_modify refund; reconcile handled by modify service, skipping');
          break;
        }
        // Same rule for a supplier-initiated refund: the refund service has
        // already written the booking totals, the payout decision and the
        // SupplierCharge. Cancelling the payout here too would charge the
        // supplier twice for the same money.
        if (await isLatestRefundSupplierRequest(paymentIntentId)) {
          console.log(' charge.refunded — supplier refund request; state owned by the refund service, skipping');
          break;
        }
        // Same rule for a completed-trip claim: the claim service has already
        // written the booking totals, the payout decision and the supplier debit.
        if (await isLatestRefundCustomerClaim(paymentIntentId)) {
          console.log(' charge.refunded — customer refund claim; state owned by the claim service, skipping');
          break;
        }
        // A full reversal makes the booking terminal; a partial dashboard
        // refund still invalidates the supplier payout for that intent.
        const amountRefunded = charge.amount_refunded ?? 0;
        const amountCaptured = charge.amount_captured ?? amountRefunded;
        const isFull = amountRefunded > 0 && amountRefunded >= amountCaptured;
        const result = await tx.booking.updateMany({
          where: { stripePaymentIntentId: paymentIntentId, paymentStatus: 'SUCCEEDED' },
          data: {
            ...(isFull
              ? { status: 'REFUNDED', paymentStatus: 'REFUNDED' }
              : { paymentStatus: 'REFUNDED' }),
            refundAmount: amountRefunded > 0 ? Number((amountRefunded / 100).toFixed(2)) : undefined,
            refundedAt: new Date(),
            // The cancellation flow writes PENDING when Stripe returns the
            // refund as pending; this event is the confirmation that it
            // settled. Without this the row stayed PENDING forever.
            refundStatus: 'SUCCEEDED',
            payoutStatus: 'CANCELLED',
          },
        });
        if (result.count > 0) {
          console.log(` charge.refunded → ${result.count} booking(s) reconciled to REFUNDED${isFull ? ' (full)' : ''}`);
        }
        // GA4: report the money returned exactly once, whichever side flipped
        // the status. `updateMany` only matches still-SUCCEEDED rows, so an
        // app-initiated refund (customer/supplier cancel, admin) — which sets
        // REFUNDED synchronously — leaves count at 0 here; that refund still
        // needs reporting. Fetch by intent regardless and report each booking
        // that is now REFUNDED. The per-refund amount comes from the charge's
        // newest refund so multiple partial refunds are not summed twice.
        {
          const affected = await tx.booking.findMany({
            where: { stripePaymentIntentId: paymentIntentId },
            include: WEBHOOK_BOOKING_INCLUDE,
          });
          if (result.count > 0) refundedBookings = affected;
          const newest = latestChargeRefund(charge);
          const refundValue = newest && newest.amount
            ? Number((newest.amount / 100).toFixed(2))
            : (amountRefunded > 0 ? Number((amountRefunded / 100).toFixed(2)) : undefined);
          for (const b of affected) {
            if (b.paymentStatus === 'REFUNDED') gaRefundBookings.push({ booking: b, value: refundValue });
          }
        }
        break;
      }

      case 'charge.dispute.created': {
        const dispute = event.data.object;
        const paymentIntentId = await resolvePaymentIntentForCharge(dispute.charge || dispute);
        if (!paymentIntentId) {
          console.log(' charge.dispute.created — no resolvable PaymentIntent, skipping');
          break;
        }
        // Freeze the funds so the supplier cannot withdraw while the
        // chargeback is being adjudicated.
        const result = await tx.booking.updateMany({
          where: { stripePaymentIntentId: paymentIntentId, paymentStatus: 'SUCCEEDED' },
          data: { payoutStatus: 'DISPUTED' },
        });
        if (result.count > 0) {
          console.log(` charge.dispute.created → froze payout for ${result.count} booking(s)`);
          disputedBookings = await tx.booking.findMany({
            where: { stripePaymentIntentId: paymentIntentId },
            include: WEBHOOK_BOOKING_INCLUDE,
          });
        }
        break;
      }

      case 'charge.dispute.closed': {
        const dispute = event.data.object;
        const paymentIntentId = await resolvePaymentIntentForCharge(dispute.charge || dispute);
        if (!paymentIntentId) {
          console.log(' charge.dispute.closed — no resolvable PaymentIntent, skipping');
          break;
        }
        // `won` → funds released, let the earnings sweep re-evaluate.
        // `lost`/`charge_refunded` → money returned to the customer.
        const won = dispute.status === 'won';
        const result = await tx.booking.updateMany({
          where: { stripePaymentIntentId: paymentIntentId, payoutStatus: 'DISPUTED' },
          data: won
            ? { payoutStatus: 'PENDING' }
            : {
                status: 'REFUNDED',
                paymentStatus: 'REFUNDED',
                refundAmount: dispute.amount ? Number((dispute.amount / 100).toFixed(2)) : undefined,
                refundedAt: new Date(),
                payoutStatus: 'CANCELLED',
              },
        });
        if (result.count > 0) {
          console.log(` charge.dispute.closed (${won ? 'won' : 'lost'}) → reconciled ${result.count} booking(s)`);
          disputedBookings = await tx.booking.findMany({
            where: { stripePaymentIntentId: paymentIntentId },
            include: WEBHOOK_BOOKING_INCLUDE,
          });
        }
        break;
      }

      case 'checkout.session.completed': {
        const session = event.data.object;
        // Hosted Checkout can complete before an asynchronous payment method
        // has actually settled. Only a paid (or zero-due) session is authority
        // to confirm a booking.
        if (
          session.payment_status &&
          !['paid', 'no_payment_required'].includes(session.payment_status)
        ) {
          console.log(` checkout.session.completed — session ${session.id} is not paid yet (${session.payment_status}); waiting for payment_intent.succeeded`);
          break;
        }
        // ── Draft-based hold (pay-now) ──────────────────────────────
        // If the session's metadata.bookingIds refers to a CheckoutDraft
        // (not a Booking), materialize it into a real Booking.
        const draftId = resolveSessionBookingIds(session)[0];
        const draftRow = draftId
          ? await tx.checkoutDraft.findUnique({ where: { id: draftId } }).catch(() => null)
          : null;
        if (draftRow) {
          const { materializeHold } = require('./checkoutHold');
          const result = await materializeHold(draftId, session, session.payment_intent);
          if (result.ok) {
            bookings = [result.booking];
          } else if (result.oversold) {
            // Capacity vanished mid-hold — auto-refund the PI.
            oversoldBookings = [{ stripePaymentIntentId: session.payment_intent, id: draftId, bookingNumber: `DRAFT-${draftId}` }];
          }
          reconciledPaymentIntentId = session.payment_intent || null;
          break;
        }
        // ── Legacy flow (booking created before session) ────────────
        const bookingIds = resolveSessionBookingIds(session);
        if (bookingIds.length > 0 && session?.payment_intent) {
          await tx.booking.updateMany({
            where: { id: { in: bookingIds }, paymentStatus: 'PENDING', paidAt: null },
            data: {
              stripePaymentIntentId: session.payment_intent,
              ...(session.id ? { stripeCheckoutSessionId: session.id } : {}),
            },
          });
          const result = await handlePaymentSucceeded(
            {
              id: session.payment_intent,
              status: 'succeeded',
              amount: session.amount_total,
              currency: session.currency,
              metadata: { bookingIds: bookingIds.join(',') },
            },
            tx
          );
          bookings = result.bookings;
          oversoldBookings = result.oversold;
          reconciledPaymentIntentId = session.payment_intent;
          if (session.id) settledHostedSessionForAttempt = session.id;
          if (bookings.length === 0 && !result.oversold?.length) {
            unclaimedPayment = {
              paymentIntentId: session.payment_intent,
              bookingIds,
              source: 'checkout.session.completed',
            };
          }
        }
        break;
      }

      case 'checkout.session.expired': {
        const session = event.data.object;
        if (session.id) expiredHostedSessionForAttempt = session.id;
        // ── Draft-based hold (pay-now) ──────────────────────────────
        // Release the hold (seats freed immediately).
        const draftId = resolveSessionBookingIds(session)[0];
        const draftRow = draftId
          ? await tx.checkoutDraft.findUnique({ where: { id: draftId } }).catch(() => null)
          : null;
        if (draftRow && draftRow.status === 'HOLDING') {
          await tx.checkoutDraft.update({
            where: { id: draftId },
            data: { status: 'EXPIRED' },
          });
          break;
        }
        // ── Legacy flow (booking created before session) ────────────
        const bookingIds = resolveSessionBookingIds(session);
        if (bookingIds.length > 0) {
          // Identify which of the bookings are reserve-now-pay-later: an expired
          // SUPPLEMENTARY payment session (pay-now / card-update attempt) must
          // NOT cancel a still-valid reservation — the pay-later sweep can keep
          // auto-charging the reserved card, or the customer can retry. We only
          // clear the manual-payment hold so the sweep resumes. Ordinary pay-now
          // bookings whose session expired are cancelled as before.
          const affected = await tx.booking.findMany({
            where: { id: { in: bookingIds } },
            select: { id: true, paymentTiming: true, status: true, paymentStatus: true, paidAt: true },
          });
          const cancels = affected.filter((b) => b.paymentTiming !== 'later');
          const payLater = affected.filter((b) => b.paymentTiming === 'later');

          if (cancels.length > 0) {
            const cancelled = await tx.booking.updateMany({
              where: {
                id: { in: cancels.map((b) => b.id) },
                // Only the session that is actually current may cancel the
                // booking. A late expiry for an old session must not undo a
                // newer payment attempt.
                stripeCheckoutSessionId: session.id,
                status: 'PENDING',
                paymentStatus: 'PENDING',
                paidAt: null,
              },
              data: {
                status: 'CANCELLED',
                paymentStatus: 'FAILED',
                cancellationReason: 'Payment session expired before completion',
                cancelledAt: new Date(),
              },
            });
            if (cancelled.count > 0) {
              cancelledBookings = await tx.booking.findMany({
                where: { id: { in: cancels.map((b) => b.id) } },
                include: {
                  customer: true,
                  tour: { select: { id: true, title: true, supplierId: true } },
                },
              });
            }
          }

          // Pay-later reservation survives session expiry. For a tracked
          // hosted attempt, recovery owns the next move: keep the escalation
          // and its retry-ladder state intact so the replacement email can be
          // sent. Only a legacy, untracked supplementary session falls back to
          // releasing the manual hold for the original sweep.
          if (payLater.length > 0) {
            const trackedAttempt = typeof tx.bookingPaymentAttempt?.findFirst === 'function'
              ? await tx.bookingPaymentAttempt.findFirst({
                where: { stripeCheckoutSessionId: session.id },
                select: { id: true },
              })
              : null;
            await tx.booking.updateMany({
              where: {
                id: { in: payLater.map((b) => b.id) },
                // Current session only — see the pay-now guard above.
                stripeCheckoutSessionId: session.id,
                paymentTiming: 'later',
                paymentStatus: 'PENDING',
                paidAt: null,
              },
              data: trackedAttempt
                ? {
                    paymentLinkHoldAt: null,
                    stripeCheckoutSessionId: null,
                  }
                : {
                    requiresPaymentActionAt: null,
                    paymentLinkHoldAt: null,
                    chargeRetries: 0,
                    nextRetryAt: null,
                    stripeCheckoutSessionId: null,
                  },
            });
            console.log(`[Stripe] checkout.session.expired — kept ${payLater.length} pay-later reservation(s)${trackedAttempt ? ' for recovery' : ', cleared manual-payment hold'}`);
          }
        }
        break;
      }

      case 'refund.failed':
      case 'refund.updated': {
        // Stripe sends refund.updated with status 'failed', and (newer
        // accounts) refund.failed. Handle both — the reversal is idempotent.
        const refund = event.data.object || {};
        if (String(refund.status || '').toLowerCase() !== 'failed') break;
        const meta = refund.metadata || {};
        if (meta.reason !== 'supplier_refund_request' || !meta.requestId) {
          console.log(` ${event.type} — not a supplier refund request, skipping`);
          break;
        }
        failedSupplierRefunds.push({
          requestId: meta.requestId,
          refundId: refund.id || null,
          failureReason: refund.failure_reason || refund.failure_message || null,
        });
        break;
      }

      default:
        console.log(` Unhandled event type: ${event.type}`);
    }

    // A sale recorded from (or linked to) a manual Stripe payment link settles
    // here when the customer pays. Matched by payment intent or payment link.
    if (event.type === 'payment_intent.succeeded' || event.type === 'checkout.session.completed') {
      await reconcileStripeSaleLink(tx, event);
    }

    // Mark processed INSIDE the same transaction.
    // If this line is reached, the transaction commits everything atomically.
    // A concurrent duplicate would have its upsert succeed but the stripeEvent
    // already has processed=false here; however Postgres serialization ensures
    // only one transaction commits — the others fail and retry.
    await tx.stripeEvent.update({
      where: { stripeEventId: event.id },
      data: { processed: true }
    });
  });

  // ── Side effects run AFTER the transaction committed ──────────────
  // These are fire-and-forget; failures are caught and logged but do
  // not affect the booking state (which is already committed).

  // Settlement notifications for the bookings this webhook claimed. When a
  // direct settle (sweep / admin / cleanup) won the race, `bookings` is empty
  // here — that path runs the same helper from handlePaymentSucceeded.
  notifyBookingsSettled(bookings, {
    paymentIntentId: reconciledPaymentIntentId || event.data.object?.id,
    source: 'webhook',
  });

  // ── Failed provider refunds: undo the approval ──────────────────────
  // A refund Stripe accepted as pending can fail later. By then the approval
  // has flipped the booking, written the supplier charge and emailed the
  // supplier that the money is on its way — so the reversal restores the
  // booking, drops the charge and tells the supplier. Ops is alerted to retry
  // the traveller's refund by hand.
  for (const failed of failedSupplierRefunds) {
    try {
      const { reverseFailedRefund } = require('./supplierRefundRequest');
      await reverseFailedRefund(failed);
    } catch (err) {
      console.error('[Webhook] Supplier refund reversal failed:', err.message);
    }
  }

  // Close the hosted-attempt row for this session. The booking itself was
  // settled above by handlePaymentSucceeded; this only keeps attention and the
  // one-active-session invariant honest.
  if (unclaimedPayment) {
    try {
      const { reconcileUnclaimedPayment } = require('./paymentReconciliationService');
      await reconcileUnclaimedPayment(unclaimedPayment);
    } catch (err) {
      console.error('[Stripe] Unclaimed-payment reconciliation failed:', err.message);
    }
  }

  if (settledHostedSessionForAttempt || settledPaymentIntentForAttempt || expiredHostedSessionForAttempt) {
    try {
      const {
        markAttemptSettledForSession,
        markAttemptSettledByPaymentIntent,
        markAttemptUnclaimedForSession,
        markAttemptUnclaimedByPaymentIntent,
        expireCurrentAttemptForSession,
      } = require('./paymentLinkService');
      // A spent session that settled no booking must not leave an ACTIVE
      // attempt (and its hold) behind. Close it first; reconciliation decides
      // the refund independently.
      if (settledHostedSessionForAttempt) {
        if (unclaimedPayment) {
          await markAttemptUnclaimedForSession(
            settledHostedSessionForAttempt,
            unclaimedPayment.reason || 'PAYMENT_UNCLAIMED',
          );
        } else {
          await markAttemptSettledForSession(settledHostedSessionForAttempt);
        }
      }
      if (settledPaymentIntentForAttempt) {
        if (unclaimedPayment) {
          await markAttemptUnclaimedByPaymentIntent(
            settledPaymentIntentForAttempt,
            unclaimedPayment.reason || 'PAYMENT_UNCLAIMED',
          );
        } else {
          await markAttemptSettledByPaymentIntent(settledPaymentIntentForAttempt);
        }
      }
      if (expiredHostedSessionForAttempt) {
        await expireCurrentAttemptForSession(expiredHostedSessionForAttempt);
      }
    } catch (err) {
      console.error('[Stripe] Hosted payment-attempt reconciliation failed:', err.message);
    }
  }

  // ── Multi-tour combo oversold: refund the whole PaymentIntent ───────
  if (comboOversold) {
    notifyAdmin({
      type: 'REFUND_NEEDS_ATTENTION',
      title: 'December Combo Oversold — Refunding',
      message: `Combo group ${comboOversold.groupId} could not be fulfilled at payment settlement; refunding ${comboOversold.total} ${comboOversold.currency}.`,
      data: { groupId: comboOversold.groupId, paymentIntentId: comboOversold.paymentIntentId },
    }).catch(() => {});

    createRefund(comboOversold.paymentIntentId)
      .then((refund) => {
        console.log(` Refunded oversold combo group ${comboOversold.groupId}: ${refund.id}`);
      })
      .catch((err) => {
        console.error(`[Oversold] Combo group ${comboOversold.groupId} could not be refunded: ${err.message}`);
        notifyAdmin({
          type: 'REFUND_NEEDS_ATTENTION',
          title: 'Oversold Combo Refund Pending',
          message: `Combo group ${comboOversold.groupId} was oversold but the Stripe refund failed: ${err.message}`,
          data: { groupId: comboOversold.groupId, paymentIntentId: comboOversold.paymentIntentId },
        }).catch(() => {});
      });
  }

  // ── Oversold offer capacity: refund immediately ─────────────────────
  // The booking was cancelled inside the transaction; money must go back
  // to the customer. Best-effort: failures are logged so an operator can
  // follow up, but they never affect the already-committed booking state.
  for (const booking of oversoldBookings) {
    // Ops record only. The supplier was never told this reservation existed —
    // the offer sold out before a ticket was issued — so there is nothing for
    // them to act on. Recorded before the refund resolves so the cancellation
    // survives a slow Stripe call.
    notifyAdminBookingCancelled(booking, {
      origin: 'SYSTEM',
      reason: 'the offer sold out before the payment settled',
      refundStatus: 'PENDING',
      refundAmount: Number(booking.grossAmount) || 0,
    }).catch(() => {});

    createRefund(booking.stripePaymentIntentId)
      .then((refund) => {
        console.log(` Refunded oversold booking ${booking.id}: ${refund.id}`);
        enqueueEmail({
          type: 'refund-completed',
          bookingId: booking.id,
          data: { refundReference: refund.id, refundedAt: new Date().toISOString() },
        }).catch(() => {});
      })
      .catch((err) => {
        console.error(`[Oversold] Booking ${booking.id} cancelled but refund failed: ${err.message}`);
        notifyAdmin({
          type: 'REFUND_NEEDS_ATTENTION',
          title: 'Oversold Offer Refund Pending',
          message: `Booking #${booking.bookingNumber} was cancelled (offer capacity exceeded) but the Stripe refund failed: ${err.message}`,
          data: { bookingId: booking.id, paymentIntentId: booking.stripePaymentIntentId },
        }).catch(() => {});
      });
  }

  // ── Expired Checkout Sessions: cancelled bookings ──────────────────────
  // The booking was cancelled inside the transaction; these side effects run
  // only after the commit. Fire-and-forget like the settlement notifications.
  for (const booking of cancelledBookings) {
    enqueueNotification({
      userId: booking.customerId,
      type: 'BOOKING_CANCELLED',
      title: 'Booking Not Completed',
      message: `Your booking for "${booking.tour?.title || 'the tour'}" was cancelled because payment was not completed. You can rebook anytime.`,
      data: { bookingId: booking.id },
    }).catch((err) => console.error('[Webhook] Cancellation notification failed:', err.message));

    enqueueEvent({
      name: 'booking.expired',
      userId: booking.customerId,
      resource: 'Booking',
      resourceId: booking.id,
      properties: { tourId: booking.tourId, reason: 'checkout session expired', source: 'stripe' },
    }).catch(() => {});

    notifyAdminBookingCancelled(booking, {
      origin: 'SYSTEM',
      reason: 'the checkout session expired before payment completed',
      refundStatus: 'NOT_APPLICABLE',
      refundAmount: 0,
    }).catch(() => {});
  }

  // ── Failed payments: notify the customer once, after commit ───────────
  for (const booking of failedPaymentBookings) {
    enqueueNotification({
      userId: booking.customerId,
      type: 'BOOKING_CANCELLED',
      title: 'Payment Failed',
      message: `We couldn't process your payment for "${booking.tour?.title || 'the tour'}". No charge was made — you can rebook anytime.`,
      data: { bookingId: booking.id },
    }).catch((err) => console.error('[Webhook] Payment-failed notification error:', err.message));

    sendWebSocketNotification(booking.customerId, {
      type: 'BOOKING_CANCELLED',
      userId: booking.customerId,
      title: 'Payment Failed',
      message: `We couldn't process your payment for "${booking.tour?.title || 'the tour'}". No charge was made — you can rebook anytime.`,
      data: { bookingId: booking.id },
    }).catch((err) => console.warn('[stripe] payment-failed socket notify error:', err.message));

    enqueueEmail({ type: 'payment-unsuccessful', bookingId: booking.id })
      .catch((err) => console.error('[Email] payment-unsuccessful failed:', err.message));

    // A declined card cancels the pay-now booking inside the transaction. The
    // customer gets the "no charge was made" email above; the supplier gets
    // nothing, because they were never told this booking existed — their
    // relationship starts at payment. Ops still records it: "my card was
    // declined, did my booking go through?" is a support question, and a
    // cancellation with no record anywhere is how an agent rebuilds the
    // timeline from logs. Guarded on the committed status so a transient
    // decline that left the booking alive is never recorded as a cancellation.
    if (booking.status === 'CANCELLED') {
      notifyAdminBookingCancelled(booking, {
        origin: 'SYSTEM',
        reason: 'the card payment was declined',
        refundStatus: 'NOT_APPLICABLE',
        refundAmount: 0,
      }).catch(() => {});
    }
  }

  // ── External refunds reconciled via webhook ───────────────────────────
  // Money was returned outside the app (Stripe dashboard, dispute outcome).
  // Fire-and-forget notifications; the DB state is already committed above.
  for (const booking of refundedBookings) {
    enqueueEmail({
      type: 'refund-completed',
      bookingId: booking.id,
      data: { refundedAt: new Date().toISOString() },
    }).catch((err) => console.error('[Email] refund-completed (external) failed:', err.message));

    notifyAdmin({
      type: 'REFUND_NEEDS_ATTENTION',
      title: 'External Refund Recorded',
      message: `Booking #${booking.bookingNumber} was refunded via Stripe and marked REFUNDED. Supplier payout was cancelled.`,
      data: { bookingId: booking.id, supplierId: booking.tour?.supplierId },
    }).catch(() => {});
  }

  // ── GA4: reverse purchases with a `refund` event ─────────────────────
  // Covers every refund the charge.refunded webhook observed — app-initiated
  // (customer/supplier cancel, admin, cleanup retry) and out-of-band. The value
  // is the triggering refund's own amount, matched to the purchase by
  // transaction_id. The service no-ops without analytics consent.
  for (const { booking, value } of gaRefundBookings) {
    const { sendRefund } = require('./ga4Measurement');
    sendRefund(booking, { value });
  }

  // ── Chargeback disputes: alert so an operator can respond ─────────────
  for (const booking of disputedBookings) {
    notifyAdmin({
      type: 'REFUND_NEEDS_ATTENTION',
      title: 'Stripe Chargeback — Action Required',
      message: `A chargeback was filed for booking #${booking.bookingNumber} (${booking.tour?.title || 'tour'}). Funds are frozen pending the dispute outcome.`,
      data: { bookingId: booking.id, supplierId: booking.tour?.supplierId },
    }).catch(() => {});

    // Only a LOST dispute returns money to the customer (the row is flipped to
    // REFUNDED in charge.dispute.closed); a won dispute leaves it SUCCEEDED. A
    // chargeback is not a refund, so no charge.refunded event accompanies it —
    // report it here.
    if (booking.paymentStatus === 'REFUNDED') {
      const { sendRefund } = require('./ga4Measurement');
      sendRefund(booking);
    }
  }

  // ── Booking modification top-up settled: notify both parties ──────────
  if (modifyApplied) {
    const { notifyModificationApplied } = require('./bookingModify');
    if (modifyApplied.applied && modifyApplied.payload) {
      notifyModificationApplied(modifyApplied.bookingId, modifyApplied.payload).catch((err) =>
        console.error('[Webhook] booking-modify notifications failed:', err.message)
      );
    } else if (modifyApplied.refundRequired && modifyApplied.paymentIntentId) {
      createRefund(modifyApplied.paymentIntentId)
        .then((refund) => {
          console.log(`[Webhook] Auto-refunded failed top-up ${modifyApplied.paymentIntentId}: ${refund.id}`);
          enqueueEmail({
            type: 'refund-completed',
            bookingId: modifyApplied.bookingId,
            data: { refundReference: refund.id, refundedAt: new Date().toISOString() },
          }).catch(() => {});
        })
        .catch((err) =>
          console.error('[Webhook] Failed top-up auto-refund errored:', err.message)
        );
    }
  }

  return { success: true, message: 'Event processed' };
}

/**
 * Handle successful payment
 *
 * @param {object} paymentIntent - Stripe PaymentIntent object
 * @param {object} [tx] - Optional Prisma transaction client.
 *   When provided, all DB operations use this client (called from
 *   within the parent transaction in processStripeWebhook).
 *   When omitted, creates its own transaction (standalone call).
 * @returns {Promise<Array>} Array of booking records (for side effects)
 */
/**
 * Mark a Stripe-linked sale paid from a payment_intent.succeeded or
 * checkout.session.completed event. Idempotent; a no-op when no sale matches.
 */
async function reconcileStripeSaleLink(tx, event) {
  // Unit tests (and any caller outside a real transaction) may not carry the
  // sale model; a webhook must never fail because of this side update.
  if (!tx || !tx.sale || typeof tx.sale.findFirst !== 'function') return;
  try {
  const object = event?.data?.object || {};
  let paymentIntentId = null;
  let paymentLinkId = null;
  let customerName = null;
  let customerEmail = null;
  let amountCents = null;
  let paidAt = null;

  if (event.type === 'payment_intent.succeeded') {
    paymentIntentId = object.id || null;
    const charge = object.charges?.data?.[0];
    customerName = charge?.billing_details?.name || null;
    customerEmail = object.receipt_email || charge?.billing_details?.email || null;
    amountCents = object.amount_received ?? object.amount ?? null;
    paidAt = object.created ? new Date(object.created * 1000) : new Date();
  } else if (event.type === 'checkout.session.completed') {
    if (!['paid', 'no_payment_required'].includes(object.payment_status)) return;
    paymentIntentId = typeof object.payment_intent === 'string' ? object.payment_intent : object.payment_intent?.id || null;
    paymentLinkId = typeof object.payment_link === 'string' ? object.payment_link : object.payment_link?.id || null;
    customerName = object.customer_details?.name || null;
    customerEmail = object.customer_details?.email || object.customer_email || null;
    amountCents = object.amount_total ?? null;
    paidAt = object.created ? new Date(object.created * 1000) : new Date();
  }

  const OR = [];
  if (paymentIntentId) OR.push({ stripePaymentIntentId: paymentIntentId });
  if (paymentLinkId) OR.push({ stripePaymentLinkId: paymentLinkId });
  if (OR.length === 0) return;

  const sale = await tx.sale.findFirst({ where: { OR } });
  if (!sale || sale.stripePaymentStatus === 'PAID') return;

  const data = {
    stripePaymentStatus: 'PAID',
    stripePaidAt: paidAt,
    stripeCheckedAt: new Date(),
  };
  if (!sale.stripePaymentIntentId && paymentIntentId) data.stripePaymentIntentId = paymentIntentId;
  if (amountCents != null) data.stripeAmountUsd = (amountCents / 100).toFixed(2);
  if (customerName && (!sale.customerName || sale.customerName === 'Awaiting payment details')) {
    data.customerName = customerName;
  }
  if (customerEmail && !sale.customerEmail) data.customerEmail = customerEmail;

  await tx.sale.update({ where: { id: sale.id }, data });
  } catch (error) {
    console.warn('[sale] Stripe link reconcile skipped:', error.message);
  }
}

async function handlePaymentSucceeded(paymentIntent, tx = null) {
  const bookingIds = paymentIntent.metadata?.bookingIds?.split(',') || [];
  let bookings;
  const oversoldBookings = [];

  // A payment intent that has not actually succeeded must never settle a
  // booking. Stripe can deliver redirect/async events with a non-final status;
  // the webhook caller also checks session.payment_status where applicable.
  if (paymentIntent?.status && paymentIntent.status !== 'succeeded') {
    return { bookings: [], oversold: [] };
  }

  // Amount and currency are part of settlement, not just metadata. A stale or
  // mis-scoped PaymentIntent must not confirm a booking for a different total.
  const expectedAmount = Number.isInteger(Number(paymentIntent?.amount))
    ? Number(paymentIntent.amount)
    : null;
  const expectedCurrency = paymentIntent?.currency
    ? String(paymentIntent.currency).toUpperCase()
    : null;

  const dbWork = async (client) => {
    const candidateOr = [
      ...(bookingIds.length > 0 ? [{ id: { in: bookingIds } }] : []),
      { stripePaymentIntentId: paymentIntent.id },
    ];
    // One PaymentIntent can cover a multi-tour cart, so an exact per-booking
    // amount guard would refuse to settle every cart. Read the unsettled
    // candidates first and verify the PaymentIntent total against either the
    // one booking or the sum of the whole cart.
    const settlementCandidates = typeof client.booking?.findMany === 'function'
      ? (await client.booking.findMany({
        where: {
          OR: candidateOr,
          paymentStatus: { in: ['PENDING', 'PROCESSING'] },
        },
        select: {
          id: true,
          grossAmount: true,
          currency: true,
          paymentTiming: true,
          status: true,
          travelDate: true,
          selectedTime: true,
          tour: { select: { bookingAndTickets: true } },
        },
      })) || []
      // Legacy transaction mocks predate the candidate query.
      : [];

    // Pay-later settlement is bounded by the activity start, not by the
    // date-only travelDate. A 6pm activity booked for pay-later may legitimately
    // complete its 3DS challenge at 9am the same day; a date-only activity
    // starts at local midnight and is already past. Resolve the exact instant
    // first, then exclude genuinely late rows from BOTH settlement paths.
    const now = new Date();
    const tooLateIds = settlementCandidates
      .filter((b) => {
        if (b.paymentTiming !== 'later') return false;
        const start = activityStartExactUtc(
          parseBlob(b.tour?.bookingAndTickets) || {},
          b.travelDate,
          b.selectedTime,
        );
        return !start || Number.isNaN(start.getTime()) || now.getTime() >= start.getTime();
      })
      .map((b) => b.id);
    const notTooLate = tooLateIds.length > 0 ? { NOT: { id: { in: tooLateIds } } } : {};

    // The amount check must cover exactly the rows this event may settle. If a
    // cart contains a terminal or already-started row, the remaining sum no
    // longer matches the PaymentIntent and we refuse the whole settlement: the
    // webhook then routes the full charge to reconciliation rather than
    // silently keeping the unfulfilled portion.
    const settlementForAmount = settlementCandidates.filter((b) => {
      if (tooLateIds.includes(b.id)) return false;
      return b.status === 'PENDING'
        || (b.paymentTiming === 'later' && b.status === 'CONFIRMED');
    });
    let amountMatches = true;
    const amountGuard = {
      ...(expectedCurrency ? { currency: expectedCurrency } : {}),
    };
    if (settlementForAmount.length === 1) {
      const only = settlementForAmount[0];
      const cents = Math.round(Number(only.grossAmount) * 100);
      if (
        (expectedAmount !== null && cents !== expectedAmount)
        || (expectedCurrency && String(only.currency || '').toUpperCase() !== expectedCurrency)
      ) {
        amountMatches = false;
      } else if (expectedAmount !== null) {
        amountGuard.grossAmount = only.grossAmount;
      }
    } else if (settlementForAmount.length > 1) {
      const totalCents = settlementForAmount.reduce(
        (sum, b) => sum + Math.round(Number(b.grossAmount) * 100),
        0,
      );
      const currenciesMatch = settlementForAmount.every(
        (b) => String(b.currency || '').toUpperCase() === expectedCurrency,
      );
      if (
        (expectedAmount !== null && totalCents !== expectedAmount)
        || (expectedCurrency && !currenciesMatch)
      ) {
        amountMatches = false;
      }
    } else {
      // No settleable candidate row was readable (or legacy mock client): keep
      // the strict single-booking guard so a mis-scoped intent cannot settle.
      if (expectedAmount !== null && expectedAmount > 0) {
        amountGuard.grossAmount = expectedAmount / 100;
      }
    }

    if (!amountMatches) {
      console.warn(`[Stripe] Refusing settlement for ${paymentIntent.id}: amount/currency does not match persisted booking totals`);
      return;
    }

    // Try to find bookings by metadata.bookingIds (main flow: bookings exist before PI)
    if (bookingIds.length > 0) {
      const updatedBookings = await client.booking.updateMany({
        where: {
          id: { in: bookingIds },
          stripePaymentIntentId: paymentIntent.id,
          // Still-unsettled bookings may be paid out:
          //  - normal flow: status PENDING until the webhook settles it
          //  - reserve-now-pay-later: status CONFIRMED from creation but
          //    paymentStatus stays PENDING until the deferred charge lands.
          // Terminal bookings are never resurrected by a late webhook: only a
          // PENDING booking, or a still-unpaid CONFIRMED pay-later booking,
          // may be settled. CANCELLED/COMPLETED/NO_SHOW/REFUNDED are excluded.
          paymentStatus: { in: ['PENDING', 'PROCESSING'] },
          ...notTooLate,
          OR: [
            { status: 'PENDING', paymentTiming: { not: 'later' } },
            { status: 'PENDING', paymentTiming: 'later' },
            { status: 'CONFIRMED', paymentTiming: 'later' },
          ],
          ...amountGuard,
        },
        data: {
          status: 'CONFIRMED',
          paymentStatus: 'SUCCEEDED',
          paidAt: new Date(),
          // Customer completed the deferred payment manually (3DS / card
          // update) or the sweep auto-charged — either way the manual-action
          // hold and the hosted-link hold are no longer needed.
          requiresPaymentActionAt: null,
          paymentLinkHoldAt: null,
          recoveryClosedAt: new Date(),
          recoveryClosedReason: 'PAYMENT_SETTLED',
        }
      });

      console.log(` Updated ${updatedBookings.count} bookings to CONFIRMED`);

      if (updatedBookings.count > 0) {
        bookings = await client.booking.findMany({
          where: { id: { in: bookingIds } },
          include: {
            customer: true,
            tour: { include: { supplier: true } }
          }
        });
      }
    }

    // Fallback: find expedition booking by stripePaymentIntentId
    // (booking was created after PI confirmation, metadata updated async)
    if (!bookings || bookings.length === 0) {
      // Match PENDING *and* PROCESSING: TRAVIO checkouts create bookings with
      // paymentStatus PROCESSING, Expedition uses PENDING. Reserve-now-pay-later
      // bookings are CONFIRMED from creation but stay PENDING payment-wise until
      // the deferred charge lands, so they are matched here too. A booking that
      // is still awaiting settlement is confirmable.
      const updated = await client.booking.updateMany({
        where: {
          stripePaymentIntentId: paymentIntent.id,
          paymentStatus: { in: ['PENDING', 'PROCESSING'] },
          ...notTooLate,
          OR: [
            { status: 'PENDING', paymentTiming: { not: 'later' } },
            { status: 'PENDING', paymentTiming: 'later' },
            { status: 'CONFIRMED', paymentTiming: 'later' },
          ],
          ...amountGuard,
        },
        data: {
          status: 'CONFIRMED',
          paymentStatus: 'SUCCEEDED',
          paidAt: new Date(),
          requiresPaymentActionAt: null,
          paymentLinkHoldAt: null,
          recoveryClosedAt: new Date(),
          recoveryClosedReason: 'PAYMENT_SETTLED',
        }
      });

      if (updated.count > 0) {
        console.log(` Updated ${updated.count} expedition bookings to CONFIRMED`);
        bookings = await client.booking.findMany({
          where: { stripePaymentIntentId: paymentIntent.id },
          include: {
            customer: true,
            tour: { include: { supplier: true } }
          }
        });
      }
    }

    if (!bookings || bookings.length === 0) {
      console.log(' No bookings found for payment intent:', paymentIntent.id);
      return;
    }

    // Manual-confirmation tours: the money is captured but the booking must NOT
    // be auto-confirmed — it stays PENDING (paid) until the supplier accepts it
    // via the dashboard. The updateMany above claimed the rows as CONFIRMED, so
    // re-hold the manual ones here (same transaction).
    const manualHoldIds = (bookings || [])
      .filter((b) => (parseBlob(b.tour?.bookingAndTickets) || {}).instantConfirmation === false)
      .map((b) => b.id);
    if (manualHoldIds.length > 0) {
      const reverted = await client.booking.updateMany({
        where: { id: { in: manualHoldIds } },
        data: { status: 'PENDING' },
      });
      console.log(` ${reverted.count} booking(s) held PENDING for manual confirmation`);
      for (const b of bookings) {
        if (manualHoldIds.includes(b.id)) b.status = 'PENDING';
      }
    }

    // Take every offer lock this payment touches up front, in id order, so two
    // payments that span the same pair of offers can never take them in
    // opposite orders and deadlock. syncOfferSeats() below re-acquires each one
    // — a no-op now that this transaction holds it.
    const offerIdsToLock = [...new Set(
      bookings.map((b) => b.appliedOfferId).filter(Boolean)
    )].sort();
    for (const offerId of offerIdsToLock) {
      await lockOffer(client, offerId);
    }

    for (const booking of bookings) {
      const manualHold = manualHoldIds.includes(booking.id);
      await client.notification.create({
        data: {
          userId: booking.customerId,
          type: manualHold ? 'BOOKING_AWAITING_CONFIRMATION' : 'BOOKING_CONFIRMED',
          title: manualHold ? 'Payment received — awaiting confirmation' : 'Booking Confirmed',
          message: manualHold
            ? `Your payment for "${booking.tour.title}" was received. The tour provider will confirm your booking shortly.`
            : `Your booking for "${booking.tour.title}" has been confirmed!`,
          data: { bookingId: booking.id }
        }
      });

      // Real-time push to the customer's open tabs/devices (socket room
      // `user:{id}`) so the bookings badge + notification bell update
      // instantly instead of waiting for the next client poll.
      sendWebSocketNotification(booking.customerId, {
        type: manualHold ? 'BOOKING_AWAITING_CONFIRMATION' : 'BOOKING_CONFIRMED',
        userId: booking.customerId,
        title: manualHold ? 'Payment received — awaiting confirmation' : 'Booking Confirmed',
        message: manualHold
          ? `Your payment for "${booking.tour.title}" was received. The tour provider will confirm your booking shortly.`
          : `Your booking for "${booking.tour.title}" has been confirmed!`,
        data: { bookingId: booking.id }
      }).catch((err) => console.warn('[stripe] booking socket notify failed:', err.message));

      await client.notification.create({
        data: {
          userId: booking.tour.supplierId,
          type: 'BOOKING_CONFIRMED',
          title: 'New Booking Received',
          message: `You have a new booking for "${booking.tour.title}"`,
          data: { bookingId: booking.id }
        }
      });

      // Real-time push to the supplier's open tabs/devices (socket room
      // `user:{id}`) so their notification bell updates instantly instead of
      // waiting for the next client poll (mirror of the customer push above).
      sendWebSocketNotification(booking.tour.supplierId, {
        type: 'BOOKING_CONFIRMED',
        userId: booking.tour.supplierId,
        title: 'New Booking Received',
        message: `You have a new booking for "${booking.tour.title}"`,
        data: { bookingId: booking.id }
      }).catch((err) => console.warn('[stripe] booking supplier socket notify failed:', err.message));

      await client.supplierProfile.update({
        where: { userId: booking.tour.supplierId },
        data: {
          totalBookings: { increment: 1 },
          totalEarnings: { increment: booking.supplierPayout }
        }
      });

      await client.tour.update({
        where: { id: booking.tourId },
        data: {
          totalBookings: { increment: 1 },
          totalRevenue: { increment: booking.grossAmount }
        }
      });

      if (booking.appliedOfferId) {
        // The booking was just marked SUCCEEDED above, inside this transaction,
        // so this count includes it. Locking the offer first is what makes the
        // cap check safe: concurrent confirmations of the same offer queue here
        // instead of each counting from its own snapshot.
        const { seats, offer } = await syncOfferSeats(booking.appliedOfferId, client);
        const overCapacity = Boolean(
          offer
          && offer.capacityType === 'CAPPED'
          // A CAPPED offer with no maxSpots has no cap. The old conditional
          // UPDATE compared against NULL and matched nothing, which revoked
          // every booking on such an offer.
          && offer.maxSpots != null
          && seats > offer.maxSpots
        );

        if (overCapacity) {
          // The offer sold out between checkout and payment. Revoke the
          // booking and refund so the customer never pays for a discount
          // that no longer exists (refund is issued after commit).
          await client.booking.update({
            where: { id: booking.id },
            data: {
              status: 'CANCELLED',
              paymentStatus: 'FAILED',
              paidAt: null,
              cancellationReason: 'Offer capacity was exhausted before payment could be confirmed',
              cancelledAt: new Date(),
            },
          });
          // The seat we just counted belongs to the booking we revoked, so
          // recount rather than leaving it consumed.
          await syncOfferSeats(booking.appliedOfferId, client);
          oversoldBookings.push(booking);
          bookings = bookings.filter((b) => b.id !== booking.id);
          continue;
        }
      }

      // Finance v2: no per-booking Payout rows are created here anymore.
      // Bookings start with payoutStatus PENDING; the earnings-eligibility
      // sweep flips them to ELIGIBLE after travel date, and immutable ledger
      // Payout rows are only written when a supplier payout request completes.
    }
  };

  if (tx) {
    await dbWork(tx);
  } else {
    await prisma.$transaction(dbWork);
  }

  // Standalone settle (pay-later sweep, admin "charge now", booking cleanup):
  // there is no outer webhook to run the post-commit notifications, so run
  // them here for the bookings this call claimed. When `tx` is provided the
  // caller (processStripeWebhook) owns that step after ITS transaction
  // commits, so we must not fire twice.
  if (!tx && bookings && bookings.length > 0) {
    notifyBookingsSettled(bookings, { paymentIntentId: paymentIntent.id, source: 'system' });
  }

  return { bookings: bookings || [], oversold: oversoldBookings };
}

/**
 * Handle failed payment
 *
 * @param {object} paymentIntent - Stripe PaymentIntent object
 * @param {object} [tx] - Optional Prisma transaction client
 */
async function handlePaymentFailed(paymentIntent, tx = null) {
  const bookingIds = paymentIntent.metadata.bookingIds?.split(',') || [];
  const client = tx || prisma;

  // A failed deferred charge does NOT cancel a reserve-now-pay-later
  // reservation. The sweep owns that decision: it retries transient declines
  // and eventually escalates to a manual payment action, while the activity is
  // still ahead. Cancelling here would turn a retryable decline into a lost
  // booking (and a false "no charge was made" email while the sweep may still
  // be attempting the original PaymentIntent).
  const payableNowWhere = {
    paymentStatus: { in: ['PENDING', 'PROCESSING'] },
    paymentTiming: { not: 'later' },
    OR: [{ status: 'PENDING' }],
  };

  if (bookingIds.length > 0) {
    const failed = await client.booking.updateMany({
      where: {
        id: { in: bookingIds },
        stripePaymentIntentId: paymentIntent.id,
        ...payableNowWhere,
      },
      data: {
        status: 'CANCELLED',
        paymentStatus: 'FAILED',
        cancellationReason: 'Payment failed',
        cancelledAt: new Date()
      }
    });

    console.log(` Marked ${failed.count} pay-now booking(s) as CANCELLED due to payment failure`);
    return { success: true, message: `${failed.count} bookings cancelled` };
  }

  // Fallback: find expedition booking by stripePaymentIntentId
  const updated = await client.booking.updateMany({
    where: {
      stripePaymentIntentId: paymentIntent.id,
      ...payableNowWhere,
    },
    data: {
      status: 'CANCELLED',
      paymentStatus: 'FAILED',
      cancellationReason: 'Payment failed',
      cancelledAt: new Date()
    }
  });

  if (updated.count > 0) {
    console.log(` Marked ${updated.count} pay-now booking(s) as CANCELLED due to payment failure`);
  }

  return { success: true, message: `${updated.count} bookings cancelled` };
}

/**
 * Verify Stripe webhook signature
 */
function verifyWebhookSignature(payload, signature, endpointSecret) {
  try {
    return getStripe().webhooks.constructEvent(payload, signature, endpointSecret);
  } catch (error) {
    console.error(' Webhook signature verification failed:', error.message);
    throw new Error('Invalid webhook signature');
  }
}

module.exports = {
  getStripe,
  createPaymentIntent,
  createCustomCheckoutPaymentIntent,
  createStripeCustomer,
  ensureStripeCustomer,
  createCustomerSession,
  createCheckoutSession,
  resolveSessionBookingIds,
  createRefund,
  findExistingRefund,
  describeUnbookedPayment,
  refundIdempotencyKey,
  cancelPaymentIntent,
  calculateCommission,
  processStripeWebhook,
  handlePaymentSucceeded,
  handlePaymentFailed,
  notifyBookingsSettled,
  verifyWebhookSignature,
};