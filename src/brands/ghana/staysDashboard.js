/**
 * Dashboard projection helpers for the Stays workspace.
 *
 * The frontend dashboard contract has four optional blocks beyond the original
 * counters: `happeningToday`, `properties`, `performance` and `settings`.
 * These helpers build those blocks from the same rows the controller already
 * loads, keeping all date math and aggregation in one testable place.
 *
 * Dates are calendar dates (`yyyy-mm-dd`) for both bookings and ranges. Stays
 * operates in Africa/Accra (UTC+0 year-round), so UTC date keys are stable and
 * do not drift with server timezone changes.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

const PERIODS = [
  { key: 'month-to-date', label: 'Month-to-date' },
  { key: 'last-7-days', label: 'Last 7 days' },
  { key: 'last-30-days', label: 'Last 30 days' },
  { key: 'last-90-days', label: 'Last 90 days' },
  { key: 'year-to-date', label: 'Year-to-date' },
];

const COMPARISONS = [
  { key: 'none', label: 'No comparison' },
  { key: 'previous-period', label: 'Previous period' },
  { key: 'previous-year', label: 'Previous year' },
];

const STATUS_TO_UI = {
  DRAFT: 'Draft',
  PENDING_APPROVAL: 'Under review',
  ACTIVE: 'Live',
  INACTIVE: 'Paused',
  ARCHIVED: 'Archived',
};

const NON_REVENUE_STATUSES = new Set(['CANCELLED', 'NO_SHOW']);

function objectOrEmpty(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function displayStatus(status) {
  return STATUS_TO_UI[status] || 'Draft';
}

function normalizePeriod(value) {
  return PERIODS.some((period) => period.key === value) ? value : 'month-to-date';
}

function normalizeComparison(value) {
  return COMPARISONS.some((comparison) => comparison.key === value) ? value : 'none';
}

function periodLabel(value) {
  return PERIODS.find((period) => period.key === value)?.label || 'Month-to-date';
}

function comparisonLabel(value) {
  return COMPARISONS.find((comparison) => comparison.key === value)?.label || 'No comparison';
}

function startOfUtcDay(date = new Date()) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function endOfUtcDay(date) {
  const day = startOfUtcDay(date);
  return new Date(day.getTime() + DAY_MS - 1);
}

function addDays(date, days) {
  return new Date(date.getTime() + days * DAY_MS);
}

function dateKeyOf(value) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10);
}

function parseDateKey(value) {
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

function shiftYearKey(value, delta) {
  const date = parseDateKey(value);
  if (!date) return value;
  const originalMonth = date.getUTCMonth();
  date.setUTCFullYear(date.getUTCFullYear() + delta);
  if (date.getUTCMonth() !== originalMonth) date.setUTCDate(0);
  return dateKeyOf(date);
}

/** Inclusive calendar bounds for the selected dashboard period. */
function performanceBounds(period, now = new Date()) {
  const today = startOfUtcDay(now);
  const year = today.getUTCFullYear();
  const month = today.getUTCMonth();
  let start;

  if (period === 'last-7-days') start = addDays(today, -6);
  else if (period === 'last-30-days') start = addDays(today, -29);
  else if (period === 'last-90-days') start = addDays(today, -89);
  else if (period === 'year-to-date') start = new Date(Date.UTC(year, 0, 1));
  else start = new Date(Date.UTC(year, month, 1));

  return { from: dateKeyOf(start), to: dateKeyOf(today) };
}

