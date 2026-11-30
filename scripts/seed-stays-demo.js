#!/usr/bin/env node
/**
 * Seed the Stays demo reservations for API mode.
 *
 * The Stays dashboard's mock dataset is only used when
 * `VITE_STAYS_DATA_SOURCE=mock`. In API mode the same reservations have to
 * exist in Postgres; this script creates the three demo properties and the
 * fourteen reference reservations without going through booking validation
 * (the demo data intentionally includes past, overlapping and cancelled
 * stays).
 *
 * Usage:
 *   STAYS_DEMO_SUPPLIER_EMAIL=owner@example.com npm run seed:stays-demo
 *   STAYS_DEMO_SUPPLIER_ID=user_... npm run seed:stays-demo
 *
 * Safety:
 *   - development/staging/test: target the explicit supplier, otherwise the
 *     supplier that already owns the first StayProperty, otherwise the seeded
 *     dev supplier (rxsieon@gmail.com).
 *   - production: requires STAYS_DEMO_ALLOW_PRODUCTION=true and an explicit
 *     supplier email or id. It never seeds every supplier.
 *
 * Idempotent: properties are keyed by their fixed demo ids, bookings by their
 * TG-S id or TRS booking number, so reruns update rows instead of duplicating.
 */

const prisma = require('../src/core/services/prismaClient');

const DAY_MS = 24 * 60 * 60 * 1000;
const DEMO_ENVIRONMENTS = new Set(['development', 'staging', 'test']);
const SUPPLIER_EMAIL = 'rxsieon@gmail.com';

