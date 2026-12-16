/**
 * Public Stays storefront API.
 *
 * Browse, availability and quote are public. Booking/payment/cancel require a
 * signed-in customer; guest booking is deliberately not supported.
 *
 * This controller owns the marketplace booking hold. The supplier dashboard
 * controller remains the supplier-created/offline reservation path.
 */
const crypto = require('crypto');
const prisma = require('../../core/services/prismaClient');
const catchAsync = require('../../core/services/catchAsync');
const AppError = require('../../core/services/appError');
const { generateBookingNumber } = require('../../core/services/bookingHelpers');
const { calculateCommission } = require('../../core/services/stripeHelpers');
const { enqueueNotification } = require('../../core/services/queue');
const { getBrand } = require('../../../config/brands');
const {
  dateKey,
  parseDateKey,
  addDays,
  nightsBetween,
  serializeStayBooking,
} = require('./staysShared');
const bookingPrivate = require('./staysBookingsController')._private;
const {
  normalizePricingData,
  planPrice,
  basePlanForRoom,
} = require('./staysPricing');
const {
  ACTIVE_BOOKING_STATUSES,
  buildAvailabilityCalendar,
} = require('./staysAvailabilityEngine');
const paymentService = require('./staysPaymentService');
const { emitStayEvent } = require('../../core/services/staysRealtime');

const INVENTORY_LOCK_NAMESPACE = 4242;
const PAY_LATER_LEAD_DAYS = 7;
const PAY_NOW_HOLD_MINUTES = 30;

