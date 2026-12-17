/**
 * Multi-tour combo settlement (December Deals).
 *
 * A CheckoutGroup holds N per-tour CheckoutDraft rows acquired together. The
 * Stripe PaymentIntent covers the sum of the drafts' frozen totals. On
 * `payment_intent.succeeded` this module materializes every draft into its own
 * Booking inside the webhook's transaction — all or nothing:
 *
 *  - every draft must still be HOLDING (no partial group),
 *  - the intent amount/currency must equal the sum of the drafts,
 *  - capacity is re-checked for every tour,
 *  - if any tour is oversold the group is marked REFUNDED, no booking is
 *    created, and the caller refunds the whole PaymentIntent.
 */

const { evaluateBookingAvailability, parseBlob } = require('./availabilityCore');
const { generateBookingNumber } = require('./bookingHelpers');
const { normalizePickupSnapshot } = require('./geoUtils');
const { issueSuperSaleRewardForGroup } = require('../../brands/ghana/superSaleReward');

async function materializeComboGroupInTx(tx, groupId, intent) {
  if (!tx.checkoutGroup || !groupId) return null;
  const provider = intent?.provider === 'PAYPAL' ? 'PAYPAL' : 'STRIPE';
  if (provider === 'PAYPAL' && !intent?.captureId) {
    throw new Error('PayPal combo settlement requires a capture id');
  }

  const group = await tx.checkoutGroup.findUnique({
    where: { id: groupId },
    include: {
      customer: { select: { email: true } },
      drafts: {
        include: {
          tour: { include: { supplier: { include: { supplierProfile: true } } } },
        },
      },
    },
  });
  if (!group || group.status !== 'HOLDING') return null;

  const drafts = group.drafts;
  if (!Array.isArray(drafts) || drafts.length === 0) return null;

  // Every hold must still be active. A single expired/released draft means the
  // customer's group is no longer valid — refund the whole payment rather than
  // booking a partial combo.
  const allHolding = drafts.every((draft) => draft.status === 'HOLDING');
  if (!allHolding) {
    await tx.checkoutDraft.updateMany({
      where: { groupId: group.id, status: 'HOLDING' },
      data: { status: 'EXPIRED' },
    });
    await tx.checkoutGroup.update({
      where: { id: group.id },
      data: { status: 'REFUNDED' },
    });
    return {
      ok: false,
      oversold: true,
      groupId: group.id,
      total: Number(group.total) || 0,
      currency: group.currency || drafts[0].currency || 'USD',
    };
  }

  const expectedCents = drafts.reduce(
    (sum, draft) => sum + Math.round(Number(draft.pricing?.total || 0) * 100),
    0,
  );
  if (intent.amount != null && Number(intent.amount) !== expectedCents) {
    throw new Error(`Combo amount mismatch: expected ${expectedCents}, got ${intent.amount}`);
  }
  const expectedCurrency = String(group.currency || drafts[0].currency || 'USD').toUpperCase();
  if (intent.currency && String(intent.currency).toUpperCase() !== expectedCurrency) {
    throw new Error(`Combo currency mismatch: expected ${expectedCurrency}, got ${intent.currency}`);
  }

  // Lock every tour in deterministic order (same serialization point as the
  // single-tour materializeHold).
  const tourIds = [...new Set(drafts.map((draft) => draft.tourId))].sort();
  for (const id of tourIds) {
    const [locked] = await tx.$queryRawUnsafe('SELECT id FROM "Tour" WHERE id = $1 FOR UPDATE', id);
    if (!locked) throw new Error(`Tour ${id} not found`);
  }

  // Re-check capacity for every item before creating any booking.
  const tourOpts = require('./tourOptions');
  for (const draft of drafts) {
    let optionScope = null;
    if (draft.optionId) {
      optionScope = tourOpts.optionScopeFor(draft.tour, draft.optionId) || null;
    } else if (draft.payload?._optionId) {
      optionScope = tourOpts.optionScopeFor(draft.tour, draft.payload._optionId) || null;
    }
    const evalResult = await evaluateBookingAvailability(
      tx,
      draft.tour,
      draft.travelDate,
      draft.selectedTime,
      draft.payload.travelers,
      {
        excludeDraftId: draft.id,
        ...(optionScope ? { optionScope } : {}),
      },
    );
    if (!evalResult.ok) {
      await tx.checkoutDraft.updateMany({
        where: { groupId: group.id, status: 'HOLDING' },
        data: { status: 'EXPIRED' },
      });
      await tx.checkoutGroup.update({
        where: { id: group.id },
        data: { status: 'REFUNDED' },
      });
      return {
        ok: false,
        oversold: true,
        groupId: group.id,
        total: Number(group.total) || Number(draft.pricing?.total || 0),
        currency: group.currency || draft.currency || 'USD',
      };
    }
  }

  const { BRANDS } = require('../../../config/brands');
  const createdBookings = [];

  for (const draft of drafts) {
    const source = draft.payload?._source || group.source || 'GHANA';
    const brand = Object.values(BRANDS).find((b) => b.source === source) || BRANDS.ghana;
    const bookingPrefix = draft.payload?._bookingPrefix || brand.bookingPrefix;

    let materializedOptionId = draft.optionId || draft.payload?._optionId || null;
    let materializedOptionTitle = draft.payload?._optionTitle || null;
    if (materializedOptionId) {
      const resolved = tourOpts.resolveTourOption(draft.tour, materializedOptionId);
      materializedOptionId = resolved.option?.id || materializedOptionId;
      materializedOptionTitle = resolved.option?.title || materializedOptionTitle;
    }

    const pickupSnapshot = normalizePickupSnapshot(
      draft.payload.pickup || null,
      parseBlob(draft.tour.bookingAndTickets) || {},
    );

    let guestId = null;
    if (!group.customerId && !draft.customerId) {
      const guest = await tx.bookingGuest.create({
        data: {
          name: draft.guestName || draft.payload?.leadTraveler?.name || group.guestName || 'Guest',
          email: draft.guestEmail || draft.payload?.leadTraveler?.email || group.guestEmail || null,
          phone: draft.guestPhone || draft.payload?.leadTraveler?.phone || group.guestPhone || null,
        },
        select: { id: true },
      });
      guestId = guest.id;
    }

    // Pass the transaction client so the counter bump belongs to this
    // transaction (no nested $transaction / second connection).
    const bookingNumber = await generateBookingNumber(bookingPrefix, tx);
    const booking = await tx.booking.create({
      data: {
        bookingNumber,
        customerId: group.customerId || draft.customerId || null,
        guestId,
        tourId: draft.tourId,
        source,
        ...(materializedOptionId ? { optionId: materializedOptionId, optionTitle: materializedOptionTitle } : {}),
        clientOrigin: draft.payload?._clientOrigin || null,
        status: 'CONFIRMED',
        paymentStatus: 'SUCCEEDED',
        paidAt: new Date(),
        gaClientId: typeof draft.payload?.gaClientId === 'string' ? draft.payload.gaClientId.slice(0, 128) : null,
        gaSessionId: typeof draft.payload?.gaSessionId === 'string' && /^[0-9]{1,32}$/.test(draft.payload.gaSessionId)
          ? draft.payload.gaSessionId
          : null,
        analyticsConsent: typeof draft.payload?.analyticsConsent === 'boolean' ? draft.payload.analyticsConsent : null,
        travelers: draft.payload.travelers,
        travelDate: draft.travelDate,
        selectedTime: draft.selectedTime || null,
        leadTravelerName: draft.payload.leadTraveler?.name || group.leadTraveler?.name || null,
        leadTravelerEmail: draft.payload.leadTraveler?.email || group.leadTraveler?.email || null,
        leadTravelerPhone: draft.payload.leadTraveler?.phone || group.leadTraveler?.phone || null,
        specialRequests: draft.payload.specialRequests || '',
        pickup: pickupSnapshot || null,
        subtotal: draft.pricing.subtotal,
        grossAmount: draft.pricing.total,
        discounts: draft.pricing.discount || 0,
        currency: draft.pricing.currency,
        commissionRate: draft.commissionRate,
        platformCommission: draft.platformCommission,
        supplierPayout: draft.supplierPayout,
        paymentProvider: provider,
        ...(provider === 'PAYPAL'
          ? {
              paypalOrderId: intent.orderId || null,
              paypalCaptureId: intent.captureId || null,
            }
          : { stripePaymentIntentId: intent.id }),
        paymentTiming: 'now',
        appliedOfferId: draft.pricing?.appliedOffer?.id || null,
        offerName: draft.pricing?.appliedOffer?.name || null,
        offerPromoCode: draft.pricing?.appliedOffer?.promoCode || null,
        offerDiscountType: draft.pricing?.appliedOffer?.discountType || null,
        offerDiscountPct: draft.pricing?.appliedOffer?.discountPercentage || null,
        offerDiscountFix: draft.pricing?.appliedOffer?.fixedDiscountValue || null,
        comboGroupId: group.id,
        comboDiscount: draft.pricing?.comboDiscountShare || 0,
      },
      include: {
        tour: {
          select: {
            id: true,
            title: true,
            slug: true,
            coverPhoto: true,
            supplierId: true,
            bookingAndTickets: true,
          },
        },
        customer: { select: { id: true, name: true, email: true } },
      },
    });

    await tx.checkoutDraft.update({
      where: { id: draft.id },
      data: { status: 'PAID', bookingId: booking.id },
    });

    createdBookings.push(booking);
  }

  await tx.checkoutGroup.update({
    where: { id: group.id },
    data: { status: 'PAID' },
  });

  // SUPER_SALE: booking all four hero tours earns the customer one 3% reward
  // on their next non-hero tour (same email, until campaign end). Issued in
  // this transaction, idempotent on the group id.
  await issueSuperSaleRewardForGroup(tx, group, createdBookings);

  return { ok: true, bookings: createdBookings, groupId: group.id };
}

module.exports = { materializeComboGroupInTx };