function roundMoney(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function todayUtc() {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

function addDays(date, days) {
  const next = new Date(date.getTime());
  next.setUTCDate(next.getUTCDate() + days);
  return next;
}

function dateKey(value) {
  return (value instanceof Date ? value : new Date(value)).toISOString().slice(0, 10);
}

function dayOffsetDate(days) {
  return dateKey(addDays(todayUtc(), days));
}

function dayTime(days, hours, minutes) {
  const date = addDays(todayUtc(), days);
  date.setUTCHours(hours, minutes, 0, 0);
  return date;
}

function dateAt(value, hours = 9, minutes = 0) {
  const date = new Date(`${value}T00:00:00.000Z`);
  date.setUTCHours(hours, minutes, 0, 0);
  return date;
}

const DEMO_PROPERTIES = [
  {
    key: 'p1',
    id: 'stays-demo-p1',
    name: 'Akwaaba Coast Hotel',
    type: 'Hotel',
    city: 'Accra',
    region: 'Greater Accra',
    address: 'Labone, Accra',
    country: 'Ghana',
    status: 'ACTIVE',
    shortDescription: 'A comfortable base for discovering Accra, with warm service and easy access to the city.',
    room: {
      id: 'stays-demo-r1',
      kind: 'Deluxe Room',
      name: 'Deluxe King Room',
      count: 6,
      adults: 2,
      children: 1,
      beds: '1 king bed',
      size: 38,
      price: 750,
      weekend: 850,
      bathroom: 'Private',
      bathroomAmenities: ['Toilet paper', 'Shower', 'Toilet', 'Hairdryer', 'Free toiletries'],
      amenities: ['Air conditioning', 'Wardrobe or closet', 'Towels', 'Linen', 'Flat-screen TV', 'Desk'],
      meal: 'Breakfast included',
    },
    plan: {
      id: 'stays-demo-plan-r1',
      name: 'Standard rate',
      price: 750,
      weekend: 850,
    },
  },
  {
    key: 'p2',
    id: 'stays-demo-p2',
    name: 'Kumasi Gardens Lodge',
    type: 'Lodge',
    city: 'Kumasi',
    region: 'Ashanti',
    address: 'Nhyiaeso, Kumasi',
    country: 'Ghana',
    status: 'INACTIVE',
    shortDescription: "A quiet garden lodge a short drive from Kumasi's cultural centre.",
    room: {
      id: 'stays-demo-r2',
      kind: 'Standard Room',
      name: 'Garden View Room',
      count: 4,
      adults: 2,
      children: 1,
      beds: '1 queen bed',
      size: 28,
      price: 480,
      weekend: 520,
      bathroom: 'Private',
      bathroomAmenities: ['Toilet paper', 'Shower', 'Towels', 'Free toiletries'],
      amenities: ['Air conditioning', 'Free WiFi', 'Garden view'],
      meal: 'Room only',
    },
    plan: {
      id: 'stays-demo-plan-r2',
      name: 'Garden rate',
      price: 480,
      weekend: 520,
    },
  },
  {
    key: 'p3',
    id: 'stays-demo-p3',
    name: 'Cape Coast Heritage Inn',
    type: 'Guest house',
    city: 'Cape Coast',
    region: 'Central',
    address: 'Pedu, Cape Coast',
    country: 'Ghana',
    status: 'PENDING_APPROVAL',
    shortDescription: 'A restored heritage guest house near Cape Coast Castle.',
    room: {
      id: 'stays-demo-r3',
      kind: 'Standard Room',
      name: 'Garden View Room',
      count: 4,
      adults: 2,
      children: 1,
      beds: '1 queen bed',
      size: 26,
      price: 390,
      weekend: 430,
      bathroom: 'Private',
      bathroomAmenities: ['Toilet paper', 'Shower', 'Towels', 'Free toiletries'],
      amenities: ['Air conditioning', 'Free WiFi', 'Heritage view'],
      meal: 'Room only',
    },
    plan: {
      id: 'stays-demo-plan-r3',
      name: 'Heritage rate',
      price: 390,
      weekend: 430,
    },
  },
];

function ratePlanFor(property) {
  const room = property.room;
  return {
    id: property.plan.id,
    roomId: room.id,
    name: property.plan.name,
    pricingModel: 'Fixed nightly rate',
    price: property.plan.price,
    weekend: property.plan.weekend,
    adjustmentPct: 0,
    meal: room.meal,
    cancellation: 'Free cancellation',
    freeCancellationHours: 24,
    penalty: 'One night',
    noShow: 'One night',
    bookingCutoffHours: 24,
    latestBookingTime: '18:00',
    maxAdvanceDays: 365,
    minStay: 1,
    maxStay: 30,
    baseGuests: 2,
    singleGuestDiscount: 0,
    extraAdult: 0,
    extraChild: 0,
    closedArrival: false,
    closedDeparture: false,
    includesTaxes: 'No',
  };
}

function propertyData(property) {
  return {
    name: property.name,
    type: property.type,
    bookingType: 'Individual rooms',
    operating: property.status === 'ACTIVE' ? 'Open now' : 'Temporarily closed',
    region: property.region,
    country: property.country,
    city: property.city,
    address: property.address,
    apartment: '',
    postcode: '',
    lat: null,
    lng: null,
    mapAddress: `${property.address}, ${property.region}, Ghana`,
    gps: '',
    landmark: '',
    shortDescription: property.shortDescription,
    description: property.shortDescription,
    step: 10,
    facilities: ['Air conditioning', 'Free WiFi', 'Breakfast'],
    photos: [],
    rooms: [property.room],
    ratePlans: [ratePlanFor(property)],
    start: '2026-10-01',
    advance: '12 months',
    checkin: '14:00',
    checkinEnd: '18:00',
    checkoutStart: '08:00',
    checkout: '11:00',
    cancellation: 'Flexible',
    listingScope: 'One property',
    sameAddress: null,
    propertyCount: null,
    otherListings: [],
    noOtherListings: false,
    channelManager: { connected: false, name: '' },
    services: { breakfast: 'Yes', parking: 'Yes, free' },
    languages: ['English', 'Twi'],
    hostProfile: {
      property: { included: false, about: property.shortDescription },
      host: { included: false, name: '', about: '' },
      neighbourhood: { included: false, about: '' },
      none: false,
    },
    sleeping: {
      bedrooms: [{ id: `${property.id}-bed-1`, name: 'Bedroom 1', doubleBeds: 1, singleBeds: 0 }],
      livingRoomBeds: 0,
      otherSpacesBeds: 0,
    },
    maxGuests: 2,
    excludeInfants: false,
    bathrooms: 1,
    children: 'Welcome',
    cots: 'Not available',
    size: '',
    sizeUnit: 'square metres',
    bookingPreference: 'instant',
    pricePerNight: Number(property.room.price).toFixed(2),
    currency: 'USD',
    promotion: property.status === 'ACTIVE',
    startMode: 'asap',
    calendarWindow: '365 days',
    calendarImport: { mode: 'import', url: '' },
    longStays: null,
    payments: { mode: 'Online when they book' },
    invoicing: {
      name: property.name,
      legalName: `${property.name} Ltd`,
      sameAddress: true,
      address: '',
    },
    agreement: {
      certifyBusiness: true,
      certifyTerms: true,
      openMonths: '18 months',
      notReadyReason: '',
    },
  };
}

const DEMO_BOOKINGS = [
  {
    id: 'TG-S-20493',
    reference: 'TRS-582104-001',
    guest: 'Sarah Johnson',
    property: 'p1',
    from: '2026-10-04',
    to: '2026-10-08',
    amount: 3000,
    status: 'Confirmed',
    guests: 2,
  },
  {
    id: 'TG-S-20494',
    reference: 'TRS-739182-002',
    guest: 'Kwame Agyeman',
    property: 'p1',
    from: '2026-10-10',
    to: '2026-10-12',
    amount: 1700,
    status: 'New',
    guests: 2,
  },
  {
    id: 'TG-S-20495',
    reference: 'TRS-104857-003',
    guest: 'Rebecca Smith',
    property: 'p1',
    from: '2026-10-15',
    to: '2026-10-18',
    amount: 2250,
    status: 'Confirmed',
    guests: 1,
  },
  {
    id: 'TG-S-20496',
    reference: 'TRS-628340-004',
    guest: 'Emily Carter',
    property: 'p1',
    from: dayOffsetDate(-18),
    to: dayOffsetDate(-15),
    amount: 1400,
    status: 'Cancelled',
    guests: 2,
    reason: 'Property unavailable',
    note: 'Maintenance overran — the room could not be prepared.',
    refundAmount: 1400,
    countsTowardRate: true,
  },
  {
    id: 'TG-S-20497',
    reference: 'TRS-915732-005',
    guest: 'Daniel Owusu',
    property: 'p1',
    from: dayOffsetDate(-38),
    to: dayOffsetDate(-35),
    amount: 1800,
    status: 'Cancelled',
    guests: 3,
    reason: 'Guest requested cancellation',
    note: 'Travel plans changed — full refund issued.',
    refundAmount: 1800,
    countsTowardRate: false,
  },
  {
    id: 'TG-S-20498',
    reference: 'TRS-407218-006',
    guest: 'Sophie Turner',
    property: 'p1',
    from: dayOffsetDate(-55),
    to: dayOffsetDate(-52),
    amount: 950,
    status: 'Cancelled',
    guests: 1,
    reason: 'Property unavailable',
    note: 'Double-booked by mistake — moved the guest to a partner hotel.',
    refundAmount: 950,
    countsTowardRate: true,
  },
  {
    id: 'TG-S-20499',
    reference: 'TRS-836591-007',
    guest: 'Mark Addo',
    property: 'p1',
    from: dayOffsetDate(-72),
    to: dayOffsetDate(-70),
    amount: 700,
    status: 'No-show',
    guests: 1,
    reason: 'Guest did not arrive',
    note: 'No contact after two reminder messages.',
    refundAmount: 0,
    countsTowardRate: false,
  },
  {
    id: 'TG-S-20500',
    reference: 'TRS-152963-008',
    guest: 'Abena Mensah',
    property: 'p1',
    from: dayOffsetDate(0),
    to: dayOffsetDate(3),
    amount: 1200,
    status: 'Confirmed',
    guests: 2,
    createdAt: { days: 0, hours: 8, minutes: 15 },
  },
  {
    id: 'TG-S-20501',
    reference: 'TRS-694027-009',
    guest: 'Kojo Antwi',
    property: 'p2',
    from: dayOffsetDate(-1),
    to: dayOffsetDate(0),
    amount: 900,
    status: 'Confirmed',
    guests: 1,
    createdAt: { days: -3, hours: 11, minutes: 0 },
  },
  {
    id: 'TG-S-20502',
    reference: 'TRS-328475-010',
    guest: 'Esi Danso',
    property: 'p1',
    from: dayOffsetDate(1),
    to: dayOffsetDate(3),
    amount: 800,
    status: 'New',
    guests: 2,
    createdAt: { days: 0, hours: 10, minutes: 40 },
  },
  {
    id: 'TG-S-20503',
    reference: 'TRS-571904-011',
    guest: 'Nana Yaw Owusu',
    property: 'p1',
    from: dayOffsetDate(6),
    to: dayOffsetDate(8),
    amount: 600,
    status: 'Cancelled',
    guests: 1,
    createdAt: { days: -2, hours: 9, minutes: 0 },
    reason: 'Guest requested cancellation',
    note: 'Travel plans changed — full refund issued.',
    refundAmount: 600,
    countsTowardRate: false,
  },
  {
    id: 'TG-S-20601',
    reference: 'TRS-842013-012',
    guest: 'Ama Serwaa',
    guestEmail: 'ama.serwaa@example.com',
    guestPhone: '+233 24 555 0101',
    property: 'p1',
    from: dayOffsetDate(12),
    to: dayOffsetDate(15),
    amount: 2250,
    status: 'New',
    guests: 2,
    createdAt: { days: -2, hours: 9, minutes: 15 },
    note: 'High floor, late arrival.',
  },
  {
    id: 'TG-S-20602',
    reference: 'TRS-296748-013',
    guest: 'Kofi Boateng',
    guestEmail: 'kofi.boateng@example.com',
    property: 'p2',
    from: dayOffsetDate(19),
    to: dayOffsetDate(21),
    amount: 960,
    status: 'Confirmed',
    guests: 1,
    createdAt: { days: -4, hours: 14, minutes: 5 },
  },
  {
    id: 'TG-S-20603',
    reference: 'TRS-710536-014',
    guest: 'Adjoa Nyarko',
    guestPhone: '+233 20 777 0303',
    property: 'p3',
    from: dayOffsetDate(-2),
    to: dayOffsetDate(3),
    amount: 1950,
    status: 'Checked in',
    guests: 2,
    createdAt: { days: -6, hours: 11, minutes: 30 },
  },
];

const STATUS_TO_ENUM = {
  New: 'NEW',
  Confirmed: 'CONFIRMED',
  'Checked in': 'CHECKED_IN',
  Completed: 'COMPLETED',
  Cancelled: 'CANCELLED',
  'No-show': 'NO_SHOW',
};

function paymentStatusFor(status) {
  if (status === 'Cancelled') return 'REFUNDED';
  if (status === 'No-show') return 'CANCELLED';
  if (status === 'Confirmed' || status === 'Checked in' || status === 'Completed') return 'SUCCEEDED';
  return 'PENDING';
}

function payoutStatusFor(status) {
  if (status === 'Cancelled' || status === 'No-show') return 'CANCELLED';
  if (status === 'Checked in' || status === 'Completed') return 'PAID';
  if (status === 'Confirmed') return 'ELIGIBLE';
  return 'PENDING';
}

function bookingData(supplier, booking, propertyById) {
  const property = propertyById.get(booking.property);
  if (!property) throw new Error(`Unknown demo property ${booking.property}`);
  const room = property.room;
  const plan = property.plan;
  const status = STATUS_TO_ENUM[booking.status];
  if (!status) throw new Error(`Unknown demo booking status ${booking.status}`);
  const checkIn = dateAt(booking.from);
  const checkOut = dateAt(booking.to);
  const nights = Math.max(1, Math.round((checkOut - checkIn) / DAY_MS));
  const createdAt = booking.createdAt
    ? dayTime(booking.createdAt.days, booking.createdAt.hours, booking.createdAt.minutes)
    : dateAt(dateKey(addDays(checkIn, -21)), 9, 0);
  const amount = roundMoney(booking.amount);
  const platformCommission = roundMoney(amount * 0.15);
  const cancelled = status === 'CANCELLED' || status === 'NO_SHOW';

  return {
    bookingNumber: booking.reference,
    supplierId: supplier.id,
    propertyId: property.id,
    roomId: room.id,
    roomName: room.name,
    ratePlanId: plan.id,
    ratePlanName: plan.name,
    guestName: booking.guest,
    guestEmail: booking.guestEmail || null,
    guestPhone: booking.guestPhone || null,
    checkIn,
    checkOut,
    nights,
    guests: booking.guests,
    amount,
    currency: 'USD',
    status,
    paymentStatus: paymentStatusFor(booking.status),
    origin: 'SUPPLIER_CREATED',
    specialRequests: cancelled ? null : (booking.note || null),
    cancellationReason: booking.reason || null,
    cancellationNote: cancelled ? (booking.note || null) : null,
    refundAmount: booking.refundAmount ?? null,
    countsTowardRate: booking.countsTowardRate ?? null,
    commissionRate: 0.15,
    platformCommission,
    supplierPayout: roundMoney(amount - platformCommission),
    payoutStatus: payoutStatusFor(booking.status),
    createdAt,
  };
}

async function resolveSupplier() {
  const email = process.env.STAYS_DEMO_SUPPLIER_EMAIL?.trim().toLowerCase();
  const id = process.env.STAYS_DEMO_SUPPLIER_ID?.trim();
  const include = { id: true, email: true, name: true, roles: true };

  if (email) {
    const user = await prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' }, roles: { has: 'supplier' } },
      select: include,
    });
    if (!user) throw new Error(`Supplier ${email} not found. Create the account first.`);
    return user;
  }

  if (id) {
    const user = await prisma.user.findUnique({ where: { id }, select: include });
    if (!user || !user.roles?.includes('supplier')) {
      throw new Error(`Supplier ${id} not found or is not a supplier.`);
    }
    return user;
  }

  const property = await prisma.stayProperty.findFirst({
    where: { status: { not: 'ARCHIVED' } },
    orderBy: { createdAt: 'asc' },
    select: { supplier: { select: include } },
  });
  if (property?.supplier) return property.supplier;

  const devSupplier = await prisma.user.findFirst({
    where: { email: { equals: SUPPLIER_EMAIL, mode: 'insensitive' }, roles: { has: 'supplier' } },
    select: include,
  });
  if (devSupplier) return devSupplier;

  throw new Error(
    'No supplier target found. Set STAYS_DEMO_SUPPLIER_EMAIL or STAYS_DEMO_SUPPLIER_ID.',
  );
}