/** The matching range for the selected comparison, or null for `none`. */
function previousBounds(period, comparison, now = new Date()) {
  if (comparison === 'none') return null;

  const bounds = performanceBounds(period, now);
  if (comparison === 'previous-year') {
    return {
      from: shiftYearKey(bounds.from, -1),
      to: shiftYearKey(bounds.to, -1),
    };
  }

  const today = startOfUtcDay(now);
  if (period === 'month-to-date') {
    const previousMonth = today.getUTCMonth() === 0 ? 11 : today.getUTCMonth() - 1;
    const previousYear = today.getUTCMonth() === 0
      ? today.getUTCFullYear() - 1
      : today.getUTCFullYear();
    const endDay = Math.min(today.getUTCDate(), daysInMonth(previousYear, previousMonth));
    return {
      from: dateKeyOf(new Date(Date.UTC(previousYear, previousMonth, 1))),
      to: dateKeyOf(new Date(Date.UTC(previousYear, previousMonth, endDay))),
    };
  }

  if (period === 'year-to-date') {
    const previousYear = today.getUTCFullYear() - 1;
    const endDay = Math.min(today.getUTCDate(), daysInMonth(previousYear, today.getUTCMonth()));
    return {
      from: dateKeyOf(new Date(Date.UTC(previousYear, 0, 1))),
      to: dateKeyOf(new Date(Date.UTC(previousYear, today.getUTCMonth(), endDay))),
    };
  }

  const span = period === 'last-7-days' ? 7 : period === 'last-30-days' ? 30 : 90;
  return {
    from: dateKeyOf(addDays(today, -(span * 2 - 1))),
    to: dateKeyOf(addDays(today, -span)),
  };
}

function round(value, digits = 1) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function average(values) {
  return values.length ? values.reduce((total, value) => total + value, 0) / values.length : 0;
}

function bookingAmount(booking) {
  return Number(booking.amount) || 0;
}

function bookingNights(booking) {
  const stored = Number(booking.nights);
  if (Number.isFinite(stored) && stored >= 0) return stored;
  const from = dateKeyOf(booking.checkIn);
  const to = dateKeyOf(booking.checkOut);
  if (!from || !to) return 0;
  return Math.max(0, Math.round((parseDateKey(to).getTime() - parseDateKey(from).getTime()) / DAY_MS));
}

function bookingCreatedAt(booking) {
  if (booking.createdAt) return new Date(booking.createdAt);
  const checkIn = parseDateKey(dateKeyOf(booking.checkIn));
  return checkIn ? addDays(checkIn, -21) : new Date(0);
}

function isActiveBooking(booking) {
  return !NON_REVENUE_STATUSES.has(booking.status);
}

function within(value, from, to) {
  const key = dateKeyOf(value);
  return Boolean(key) && key >= from && key <= to;
}

function bookingWindowDays(booking) {
  const checkIn = parseDateKey(dateKeyOf(booking.checkIn));
  if (!checkIn) return 0;
  return Math.max(
    0,
    Math.round((checkIn.getTime() - bookingCreatedAt(booking).getTime()) / DAY_MS),
  );
}

function metricsForRange(bookings, properties, from, to, todayKey) {
  const inRange = bookings.filter((booking) => within(booking.checkIn, from, to));
  const active = inRange.filter(isActiveBooking);
  const cancelled = inRange.filter((booking) => booking.status === 'CANCELLED');
  const noShows = inRange.filter((booking) => booking.status === 'NO_SHOW');
  const stayed = active.filter((booking) => {
    const checkout = dateKeyOf(booking.checkOut);
    return Boolean(checkout) && checkout <= todayKey && checkout >= from && checkout <= to;
  });

  const bookedNights = active.reduce((total, booking) => total + bookingNights(booking), 0);
  const bookedRevenue = active.reduce((total, booking) => total + bookingAmount(booking), 0);
  const stayedNights = stayed.reduce((total, booking) => total + bookingNights(booking), 0);
  const stayedRevenue = stayed.reduce((total, booking) => total + bookingAmount(booking), 0);

  return {
    inRange,
    active,
    cancelled,
    noShows,
    stayed,
    metrics: {
      bookedAvgDailyRate: bookedNights ? round(bookedRevenue / bookedNights, 2) : 0,
      stayedAvgDailyRate: stayedNights ? round(stayedRevenue / stayedNights, 2) : 0,
      cancellationRate: inRange.length ? round((cancelled.length / inRange.length) * 100, 1) : 0,
      stayedRoomNights: stayedNights,
      stayedEarnings: round(stayedRevenue, 2),
      avgBookingWindow: round(average(active.map(bookingWindowDays)), 1),
      avgLengthOfStay: active.length ? round(bookedNights / active.length, 1) : 0,
      openProperties: properties.filter((property) => property.status === 'ACTIVE').length,
      totalProperties: properties.length,
    },
  };
}

