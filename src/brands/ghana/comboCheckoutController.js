/**
 * Travio Ghana Massive December Deals — combo checkout endpoints.
 *
 * Mirrors the single-tour Ghana checkout (calculate → hold → webhook
 * materialization) for 2–4 tours settled by one PaymentIntent. The Stripe
 * PaymentIntent is created lazily from the payment step's Pay button:
 *
 *   GET  /travioghana/deals/december
 *   POST /travioghana/checkout/combo/calculate
 *   POST /travioghana/checkout/combo/confirm            (hold only for Stripe)
 *   POST /travioghana/checkout/combo/:groupId/payment-intent
 *   GET  /travioghana/checkout/combo/:groupId
 *   POST /travioghana/checkout/combo/:groupId/release
 */

const prisma = require('../../core/services/prismaClient');
const catchAsync = require('../../core/services/catchAsync');
const AppError = require('../../core/services/appError');
const { validateTravelerInfo, isValidEmail } = require('../../core/services/bookingHelpers');
const { checkTourAvailability, calculateTourPrice } = require('../../core/services/tourHelpers');
const {
  resolveSlotCutoffHours,
  cutoffLabel,
  getTourTimezone,
  zonedDateKey,
  zonedTimeToUtc,
  toDateKey,
  travelerCount,
  parseBlob,
  cutoffAnchorUtc,
} = require('../../core/services/availabilityCore');
const { resolvePickupSelection } = require('../../core/services/geoUtils');
const { validatePassengerMix } = require('../../core/services/passengerMix');
const { createCustomCheckoutPaymentIntent, calculateCommission, getStripe, ensureStripeCustomer } = require('../../core/services/stripeHelpers');
const payments = require('../../core/services/payments');
const { acquireHold, releaseHold, HOLD_MINUTES } = require('../../core/services/checkoutHold');
const { findConflictingBooking, resolveCheckoutConflict } = require('../../core/services/bookingConflict');
const { validateEmailDomain } = require('../../core/services/bookingEmail');
const { guestCheckoutEnabled, issueGuestAccess, ownsGuest } = require('../../core/services/guestAccess');
const { resolveAllowedClientUrl } = require('../../core/services/clientOrigin');
const { settleOrExpireStripeComboGroup } = require('../../core/services/comboGroupLifecycle');
const getConfig = require('../../core/services/getConfig');
const { getBrand } = require('../../../config/brands');
const {
  getDecemberDealsConfig,
  campaignState,
  classifyCombo,
  findDuplicateComboDate,
  computeComboDiscount,
  tourRequiresPickup,
  isExpeditionGoSupplier,
  CAMPAIGN_START,
  CAMPAIGN_END,
  COMBO_DUPLICATE_DATE_MESSAGE,
} = require('./decemberDeals');

const CAMPAIGN_START_DATE_KEY = CAMPAIGN_START.slice(0, 10);
const CAMPAIGN_END_DATE_KEY = CAMPAIGN_END.slice(0, 10);
const formatCampaignDate = (iso) => new Date(iso).toLocaleDateString('en-GB', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC',
});

const BRAND = getBrand('ghana');