async function upsertProperties(supplier) {
  for (const property of DEMO_PROPERTIES) {
    const existing = await prisma.stayProperty.findUnique({
      where: { id: property.id },
      select: { id: true, supplierId: true },
    });
    if (existing && existing.supplierId !== supplier.id) {
      throw new Error(`Demo property ${property.id} belongs to another supplier.`);
    }

    const data = propertyData(property);
    await prisma.stayProperty.upsert({
      where: { id: property.id },
      update: {
        supplierId: supplier.id,
        name: property.name,
        type: property.type,
        city: property.city,
        country: property.country,
        status: property.status,
        step: 10,
        data,
      },
      create: {
        id: property.id,
        supplierId: supplier.id,
        name: property.name,
        type: property.type,
        city: property.city,
        country: property.country,
        status: property.status,
        step: 10,
        data,
      },
    });
  }
}

async function upsertBookings(supplier) {
  const propertyById = new Map(DEMO_PROPERTIES.map((property) => [property.key, property]));
  for (const booking of DEMO_BOOKINGS) {
    const data = bookingData(supplier, booking, propertyById);
    const existing = await prisma.stayBooking.findFirst({
      where: { OR: [{ id: booking.id }, { bookingNumber: booking.reference }] },
      select: { id: true, supplierId: true },
    });
    if (existing && existing.supplierId !== supplier.id) {
      throw new Error(`Demo booking ${booking.reference} belongs to another supplier.`);
    }
    if (existing) {
      await prisma.stayBooking.update({ where: { id: existing.id }, data });
    } else {
      await prisma.stayBooking.create({ data: { id: booking.id, ...data } });
    }
  }
}

