/**
 * Public Stays storefront browse API.
 *
 * Read-only catalogue and detail endpoints for the customer storefront. The
 * supplier workspace remains on `staysRoutes` behind protect + resolveSupplier;
 * this router deliberately has no auth, no payments and no writes.
 */

const prisma = require('../../core/services/prismaClient');
const catchAsync = require('../../core/services/catchAsync');
const AppError = require('../../core/services/appError');

const MAX_PUBLIC_STAYS = 200;
const DEFAULT_GHS_PER_USD = 15.5;

function objectOrEmpty(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function round(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function fxRate() {
  const rate = Number(process.env.STAYS_GHS_PER_USD || DEFAULT_GHS_PER_USD);
  return Number.isFinite(rate) && rate > 0 ? rate : DEFAULT_GHS_PER_USD;
}

function toUsd(amount, currency, rate = fxRate()) {
  const value = Number(amount) || 0;
  return String(currency || 'GHS').toUpperCase() === 'USD'
    ? round(value)
    : round(value / rate);
}

function sourceCurrency(data) {
  return String(data.currency || 'GHS').toUpperCase();
}

function normalizePhotos(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((photo) => {
      if (typeof photo === 'string') return photo;
      return photo?.url || photo?.src || photo?.secure_url || null;
    })
    .filter((photo) => typeof photo === 'string' && photo.trim())
    .slice(0, 20);
}

function propertyRooms(data) {
  if (!Array.isArray(data.rooms)) return [];
  return data.rooms.filter((room) => room && typeof room === 'object' && room.id);
}

function propertyRatePlans(data) {
  if (!Array.isArray(data.ratePlans)) return [];
  return data.ratePlans.filter((plan) => plan && typeof plan === 'object' && plan.id);
}

function planForRoom(data, room) {
  if (!room) return null;
  return propertyRatePlans(data).find((plan) => plan.roomId === room.id) || null;
}

function priceSnapshot(data, room, plan) {
  const currency = sourceCurrency(data);
  const rate = fxRate();
  // `pricePerNight` is the property-level "from" fallback; a room or rate plan
  // price is always more specific.
  const amount = Number(plan?.price ?? room?.price ?? data.pricePerNight ?? 0);
  // The storefront stores both currencies and uses `priceGhs` for its GHS
  // price bands. Normalise a USD-priced builder payload back to GHS so the
  // field name stays honest.
  const amountGhs = currency === 'USD' ? amount * rate : amount;
  return {
    priceGhs: round(amountGhs),
    priceUsd: toUsd(amount, currency, rate),
    currency,
    fxRate: rate,
  };
}

function cancellationPolicyOf(data, plan) {
  const raw = plan?.cancellationPolicy || data.cancellationPolicy || data.cancellation;
  if (!raw) return null;
  if (typeof raw === 'string') return { cancellation: raw };
  return objectOrEmpty(raw);
}

function normalizeFeatures(data) {
  const raw = Array.isArray(data.features)
    ? data.features
    : Array.isArray(data.amenities)
      ? data.amenities
      : [];
  const values = raw
    .map((item) => (typeof item === 'string' ? item : item?.name || item?.label || null))
    .filter(Boolean);
  return [...new Set(values)].slice(0, 30);
}

function normalizeCategories(row, data) {
  const raw = Array.isArray(data.categories)
    ? data.categories
    : data.category
      ? [data.category]
      : row.type
        ? [row.type]
        : [];
  const values = raw
    .map((item) => (
      typeof item === 'string' ? item : item?.id || item?.name || item?.label || null
    ))
    .filter(Boolean);
  return [...new Set(values)].slice(0, 12);
}

function maxGuestsOf(data, rooms) {
  const configured = Number(data.maxGuests);
  if (Number.isFinite(configured) && configured > 0) return configured;
  const fromRooms = rooms.reduce(
    (max, room) => Math.max(max, (Number(room.adults) || 0) + (Number(room.children) || 0)),
    0,
  );
  return fromRooms || undefined;
}

function isoDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function serializeRoom(data, room) {
  const plan = planForRoom(data, room);
  const price = priceSnapshot(data, room, plan);
  return {
    id: room.id,
    name: room.name || room.kind || 'Room',
    kind: room.kind || room.name || 'Room',
    count: Number(room.count) || 1,
    adults: Number(room.adults) || 1,
    children: Number(room.children) || 0,
    priceGhs: price.priceGhs,
    priceUsd: price.priceUsd,
    cancellationPolicy: cancellationPolicyOf(data, plan),
    ratePlans: propertyRatePlans(data)
      .filter((ratePlan) => ratePlan.roomId === room.id)
      .map((ratePlan) => {
        const planPrice = priceSnapshot(data, room, ratePlan);
        return {
          id: ratePlan.id,
          name: ratePlan.name || ratePlan.kind || 'Rate plan',
          priceGhs: planPrice.priceGhs,
          priceUsd: planPrice.priceUsd,
          minStay: ratePlan.minStay ?? null,
          maxStay: ratePlan.maxStay ?? null,
          cancellationPolicy: cancellationPolicyOf(data, ratePlan),
        };
      }),
  };
}

function serializeStay(row, { detail = false } = {}) {
  const data = objectOrEmpty(row.data);
  const rooms = propertyRooms(data);
  const primaryRoom = rooms[0] || null;
  const primaryPlan = planForRoom(data, primaryRoom);
  const price = priceSnapshot(data, primaryRoom, primaryPlan);
  const photos = normalizePhotos(data.photos);

  const stay = {
    id: row.id,
    // The public slug column is added by the marketplace migration. Until then
    // the property id is the stable public key and the storefront accepts it.
    slug: row.slug || row.id,
    name: row.name,
    type: row.type || data.type || null,
    city: row.city || data.city || '',
    area: firstString(data.area, data.neighbourhood, data.town),
    region: firstString(data.region, data.cityRegion),
    country: row.country || data.country || 'Ghana',
    description: firstString(data.shortDescription, data.description, data.about),
    address: firstString(data.address),
    photos,
    coverPhoto: photos[0] || null,
    features: normalizeFeatures(data),
    categories: normalizeCategories(row, data),
    priceGhs: price.priceGhs,
    priceUsd: price.priceUsd,
    sourceCurrency: price.currency,
    currency: 'USD',
    roomCount: rooms.length,
    maxGuests: maxGuestsOf(data, rooms),
    rating: 0,
    reviewCount: 0,
    cancellationPolicy: cancellationPolicyOf(data, primaryPlan),
    createdAt: isoDate(row.createdAt),
    updatedAt: isoDate(row.updatedAt),
  };

  if (detail) {
    stay.rooms = rooms.map((room) => serializeRoom(data, room));
  }

  return stay;
}

exports.listStays = catchAsync(async (_req, res) => {
  const rows = await prisma.stayProperty.findMany({
    where: { status: 'ACTIVE' },
    orderBy: { updatedAt: 'desc' },
    take: MAX_PUBLIC_STAYS,
  });
  const stays = rows.map((row) => serializeStay(row));
  res.status(200).json({
    status: 'success',
    data: { stays, total: stays.length, currency: 'USD' },
  });
});

exports.getStay = catchAsync(async (req, res) => {
  const key = String(req.params.slug || '').trim();
  if (!key) throw new AppError('Stay property not found', 404);

  // Match the id until the public slug migration is deployed. `findFirst` is
  // deliberate: it keeps the ACTIVE filter part of the query instead of
  // fetching a draft and rejecting it after the fact.
  const row = await prisma.stayProperty.findFirst({
    where: { id: key, status: 'ACTIVE' },
  });
  if (!row) throw new AppError('Stay property not found', 404);

  res.status(200).json({
    status: 'success',
    data: { stay: serializeStay(row, { detail: true }) },
  });
});

module.exports._private = {
  serializeStay,
  serializeRoom,
  priceSnapshot,
  normalizePhotos,
  normalizeFeatures,
  normalizeCategories,
};
