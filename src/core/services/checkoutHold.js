const prisma = require('./prismaClient');
const { evaluateBookingAvailability, travelerCount, parseBlob } = require('./availabilityCore');
const { generateBookingNumber } = require('./bookingHelpers');
const { resolvePickupSelection, normalizePickupSnapshot } = require('./geoUtils');
const { canonicalEmail } = require('./bookingEmail');
const {
  reserveSuperSaleRewardForDraft,
  releaseSuperSaleRewardForDraft,
  finalizeSuperSaleRewardForDraft,
} = require('../../brands/ghana/superSaleReward');

const HOLD_MINUTES = parseInt(process.env.CHECKOUT_HOLD_MINUTES, 10) || 30;

/**
 * Acquire an atomic seat hold for a pay-now checkout.
 *
 * Runs inside a serializable transaction that locks the Tour row (same
 * serialization point used by every other write path). The hold occupies
 * capacity via `evaluateBookingAvailability` (hold-aware) so no concurrent
 * checkout can oversell the same seats.
 *
 * Returns { ok: true, draftId, expiresAt } on success.
 * Returns { ok: false, reason } when capacity is unavailable or the customer
 * already has an active hold for the same slot.
 */
async function acquireHold({
  customerId,
  // Canonical contact email. For a guest this is the only identity; for a
  // signed-in customer it lets an account hold supersede a guest hold created
  // earlier with the same address (and vice versa) instead of leaving two
  // holds on one slot.
  contactEmail = null,
  // Guest checkout: the contact captured at checkout when there is no account.
  // `customerId` is null in that case and the guest's email is what scopes the
  // hold — two different guests on the same slot must not collide, and one
  // guest retrying must supersede their own hold, not someone else's.
  guest = null,
  tourId,
  tour,
  travelDate,
  selectedTime,
  travelers,
  payload,
  pricing,
  commission,
  source,
  bookingPrefix,
  clientOrigin,
  optionId,
  optionScope,
  // Multi-tour combo checkout: the CheckoutGroup this hold belongs to.
  groupId = null,
}) {
  const seats = travelerCount(travelers);
  const normalizedContact = canonicalEmail(contactEmail || guest?.email || '');

  // A hold must be attributable to somebody: an account, or a guest the
  // storefront captured a contact for. Without either the "one active hold per
  // customer per slot" rule below would be keyed on nothing.
  if (!customerId && !normalizedContact) {
    throw new Error('A signed-in customer or a guest email is required to hold a spot');
  }

  // Multi-option: resolve the option's id/title + capacity scope. When no
  // option is passed, optId/scope stay null (legacy whole-tour behavior).
  const tourOpts = require('./tourOptions');
  let optId = null;
  let optTitle = null;
  let scope = optionScope || null;
  if (optionId && tour) {
    const resolved = tourOpts.resolveTourOption(tour, optionId);
    optId = resolved.option && resolved.option.id ? resolved.option.id : optionId;
    optTitle = resolved.option ? resolved.option.title || null : null;
    scope = tourOpts.optionScopeFor(tour, optionId) || scope;
  }

  // Resolve the brand once, from the booking source, BEFORE anything is
  // written. The booking prefix must follow from the source — a hardcoded
  // default here is exactly how one storefront's prefix ends up on another
  // storefront's bookings when a caller forgets to pass one.
  const { BRANDS } = require('../../../config/brands');
  const brand =
    Object.values(BRANDS).find((b) => b.source === (source || 'EXPEDITION')) || BRANDS.expedition;

  const draft = await prisma.$transaction(async (tx) => {
    // ── Serialize on the tour row (same lock used by confirmBooking,
    //    override writes, and delete checks). ──────────────────────
    const [locked] = await tx.$queryRawUnsafe(
      `SELECT id FROM "Tour" WHERE id = $1 FOR UPDATE`,
      tourId
    );
    if (!locked) throw new Error('Tour not found');

    // ── Serialize this customer's attempts for this slot ────────────────
    // Two submits in flight at once (double click, a retry while the first
    // request is still open) would otherwise both find no hold, both pass the
    // capacity check and both create one — two seat holds, only one of which
    // can ever be paid. An advisory lock is transaction-scoped and releases
    // on commit/rollback, so it serializes just this customer+slot and takes
    // no row locks that another path could deadlock against.
    const holdKey = `checkout-hold:${normalizedContact || customerId || 'guest:anon'}:${tourId}`
      + `:${new Date(travelDate).toISOString().slice(0, 10)}:${selectedTime || 'any'}`;
    // The ::text cast is required: the lock function returns `void`, and
    // Prisma's $queryRaw cannot deserialize a void column (it fails at
    // runtime, not at review time — which is why this is called out).
    await tx.$queryRawUnsafe(
      'SELECT pg_advisory_xact_lock(hashtext($1)::bigint)::text AS locked',
      holdKey
    );

    // ── Supersede this customer's previous hold for the same slot ──────
    // A retry must never dead-end: cancelling on PayPal, closing the tab, the
    // browser back button or a double submit all leave a HOLDING draft behind,
    // and answering "you already have an active checkout" strands the customer
    // until the hold expires 30 minutes later.
    //
    // The old draft is *replaced*, not reused: it carries the pricing snapshot
    // and provider handles from the previous attempt, and settlement compares
    // the captured amount against that snapshot — a stale one would look like
    // an amount mismatch and be auto-refunded.
    const existingHold = await tx.checkoutDraft.findFirst({
      where: {
        ...(customerId || normalizedContact
          ? {
              OR: [
                ...(customerId ? [{ customerId }] : []),
                ...(normalizedContact
                  ? [
                      { guestEmail: { equals: normalizedContact, mode: 'insensitive' } },
                      { customer: { email: { equals: normalizedContact, mode: 'insensitive' } } },
                    ]
                  : []),
              ],
            }
          : {}),
        tourId,
        travelDate: new Date(travelDate),
        ...(selectedTime ? { selectedTime } : {}),
        status: 'HOLDING',
        expiresAt: { gt: new Date() },
      },
      select: { id: true },
    });

    // ── Capacity check: bookings + other active holds (option-scoped) ──
    // This customer's own hold is excluded so their seats do not block their
    // own retry; it is expired below, once the new hold is ready to be written.
    const evalResult = await evaluateBookingAvailability(
      tx, tour, travelDate, selectedTime, travelers,
      {
        ...(scope ? { optionScope: scope } : {}),
        ...(existingHold ? { excludeDraftId: existingHold.id } : {}),
      }
    );
    if (!evalResult.ok) throw new Error(evalResult.reason);

    // ── Pickup fail-fast: reject an invalid non-deferred selection before a
    //    hold is created, so a bad pickup never gets to the webhook. ──────
    if (payload && payload.pickup && typeof payload.pickup === 'object') {
      const pickupResult = resolvePickupSelection(
        payload.pickup,
        parseBlob(tour.bookingAndTickets) || {}
      );
      if (!pickupResult.ok) throw new Error(pickupResult.error);
    }

    // Retire the previous hold only now: every check that can still reject
    // this attempt has passed, so a validation error above cannot cost the
    // customer a hold they already had.
    if (existingHold) {
      await tx.checkoutDraft.update({
        where: { id: existingHold.id },
        data: { status: 'EXPIRED' },
      });
      // If that superseded hold was using a Super Sale reward, return it to
      // ACTIVE so this retry can use it again.
      await releaseSuperSaleRewardForDraft(tx, existingHold.id);
    }

    const commissionRate = commission.rate;
    const platformCommission = commission.amount;
    const supplierPayout = commission.supplierPayout;

    const draft = await tx.checkoutDraft.create({
      data: {
        customerId,
        // Guest identity: kept on the draft so the recovery sweep and the
        // materialized booking both know who was checking out.
        ...(customerId
          ? {}
          : {
              guestName: guest?.name || null,
              guestEmail: normalizedContact || guest.email,
              guestPhone: guest?.phone || null,
            }),
        tourId,
        travelDate: new Date(travelDate),
        selectedTime: selectedTime || null,
        seats,
        optionId: optId,
        ...(groupId ? { groupId } : {}),
        payload: {
          ...(payload ?? {}),
          _source: source || 'EXPEDITION',
          _bookingPrefix: bookingPrefix || brand.bookingPrefix,
          _clientOrigin: clientOrigin || null,
          ...(optId ? { _optionId: optId, _optionTitle: optTitle } : {}),
        },
        pricing: pricing ?? {},
        commissionRate,
        platformCommission,
        supplierPayout,
        currency: pricing.currency || 'USD',
        expiresAt: new Date(Date.now() + HOLD_MINUTES * 60 * 1000),
        status: 'HOLDING',
      },
    });

    // Super Sale reward: atomically reserve it for this draft. If another
    // checkout already claimed it, roll back the draft (and everything above).
    if (pricing?.superSaleRewardId) {
      const reserved = await reserveSuperSaleRewardForDraft(tx, pricing.superSaleRewardId, draft.id);
      if (!reserved) {
        throw new Error('This Super Sale reward is no longer available. Please refresh and try again.');
      }
    }

    return draft;
  });

  // ── Analytics: the customer started checkout ──────────────────────────
  // The live flow has no cart step, so "checkout started" is the meaningful
  // mid-funnel signal (it also covers the abandoned-checkout drop-off).
  // Written DIRECTLY via eventEmitter (not the queue): hold acquisition is
  // low-volume and queue drops previously removed every `checkout_started`
  // event from the Event table, making the admin funnel show 0.
  try {
    const event = require('./eventEmitter');
    // `brand` was resolved above from the same source — reuse it rather than
    // repeating the lookup, so analytics and the stored prefix cannot diverge.
    event.emit({
      name: `${brand.eventNamespace}.checkout_started`,
      userId: customerId,
      resource: 'Tour',
      resourceId: tourId,
      properties: { tourId, total: pricing?.total ?? null, currency: pricing?.currency || 'USD', source: brand.key },
    });
  } catch { /* analytics is best-effort */ }

  return { ok: true, draftId: draft.id, expiresAt: draft.expiresAt };
}