function round(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function objectOrEmpty(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function slugify(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function publicSlug(row) {
  return row.slug || row.id;
}

function normalizePhotos(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((photo) => (typeof photo === 'string' ? photo : photo?.url || photo?.src || null))
    .filter(Boolean)
    .slice(0, 20);
}

function propertyRooms(data) {
  return Array.isArray(data.rooms) ? data.rooms.filter((room) => room && room.id) : [];
}

function propertyRatePlans(data) {
  return Array.isArray(data.ratePlans) ? data.ratePlans.filter((plan) => plan && plan.id) : [];
}

function planForRoom(data, roomId, planId) {
  const allPlans = propertyRatePlans(data);
  const plans = allPlans.filter((plan) => plan.roomId === roomId);
  if (planId) return plans.find((plan) => plan.id === planId) || null;
  const room = propertyRooms(data).find((row) => row.id === roomId);
  return room ? basePlanForRoom(room, allPlans) : plans[0] || null;
}

function sourceCurrency(data) {
  return String(data.currency || 'GHS').toUpperCase();
}

function priceSnapshot(data, plan, room) {
  const currency = sourceCurrency(data);
  const plans = propertyRatePlans(data);
  const amount = plan
    ? planPrice(plan, room, plans)
    : Number(room?.price ?? data.pricePerNight ?? 0);
  const fxRate = currency === 'USD' ? 1 : paymentService.STAYS_GHS_PER_USD();
  // `priceGhs` is the storefront's GHS price band field. A USD-priced builder
  // payload keeps the correct USD amount in `priceUsd` while this is converted
  // back to GHS.
  const priceGhs = currency === 'USD' ? amount * fxRate : amount;
  return {
    priceGhs: round(priceGhs),
    priceUsd: paymentService.toUsd(amount, currency, fxRate),
    currency,
    fxRate,
  };
}

function publicCancellationPolicy(data, plan) {
  return paymentService.policyForPlan(plan, data);
}

function serializePublicOffer(offer) {
  const config = objectOrEmpty(offer.promotionConfig);
  const audience = String(config.audience || 'EVERYONE').toUpperCase();
  if (audience === 'MEMBERS' || audience === 'MEMBER' || audience === 'SECRET') return null;
  if (offer.isActive === false) return null;
  const now = new Date();
  const todayKey = now.toISOString().slice(0, 10);
  const kind = String(offer.promotionKind || '').toUpperCase();
  if (String(offer.capacityType || '').toUpperCase() === 'CAPPED') {
    const max = Number(offer.maxSpots) || 0;
    if (max > 0 && (Number(offer.spotsSold) || 0) >= max) return null;
  }
  if (kind === 'PROPERTY_DEAL') {
    const start = offer.startDate ? new Date(offer.startDate) : null;
    const end = offer.endDate ? new Date(offer.endDate) : null;
    if (start && now < start) return null;
    if (end && now.getTime() > end.getTime() + 86400000) return null;
  } else {
    const endKey = offer.endDate ? new Date(offer.endDate).toISOString().slice(0, 10) : null;
    if (endKey && todayKey > endKey) return null;
    if (config.bookStartAt && now < new Date(config.bookStartAt)) return null;
    if (config.bookEndAt && now.getTime() > new Date(config.bookEndAt).getTime() + 86400000) return null;
  }
  return {
    id: offer.id,
    name: offer.name,
    promotionKind: offer.promotionKind || null,
    offerType: offer.offerType,
    discountType: offer.discountType,
    discountPercentage: Number(offer.discountPercentage) || 0,
    fixedDiscountValue: offer.fixedDiscountValue != null ? Number(offer.fixedDiscountValue) : null,
    requiresPromoCode: Boolean(offer.promoCode),
    stackable: Boolean(offer.stackable),
    specificWeekdays: Array.isArray(offer.specificWeekdays) ? offer.specificWeekdays : [],
    timeSlotMode: offer.timeSlotMode,
    startDate: offer.startDate,
    endDate: offer.endDate,
    promotionConfig: {
      bookWindow: config.bookWindow || null,
      lengthOfStay: config.lengthOfStay || null,
      minimumNights: config.minimumNights ?? null,
      availableMonths: config.availableMonths || [],
      bookStartAt: config.bookStartAt || null,
      bookEndAt: config.bookEndAt || null,
    },
  };
}

function serializePublicStay(row, { detail = false, offers = [] } = {}) {
  const data = normalizePricingData(objectOrEmpty(row.data));
  const rooms = propertyRooms(data);
  const plans = propertyRatePlans(data);
  const primaryRoom = rooms[0] || null;
  const primaryPlan = primaryRoom ? planForRoom(data, primaryRoom.id) : null;
  const price = priceSnapshot(data, primaryPlan, primaryRoom);
  const cancellationPolicy = data.cancellationPolicy
    ? paymentService.policyForPlan(primaryPlan, data)
    : publicCancellationPolicy(data, primaryPlan);
  const rawFeatures = [data.features, data.amenities, data.facilities]
    .find((value) => Array.isArray(value) && value.length > 0) || [];
  const features = rawFeatures
    .map((item) => (typeof item === 'string' ? item : item?.name || item?.label || null))
    .filter(Boolean);
  const rawCategories = Array.isArray(data.categories)
    ? data.categories
    : data.category
      ? [data.category]
      : row.type
        ? [row.type]
        : [];
  const categories = rawCategories
    .map((item) => (
      typeof item === 'string' ? item : item?.id || item?.name || item?.label || null
    ))
    .filter(Boolean);
  const configuredMaxGuests = Number(data.maxGuests);
  const maxGuests = Number.isFinite(configuredMaxGuests) && configuredMaxGuests > 0
    ? configuredMaxGuests
    : rooms.reduce((max, room) => Math.max(max, Number(room.adults || 0) + Number(room.children || 0)), 0);

  return {
    id: row.id,
    slug: publicSlug(row),
    name: row.name,
    type: row.type || data.type || null,
    city: row.city || data.city || '',
    area: data.area || data.neighbourhood || data.town || '',
    region: data.region || data.cityRegion || '',
    country: row.country || data.country || 'Ghana',
    description: firstString(data.shortDescription, data.description, data.about),
    address: data.address || '',
    photos: normalizePhotos(data.photos),
    coverPhoto: normalizePhotos(data.photos)[0] || null,
    features: features.slice(0, 30),
    categories: categories.slice(0, 12),
    priceGhs: price.priceGhs,
    priceUsd: price.priceUsd,
    sourceCurrency: price.currency,
    currency: 'USD',
    roomCount: rooms.length,
    maxGuests,
    rating: 0,
    reviewCount: 0,
    cancellationPolicy,
    status: 'Live',
    revision: row.revision || 0,
    createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
    updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null,
    offers: (offers || []).map(serializePublicOffer).filter(Boolean),
    ...(detail
      ? {
        rooms: rooms.map((room) => {
          const roomPlan = planForRoom(data, room.id);
          const roomPrice = priceSnapshot(data, roomPlan, room);
          return {
            id: room.id,
            name: room.name || room.kind || 'Room',
            kind: room.kind || room.name || 'Room',
            count: Number(room.count) || 1,
            adults: Number(room.adults) || 1,
            children: Number(room.children) || 0,
            beds: room.beds || null,
            size: room.size || null,
            bathroom: room.bathroom || null,
            meal: room.meal || null,
            amenities: Array.isArray(room.amenities) ? room.amenities : [],
            priceGhs: roomPrice.priceGhs,
            priceUsd: roomPrice.priceUsd,
            cancellationPolicy: publicCancellationPolicy(data, roomPlan),
            ratePlans: plans
              .filter((plan) => plan.roomId === room.id)
              .map((plan) => {
                const planPrice = priceSnapshot(data, plan, room);
                return {
                  id: plan.id,
                  name: plan.name || 'Rate plan',
                  priceGhs: planPrice.priceGhs,
                  priceUsd: planPrice.priceUsd,
                  minStay: plan.minStay ?? null,
                  maxStay: plan.maxStay ?? null,
                  cancellationPolicy: publicCancellationPolicy(data, plan),
                };
              }),
          };
        }),
      }
      : {}),
  };
}

async function findPublicProperty(key) {
  const row = await prisma.stayProperty.findFirst({
    where: {
      status: 'ACTIVE',
      OR: [{ slug: key }, { id: key }],
    },
  });
  if (!row) throw new AppError('Stay property not found', 404);
  return row;
}

function parseStayDates(body) {
  const checkIn = parseDateKey(body?.checkIn);
  const checkOut = parseDateKey(body?.checkOut);
  if (!checkIn || !checkOut) throw new AppError('Valid check-in and check-out dates are required', 400);
  const nights = nightsBetween(checkIn, checkOut);
  if (nights <= 0) throw new AppError('Check-out must be after check-in', 400);
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  if (checkIn.getTime() < today.getTime()) {
    throw new AppError('Check-in cannot be in the past', 400);
  }
  return { checkIn, checkOut, nights };
}

function travellersFrom(body) {
  try {
    return bookingPrivate.parseTravellers(body);
  } catch (err) {
    throw new AppError(err.message || 'Invalid travellers', 400);
  }
}

const MAX_CALENDAR_DAYS = 93;

function parseCalendarRange(query) {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const from = query?.from ? parseDateKey(query.from) : today;
  if (!from) throw new AppError('Valid start date is required', 400);
  const to = query?.to ? parseDateKey(query.to) : addDays(from, 30);
  if (!to) throw new AppError('Valid end date is required', 400);
  if (to < from) throw new AppError('End date cannot be before start date', 400);
  const days = nightsBetween(from, to) + 1;
  if (days > MAX_CALENDAR_DAYS) {
    throw new AppError(`Choose a range of ${MAX_CALENDAR_DAYS} days or fewer`, 400);
  }
  return { from, to, days };
}

function valueAddIdsFrom(body) {
  return Array.isArray(body?.valueAddIds)
    ? body.valueAddIds.filter((id) => typeof id === 'string').slice(0, 20)
    : [];
}

function promoCodeFrom(body) {
  return typeof body?.promoCode === 'string' ? body.promoCode.trim().toUpperCase() : '';
}

async function quoteFor({
  property,
  room,
  plan,
  checkIn,
  checkOut,
  nights,
  travellers,
  valueAddIds,
  promoCode = '',
  guestKey = null,
  audience = 'everyone',
}) {
  const pricing = await bookingPrivate.priceStayNights({
    tx: prisma,
    property,
    room,
    plan,
    checkIn,
    checkOut,
    nights,
    travellers,
    valueAddIds,
    promoCode,
    guestKey,
    audience,
  });
  const data = objectOrEmpty(property.data);
  const currency = sourceCurrency(data);
  const fxRate = currency === 'USD' ? 1 : paymentService.STAYS_GHS_PER_USD();
  return {
    ...pricing,
    currency: 'USD',
    sourceCurrency: currency,
    sourceAmount: round(pricing.total),
    amount: paymentService.toUsd(pricing.total, currency, fxRate),
    originalAmount: paymentService.toUsd(pricing.originalTotal ?? pricing.total, currency, fxRate),
    appliedOffers: pricing.appliedOffers || [],
    fxRate,
    cancellationPolicy: publicCancellationPolicy(data, plan),
  };
}

exports.listStays = catchAsync(async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
  const place = typeof req.query.place === 'string' ? req.query.place.trim().toLowerCase() : '';
  const category = typeof req.query.category === 'string' ? req.query.category.trim().toLowerCase() : '';
  const type = typeof req.query.type === 'string' ? req.query.type.trim().toLowerCase() : '';
  const guests = Number(req.query.guests) || 0;
  const sort = typeof req.query.sort === 'string' ? req.query.sort : 'recommended';

  const rows = await prisma.stayProperty.findMany({
    where: { status: 'ACTIVE' },
    orderBy: { updatedAt: 'desc' },
    take: 200,
  });

  let offersByProperty = new Map();
  try {
    if (prisma.stayOffer?.findMany && rows.length) {
      const offerRows = await prisma.stayOffer.findMany({
        where: { isActive: true, supplierId: { in: [...new Set(rows.map((row) => row.supplierId))] } },
        include: { targets: true },
      });
      for (const offer of offerRows) {
        for (const target of offer.targets || []) {
          const list = offersByProperty.get(target.propertyId) || [];
          list.push(offer);
          offersByProperty.set(target.propertyId, list);
        }
      }
    }
  } catch {
    offersByProperty = new Map();
  }
  let stays = rows.map((row) => serializePublicStay(row, { offers: offersByProperty.get(row.id) || [] }));
  if (q) {
    stays = stays.filter((stay) => {
      const haystack = [stay.name, stay.city, stay.area, stay.region, stay.type, ...(stay.features || []), ...(stay.categories || [])]
        .filter(Boolean).join(' ').toLowerCase();
      return haystack.includes(q);
    });
  }
  if (place) {
    stays = stays.filter((stay) => [stay.city, stay.area, stay.region].filter(Boolean).join(' ').toLowerCase().includes(place));
  }
  if (category) {
    stays = stays.filter((stay) => (stay.categories || []).some((item) => String(item).toLowerCase() === category));
  }
  if (type) {
    stays = stays.filter((stay) => String(stay.type || '').toLowerCase() === type);
  }
  if (guests > 0) {
    stays = stays.filter((stay) => Number(stay.maxGuests || 0) >= guests);
  }
  if (sort === 'price-asc') stays.sort((a, b) => a.priceUsd - b.priceUsd);
  else if (sort === 'price-desc') stays.sort((a, b) => b.priceUsd - a.priceUsd);
  else if (sort === 'newest') stays.sort((a, b) => b.revision - a.revision);

  res.status(200).json({ status: 'success', data: { stays, total: stays.length, currency: 'USD' } });
});

exports.getStay = catchAsync(async (req, res) => {
  const row = await findPublicProperty(req.params.slug);
  let offers = [];
  try {
    if (prisma.stayOffer?.findMany) {
      offers = await prisma.stayOffer.findMany({
        where: { isActive: true, supplierId: row.supplierId, targets: { some: { propertyId: row.id } } },
        include: { targets: true },
      });
    }
  } catch {
    offers = [];
  }
  res.status(200).json({ status: 'success', data: { stay: serializePublicStay(row, { detail: true, offers }) } });
});

/**
 * The traveller's saved stays. Kept in the Stays vertical rather than the
 * platform User.wishlist so saving a property never mixes with saved tours,
 * restaurants or places.
 */
exports.listWishlist = catchAsync(async (req, res) => {
  const items = await prisma.stayWishlistItem.findMany({
    where: {
      userId: req.user.id,
      property: { status: 'ACTIVE' },
    },
    orderBy: { addedAt: 'desc' },
    include: { property: true },
  });
  const stays = items
    .filter((item) => item.property)
    .map((item) => ({
      ...serializePublicStay(item.property),
      addedAt: item.addedAt,
    }));

  res.status(200).json({
    status: 'success',
    results: stays.length,
    data: { stays },
  });
});

exports.addWishlist = catchAsync(async (req, res, next) => {
  const propertyId = String(req.params.propertyId || '').trim();
  const property = await prisma.stayProperty.findFirst({
    where: { id: propertyId, status: 'ACTIVE' },
    select: { id: true },
  });
  if (!property) return next(new AppError('Stay not found', 404));

  await prisma.stayWishlistItem.upsert({
    where: { userId_propertyId: { userId: req.user.id, propertyId } },
    create: { userId: req.user.id, propertyId },
    update: {},
  });

  res.status(200).json({ status: 'success', data: { isWishlisted: true } });
});

// Idempotent: an already-removed stay is not an error, so a replayed delete
// never surfaces to the traveller.
exports.removeWishlist = catchAsync(async (req, res) => {
  const propertyId = String(req.params.propertyId || '').trim();
  await prisma.stayWishlistItem.deleteMany({
    where: { userId: req.user.id, propertyId },
  });
  res.status(200).json({ status: 'success', data: { isWishlisted: false } });
});

exports.getAvailabilityCalendar = catchAsync(async (req, res) => {
  const row = await findPublicProperty(req.params.slug);
  const { from, to } = parseCalendarRange(req.query);
  const travellers = travellersFrom(req.query);
  const data = objectOrEmpty(row.data);
  const rooms = propertyRooms(data);
  const ratePlans = propertyRatePlans(data);

  const [overrides, rules, bookings] = await Promise.all([
    prisma.stayAvailabilityOverride.findMany({
      where: { propertyId: row.id, date: { gte: from, lte: to } },
      orderBy: { date: 'asc' },
    }),
    prisma.stayRestrictionRule.findMany({
      where: {
        propertyId: row.id,
        isActive: true,
        AND: [
          { OR: [{ startDate: null }, { startDate: { lte: to } }] },
          { OR: [{ endDate: null }, { endDate: { gte: from } }] },
        ],
      },
    }),
    prisma.stayBooking.findMany({
      where: {
        propertyId: row.id,
        status: { in: ACTIVE_BOOKING_STATUSES },
        checkIn: { lt: addDays(to, 1) },
        checkOut: { gt: from },
      },
      select: {
        roomId: true,
        ratePlanId: true,
        checkIn: true,
        checkOut: true,
        status: true,
      },
    }),
  ]);

  const days = buildAvailabilityCalendar({
    from,
    to,
    data,
    rooms,
    ratePlans,
    overrides,
    rules,
    bookings,
    travellers,
  });

  res.status(200).json({
    status: 'success',
    data: {
      propertyId: row.id,
      slug: publicSlug(row),
      from: dateKey(from),
      to: dateKey(to),
      currency: 'USD',
      timezone: typeof data.timezone === 'string' && data.timezone ? data.timezone : 'Africa/Accra',
      travellers,
      days,
    },
  });
});

exports.getAvailability = catchAsync(async (req, res) => {
  const row = await findPublicProperty(req.params.slug);
  const { checkIn, checkOut, nights } = parseStayDates(req.query);
  const travellers = travellersFrom(req.query);
  const data = objectOrEmpty(row.data);
  const rooms = propertyRooms(data);
  if (!rooms.length) throw new AppError('This property has no bookable rooms', 400);

  const results = [];
  for (const room of rooms) {
    const plans = propertyRatePlans(data).filter((plan) => plan.roomId === room.id);
    const planRows = plans.length ? plans : [null];
    const checked = [];
    for (const plan of planRows) {
      try {
        const quote = await quoteFor({
          property: row,
          room,
          plan,
          checkIn,
          checkOut,
          nights,
          travellers,
          valueAddIds: valueAddIdsFrom({ valueAddIds: req.query.valueAddIds }),
          promoCode: promoCodeFrom(req.query),
          guestKey: req.user?.id || null,
          audience: 'everyone',
        });
        checked.push({
          ratePlanId: plan?.id || null,
          ratePlanName: plan?.name || null,
          available: true,
          amount: quote.amount,
          originalAmount: quote.originalAmount,
          appliedOffers: quote.appliedOffers,
          sourceAmount: quote.sourceAmount,
          sourceCurrency: quote.sourceCurrency,
          fxRate: quote.fxRate,
          cancellationPolicy: quote.cancellationPolicy,
        });
      } catch (err) {
        checked.push({
          ratePlanId: plan?.id || null,
          ratePlanName: plan?.name || null,
          available: false,
          reason: err.message,
          cancellationPolicy: publicCancellationPolicy(data, plan),
        });
      }
    }
    results.push({
      id: room.id,
      name: room.name || room.kind || 'Room',
      kind: room.kind || room.name || 'Room',
      adults: Number(room.adults) || 1,
      children: Number(room.children) || 0,
      available: checked.some((item) => item.available),
      ratePlans: checked,
    });
  }

  res.status(200).json({
    status: 'success',
    data: {
      propertyId: row.id,
      slug: publicSlug(row),
      checkIn: dateKey(checkIn),
      checkOut: dateKey(checkOut),
      nights,
      travellers,
      rooms: results,
      currency: 'USD',
    },
  });
});

exports.quote = catchAsync(async (req, res) => {
  const body = objectOrEmpty(req.body);
  if (!body.propertyId && !body.slug) throw new AppError('Property is required', 400);
  if (!body.roomId) throw new AppError('Room is required', 400);
  const row = body.propertyId
    ? (await prisma.stayProperty.findFirst({ where: { id: body.propertyId, status: 'ACTIVE' } }))
    : await findPublicProperty(body.slug);
  if (!row) throw new AppError('Stay property not found', 404);

  const { checkIn, checkOut, nights } = parseStayDates(body);
  const data = objectOrEmpty(row.data);
  const room = propertyRooms(data).find((item) => item.id === body.roomId);
  if (!room) throw new AppError('Room not found', 404);
  const plan = planForRoom(data, room.id, body.ratePlanId || null);
  if (body.ratePlanId && !plan) throw new AppError('Rate plan not found for this room', 404);
  const travellers = travellersFrom(body);
  const quote = await quoteFor({
    property: row,
    room,
    plan,
    checkIn,
    checkOut,
    nights,
    travellers,
    valueAddIds: valueAddIdsFrom(body),
    promoCode: promoCodeFrom(body),
    guestKey: req.user?.id || body.guestEmail || null,
    audience: req.user?.isMember ? 'members' : 'everyone',
  });

  res.status(200).json({
    status: 'success',
    data: {
      quote: {
        propertyId: row.id,
        slug: publicSlug(row),
        roomId: room.id,
        roomName: room.name || room.kind || null,
        ratePlanId: plan?.id || null,
        ratePlanName: plan?.name || null,
        checkIn: dateKey(checkIn),
        checkOut: dateKey(checkOut),
        nights,
        travellers,
        ...quote,
      },
    },
  });
});

exports.createBooking = catchAsync(async (req, res) => {
  if (!req.user?.id) throw new AppError('Please log in to book a stay', 401);
  const body = objectOrEmpty(req.body);
  if (!body.propertyId && !body.slug) throw new AppError('Property is required', 400);
  if (!body.roomId) throw new AppError('Room is required', 400);
  const { checkIn, checkOut, nights } = parseStayDates(body);
  const travellers = travellersFrom(body);
  const valueAddIds = valueAddIdsFrom(body);
  const paymentTiming = body.paymentTiming === 'later' ? 'later' : 'now';
  const paymentProvider = String(body.paymentProvider || 'STRIPE').toUpperCase() === 'PAYPAL' ? 'PAYPAL' : 'STRIPE';

  const initial = body.propertyId
    ? await prisma.stayProperty.findFirst({ where: { id: body.propertyId, status: 'ACTIVE' } })
    : await findPublicProperty(body.slug);
  if (!initial) throw new AppError('Stay property not found', 404);

  const now = new Date();
  const due = new Date(checkIn.getTime() - PAY_LATER_LEAD_DAYS * 24 * 60 * 60 * 1000);
  if (paymentTiming === 'later' && due.getTime() <= now.getTime()) {
    throw new AppError(`Reserve & Pay Later is only available at least ${PAY_LATER_LEAD_DAYS} days before check-in. Choose Pay now.`, 400);
  }
  const holdExpiresAt = paymentTiming === 'later'
    ? due
    : new Date(now.getTime() + PAY_NOW_HOLD_MINUTES * 60 * 1000);
  const paymentLinkToken = paymentTiming === 'later' ? crypto.randomBytes(24).toString('hex') : null;
  const bookingNumber = await generateBookingNumber('TRG-S');

  const guestFirstName = firstString(body.guestFirstName).slice(0, 80);
  const guestLastName = firstString(body.guestLastName).slice(0, 80);
  const guestName = firstString(
    `${guestFirstName} ${guestLastName}`.trim(),
    body.guestName,
    req.user.name,
    req.user.email,
    'Guest',
  ).slice(0, 200);
  const submittedEmail = firstString(body.guestEmail);
  if (submittedEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(submittedEmail)) {
    throw new AppError('Enter a valid guest email address', 400);
  }
  const guestEmail = firstString(submittedEmail, req.user.email) || null;
  const guestPhone = firstString(body.guestPhone, req.user.phone).slice(0, 40) || null;
  const requestedRooms = Math.max(1, Math.min(20, Math.trunc(Number(body.rooms) || 1)));

  const booking = await prisma.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(
      'SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock($1::int, hashtext($2)::int)) AS lock',
      INVENTORY_LOCK_NAMESPACE,
      `${initial.id}:${body.roomId}`,
    );
    const property = await tx.stayProperty.findFirst({ where: { id: initial.id, status: 'ACTIVE' } });
    if (!property) throw new AppError('Stay property is no longer available', 409);
    const data = objectOrEmpty(property.data);
    const room = propertyRooms(data).find((item) => item.id === body.roomId);
    if (!room) throw new AppError('Room not found', 404);
    const plan = planForRoom(data, room.id, body.ratePlanId || null);
    if (body.ratePlanId && !plan) throw new AppError('Rate plan not found for this room', 404);
    const guestKey = req.user?.id || null;
    const pricing = await bookingPrivate.priceStayNights({
      tx,
      property,
      room,
      plan,
      checkIn,
      checkOut,
      nights,
      travellers,
      valueAddIds,
      promoCode: promoCodeFrom(body),
      guestKey,
      audience: req.user?.isMember ? 'members' : 'everyone',
    });
    await bookingPrivate.reserveAppliedOffers(tx, {
      appliedOffers: pricing.appliedOffers || [],
      guestKey,
      propertyId: property.id,
    });
    const currency = sourceCurrency(data);
    const fxRate = currency === 'USD' ? 1 : paymentService.STAYS_GHS_PER_USD();
    const amount = paymentService.toUsd(pricing.total, currency, fxRate);
    if (!(amount > 0)) throw new AppError('A valid stay price is required', 400);
    const commission = await calculateCommission(amount);
    const cancellationPolicy = publicCancellationPolicy(data, plan);

    const created = await tx.stayBooking.create({
      data: {
        bookingNumber,
        supplierId: property.supplierId,
        propertyId: property.id,
        roomId: room.id,
        roomName: room.name || room.kind || null,
        ratePlanId: plan?.id || null,
        ratePlanName: plan?.name || null,
        customerId: req.user.id,
        guestFirstName: guestFirstName || null,
        guestLastName: guestLastName || null,
        guestName,
        guestEmail,
        guestPhone,
        checkIn,
        checkOut,
        nights,
        guests: travellers.totalGuests,
        adults: travellers.adults,
        children: travellers.childAges.length,
        childAges: travellers.childAges,
        rooms: requestedRooms,
        propertyCoverPhoto: normalizePhotos(data.photos)[0] || null,
        amount,
        currency: 'USD',
        status: 'NEW',
        paymentStatus: 'PENDING',
        origin: 'MARKETPLACE',
        appliedOffers: pricing.appliedOffers || [],
        paymentTiming,
        paymentDueAt: paymentTiming === 'later' ? due : null,
        holdExpiresAt,
        cancellationPolicy,
        specialRequests: typeof body.specialRequests === 'string'
          ? body.specialRequests.trim().slice(0, 1000) || null
          : null,
        commissionRate: commission.rate,
        platformCommission: commission.amount,
        supplierPayout: commission.supplierPayout,
        payment: {
          create: {
            provider: paymentProvider,
            purpose: paymentTiming === 'later' ? 'PAY_LATER' : 'BOOKING',
            currency: 'USD',
            amount,
            sourceAmountGhs: currency === 'GHS' ? round(pricing.total) : null,
            fxRate,
            status: 'PENDING',
            paymentLinkToken,
            paymentDueAt: paymentTiming === 'later' ? due : null,
            idempotencyKey: `stay-booking-${bookingNumber}`,
          },
        },
      },
      include: {
        property: {
          select: {
            id: true,
            name: true,
            slug: true,
            supplierId: true,
            city: true,
            country: true,
            data: true,
          },
        },
        payment: true,
        refunds: true,
      },
    });
    if ((pricing.appliedOffers || []).length && tx.stayOfferRedemption?.createMany) {
      await tx.stayOfferRedemption.createMany({
        data: pricing.appliedOffers.map((applied) => ({
          stayOfferId: applied.offerId,
          bookingId: created.id,
          propertyId: property.id,
          guestKey,
          discountAmount: applied.discount,
          active: true,
        })),
        skipDuplicates: true,
      });
    }
    return created;
  }, { isolationLevel: 'ReadCommitted', timeout: 15000, maxWait: 10000 });

  const brand = getBrand('ghana');
  const paymentLink = paymentLinkToken
    ? `${String(brand.storefrontUrl || 'https://travioghana.com').replace(/\/+$/, '')}/stays/payment/${paymentLinkToken}`
    : null;

  emitStayEvent({
    type: 'stays.booking.created',
    propertyId: booking.propertyId,
    supplierId: booking.supplierId,
    customerId: booking.customerId,
    bookingId: booking.id,
    status: booking.status,
    paymentStatus: booking.paymentStatus,
  });
  enqueueNotification({
    userId: booking.supplierId,
    type: 'BOOKING_CREATED',
    title: 'New stay booking',
    message: `${booking.guestName} reserved ${booking.property?.name || 'a property'} (${booking.bookingNumber}).`,
    domain: 'STAYS',
    data: {
      domain: 'STAYS',
      stayBookingId: booking.id,
      bookingId: booking.id,
      bookingNumber: booking.bookingNumber,
      propertyId: booking.propertyId,
      propertyName: booking.property?.name || '',
    },
  }).catch((err) => console.error('[Stays] booking notification failed:', err.message));

  if (paymentLink) {
    enqueueNotification({
      userId: req.user.id,
      type: 'STAY_PAYMENT_DUE',
      title: 'Complete your stay payment',
      message: `Reserve & Pay Later: complete payment for ${booking.property?.name || 'your stay'} by ${dateKey(due)}.`,
      domain: 'STAYS',
      data: {
        domain: 'STAYS',
        stayBookingId: booking.id,
        bookingId: booking.id,
        bookingNumber: booking.bookingNumber,
        propertyId: booking.propertyId,
        propertyName: booking.property?.name || '',
        paymentLink,
        paymentDueAt: due,
      },
    }).catch((err) => console.error('[Stays] payment reminder failed:', err.message));
  }

  res.status(201).json({
    status: 'success',
    data: {
      booking: serializePublicBooking(booking),
      paymentLink,
      paymentTiming,
      paymentProvider,
    },
  });
});

