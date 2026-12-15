/**
 * Shared helpers for the Travio Ghana Stays vertical.
 *
 * The supplier dashboard speaks display strings ("Checked in", "Live"), while
 * the database uses enums. Every stays controller maps through these helpers so
 * a value can never be spelled two different ways on two pages.
 */

const { computeOfferStatus } = require('../../core/services/offerStatus');
const prisma = require('../../core/services/prismaClient');
const AppError = require('../../core/services/appError');

const PROPERTY_STATUS_TO_UI = {
  DRAFT: 'Draft',
  PENDING_APPROVAL: 'Under review',
  ACTIVE: 'Live',
  INACTIVE: 'Paused',
  ARCHIVED: 'Archived',
};

const PROPERTY_STATUS_FROM_UI = {
  Draft: 'DRAFT',
  'Under review': 'PENDING_APPROVAL',
  Live: 'ACTIVE',
  Paused: 'INACTIVE',
  Archived: 'ARCHIVED',
};

const BOOKING_STATUS_TO_UI = {
  NEW: 'New',
  CONFIRMED: 'Confirmed',
  CHECKED_IN: 'Checked in',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
  NO_SHOW: 'No-show',
};

const BOOKING_STATUS_FROM_UI = {
  New: 'NEW',
  Confirmed: 'CONFIRMED',
  'Checked in': 'CHECKED_IN',
  Completed: 'COMPLETED',
  Cancelled: 'CANCELLED',
  'No-show': 'NO_SHOW',
};

/** Lifecycle transitions the dashboard offers. */
const BOOKING_TRANSITIONS = {
  NEW: ['CONFIRMED', 'CANCELLED'],
  CONFIRMED: ['CHECKED_IN', 'CANCELLED', 'NO_SHOW'],
  CHECKED_IN: ['COMPLETED'],
  COMPLETED: [],
  CANCELLED: [],
  NO_SHOW: [],
};

function supplierIdFor(req) {
  return req.supplierId || req.user?.id;
}

/**
 * Resolve a property that belongs to the supplier. Archived properties are
 * invisible to every workspace endpoint, including availability tooling.
 */
async function findOwnedProperty(id, supplierId) {
  const row = await prisma.stayProperty.findFirst({
    where: { id, supplierId, status: { not: 'ARCHIVED' } },
  });
  if (!row) throw new AppError('Property not found', 404);
  return row;
}

/**
 * Serialise read-modify-write cycles on `StayProperty.data`.
 *
 * Rooms, rate plans, value adds and restrictions are edited through separate
 * endpoints but share one JSON column. Without a row lock, two concurrent
 * edits (e.g. a guest-pricing save and a child-rate save) each read the same
 * snapshot and the second write silently discards the first. The lock is held
 * for the interactive transaction only, so unrelated properties are free.
 */
async function withLockedProperty(id, supplierId, mutator) {
  return prisma.$transaction(
    async (tx) => {
      await tx.$queryRawUnsafe(
        'SELECT id FROM "StayProperty" WHERE id = $1 AND "supplierId" = $2 FOR UPDATE',
        id,
        supplierId,
      );
      const row = await tx.stayProperty.findFirst({
        where: { id, supplierId, status: { not: 'ARCHIVED' } },
      });
      if (!row) throw new AppError('Property not found', 404);
      return mutator(tx, row);
    },
    { timeout: 15000, maxWait: 10000 },
  );
}