/**
 * Release a hold (mark EXPIRED). Safe to call on holds that are already
 * expired or paid — idempotent by status guard.
 */
async function releaseHold(draftId, reason = 'expired') {
  const updated = await prisma.checkoutDraft.updateMany({
    where: { id: draftId, status: 'HOLDING' },
    data: { status: reason === 'refunded' ? 'REFUNDED' : 'EXPIRED' },
  });
  if (updated.count > 0) {
    // Return any Super Sale reward this hold was reserving to ACTIVE (or
    // EXPIRED if its own validity window has passed).
    await releaseSuperSaleRewardForDraft(prisma, draftId);
  }
  return updated.count > 0;
}

/**
 * Materialize a hold into a real Booking. Called by the
 * checkout.session.completed webhook.
 *
 * Guarantees:
 *  - Tour is locked FOR UPDATE (serialization point).
 *  - The hold is still status='HOLDING' (guarded updateMany + idempotent).
 *  - Session amount matches the frozen pricing snapshot.
 *  - Capacity is re-verified EXCLUDING the own hold (the hold may count
 *    against capacity that has since shrunk via override writes).
 *    If capacity vanished: release hold, return { ok: false, reason } so
 *    the caller can collect the PI for auto-refund.
 */
async function materializeHold(draftId, session, paymentIntentId, opts = {}) {
  const provider = opts.provider === 'PAYPAL' ? 'PAYPAL' : 'STRIPE';
  let createdBooking = null;
  let oversold = false;

  const draft = await prisma.$transaction(async (tx) => {
    // ── Load draft (guarded: only HOLDING) ─────────────────────
    const draftRecord = await tx.checkoutDraft.findUnique({ where: { id: draftId } });
    if (!draftRecord || draftRecord.status !== 'HOLDING') {
      return null; // Already materialized / expired — idempotent no-op
    }

    // Read source/prefix from draft payload (set by acquireHold). The prefix is
    // never hardcoded here: if a draft predates `_bookingPrefix` or a caller
    // omitted it, derive it from the draft's OWN source so the booking is
    // minted under the storefront that took the payment — not under whichever
    // brand the original author happened to have in mind when writing the
    // default. This is the path that used to produce EXP- numbers on Ghana
    // bookings.
    const { BRANDS } = require('../../../config/brands');
    const source = draftRecord.payload?._source || 'EXPEDITION';
    const brand = Object.values(BRANDS).find((b) => b.source === source) || BRANDS.expedition;
    const bookingPrefix = draftRecord.payload?._bookingPrefix || brand.bookingPrefix;

    // ── Lock the tour ──────────────────────────────────────────
    const [locked] = await tx.$queryRawUnsafe(
      `SELECT id FROM "Tour" WHERE id = $1 FOR UPDATE`,
      draftRecord.tourId
    );
    if (!locked) throw new Error('Tour not found');

    // ── Amount guard ───────────────────────────────────────────
    // Compare both the amount and the currency. Amount alone cannot tell a USD
    // charge from a GHS one, and a second provider makes that distinction real
    // rather than theoretical.
    const expectedCents = Math.round(Number(draftRecord.pricing.total) * 100);
    if (session.amount_total && session.amount_total !== expectedCents) {
      throw new Error(`Amount mismatch: expected ${expectedCents}, got ${session.amount_total}`);
    }
    const expectedCurrency = String(draftRecord.currency || draftRecord.pricing?.currency || 'USD').toUpperCase();
    if (session.currency && String(session.currency).toUpperCase() !== expectedCurrency) {
      throw new Error(`Currency mismatch: expected ${expectedCurrency}, got ${session.currency}`);
    }
    if (provider === 'PAYPAL' && !opts.captureId) {
      throw new Error('PayPal settlement requires a capture id');
    }

    // ── Capacity re-check: exclude this hold ───────────────────
    // The hold already reserved seats, but if a supplier shrunk capacity
    // during the hold window the booking would exceed the new ceiling.
    const tourRecord = await tx.tour.findUnique({
      where: { id: draftRecord.tourId },
      include: { supplier: { include: { supplierProfile: true } } },
    });

    // Multi-option hold: resolve the option title + capacity scope so the
    // materialization capacity re-check and the created booking both know it.
    let materializedOptionId = draftRecord.optionId || null;
    let materializedOptionTitle = null;
    let materializedScope = null;
    if (draftRecord.optionId) {
      const tourOpts = require('./tourOptions');
      const resolved = tourOpts.resolveTourOption(tourRecord, draftRecord.optionId);
      materializedOptionId = resolved.option && resolved.option.id ? resolved.option.id : draftRecord.optionId;
      materializedOptionTitle = resolved.option ? resolved.option.title || null : (draftRecord.payload?._optionTitle || null);
      materializedScope = tourOpts.optionScopeFor(tourRecord, draftRecord.optionId) || null;
    } else if (draftRecord.payload?._optionId) {
      materializedOptionId = draftRecord.payload._optionId;
      materializedOptionTitle = draftRecord.payload._optionTitle || null;
    }
    const evalResult = await evaluateBookingAvailability(
      tx, tourRecord, draftRecord.travelDate, draftRecord.selectedTime,
      draftRecord.payload.travelers,
      {
        excludeDraftId: draftId,
        ...(materializedScope ? { optionScope: materializedScope } : {}),
      }
    );
    if (!evalResult.ok) {
      // Capacity gone — release hold, return false so caller refunds.
      await tx.checkoutDraft.update({
        where: { id: draftId },
        data: { status: 'EXPIRED' },
      });
      oversold = true;
      return null;
    }

    // ── Create the Booking ─────────────────────────────────────
    const bookingNumber = await generateBookingNumber(bookingPrefix);
    // Resolve + normalize the pickup snapshot through the SAME canonical path
    // as pay-later (resolvePickupSelection) — not the raw client payload — so
    // "pickup later" always carries pickupLater/status and invalid selections
    // can never be stored. Degrades to `deferred` if the config changed.
    const pickupSnapshot = normalizePickupSnapshot(
      draftRecord.payload.pickup || null,
      parseBlob(tourRecord.bookingAndTickets) || {}
    );
    // Guest checkout: no account on the draft, so the contact record rides
    // as a BookingGuest (the same record a supplier-created walk-in uses).
    //
    // Create the guest first and pass its scalar `guestId` into the booking.
    // Passing `customerId` (even when null) together with a nested `guest`
    // write makes Prisma select the *unchecked* create input, which has no
    // `guest` relation and fails with `Unknown argument 'guest'`. That bug
    // charged guest checkouts without ever materialising their booking.
    let guestId = null;
    if (!draftRecord.customerId) {
      const guest = await tx.bookingGuest.create({
        data: {
          name: draftRecord.guestName || draftRecord.payload?.leadTraveler?.name || 'Guest',
          email: draftRecord.guestEmail || draftRecord.payload?.leadTraveler?.email || null,
          phone: draftRecord.guestPhone || draftRecord.payload?.leadTraveler?.phone || null,
        },
        select: { id: true },
      });
      guestId = guest.id;
    }

    const booking = await tx.booking.create({
      data: {
        bookingNumber,
        customerId: draftRecord.customerId,
        guestId,
        tourId: draftRecord.tourId,
        source,
        ...(materializedOptionId ? { optionId: materializedOptionId, optionTitle: materializedOptionTitle } : {}),
        clientOrigin: draftRecord.payload?._clientOrigin || null,
        status: 'CONFIRMED',
        paymentStatus: 'SUCCEEDED',
        paidAt: new Date(),
        // GA4 attribution forwarded from the checkout draft (see confirmBooking).
        gaClientId: typeof draftRecord.payload?.gaClientId === 'string' ? draftRecord.payload.gaClientId.slice(0, 128) : null,
        gaSessionId: typeof draftRecord.payload?.gaSessionId === 'string' && /^[0-9]{1,32}$/.test(draftRecord.payload.gaSessionId)
          ? draftRecord.payload.gaSessionId
          : null,
        analyticsConsent: typeof draftRecord.payload?.analyticsConsent === 'boolean' ? draftRecord.payload.analyticsConsent : null,
        travelers: draftRecord.payload.travelers,
        travelDate: draftRecord.travelDate,
        selectedTime: draftRecord.selectedTime || null,
        leadTravelerName: draftRecord.payload.leadTraveler?.name || null,
        leadTravelerEmail: draftRecord.payload.leadTraveler?.email || null,
        leadTravelerPhone: draftRecord.payload.leadTraveler?.phone || null,
        specialRequests: draftRecord.payload.specialRequests || '',
        pickup: pickupSnapshot || null,
        subtotal: draftRecord.pricing.subtotal,
        grossAmount: draftRecord.pricing.total,
        discounts: draftRecord.pricing.discount || 0,
        currency: draftRecord.pricing.currency,
        commissionRate: draftRecord.commissionRate,
        platformCommission: draftRecord.platformCommission,
        supplierPayout: draftRecord.supplierPayout,
        paymentProvider: provider,
        // Only the identifier belonging to the settling provider is written.
        // Writing a PayPal order id into a Stripe column (or vice versa) would
        // make every refund lookup ambiguous.
        ...(provider === 'PAYPAL'
          ? { paypalOrderId: session.id || null, paypalCaptureId: opts.captureId || null }
          : { stripePaymentIntentId: paymentIntentId || null, stripeCheckoutSessionId: session.id || null }),
        paymentTiming: 'now',
        appliedOfferId: draftRecord.pricing?.appliedOffer?.id || null,
        offerName: draftRecord.pricing?.appliedOffer?.name || null,
        offerPromoCode: draftRecord.pricing?.appliedOffer?.promoCode || null,
        offerDiscountType: draftRecord.pricing?.appliedOffer?.discountType || null,
        offerDiscountPct: draftRecord.pricing?.appliedOffer?.discountPercentage || null,
        offerDiscountFix: draftRecord.pricing?.appliedOffer?.fixedDiscountValue || null,
        superSaleRewardId: draftRecord.pricing?.superSaleRewardId || null,
        superSaleRewardDiscount: draftRecord.pricing?.superSaleRewardDiscount || 0,
      },
      include: {
        tour: { select: { id: true, title: true, slug: true, coverPhoto: true, supplierId: true } },
        customer: { select: { id: true, name: true, email: true } },
      },
    });

    // ── Mark draft PAID ────────────────────────────────────────
    await tx.checkoutDraft.update({
      where: { id: draftId },
      data: { status: 'PAID', bookingId: booking.id },
    });

    // Super Sale reward: consume the reservation that this draft held.
    await finalizeSuperSaleRewardForDraft(tx, draftRecord.pricing?.superSaleRewardId, draftId);

    // ── Clean up any cart items ─────────────────────────────────
    if (draftRecord.customerId) {
      await tx.cartItem.deleteMany({
        where: {
          customerId: draftRecord.customerId,
          tourId: draftRecord.tourId,
          selectedDate: draftRecord.travelDate,
        },
      }).catch(() => {});
    }

    createdBooking = booking;
    return draftRecord;
  });

  if (!draft) {
    return { ok: false, reason: oversold ? 'sold_out' : 'already_settled', oversold };
  }

  // Guest checkout: the token the browser holds pointed at the draft; now that
  // the draft is a booking, re-point it so the confirmation page can read the
  // booking with the same header it used for checkout.
  if (createdBooking?.id) {
    const { bindGuestAccessToBooking } = require('./guestAccess');
    await bindGuestAccessToBooking(draftId, createdBooking.id);
  }

  // ── Analytics: record the completed booking for the conversion funnel ──
  // The pay-now path materializes the Booking here (from the Stripe webhook),
  // not in the request that started checkout, so this is the only place the
  // completion step can be recorded. Brand comes off the draft payload.
  // Written directly via eventEmitter (see the checkout_started note above).
  try {
    const event = require('./eventEmitter');
    const { BRANDS } = require('../../../config/brands');
    const brandSource = draft.payload?._source || 'EXPEDITION';
    const brand = Object.values(BRANDS).find((b) => b.source === brandSource) || BRANDS.expedition;
    event.emit({
      name: `${brand.eventNamespace}.booking_reserved`,
      userId: createdBooking.customerId,
      resource: 'Booking',
      resourceId: createdBooking.id,
      properties: {
        tourId: createdBooking.tourId,
        total: createdBooking.grossAmount,
        currency: createdBooking.currency,
        paymentTiming: 'now',
        source: brand.key,
      },
    });
  } catch { /* analytics is best-effort */ }

  // ── Supplier notification (after commit, fire-and-forget) ─────────────
  // Pay-now bookings never notified the supplier before; the draft carries the
  // platform so the message and data.source are correct for either storefront.
  try {
    const { enqueueNotification } = require('./queue');
    const isGhana = (draft.payload?._source || 'EXPEDITION') === 'GHANA';
    enqueueNotification({
      userId: createdBooking.tour.supplierId,
      type: 'BOOKING_CONFIRMED',
      title: isGhana ? 'New Travio Ghana Booking' : 'New Booking Received',
      message: isGhana
        ? `A new booking (${createdBooking.bookingNumber}) was made through Travio Ghana Tours for "${createdBooking.tour.title}"`
        : `You have a new booking for "${createdBooking.tour.title}"`,
      data: { bookingId: createdBooking.id, source: isGhana ? 'ghana' : 'expedition' },
    }).catch(() => {});
  } catch { /* notification is best-effort */ }

  return { ok: true, booking: createdBooking, oversold: false };
}

module.exports = { acquireHold, releaseHold, materializeHold, HOLD_MINUTES };