function serializePublicStayReview(row) {
  const property = row.property || null;
  const propertyData = objectOrEmpty(property?.data);
  const booking = row.booking || null;
  return {
    id: row.id,
    propertyId: row.propertyId,
    propertyName: property?.name || 'Stay',
    propertySlug: property?.slug || row.propertyId,
    propertyPhoto: normalizePhotos(propertyData.photos)[0] || null,
    bookingId: row.bookingId || null,
    bookingNumber: booking?.bookingNumber || null,
    roomName: booking?.roomName || null,
    checkIn: booking?.checkIn ? dateKey(booking.checkIn) : null,
    checkOut: booking?.checkOut ? dateKey(booking.checkOut) : null,
    nights: booking?.nights ?? null,
    guestName: row.guestName || 'Guest',
    rating: Number(row.rating) || 0,
    text: row.text || '',
    status: row.status,
    reply: row.reply || null,
    repliedAt: row.repliedAt || null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function serializePublicBooking(booking) {
  const base = serializeStayBooking(booking);
  const payment = booking.payment || null;
  const review = Array.isArray(booking.reviews) ? booking.reviews[0] : null;
  return {
    ...base,
    origin: booking.origin,
    paymentTiming: booking.paymentTiming,
    paymentDueAt: booking.paymentDueAt,
    holdExpiresAt: booking.holdExpiresAt,
    cancellationPolicy: booking.cancellationPolicy || null,
    review: review
      ? {
        id: review.id,
        rating: Number(review.rating) || 0,
        text: review.text || '',
        status: review.status,
        createdAt: review.createdAt,
        updatedAt: review.updatedAt,
      }
      : null,
    payment: payment
      ? {
        id: payment.id,
        provider: payment.provider,
        status: payment.status,
        amount: Number(payment.amount),
        currency: payment.currency,
        sourceAmountGhs: payment.sourceAmountGhs == null ? null : Number(payment.sourceAmountGhs),
        fxRate: payment.fxRate == null ? null : Number(payment.fxRate),
        paymentDueAt: payment.paymentDueAt,
        paidAt: payment.paidAt,
      }
      : null,
    paymentLink: payment?.paymentLinkToken
      ? `${String(getBrand('ghana').storefrontUrl || 'https://travioghana.com').replace(/\/+$/, '')}/stays/payment/${payment.paymentLinkToken}`
      : null,
    refunds: (booking.refunds || []).map((refund) => ({
      id: refund.id,
      amount: Number(refund.amount),
      currency: refund.currency,
      status: refund.status,
      reason: refund.reason,
      completedAt: refund.completedAt,
      createdAt: refund.createdAt,
    })),
  };
}

async function ownedBooking(bookingId, userId) {
  const booking = await prisma.stayBooking.findUnique({
    where: { id: bookingId },
    include: {
      property: {
        select: {
          id: true,
          name: true,
          slug: true,
          supplierId: true,
          city: true,
          country: true,
          data: true,
        },
      },
      payment: true,
      refunds: { orderBy: { createdAt: 'desc' } },
      reviews: { orderBy: { createdAt: 'desc' }, take: 1 },
    },
  });
  if (!booking) throw new AppError('Stay booking not found', 404);
  if (booking.customerId !== userId) throw new AppError('Stay booking not found or access denied', 404);
  return booking;
}

const reviewInclude = {
  property: { select: { id: true, name: true, slug: true, data: true } },
  booking: {
    select: {
      id: true,
      bookingNumber: true,
      roomName: true,
      checkIn: true,
      checkOut: true,
      nights: true,
    },
  },
};

exports.listMyBookings = catchAsync(async (req, res) => {
  const rows = await prisma.stayBooking.findMany({
    where: { customerId: req.user.id, origin: 'MARKETPLACE' },
    orderBy: { createdAt: 'desc' },
    take: 100,
    include: {
      property: {
        select: {
          id: true,
          name: true,
          slug: true,
          supplierId: true,
          city: true,
          country: true,
          data: true,
        },
      },
      payment: true,
      refunds: { orderBy: { createdAt: 'desc' } },
      reviews: { orderBy: { createdAt: 'desc' }, take: 1 },
    },
  });
  res.status(200).json({ status: 'success', data: { bookings: rows.map(serializePublicBooking) } });
});

exports.getBooking = catchAsync(async (req, res) => {
  const booking = await ownedBooking(req.params.id, req.user.id);
  res.status(200).json({ status: 'success', data: { booking: serializePublicBooking(booking) } });
});

exports.listMyReviews = catchAsync(async (req, res) => {
  const rows = await prisma.stayReview.findMany({
    where: { customerId: req.user.id },
    orderBy: { createdAt: 'desc' },
    take: 100,
    include: reviewInclude,
  });
  res.status(200).json({
    status: 'success',
    data: { reviews: rows.map(serializePublicStayReview) },
  });
});

exports.createBookingReview = catchAsync(async (req, res) => {
  const booking = await ownedBooking(req.params.id, req.user.id);
  if (booking.status === 'CANCELLED' || booking.status === 'NO_SHOW') {
    throw new AppError('Cancelled bookings cannot be reviewed', 400);
  }
  if (booking.paymentStatus !== 'SUCCEEDED') {
    throw new AppError('You can review your stay once payment is complete', 400);
  }
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const checkOut = new Date(booking.checkOut);
  if (booking.status !== 'COMPLETED' && checkOut.getTime() > today.getTime()) {
    throw new AppError('You can review your stay after check-out', 400);
  }
  if (Array.isArray(booking.reviews) && booking.reviews.length > 0) {
    throw new AppError('You have already reviewed this stay', 409);
  }

  const rating = Number(req.body?.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    throw new AppError('Choose a rating from 1 to 5', 400);
  }
  const text = typeof req.body?.text === 'string'
    ? req.body.text.trim().slice(0, 2000)
    : '';

  let created;
  try {
    created = await prisma.stayReview.create({
      data: {
        supplierId: booking.supplierId,
        propertyId: booking.propertyId,
        bookingId: booking.id,
        customerId: req.user.id,
        guestName: booking.guestName || req.user.name || req.user.email || 'Guest',
        rating,
        text,
        status: 'APPROVED',
      },
      include: reviewInclude,
    });
  } catch (err) {
    if (err?.code === 'P2002') {
      throw new AppError('You have already reviewed this stay', 409);
    }
    throw err;
  }

  enqueueNotification({
    userId: booking.supplierId,
    type: 'REVIEW_RECEIVED',
    title: 'New stay review',
    message: `${booking.guestName} left a ${rating}-star review for ${booking.property?.name || 'your property'}.`,
    domain: 'STAYS',
    data: {
      domain: 'STAYS',
      stayReviewId: created.id,
      stayBookingId: booking.id,
      bookingId: booking.id,
      propertyId: booking.propertyId,
      propertyName: booking.property?.name || '',
    },
  }).catch(() => {});

  res.status(201).json({
    status: 'success',
    data: { review: serializePublicStayReview(created) },
  });
});

exports.getPaymentByToken = catchAsync(async (req, res) => {
  const payment = await prisma.stayPayment.findUnique({
    where: { paymentLinkToken: req.params.token },
    include: {
      stayBooking: {
        include: {
          property: {
            select: {
              id: true,
              name: true,
              slug: true,
              supplierId: true,
              city: true,
              country: true,
              data: true,
            },
          },
          payment: true,
          refunds: { orderBy: { createdAt: 'desc' } },
          reviews: { orderBy: { createdAt: 'desc' }, take: 1 },
        },
      },
    },
  });
  if (!payment) throw new AppError('Payment link not found', 404);
  if (payment.stayBooking.customerId !== req.user.id) throw new AppError('Payment link not found', 404);
  res.status(200).json({ status: 'success', data: { booking: serializePublicBooking(payment.stayBooking), paymentLinkToken: req.params.token } });
});

exports.createPaymentIntent = catchAsync(async (req, res) => {
  const result = await paymentService.createStripeIntentForBooking({ bookingId: req.params.id, userId: req.user.id });
  res.status(200).json({ status: 'success', data: result });
});

exports.createPaypalOrder = catchAsync(async (req, res) => {
  const result = await paymentService.createPaypalOrderForBooking({ bookingId: req.params.id, userId: req.user.id });
  res.status(200).json({ status: 'success', data: result });
});

exports.capturePaypal = catchAsync(async (req, res) => {
  const result = await paymentService.capturePaypalForBooking({ bookingId: req.params.id, userId: req.user.id });
  res.status(200).json({ status: 'success', data: result });
});

exports.cancelBooking = catchAsync(async (req, res) => {
  const result = await paymentService.cancelStayBooking({
    bookingId: req.params.id,
    userId: req.user.id,
    cancelledBy: 'customer',
    reason: req.body?.reason || 'CUSTOMER_REQUEST',
    note: req.body?.note || null,
  });
  res.status(200).json({
    status: 'success',
    data: {
      booking: serializePublicBooking({
        ...result.booking,
        payment: result.booking.payment,
        refunds: result.refund ? [result.refund] : [],
      }),
      refund: result.refund,
      refundAmount: result.refundAmount,
      refundKind: result.refundKind,
      policy: result.policy,
    },
  });
});

module.exports._private = {
  serializePublicStay,
  publicSlug,
  slugify,
  quoteFor,
  sourceCurrency,
  priceSnapshot,
};