function objectOrEmpty(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function dateKey(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
}

function parseDateKey(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function addDays(date, days) {
  const next = new Date(date.getTime());
  next.setUTCDate(next.getUTCDate() + days);
  return next;
}

function nightsBetween(checkIn, checkOut) {
  return Math.round((checkOut.getTime() - checkIn.getTime()) / (24 * 60 * 60 * 1000));
}

function displayPropertyStatus(status) {
  return PROPERTY_STATUS_TO_UI[status] || 'Draft';
}

function enumPropertyStatus(value) {
  if (!value || value === 'All') return null;
  return PROPERTY_STATUS_FROM_UI[value] || (PROPERTY_STATUS_TO_UI[value] ? value : null);
}

function displayBookingStatus(status) {
  return BOOKING_STATUS_TO_UI[status] || 'New';
}

function enumBookingStatus(value) {
  if (!value || value === 'All') return null;
  return BOOKING_STATUS_FROM_UI[value] || (BOOKING_STATUS_TO_UI[value] ? value : null);
}

function firstPropertyPhoto(property) {
  const data = property?.data && typeof property.data === 'object' && !Array.isArray(property.data)
    ? property.data
    : {};
  const raw = Array.isArray(data.photos) ? data.photos : [];
  const first = raw.map((photo) => (
    typeof photo === 'string' ? photo : photo?.url || photo?.src || null
  )).find(Boolean);
  return first || (typeof data.coverPhoto === 'string' ? data.coverPhoto : null);
}

function propertyAddressOf(property) {
  const data = property?.data && typeof property.data === 'object' && !Array.isArray(property.data)
    ? property.data
    : {};
  return String(
    data.address
    || [property?.city, property?.country].filter(Boolean).join(', ')
    || '',
  ).trim();
}

function serializeStayBooking(row) {
  const propertyName = row.property?.name || 'Property';
  const guestName = row.guestName || [row.guestFirstName, row.guestLastName].filter(Boolean).join(' ') || 'Guest';
  const childAges = Array.isArray(row.childAges) ? row.childAges : [];
  return {
    id: row.id,
    bookingNumber: row.bookingNumber,
    reference: row.bookingNumber,
    guest: guestName,
    guestName,
    guestFirstName: row.guestFirstName || '',
    guestLastName: row.guestLastName || '',
    guestEmail: row.guestEmail || '',
    guestPhone: row.guestPhone || '',
    supplierId: row.supplierId || row.property?.supplierId || null,
    propertyId: row.propertyId,
    propertyName,
    propertySlug: row.property?.slug || row.propertyId,
    propertyAddress: propertyAddressOf(row.property),
    propertyCoverPhoto: row.propertyCoverPhoto || firstPropertyPhoto(row.property) || null,
    room: row.roomName || row.roomId || 'Room',
    roomId: row.roomId || null,
    roomName: row.roomName || null,
    ratePlanId: row.ratePlanId || null,
    ratePlanName: row.ratePlanName || null,
    from: dateKey(row.checkIn),
    to: dateKey(row.checkOut),
    checkIn: dateKey(row.checkIn),
    checkOut: dateKey(row.checkOut),
    nights: row.nights,
    guests: row.guests,
    adults: Number(row.adults ?? row.guests ?? 1),
    children: Number(row.children ?? childAges.length),
    childAges,
    rooms: Number(row.rooms ?? 1),
    amount: Number(row.amount),
    currency: row.currency,
    status: displayBookingStatus(row.status),
    paymentStatus: row.paymentStatus,
    origin: row.origin || null,
    paymentTiming: row.paymentTiming || null,
    paymentDueAt: row.paymentDueAt || null,
    holdExpiresAt: row.holdExpiresAt || null,
    cancelledBy: row.cancelledBy || null,
    refundStatus: row.refundStatus || null,
    reason: row.cancellationReason || '',
    note: row.cancellationNote || '',
    refundAmount: row.refundAmount == null ? null : Number(row.refundAmount),
    countsTowardRate: row.countsTowardRate,
    specialRequests: row.specialRequests || '',
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function serializeStayOffer(row) {
  return {
    ...row,
    status: computeOfferStatus(row),
    targets: (row.targets || []).map((target) => ({
      propertyId: target.propertyId,
      propertyName: target.propertyName || target.property?.name || 'Property',
      roomId: target.roomId || null,
      roomLabel: target.roomLabel || null,
    })),
  };
}

function serializeStayReview(row) {
  return {
    id: row.id,
    propertyId: row.propertyId,
    propertyName: row.property?.name || 'Property',
    guest: row.guestName,
    rating: row.rating,
    text: row.text || '',
    reply: row.reply || '',
    repliedAt: row.repliedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Parse "30 days" / "12 months" into a cutoff date. */
function periodCutoff(period = '90 days') {
  const match = /(\d+)\s*(day|days|month|months)/i.exec(String(period || ''));
  const count = match ? parseInt(match[1], 10) : 90;
  const unit = match ? match[2].toLowerCase() : 'days';
  const cutoff = new Date();
  if (unit.startsWith('month')) cutoff.setMonth(cutoff.getMonth() - count);
  else cutoff.setDate(cutoff.getDate() - count);
  return { count, unit, cutoff };
}

const stayBookingInclude = {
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
};

const stayOfferInclude = {
  targets: { include: { property: { select: { id: true, name: true } } } },
};

module.exports = {
  PROPERTY_STATUS_TO_UI,
  PROPERTY_STATUS_FROM_UI,
  BOOKING_STATUS_TO_UI,
  BOOKING_STATUS_FROM_UI,
  BOOKING_TRANSITIONS,
  supplierIdFor,
  findOwnedProperty,
  withLockedProperty,
  objectOrEmpty,
  dateKey,
  parseDateKey,
  addDays,
  nightsBetween,
  displayPropertyStatus,
  enumPropertyStatus,
  displayBookingStatus,
  enumBookingStatus,
  serializeStayBooking,
  serializeStayOffer,
  serializeStayReview,
  periodCutoff,
  stayBookingInclude,
  stayOfferInclude,
};