function assertSeedAllowed() {
  const env = process.env.NODE_ENV || 'development';
  if (DEMO_ENVIRONMENTS.has(env)) return env;
  if (env === 'production') {
    if (process.env.STAYS_DEMO_ALLOW_PRODUCTION !== 'true') {
      throw new Error(
        'Refusing to seed demo reservations in production. ' +
          'Set STAYS_DEMO_ALLOW_PRODUCTION=true and an explicit STAYS_DEMO_SUPPLIER_EMAIL/ID.',
      );
    }
    if (!process.env.STAYS_DEMO_SUPPLIER_EMAIL && !process.env.STAYS_DEMO_SUPPLIER_ID) {
      throw new Error('Production demo seeding requires an explicit supplier email or id.');
    }
    return env;
  }
  throw new Error(`Unsupported NODE_ENV=${env}`);
}

async function main() {
  const env = assertSeedAllowed();
  const supplier = await resolveSupplier();
  console.log(`Seeding Stays demo data (${env}) for ${supplier.email || supplier.id}`);
  await upsertProperties(supplier);
  await upsertBookings(supplier);
  console.log(
    `  ${DEMO_PROPERTIES.length} properties and ${DEMO_BOOKINGS.length} reservations are ready.`,
  );
}

if (require.main === module) {
  main()
    .catch((error) => {
      console.error(error.message || error);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}

module.exports = {
  DEMO_PROPERTIES,
  DEMO_BOOKINGS,
  DEMO_ENVIRONMENTS,
  assertSeedAllowed,
  resolveSupplier,
  upsertProperties,
  upsertBookings,
  bookingData,
  dayOffsetDate,
  main,
};