function propertyRowsForRange(properties, bookings, reviews, from, to, todayKey) {
  const range = metricsForRange(bookings, properties, from, to, todayKey);

  return properties.map((property) => {
    const data = objectOrEmpty(property.data);
    const active = range.active.filter((booking) => booking.propertyId === property.id);
    const cancelled = range.cancelled.filter((booking) => booking.propertyId === property.id);
    const noShows = range.noShows.filter((booking) => booking.propertyId === property.id);
    const stayed = range.stayed.filter((booking) => booking.propertyId === property.id);
    const allForProperty = range.inRange.filter((booking) => booking.propertyId === property.id);

    const nights = active.reduce((total, booking) => total + bookingNights(booking), 0);
    const revenue = active.reduce((total, booking) => total + bookingAmount(booking), 0);
    const stayedNights = stayed.reduce((total, booking) => total + bookingNights(booking), 0);
    const stayedRevenue = stayed.reduce((total, booking) => total + bookingAmount(booking), 0);
    const propertyReviews = reviews.filter(
      (review) => review.propertyId === property.id && within(review.createdAt, from, to),
    );
    const reviewScore = propertyReviews.length
      ? round(average(propertyReviews.map((review) => Number(review.rating) || 0)) * 2, 1)
      : null;

    return {
      id: property.id,
      name: property.name,
      city: property.city || data.city || '',
      region: data.region || '',
      country: property.country || data.country || 'Ghana',
      photo: Array.isArray(data.photos) && data.photos[0] ? data.photos[0] : null,
      bookedAvgDailyRate: nights ? round(revenue / nights, 2) : 0,
      stayedAvgDailyRate: stayedNights ? round(stayedRevenue / stayedNights, 2) : 0,
      cancellationRate: allForProperty.length
        ? round((cancelled.length / allForProperty.length) * 100, 1)
        : 0,
      stayedRoomNights: stayedNights,
      stayedEarnings: round(stayedRevenue, 2),
      bookedRoomNights: nights,
      bookedEarnings: round(revenue, 2),
      cancellations: cancelled.length,
      noShows: noShows.length,
      avgBookingWindow: round(average(active.map(bookingWindowDays)), 1),
      avgLengthOfStay: active.length ? round(nights / active.length, 1) : 0,
      bookable: property.status === 'ACTIVE',
      reviewScore,
      reviewCount: propertyReviews.length,
      reservations: active.length,
      clickThroughRate: null,
      conversionRate: null,
    };
  });
}

/** Build the `performance` block, including the optional previous-period summary. */
function buildPerformance({
  properties,
  bookings,
  previousBookings = [],
  reviews = [],
  period,
  comparison,
  bounds,
  previousRange,
  now = new Date(),
}) {
  const todayKey = dateKeyOf(startOfUtcDay(now));
  const current = metricsForRange(bookings, properties, bounds.from, bounds.to, todayKey);
  const previous = previousRange
    ? metricsForRange(previousBookings, properties, previousRange.from, previousRange.to, todayKey)
    : null;

  return {
    period: {
      key: period,
      label: periodLabel(period),
      from: bounds.from,
      to: bounds.to,
    },
    comparison: {
      key: comparison,
      label: comparisonLabel(comparison),
    },
    summary: current.metrics,
    ...(previous ? { previous: previous.metrics } : {}),
    properties: propertyRowsForRange(
      properties,
      bookings,
      reviews,
      bounds.from,
      bounds.to,
      todayKey,
    ),
  };
}

/** Build the Operations homepage `happeningToday` tile. */
function buildHappeningToday({
  bookings,
  totalReservations = 0,
  unrepliedReviews = 0,
  now = new Date(),
}) {
  const todayKey = dateKeyOf(startOfUtcDay(now));
  const active = bookings.filter(isActiveBooking);

  return {
    // Matches the Reservations page's "All" tab: every status, every date.
    reservations: Number(totalReservations) || 0,
    arrivals: active.filter((booking) => dateKeyOf(booking.checkIn) === todayKey).length,
    departures: active.filter((booking) => dateKeyOf(booking.checkOut) === todayKey).length,
    reviews: Number(unrepliedReviews) || 0,
    cancellations: bookings.filter(
      (booking) => booking.status === 'CANCELLED' && dateKeyOf(booking.updatedAt) === todayKey,
    ).length,
  };
}

/**
 * Build the per-property operations rows. `unreadByProperty` maps a property id
 * to `{ guest, support }` unread message counts.
 */