function round2(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function assertCheckoutOpen() {
  if (process.env.DECEMBER_COMBO_CHECKOUT === 'off' || !campaignState().active) {
    throw new AppError('The December combo sale has ended or is not available right now.', 400);
  }
}

function requestOwnsGroup(req, group) {
  if (!group) return false;
  if (ownsGuest(req, { groupId: group.id })) return true;
  if (req.user) return group.customerId === req.user.id;
  return false;
}

function isPickupLaterOnly(pickup) {
  if (!pickup || typeof pickup !== 'object') return true;
  const hasConfirmed = !!(
    (pickup.address && (pickup.address.address || pickup.address.name))
    || pickup.areaName
    || pickup.locationName
  );
  return !hasConfirmed;
}

async function loadAndPriceItem(item, { customerId, forConfirm }) {
  const tourId = String(item.tourId);
  const travelDate = item.travelDate;
  const travelDateKey = typeof travelDate === 'string' ? travelDate.slice(0, 10) : '';
  if (!travelDateKey || travelDateKey < CAMPAIGN_START_DATE_KEY || travelDateKey > CAMPAIGN_END_DATE_KEY) {
    throw new AppError(
      `December Deals travel dates must be between ${formatCampaignDate(CAMPAIGN_START)} and ${formatCampaignDate(CAMPAIGN_END)}.`,
      400,
    );
  }

  let tour = await prisma.tour.findFirst({
    where: {
      id: tourId,
      status: 'ACTIVE',
      supplier: { supplierProfile: { status: 'ACTIVE' } },
    },
    include: { supplier: { include: { supplierProfile: true } } },
  });
  if (!tour) throw new AppError('One of the selected tours is not available for booking.', 404);

  const listing = await prisma.travioGhanaTour.findUnique({ where: { tourId }, select: { isActive: true } });
  if (!listing?.isActive) throw new AppError(`"${tour.title}" is not available on Travio Ghana.`, 400);

  // Multi-option: price and check availability against the chosen option's
  // projection (single-option hero tours keep optionRef null).
  let optionRef = null;
  if (item.optionId) {
    const tourOptions = require('../../core/services/tourOptions');
    const applied = tourOptions.applyOption(tour, String(item.optionId));
    if (applied.optionScope) {
      optionRef = {
        optionId: applied.optionId,
        optionTitle: applied.optionTitle,
        optionScope: applied.optionScope,
      };
      tour = { ...applied.tour, supplier: tour.supplier };
    }
  }

  const mixResult = validatePassengerMix(parseBlob(tour.schedulesAndPricing), item.travelers);
  if (!mixResult.ok) throw new AppError(`"${tour.title}": ${mixResult.errors[0]}`, 400);

  const availabilityOptions = {
    ...(optionRef ? { optionScope: optionRef.optionScope } : {}),
    ...(!forConfirm && !item.selectedTime ? { skipTimeRequirement: true } : {}),
  };
  const availability = await checkTourAvailability(
    tourId,
    travelDate,
    { selectedTime: item.selectedTime, travelers: item.travelers },
    availabilityOptions,
  );
  if (!availability.available) {
    throw new AppError(`"${tour.title}": ${availability.reason || 'not available on the selected date'}`, 400);
  }

  const totalTravelers = travelerCount(item.travelers);
  if (totalTravelers > availability.availableSpots) {
    throw new AppError(
      `"${tour.title}": only ${availability.availableSpots} spot${availability.availableSpots === 1 ? '' : 's'} available for the requested travelers.`,
      400,
    );
  }

  if (forConfirm) {
    const [minAdvanceHours, maxAdvanceDays] = await Promise.all([
      getConfig('booking.min_advance_hours', '24').then((v) => parseInt(v)),
      getConfig('booking.max_advance_days', '365').then((v) => parseInt(v)),
    ]);
    const parsedBt = parseBlob(tour.bookingAndTickets);
    const parsedSchedule = parseBlob(tour.schedulesAndPricing);
    const perSlotCutoff = !!parsedBt?.perSlotCutoff;
    const effectiveCutoff = resolveSlotCutoffHours(parsedBt, item.selectedTime, minAdvanceHours);
    const tourTz = getTourTimezone(parsedBt);
    const dateAt = new Date(travelDate);
    let startAt;
    if (item.selectedTime && perSlotCutoff) {
      const localDate = zonedDateKey(toDateKey(dateAt), tourTz);
      startAt = zonedTimeToUtc(`${localDate} ${item.selectedTime}`, tourTz);
    } else {
      startAt = new Date(Date.UTC(dateAt.getUTCFullYear(), dateAt.getUTCMonth(), dateAt.getUTCDate()));
    }
    const cutoffAnchorAt = cutoffAnchorUtc(parsedSchedule, parsedBt, dateAt, item.selectedTime || null);
    const hoursUntilTour = (startAt - new Date()) / (1000 * 60 * 60);
    const hoursUntilCutoff = (cutoffAnchorAt - new Date()) / (1000 * 60 * 60);
    if (hoursUntilCutoff < effectiveCutoff) {
      throw new AppError(`"${tour.title}": bookings must be made at least ${cutoffLabel(effectiveCutoff)} before the tour.`, 400);
    }
    if (hoursUntilTour / 24 > maxAdvanceDays) {
      throw new AppError(`"${tour.title}": bookings can only be made up to ${maxAdvanceDays} days in advance.`, 400);
    }
  }

  const pricing = await calculateTourPrice(
    tour,
    item.travelers,
    travelDate,
    item.selectedTime || null,
    optionRef ? optionRef.optionId : null,
    customerId,
    null,
  ).catch(() => ({ success: false, error: 'Unable to calculate pricing' }));

  if (!pricing.success) throw new AppError(`"${tour.title}": ${pricing.error}`, 400);
  if (!Number.isFinite(pricing.total) || pricing.total <= 0) {
    throw new AppError(`"${tour.title}" has invalid pricing.`, 400);
  }
  if (String(pricing.currency || 'USD').toUpperCase() !== 'USD') {
    throw new AppError(`"${tour.title}" uses an unsupported currency for combo checkout.`, 400);
  }

  return {
    tourId: tour.id,
    title: tour.title,
    slug: tour.slug || null,
    coverPhoto: tour.coverPhoto || (Array.isArray(tour.photos) ? tour.photos[0] : null) || null,
    location: [tour.city, tour.country].filter(Boolean).join(', '),
    travelDate,
    selectedTime: item.selectedTime || null,
    optionId: optionRef?.optionId || null,
    optionTitle: optionRef?.optionTitle || null,
    travelers: item.travelers,
    requiresPickup: tourRequiresPickup(tour),
    pricing: {
      currency: 'USD',
      subtotal: round2(pricing.subtotal),
      saleDiscount: round2(pricing.discount || 0),
      discount: round2(pricing.discount || 0),
      afterOffer: round2(pricing.total),
      comboDiscount: 0,
      total: round2(pricing.total),
      appliedOffer: pricing.appliedOffer || null,
    },
    // internals for confirm
    _tour: tour,
    _optionRef: optionRef,
  };
}

async function priceComboItems(items, { customerId, forConfirm }) {
  const classification = classifyCombo(items);
  if (!classification.ok) throw new AppError(classification.reason, 400);
  if (findDuplicateComboDate(items)) throw new AppError(COMBO_DUPLICATE_DATE_MESSAGE, 400);

  const priced = [];
  for (const item of items) {
    priced.push(await loadAndPriceItem(item, { customerId, forConfirm }));
  }

  const expeditionGoByTour = new Map(
    priced.map((entry) => [entry.tourId, isExpeditionGoSupplier(entry._tour?.supplier?.name)]),
  );
  if (classification.tier?.key === 'SPECIAL' && classification.extraTourId) {
    if (!expeditionGoByTour.get(classification.extraTourId)) {
      throw new AppError(
        'Only tours operated by Expedition-Go Tours qualify for the TravioGhana Special 1.5% fourth-tour discount.',
        400,
      );
    }
  }

  const { discount: comboDiscount, shares } = computeComboDiscount(
    classification,
    priced.map((entry) => ({
      tourId: entry.tourId,
      afterOfferTotal: entry.pricing.afterOffer,
      expeditionGo: expeditionGoByTour.get(entry.tourId) === true,
    })),
  );

  let subtotal = 0;
  let saleDiscount = 0;
  let comboTotal = 0;
  let total = 0;
  for (const entry of priced) {
    const share = round2(shares[entry.tourId] || 0);
    entry.pricing.comboDiscount = share;
    entry.pricing.discount = round2(entry.pricing.saleDiscount + share);
    entry.pricing.total = round2(entry.pricing.afterOffer - share);
    subtotal = round2(subtotal + entry.pricing.subtotal);
    saleDiscount = round2(saleDiscount + entry.pricing.saleDiscount);
    comboTotal = round2(comboTotal + share);
    total = round2(total + entry.pricing.total);
  }

  return {
    classification,
    items: priced,
    totals: {
      currency: 'USD',
      subtotal,
      saleDiscount,
      discount: round2(saleDiscount + comboTotal),
      comboDiscount: comboTotal,
      total,
    },
  };
}

function publicItem(entry) {
  const { _tour, _optionRef, ...rest } = entry;
  return rest;
}

function publicResponse(result) {
  return {
    tier: result.classification.tier,
    items: result.items.map(publicItem),
    totals: result.totals,
  };
}

/** GET /travioghana/deals/december */
const getDecemberDeals = catchAsync(async (req, res) => {
  res.status(200).json({ status: 'success', data: getDecemberDealsConfig() });
});

/** POST /travioghana/checkout/combo/calculate */
const calculateComboCheckout = catchAsync(async (req, res) => {
  assertCheckoutOpen();
  const result = await priceComboItems(req.body.items, {
    customerId: req.user?.id || null,
    forConfirm: false,
  });
  res.status(200).json({ status: 'success', data: publicResponse(result) });
});

function travelersSignature(travelers) {
  const t = travelers && typeof travelers === 'object' ? travelers : {};
  const details = Array.isArray(t.details) ? t.details.length : 0;
  return `${Number(t.adults) || 0}:${Number(t.children) || 0}:${Number(t.infants) || 0}:${details}`;
}

function comboSubmissionSignature(items) {
  return items
    .map((item) => {
      const date = typeof item.travelDate === 'string'
        ? item.travelDate.slice(0, 10)
        : new Date(item.travelDate).toISOString().slice(0, 10);
      return [
        item.tourId,
        date,
        item.selectedTime || '',
        item.optionId || '',
        travelersSignature(item.travelers),
      ].join('|');
    })
    .sort()
    .join(';');
}

function draftSubmissionSignature(drafts) {
  return drafts
    .filter((draft) => draft.status === 'HOLDING')
    .map((draft) => {
      const date = new Date(draft.travelDate).toISOString().slice(0, 10);
      const payload = draft.payload && typeof draft.payload === 'object' ? draft.payload : {};
      return [
        draft.tourId,
        date,
        draft.selectedTime || '',
        draft.optionId || payload._optionId || '',
        travelersSignature(payload.travelers),
      ].join('|');
    })
    .sort()
    .join(';');
}

/**
 * Reuse an identical unexpired HOLDING Stripe combo group for this signed-in
 * customer instead of creating another set of holds on a double-click or
 * retry. Stripe holds may not have a PaymentIntent yet (created lazily on the
 * payment step); if one exists it must still be confirmable before reuse.
 */
async function findReusableStripeComboGroup({ customerId, priced, pickup, now }) {
  if (!customerId || typeof prisma.checkoutGroup.findMany !== 'function') return null;
  const targetSig = comboSubmissionSignature(
    priced.items.map((entry) => ({
      tourId: entry.tourId,
      travelDate: entry.travelDate,
      selectedTime: entry.selectedTime || null,
      optionId: entry.optionId || null,
      travelers: entry.travelers,
    })),
  );

  const candidates = await prisma.checkoutGroup.findMany({
    where: {
      customerId,
      status: 'HOLDING',
      paymentProvider: 'STRIPE',
      expiresAt: { gt: now },
    },
    orderBy: { createdAt: 'desc' },
    take: 10,
    include: {
      drafts: {
        select: {
          id: true,
          tourId: true,
          travelDate: true,
          selectedTime: true,
          optionId: true,
          payload: true,
          status: true,
        },
      },
    },
  }).catch(() => []);

  for (const group of candidates) {
    if (!Array.isArray(group.drafts) || group.drafts.length !== priced.items.length) continue;
    if (group.drafts.some((draft) => draft.status !== 'HOLDING')) continue;
    if (draftSubmissionSignature(group.drafts) !== targetSig) continue;
    if (JSON.stringify(group.pickup || null) !== JSON.stringify(pickup || null)) continue;

    const draftIds = group.drafts.map((draft) => draft.id).filter(Boolean);
    if (!group.stripePaymentIntentId) {
      return { group, draftIds };
    }

    try {
      const pi = await getStripe().paymentIntents.retrieve(group.stripePaymentIntentId);
      const reusableStatuses = new Set([
        'requires_payment_method',
        'requires_confirmation',
        'requires_action',
        'processing',
      ]);
      if (reusableStatuses.has(pi.status) && pi.client_secret) {
        return { group, draftIds };
      }
    } catch (err) {
      console.warn(`[Travio Ghana] Could not inspect existing combo intent ${group.stripePaymentIntentId}:`, err.message);
    }
  }
  return null;
}

/** POST /travioghana/checkout/combo/confirm */
const confirmComboBooking = catchAsync(async (req, res, next) => {
  assertCheckoutOpen();

  const guestMode = !req.user;
  if (guestMode && !guestCheckoutEnabled()) {
    return next(new AppError('Please sign in to book this experience', 401));
  }
  const customerId = req.user ? req.user.id : null;

  const {
    items,
    pickup,
    paymentProvider,
    specialRequests = '',
    leadTraveler,
    gaClientId,
    gaSessionId,
    analyticsConsent,
  } = req.body;

  if (leadTraveler != null && typeof leadTraveler !== 'object') {
    return next(new AppError('leadTraveler must be an object', 400));
  }
  const leadName = typeof leadTraveler?.name === 'string' ? leadTraveler.name.trim() : '';
  const leadEmail = typeof leadTraveler?.email === 'string' ? leadTraveler.email.trim() : '';
  const leadPhone = typeof leadTraveler?.phone === 'string' ? leadTraveler.phone.trim() : '';

  if (leadName && !isValidEmail(leadEmail)) {
    return next(new AppError('A valid leadTraveler.email is required when a lead traveler name is provided', 400));
  }
  if (guestMode && (!leadName || !isValidEmail(leadEmail) || !leadPhone)) {
    return next(new AppError('Your name, email and phone are required to book without an account', 400));
  }
  if (leadEmail) {
    const deliverability = await validateEmailDomain(leadEmail);
    if (!deliverability.ok) {
      return next(new AppError(deliverability.message, 400, {
        code: 'EMAIL_UNDELIVERABLE',
        reasonCode: 'EMAIL_UNDELIVERABLE',
      }));
    }
  }

  // Travelers are per item (counts + shared contact details). The storefront
  // sends the same phoneNumber/details on every item, but each is validated.
  for (const item of items) {
    const validation = validateTravelerInfo(item.travelers, { requireLocation: false });
    if (!validation.isValid) {
      return next(new AppError(`Traveler information: ${validation.errors.join(', ')}`, 400));
    }
  }

  const priced = await priceComboItems(items, { customerId, forConfirm: true });

  // Pickup is ONE shared selection for the whole combo. Customers can either
  // confirm it now (validated per pickup-enabled tour) or choose "pickup
  // later", which stores a deferred snapshot on every pickup-enabled tour so
  // they can add the location after booking (same as single-tour "arrange
  // later"). Confirmed out-of-zone addresses keep skipValidation.
  const pickupItems = priced.items.filter((entry) => entry.requiresPickup);
  // Missing/empty pickup selection is treated like "pickup later" so payment
  // is never blocked when the customer hasn't chosen a location yet.
  const pickupExplicitLater = !!(pickup && typeof pickup === 'object' && pickup.pickupLater === true);
  const pickupDeferred = pickupItems.length > 0 && (pickupExplicitLater || isPickupLaterOnly(pickup));
  const payloadPickup = pickupItems.length > 0
    ? (pickupDeferred ? { pickupLater: true } : pickup)
    : undefined;
  const pickupForTour = new Map();
  if (pickupItems.length > 0) {
    if (pickupDeferred) {
      for (const entry of pickupItems) {
        pickupForTour.set(entry.tourId, { pickupLater: true, skipValidation: true });
      }
    } else {
      for (const entry of pickupItems) {
        const config = parseBlob(entry._tour.bookingAndTickets) || {};
        const resolved = resolvePickupSelection(pickup, config);
        if (!resolved.ok) {
          return next(new AppError(`"${entry.title}": ${resolved.error || 'Choose a valid pickup location.'}`, 400));
        }
        const snap = resolved.pickup;
        const confirmed = snap && !!(snap.address || snap.areaName || snap.locationName);
        if (!snap || !confirmed) {
          return next(new AppError(`"${entry.title}": confirm your pickup location before booking.`, 400));
        }
        // Prefer a clean (non-skipValidation) resolution when the address is in
        // this tour's zone; otherwise keep skipValidation for the confirmed
        // out-of-zone address (same as the single-tour checkout).
        const clean = resolvePickupSelection({ ...pickup, skipValidation: false }, config);
        const cleanConfirmed = clean.ok && clean.pickup && !!(clean.pickup.address || clean.pickup.areaName || clean.pickup.locationName);
        pickupForTour.set(entry.tourId, cleanConfirmed ? { ...pickup, skipValidation: false } : { ...pickup, skipValidation: true });
      }
    }
  }

  // Duplicate-booking guard per item, same rule as single-tour checkout.
  const contactEmails = [req.user?.email, leadEmail].filter(Boolean);
  for (const entry of priced.items) {
    const existingBooking = await findConflictingBooking({
      customerId,
      emails: contactEmails,
      tourId: entry.tourId,
      travelDate: entry.travelDate,
      selectedTime: entry.selectedTime,
    });
    if (existingBooking) {
      const conflict = await resolveCheckoutConflict({
        existing: existingBooking,
        user: req.user,
        emails: contactEmails,
      });
      return next(new AppError(conflict.message, 409, {
        code: 'BOOKING_ALREADY_EXISTS',
        reasonCode: 'BOOKING_ALREADY_EXISTS',
        details: {
          bookingId: existingBooking.id,
          bookingNumber: existingBooking.bookingNumber,
          claimed: Boolean(conflict.claimed),
        },
      }));
    }
  }

  const totals = priced.totals;
  const expiresAt = new Date(Date.now() + HOLD_MINUTES * 60 * 1000);

  // Combo checkout keeps Stripe and PayPal as separate payment paths with no
  // silent fallback: an explicit PayPal choice must either create a PayPal
  // order or fail with a clear error — never quietly become a card charge.
  const requestedProvider = paymentProvider === undefined || paymentProvider === null
    ? 'stripe'
    : String(paymentProvider).trim().toLowerCase();
  if (requestedProvider !== 'stripe' && requestedProvider !== 'paypal') {
    return next(new AppError('Choose Stripe or PayPal to continue.', 400));
  }
  if (requestedProvider === 'paypal') {
    const capability = payments.capabilities({
      brand: 'ghana',
      currency: totals.currency,
      paymentTiming: 'now',
    });
    if (!capability?.paypal?.available) {
      return next(new AppError('PayPal is not available right now. Please choose Stripe or try again later.', 400));
    }
  }
  const provider = requestedProvider;

  if (provider === 'stripe' && customerId) {
    const reusable = await findReusableStripeComboGroup({
      customerId,
      priced,
      pickup: payloadPickup || null,
      now: new Date(),
    });
    if (reusable) {
      const { group: existingGroup, draftIds } = reusable;
      return res.status(201).json({
        status: 'success',
        data: {
          tier: priced.classification.tier,
          totals,
          payment: {
            provider: 'stripe',
            groupId: existingGroup.id,
            draftIds,
            amount: Number(existingGroup.total),
            currency: existingGroup.currency,
            expiresAt: existingGroup.expiresAt,
          },
          message: 'Continuing your existing secure payment…',
        },
      });
    }
  }

  const group = await prisma.checkoutGroup.create({
    data: {
      source: 'GHANA',
      customerId,
      ...(customerId
        ? {}
        : {
            guestName: leadName || null,
            guestEmail: leadEmail || null,
            guestPhone: leadPhone || null,
          }),
      tier: priced.classification.tier.key,
      pickup: payloadPickup || null,
      currency: totals.currency,
      subtotal: totals.subtotal,
      discounts: totals.discount,
      comboDiscount: totals.comboDiscount,
      total: totals.total,
      status: 'HOLDING',
      leadTraveler: { name: leadName || null, email: leadEmail || null, phone: leadPhone || null },
      expiresAt,
      paymentProvider: provider === 'paypal' ? 'PAYPAL' : 'STRIPE',
    },
  });

  const draftIds = [];
  let holdFailure = null;
  for (const entry of priced.items) {
    try {
      const commission = await calculateCommission(entry.pricing.total);
      const hold = await acquireHold({
        customerId,
        contactEmail: req.user?.email || leadEmail || null,
        guest: customerId
          ? null
          : { name: leadName || 'Guest', email: leadEmail || null, phone: leadPhone || null },
        tourId: entry.tourId,
        tour: entry._tour,
        travelDate: new Date(entry.travelDate),
        selectedTime: entry.selectedTime || null,
        travelers: entry.travelers,
        payload: {
          travelers: entry.travelers,
          selectedTime: entry.selectedTime || null,
          ...(pickupForTour.has(entry.tourId) ? { pickup: pickupForTour.get(entry.tourId) } : {}),
          specialRequests,
          leadTraveler: { name: leadName || null, email: leadEmail || null, phone: leadPhone || null },
          gaClientId: typeof gaClientId === 'string' ? gaClientId.slice(0, 128) : null,
          gaSessionId: typeof gaSessionId === 'string' && /^[0-9]{1,32}$/.test(gaSessionId) ? gaSessionId : null,
          analyticsConsent: typeof analyticsConsent === 'boolean' ? analyticsConsent : null,
          comboGroupId: group.id,
          comboTier: priced.classification.tier.key,
        },
        pricing: {
          currency: entry.pricing.currency,
          subtotal: entry.pricing.subtotal,
          discount: entry.pricing.discount,
          total: entry.pricing.total,
          appliedOffer: entry.pricing.appliedOffer,
          afterOffer: entry.pricing.afterOffer,
          saleDiscount: entry.pricing.saleDiscount,
          comboDiscountShare: entry.pricing.comboDiscount,
        },
        commission,
        source: 'GHANA',
        bookingPrefix: BRAND.bookingPrefix,
        clientOrigin: resolveAllowedClientUrl(req),
        optionId: entry._optionRef?.optionId || null,
        optionScope: entry._optionRef?.optionScope || null,
        groupId: group.id,
      });
      draftIds.push(hold.draftId);
    } catch (err) {
      holdFailure = { entry, message: err.message || 'No longer available' };
      break;
    }
  }

  if (holdFailure) {
    for (const id of draftIds) await releaseHold(id, 'expired').catch(() => {});
    await prisma.checkoutGroup.update({ where: { id: group.id }, data: { status: 'EXPIRED' } }).catch(() => {});
    return next(new AppError(`"${holdFailure.entry.title}": ${holdFailure.message || 'No longer available'}`, 409));
  }

  if (provider === 'paypal') {
    let order;
    try {
      order = await payments.startComboPaypalCheckout({
        groupId: group.id,
        amountMinor: Math.round(totals.total * 100),
        currency: totals.currency,
        description: `${priced.classification.tier.name} — December Deals combo (${priced.items.length} tours)`,
        brand: BRAND,
        cancelPath: `/december-deals/checkout?tours=${encodeURIComponent(priced.items.map((entry) => entry.tourId).join(','))}`,
      });
    } catch (err) {
      console.error('[Travio Ghana] Failed to create combo PayPal order:', err.message);
      for (const id of draftIds) await releaseHold(id, 'expired').catch(() => {});
      await prisma.checkoutGroup.update({ where: { id: group.id }, data: { status: 'EXPIRED' } }).catch(() => {});
      return next(new AppError('PayPal payment could not be started. Please try again or choose Stripe.', 502));
    }

    await prisma.checkoutGroup.update({
      where: { id: group.id },
      data: { paymentProvider: 'PAYPAL', paypalOrderId: order.orderId },
    });

    const guestToken = customerId ? null : (await issueGuestAccess({ groupId: group.id })).token;

    return res.status(201).json({
      status: 'success',
      data: {
        tier: priced.classification.tier,
        totals,
        payment: {
          provider: 'paypal',
          groupId: group.id,
          orderId: order.orderId,
          approvalUrl: order.approvalUrl,
          amount: totals.total,
          currency: totals.currency,
          expiresAt,
          ...(guestToken ? { guestToken } : {}),
        },
        message: 'Redirecting to PayPal…',
      },
    });
  }

  // Stripe holds are created WITHOUT a PaymentIntent. The card step mounts
  // Stripe's deferred Payment Element using the frozen group total; the
  // PaymentIntent is minted lazily only when the customer clicks Pay (see
  // createComboPaymentIntent) so continuing to the payment step never creates
  // an abandoned intent.
  const guestToken = customerId ? null : (await issueGuestAccess({ groupId: group.id })).token;

  res.status(201).json({
    status: 'success',
    data: {
      tier: priced.classification.tier,
      totals,
      payment: {
        provider: 'stripe',
        groupId: group.id,
        draftIds,
        amount: totals.total,
        currency: totals.currency,
        expiresAt,
        ...(guestToken ? { guestToken } : {}),
      },
      message: 'Continue to secure payment…',
    },
  });
});

/**
 * POST /travioghana/checkout/combo/:groupId/payment-intent
 *
 * Lazily create (or reuse) the one Stripe PaymentIntent covering a HOLDING
 * combo group. Called ONLY from the payment step's final Pay button — the
 * confirm/hold step and the group read never create PaymentIntents.
 *
 * Idempotent: concurrent double-clicks share a deterministic Stripe
 * idempotency key, and retries return the client secret of the already-stored
 * intent instead of minting another one.
 */
const createComboPaymentIntent = catchAsync(async (req, res, next) => {
  const groupId = String(req.params.groupId || '');
  if (!groupId) return next(new AppError('groupId is required', 400));

  const group = await prisma.checkoutGroup.findUnique({
    where: { id: groupId },
    include: { drafts: { select: { id: true, status: true } } },
  });
  if (!requestOwnsGroup(req, group)) {
    return next(new AppError('Payment not found', 404));
  }
  if (group.paymentProvider !== 'STRIPE') {
    return next(new AppError('This payment cannot be processed here', 409));
  }
  if (group.status !== 'HOLDING') {
    return next(new AppError('This payment hold is no longer active. Please build your combo again.', 409));
  }

  const drafts = Array.isArray(group.drafts) ? group.drafts : [];
  const allHolding = drafts.length > 0 && drafts.every((draft) => draft.status === 'HOLDING');
  if (!allHolding || group.expiresAt <= new Date()) {
    // An expired combo may already have a paid PaymentIntent if the browser
    // dropped the response after confirmation. Resolve through the lifecycle
    // helper so a success is materialized/refunded instead of expiring paid seats.
    const outcome = await settleOrExpireStripeComboGroup(group.id);
    if (outcome.outcome === 'materialized') {
      return res.status(200).json({
        status: 'success',
        data: {
          provider: 'stripe',
          groupId: group.id,
          status: 'PAID',
          amount: Number(group.total),
          currency: group.currency,
        },
      });
    }
    if (outcome.outcome === 'refunded' || outcome.outcome === 'refund_failed') {
      return next(new AppError('This combo can no longer be completed. Please build your combo again or contact support.', 409));
    }
    if (outcome.outcome === 'retry') {
      return next(new AppError('We could not verify this payment hold. Please try again.', 502));
    }
    return next(new AppError('Your hold has expired. Please build your combo again.', 409));
  }

  const respondWithIntent = (intent) => res.status(200).json({
    status: 'success',
    data: {
      provider: 'stripe',
      groupId: group.id,
      paymentIntentId: intent.id,
      clientSecret: intent.client_secret,
      amount: Number(group.total),
      currency: group.currency,
    },
  });

  if (group.stripePaymentIntentId) {
    let existing;
    try {
      existing = await getStripe().paymentIntents.retrieve(group.stripePaymentIntentId);
    } catch (err) {
      console.error('[Travio Ghana] Could not retrieve combo PaymentIntent:', err.message);
      return next(new AppError('Payment could not be started. Please try again.', 502));
    }
    if (existing && existing.status !== 'canceled' && existing.client_secret) {
      return respondWithIntent(existing);
    }
    if (existing && existing.status !== 'canceled') {
      return next(new AppError('Payment could not be started. Please try again.', 502));
    }
  }

  let stripeCustomerId = null;
  if (group.customerId) {
    stripeCustomerId = await ensureStripeCustomer(req.user || null).catch(() => null);
    if (!stripeCustomerId) {
      // The deferred Payment Element is mounted with setupFutureUsage when
      // this hold belongs to a customer; fail instead of creating an intent
      // whose setup_future_usage would disagree with the mounted Element.
      console.error('[Travio Ghana] Could not resolve Stripe customer for combo PaymentIntent');
      return next(new AppError('Payment could not be started. Please try again.', 500));
    }
  }

  let paymentIntent;
  try {
    const draftIds = drafts.map((draft) => draft.id).sort();
    const idempotencyKey = group.stripePaymentIntentId
      ? `combo-payment-intent:${group.id}:recover:${group.stripePaymentIntentId}`
      : `combo-payment-intent:${group.id}`;
    paymentIntent = await createCustomCheckoutPaymentIntent({
      amount: Math.round(Number(group.total) * 100),
      currency: group.currency || 'USD',
      customerId: stripeCustomerId,
      draftId: draftIds.join(','),
      source: 'ghana',
      user: req.user,
      comboGroupId: group.id,
      idempotencyKey,
    });
  } catch (err) {
    console.error('[Travio Ghana] Failed to create combo PaymentIntent:', err.message);
    return next(new AppError('Payment could not be started. Please try again.', 500));
  }

  try {
    const stored = await prisma.checkoutGroup.updateMany({
      where: { id: group.id, status: 'HOLDING' },
      data: { stripePaymentIntentId: paymentIntent.id },
    });
    if (!stored || stored.count === 0) {
      await getStripe().paymentIntents.cancel(paymentIntent.id).catch(() => {});
      return next(new AppError('This payment hold is no longer active. Please build your combo again.', 409));
    }
  } catch (err) {
    console.error('[Travio Ghana] Failed to store combo PaymentIntent id:', err.message);
    return next(new AppError('Payment could not be started. Please try again.', 500));
  }

  return respondWithIntent(paymentIntent);
});

/** GET /travioghana/checkout/combo/:groupId */
const getComboCheckoutGroup = catchAsync(async (req, res, next) => {
  const { groupId } = req.params;
  const group = await prisma.checkoutGroup.findUnique({
    where: { id: groupId },
    include: {
      drafts: {
        include: {
          tour: { select: { id: true, title: true, slug: true, coverPhoto: true, photos: true, city: true, country: true } },
        },
      },
      bookings: {
        include: {
          tour: { select: { id: true, title: true, slug: true, coverPhoto: true, photos: true } },
        },
      },
    },
  });
  if (!requestOwnsGroup(req, group)) {
    return res.status(404).json({ status: 'error', message: 'Checkout session not found' });
  }

  let status = group.status;
  let payment = null;

  if (status === 'HOLDING' && group.expiresAt <= new Date()) {
    if (group.paymentProvider === 'STRIPE') {
      const outcome = await settleOrExpireStripeComboGroup(group.id);
      if (outcome.outcome === 'materialized') status = 'PAID';
      else if (outcome.outcome === 'refunded' || outcome.outcome === 'refund_failed') status = 'REFUNDED';
      else if (outcome.outcome === 'expired') status = 'EXPIRED';
    } else {
      if (group.stripePaymentIntentId && group.stripePaymentIntentId.startsWith('pi_')) {
        await getStripe().paymentIntents.cancel(group.stripePaymentIntentId).catch(() => {});
      }
      await prisma.checkoutDraft.updateMany({ where: { groupId: group.id, status: 'HOLDING' }, data: { status: 'EXPIRED' } });
      await prisma.checkoutGroup.update({ where: { id: group.id }, data: { status: 'EXPIRED' } });
      status = 'EXPIRED';
    }
  } else if (status === 'HOLDING' && group.paymentProvider === 'PAYPAL') {
    payment = { provider: 'paypal', paypalOrderId: group.paypalOrderId || null };
  } else if (status === 'HOLDING' && group.stripePaymentIntentId) {
    try {
      const pi = await getStripe().paymentIntents.retrieve(group.stripePaymentIntentId);
      if (pi.status === 'succeeded') {
        const outcome = await settleOrExpireStripeComboGroup(group.id);
        if (outcome.outcome === 'materialized') status = 'PAID';
        else if (outcome.outcome === 'refunded' || outcome.outcome === 'refund_failed') status = 'REFUNDED';
      } else if (pi.status === 'canceled') {
        await prisma.checkoutDraft.updateMany({ where: { groupId: group.id, status: 'HOLDING' }, data: { status: 'EXPIRED' } });
        await prisma.checkoutGroup.update({ where: { id: group.id }, data: { status: 'EXPIRED' } });
        status = 'EXPIRED';
      } else if (pi.client_secret) {
        payment = { provider: 'stripe', paymentIntentId: pi.id, clientSecret: pi.client_secret };
      }
    } catch (err) {
      console.error('[Travio Ghana] Could not retrieve combo PaymentIntent:', err.message);
    }
  }

  res.status(200).json({
    status: 'success',
    data: {
      group: {
        id: group.id,
        status,
        tier: group.tier,
        paymentProvider: group.paymentProvider,
        savePaymentMethod: group.paymentProvider !== 'PAYPAL' && Boolean(group.customerId),
        pickup: group.pickup,
        currency: group.currency,
        pricing: {
          subtotal: Number(group.subtotal),
          discounts: Number(group.discounts),
          comboDiscount: Number(group.comboDiscount),
          total: Number(group.total),
        },
        leadTraveler: group.leadTraveler,
        expiresAt: group.expiresAt,
        createdAt: group.createdAt,
        items: group.drafts.map((draft) => ({
          tourId: draft.tourId,
          title: draft.tour?.title || null,
          slug: draft.tour?.slug || null,
          coverPhoto: draft.tour?.coverPhoto || (Array.isArray(draft.tour?.photos) ? draft.tour.photos[0] : null) || null,
          location: [draft.tour?.city, draft.tour?.country].filter(Boolean).join(', '),
          travelDate: draft.travelDate,
          selectedTime: draft.selectedTime || null,
          optionId: draft.optionId || null,
          optionTitle: draft.payload?._optionTitle || null,
          travelers: draft.payload?.travelers || {},
          pricing: {
            currency: draft.pricing?.currency || group.currency,
            subtotal: draft.pricing?.subtotal ?? null,
            saleDiscount: draft.pricing?.saleDiscount ?? draft.pricing?.discount ?? 0,
            comboDiscount: draft.pricing?.comboDiscountShare || 0,
            total: draft.pricing?.total ?? null,
          },
        })),
        bookings: status === 'PAID'
          ? group.bookings.map((booking) => ({
              id: booking.id,
              bookingNumber: booking.bookingNumber,
              tourId: booking.tourId,
              title: booking.tour?.title || null,
              slug: booking.tour?.slug || null,
              coverPhoto: booking.tour?.coverPhoto || (Array.isArray(booking.tour?.photos) ? booking.tour.photos[0] : null) || null,
              travelDate: booking.travelDate,
              selectedTime: booking.selectedTime || null,
              status: booking.status,
              total: Number(booking.grossAmount),
              currency: booking.currency,
              travelers: booking.travelers,
            }))
          : [],
        payment,
      },
    },
  });
});

/** GET /travioghana/checkout/combo/paypal/approval/:groupId */
const getComboPaypalApproval = catchAsync(async (req, res, next) => {
  const groupId = String(req.params.groupId || '');
  if (!groupId) return next(new AppError('groupId is required', 400));

  const group = await prisma.checkoutGroup.findUnique({
    where: { id: groupId },
    select: { id: true, customerId: true, status: true, paymentProvider: true, paypalOrderId: true },
  });
  if (!requestOwnsGroup(req, group)) return next(new AppError('Payment not found', 404));
  if (group.paymentProvider !== 'PAYPAL' || !group.paypalOrderId) {
    return next(new AppError('This payment cannot be confirmed here', 409));
  }

  let result;
  try {
    result = await payments.getComboPaypalApproval(group.id);
  } catch (err) {
    console.error('[Travio Ghana] Could not reach PayPal for combo approval:', err.message);
    return next(new AppError('Could not reach PayPal. Please try again.', 502));
  }

  switch (result.reason) {
    case 'missing_group':
      return next(new AppError('groupId is required', 400));
    case 'not_found':
      return next(new AppError('Payment not found', 404));
    case 'provider_mismatch':
      return next(new AppError('This payment cannot be confirmed here', 409));
    default:
      break;
  }

  const approvable = ['CREATED', 'PAYER_ACTION_REQUIRED']
    .includes(String(result.orderStatus || '').toUpperCase());
  if (result.status === 'HOLDING' && !result.approvalUrl && approvable) {
    return next(new AppError('PayPal did not return an approval link', 502));
  }

  res.status(200).json({
    status: 'success',
    data: {
      status: result.status,
      orderStatus: result.orderStatus,
      approvalUrl: result.approvalUrl,
      groupId: group.id,
      summary: result.summary || null,
    },
  });
});

/** POST /travioghana/checkout/combo/paypal/capture */
const captureComboPaypalPayment = catchAsync(async (req, res, next) => {
  const orderIdInput = req.body?.orderId || req.body?.token || '';
  const groupIdInput = req.body?.groupId || req.params?.groupId || '';
  if (!orderIdInput && !groupIdInput) return next(new AppError('orderId is required', 400));

  const select = { id: true, customerId: true, status: true, paymentProvider: true, paypalOrderId: true };
  const group = groupIdInput
    ? await prisma.checkoutGroup.findUnique({ where: { id: String(groupIdInput) }, select })
    : await prisma.checkoutGroup.findUnique({ where: { paypalOrderId: String(orderIdInput) }, select });
  if (!requestOwnsGroup(req, group)) return next(new AppError('Payment not found', 404));
  if (group.paymentProvider !== 'PAYPAL' || !group.paypalOrderId) {
    return next(new AppError('This payment cannot be confirmed here', 409));
  }
  const orderId = String(orderIdInput || group.paypalOrderId);
  if (orderId !== group.paypalOrderId) {
    return next(new AppError('This payment cannot be confirmed here', 409));
  }

  let result;
  try {
    result = await payments.captureComboAndSettlePaypal(orderId, {
      customerId: group.customerId || null,
      groupId: group.id,
    });
  } catch (err) {
    console.error('[Travio Ghana] Combo PayPal capture failed:', orderId, err.message);
    return next(new AppError(
      'We could not confirm the PayPal payment just now. If money has left your account it is safe — we will either complete the booking or refund it in full. Quote this reference to support: ' + orderId,
      502,
      { code: 'PAYPAL_CAPTURE_UNCONFIRMED' },
    ));
  }

  switch (result.reason) {
    case 'missing_order':
      return next(new AppError('orderId is required', 400));
    case 'not_found':
    case 'not_owner':
      return next(new AppError('Payment not found', 404));
    case 'provider_mismatch':
      return next(new AppError('This payment cannot be confirmed here', 409));
    case 'declined':
      return next(new AppError('PayPal declined the payment. Please try again with a different method.', 402));
    case 'processing':
    case 'not_captured':
      return res.status(202).json({
        status: 'success',
        data: { status: 'PROCESSING', message: 'Payment is still being confirmed.' },
      });
    case 'refunded':
      return next(new AppError('This combo hold ended before payment completed. You have been refunded in full.', 409));
    case 'amount_mismatch':
      return next(new AppError('The amount paid did not match this combo. You have been refunded in full.', 409));
    case 'oversold':
      return next(new AppError('One of the tours in this combo sold out while you were paying. You have been refunded in full.', 409));
    case 'unmapped':
      return next(new AppError('Payment received but it could not be matched to a combo. Our team has been notified.', 409));
    default:
      break;
  }

  if (!result.ok) {
    return res.status(202).json({
      status: 'success',
      data: { status: 'PROCESSING', message: 'Payment is still being confirmed.' },
    });
  }

  res.status(200).json({
    status: 'success',
    data: { status: 'PAID', groupId: group.id, orderId },
  });
});

/** POST /travioghana/checkout/combo/:groupId/release */
const releaseComboCheckoutGroup = catchAsync(async (req, res) => {
  const { groupId } = req.params;
  const group = await prisma.checkoutGroup.findUnique({
    where: { id: groupId },
    select: {
      id: true,
      customerId: true,
      status: true,
      paymentProvider: true,
      stripePaymentIntentId: true,
    },
  });
  if (!requestOwnsGroup(req, group) || group.status !== 'HOLDING') {
    return res.status(200).json({ status: 'success', data: { released: false, status: group?.status || null } });
  }

  if (group.paymentProvider === 'STRIPE') {
    const outcome = await settleOrExpireStripeComboGroup(group.id);
    const released = outcome.outcome === 'expired';
    const status = outcome.outcome === 'materialized'
      ? 'PAID'
      : outcome.outcome === 'refunded' || outcome.outcome === 'refund_failed'
        ? 'REFUNDED'
        : outcome.outcome === 'expired'
          ? 'EXPIRED'
          : 'HOLDING';
    return res.status(200).json({ status: 'success', data: { released, status } });
  }

  if (group.stripePaymentIntentId && group.stripePaymentIntentId.startsWith('pi_')) {
    await getStripe().paymentIntents.cancel(group.stripePaymentIntentId).catch(() => {});
  }
  await prisma.checkoutDraft.updateMany({ where: { groupId: group.id, status: 'HOLDING' }, data: { status: 'EXPIRED' } });
  await prisma.checkoutGroup.update({ where: { id: group.id }, data: { status: 'EXPIRED' } });

  res.status(200).json({ status: 'success', data: { released: true, status: 'EXPIRED' } });
});

module.exports = {
  getDecemberDeals,
  calculateComboCheckout,
  confirmComboBooking,
  getComboCheckoutGroup,
  createComboPaymentIntent,
  releaseComboCheckoutGroup,
  getComboPaypalApproval,
  captureComboPaypalPayment,
};