function buildOperationsProperties({
  properties,
  bookings,
  unreadByProperty = new Map(),
  now = new Date(),
}) {
  const today = startOfUtcDay(now);
  const todayKey = dateKeyOf(today);
  const tomorrowKey = dateKeyOf(addDays(today, 1));
  const active = bookings.filter(isActiveBooking);

  return properties.map((property) => {
    const data = objectOrEmpty(property.data);
    const propertyBookings = active.filter((booking) => booking.propertyId === property.id);
    const unread = unreadByProperty.get(property.id) || { guest: 0, support: 0 };

    return {
      id: property.id,
      name: property.name,
      city: property.city || data.city || '',
      region: data.region || '',
      country: property.country || data.country || 'Ghana',
      photo: Array.isArray(data.photos) && data.photos[0] ? data.photos[0] : null,
      status: displayStatus(property.status),
      bookable: property.status === 'ACTIVE',
      arrivalsNext48h: propertyBookings.filter((booking) => {
        const key = dateKeyOf(booking.checkIn);
        return key >= todayKey && key <= tomorrowKey;
      }).length,
      departuresNext48h: propertyBookings.filter((booking) => {
        const key = dateKeyOf(booking.checkOut);
        return key >= todayKey && key <= tomorrowKey;
      }).length,
      guestMessages: Number(unread.guest) || 0,
      supportMessages: Number(unread.support) || 0,
    };
  });
}

/**
 * Listing completeness score. Mirrors the builder fields the supplier fills in;
 * status lowers the score because an unapproved listing cannot be discovered.
 */
function listingScore(property) {
  const data = objectOrEmpty(property.data);
  const photos = Array.isArray(data.photos) ? data.photos.filter(Boolean).length : 0;
  let score = 0;

  score += photos >= 3 ? 30 : photos >= 1 ? 18 : 0;
  score += data.description?.trim() || data.shortDescription?.trim() ? 10 : 0;
  score += (data.facilities?.length || 0) >= 4 ? 8 : (data.facilities?.length || 0) >= 1 ? 4 : 0;
  score += data.rooms?.length ? 10 : 0;
  score += data.ratePlans?.length ? 12 : 0;
  score += data.address?.trim() && data.city?.trim() && data.region?.trim() ? 10 : 0;
  score += data.checkin && data.checkout ? 5 : 0;
  score += data.cancellation ? 5 : 0;
  score += data.hostProfile?.property?.included ? 8 : 0;
  score += data.maxGuests && data.bathrooms ? 5 : 0;
  score += data.services?.breakfast === 'Yes' || data.services?.parking === 'Yes' ? 5 : 0;

  const adjustment = property.status === 'ACTIVE'
    ? 0
    : property.status === 'INACTIVE'
      ? -10
      : property.status === 'PENDING_APPROVAL'
        ? -20
        : -35;

  return Math.max(0, Math.min(100, Math.round(score + adjustment)));
}

function minimumStay(property) {
  const data = objectOrEmpty(property.data);
  const plans = Array.isArray(data.ratePlans) ? data.ratePlans : [];
  return plans.reduce((strictest, plan) => Math.max(strictest, Number(plan.minStay) || 1), 1);
}

/** Build the Settings tab's per-property rows. */
function buildSettingsProperties(properties) {
  return properties.map((property) => {
    const data = objectOrEmpty(property.data);
    return {
      id: property.id,
      name: property.name,
      city: property.city || data.city || '',
      region: data.region || '',
      country: property.country || data.country || 'Ghana',
      photo: Array.isArray(data.photos) && data.photos[0] ? data.photos[0] : null,
      rewardsEligible: Boolean(data.promotion) && property.status === 'ACTIVE',
      preferredEligible: false,
      minimumStay: minimumStay(property),
      localRates: false,
      mobileRates: false,
      listingScore: listingScore(property),
    };
  });
}

module.exports = {
  PERIODS,
  COMPARISONS,
  normalizePeriod,
  normalizeComparison,
  periodLabel,
  comparisonLabel,
  performanceBounds,
  previousBounds,
  startOfUtcDay,
  endOfUtcDay,
  addDays,
  dateKeyOf,
  parseDateKey,
  buildPerformance,
  buildHappeningToday,
  buildOperationsProperties,
  buildSettingsProperties,
  listingScore,
};
