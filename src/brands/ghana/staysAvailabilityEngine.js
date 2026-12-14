/**
 * Read-only availability engine for the public Stays calendar.
 *
 * The booking engine (`staysBookingsController.priceStayNights`) remains the
 * source of truth for whether a specific stay can be sold. This module mirrors
 * its night-level inventory rules so the storefront calendar can show how many
 * rooms are left per date without issuing one request per day:
 *
 *   capacity(night) = room override count, else room.count
 *   occupied(night) = active bookings overlapping that night
 *   available(night) = max(0, capacity - occupied)
 *
 * It also applies room/rate-plan closures, active restriction rules, plan
 * capacity overrides, occupancy limits and min/max/arrival/departure flags.
 */

const { dateKey, parseDateKey, addDays } = require('./staysShared');

const ACTIVE_BOOKING_STATUSES = ['NEW', 'CONFIRMED', 'CHECKED_IN'];
const WEEKDAY_NAMES = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
];

function objectOrEmpty(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function positiveInt(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 1) return null;
  return Math.trunc(number);
}

function booleanFlag(value) {
  return value === true || value === 1 || value === '1' || value === 'Yes' || value === 'true';
}

function normalizeDate(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : dateKey(value);
  if (typeof value === 'string') {
    const parsed = parseDateKey(value.slice(0, 10));
    return parsed ? dateKey(parsed) : null;
  }
  return null;
}

function ruleAppliesToRoom(rule, roomId) {
  const roomIds = Array.isArray(rule?.roomIds) ? rule.roomIds : [];
  return roomIds.length === 0 || roomIds.includes(roomId);
}

function ruleAppliesToDate(rule, key) {
  const start = rule?.startDate ? normalizeDate(rule.startDate) : null;
  const end = rule?.endDate ? normalizeDate(rule.endDate) : null;
  if (start && key < start) return false;
  if (end && key > end) return false;

  const weekdays = Array.isArray(rule?.weekdays) ? rule.weekdays : [];
  if (weekdays.length) {
    const parsed = parseDateKey(key);
    const weekday = parsed ? WEEKDAY_NAMES[parsed.getUTCDay()] : '';
    if (!weekdays.some((day) => String(day).toLowerCase() === weekday)) return false;
  }
  return true;
}

function occupancyLimit(propertyData, room, plan) {
  const baseGuests = Math.max(1, positiveInt(plan?.baseGuests) || 1);
  const roomLimit = (Number(room?.adults) || 0) + (Number(room?.children) || 0);
  const propertyLimit = positiveInt(propertyData?.maxGuests) || 0;
  const planLimit = positiveInt(plan?.maxGuests) || 0;
  return Math.max(baseGuests, planLimit || roomLimit || propertyLimit || 10);
}

function toNightKeys(checkInValue, checkOutValue) {
  const checkIn = normalizeDate(checkInValue);
  const checkOut = normalizeDate(checkOutValue);
  if (!checkIn || !checkOut || checkIn >= checkOut) return [];
  const keys = [];
  const start = parseDateKey(checkIn);
  const end = parseDateKey(checkOut);
  for (let night = start; night < end; night = addDays(night, 1)) {
    keys.push(dateKey(night));
  }
  return keys;
}

function buildOccupancy(bookings) {
  const roomOccupied = new Map();
  const planOccupied = new Map();

  for (const booking of Array.isArray(bookings) ? bookings : []) {
    if (!booking?.roomId) continue;
    if (booking.status && !ACTIVE_BOOKING_STATUSES.includes(String(booking.status))) continue;
    const nights = toNightKeys(booking.checkIn, booking.checkOut);
    for (const key of nights) {
      const roomKey = `${booking.roomId}|${key}`;
      roomOccupied.set(roomKey, (roomOccupied.get(roomKey) || 0) + 1);
      if (booking.ratePlanId) {
        const planKey = `${booking.roomId}|${booking.ratePlanId}|${key}`;
        planOccupied.set(planKey, (planOccupied.get(planKey) || 0) + 1);
      }
    }
  }

  return { roomOccupied, planOccupied };
}

function buildOverrideMaps(overrides) {
  const roomOverrides = new Map();
  const planOverrides = new Map();

  for (const row of Array.isArray(overrides) ? overrides : []) {
    if (!row?.roomId) continue;
    const key = normalizeDate(row.date);
    if (!key) continue;
    const value = {
      count: row.count == null ? null : Number(row.count),
      closed: Boolean(row.closed),
      minStay: row.minStay == null ? null : Number(row.minStay),
      maxStay: row.maxStay == null ? null : Number(row.maxStay),
      closedArrival: Boolean(row.closedArrival),
      closedDeparture: Boolean(row.closedDeparture),
    };
    if (row.ratePlanId) {
      planOverrides.set(`${row.roomId}|${row.ratePlanId}|${key}`, value);
    } else {
      roomOverrides.set(`${row.roomId}|${key}`, value);
    }
  }

  return { roomOverrides, planOverrides };
}

/**
 * Build per-day availability for a property.
 *
 * @param {object} params
 * @param {string} params.from inclusive ISO date key
 * @param {string} params.to inclusive ISO date key
 * @param {object} params.data canonical StayProperty.data JSON
 * @param {Array} params.rooms room metadata from data.rooms
 * @param {Array} params.ratePlans rate plan metadata from data.ratePlans
 * @param {Array} params.overrides StayAvailabilityOverride rows
 * @param {Array} params.rules StayRestrictionRule rows
 * @param {Array} params.bookings StayBooking rows overlapping the range
 * @param {object} params.travellers parsed travellers
 */
function buildAvailabilityCalendar({
  from,
  to,
  data,
  rooms = [],
  ratePlans = [],
  overrides = [],
  rules = [],
  bookings = [],
  travellers = {},
}) {
  const propertyData = objectOrEmpty(data);
  const fromKey = normalizeDate(from);
  const toKey = normalizeDate(to);
  if (!fromKey || !toKey || toKey < fromKey) return [];

  const roomList = Array.isArray(rooms) ? rooms.filter((room) => room && room.id) : [];
  const planList = Array.isArray(ratePlans) ? ratePlans.filter((plan) => plan && plan.id) : [];
  const activeRules = (Array.isArray(rules) ? rules : []).filter(
    (rule) => rule && rule.isActive !== false,
  );
  const guestCount = Number(travellers.totalGuests)
    || Math.max(1, Number(travellers.adults || 1) + (Array.isArray(travellers.childAges) ? travellers.childAges.length : 0));

  const { roomOccupied, planOccupied } = buildOccupancy(bookings);
  const { roomOverrides, planOverrides } = buildOverrideMaps(overrides);

  const days = [];
  const start = parseDateKey(fromKey);
  const end = parseDateKey(toKey);

  for (let night = start; night <= end; night = addDays(night, 1)) {
    const key = dateKey(night);
    const roomResults = [];

    for (const room of roomList) {
      const roomOverride = roomOverrides.get(`${room.id}|${key}`) || null;
      const matchingRules = activeRules.filter(
        (rule) => ruleAppliesToRoom(rule, room.id) && ruleAppliesToDate(rule, key),
      );
      const roomClosed = Boolean(roomOverride?.closed)
        || matchingRules.some((rule) => rule.stopSell);
      const baseCapacity = Math.max(1, Number(room.count) || 1);
      const capacity = roomOverride?.count != null
        ? Math.max(0, Number(roomOverride.count))
        : baseCapacity;
      const booked = roomOccupied.get(`${room.id}|${key}`) || 0;
      const roomRemaining = Math.max(0, capacity - booked);
      const plans = planList.filter((plan) => plan.roomId === room.id);
      const planRows = plans.length ? plans : [null];

      const planResults = planRows.map((plan) => {
        const planId = plan?.id || null;
        const planOverride = planId
          ? planOverrides.get(`${room.id}|${planId}|${key}`) || null
          : null;
        const planClosed = roomClosed || Boolean(planOverride?.closed);
        const planCapacity = planOverride?.count != null
          ? Math.min(capacity, Math.max(0, Number(planOverride.count)))
          : capacity;
        const planBooked = planId ? (planOccupied.get(`${room.id}|${planId}|${key}`) || 0) : 0;
        const planRemaining = planClosed
          ? 0
          : Math.max(0, Math.min(roomRemaining, planCapacity - planBooked));
        const limit = occupancyLimit(propertyData, room, plan);
        const occupancyOk = guestCount <= limit;
        const availableCount = occupancyOk ? planRemaining : 0;

        let minStay = null;
        let maxStay = null;
        const minCandidates = [
          positiveInt(plan?.minStay),
          positiveInt(roomOverride?.minStay),
          positiveInt(planOverride?.minStay),
          ...matchingRules.map((rule) => positiveInt(rule.minStay)),
        ].filter((value) => value !== null);
        if (minCandidates.length) minStay = Math.max(...minCandidates);

        const maxCandidates = [
          positiveInt(plan?.maxStay),
          positiveInt(roomOverride?.maxStay),
          positiveInt(planOverride?.maxStay),
          ...matchingRules.map((rule) => positiveInt(rule.maxStay)),
        ].filter((value) => value !== null);
        if (maxCandidates.length) maxStay = Math.min(...maxCandidates);

        const closedToArrival = booleanFlag(plan?.closedArrival)
          || Boolean(roomOverride?.closedArrival)
          || Boolean(planOverride?.closedArrival)
          || matchingRules.some((rule) => rule.closedToArrival);
        const closedToDeparture = booleanFlag(plan?.closedDeparture)
          || Boolean(roomOverride?.closedDeparture)
          || Boolean(planOverride?.closedDeparture)
          || matchingRules.some((rule) => rule.closedToDeparture);

        return {
          ratePlanId: planId,
          ratePlanName: plan?.name || null,
          available: availableCount > 0,
          availableCount,
          capacity: planCapacity,
          closed: planClosed,
          minStay,
          maxStay,
          closedToArrival,
          closedToDeparture,
        };
      });

      const availableCount = planResults.length
        ? Math.max(...planResults.map((plan) => plan.availableCount))
        : 0;
      const allPlansClosed = planResults.length > 0 && planResults.every((plan) => plan.closed);

      roomResults.push({
        id: room.id,
        name: room.name || room.kind || 'Room',
        kind: room.kind || room.name || 'Room',
        adults: Number(room.adults) || 1,
        children: Number(room.children) || 0,
        capacity,
        booked,
        available: availableCount > 0,
        availableCount,
        closed: roomClosed || allPlansClosed,
        ratePlans: planResults,
      });
    }

    const availableRooms = roomResults.reduce((total, room) => total + room.availableCount, 0);
    const totalRooms = roomResults.reduce((total, room) => total + room.capacity, 0);
    const availableRoomsWithUnits = roomResults.filter((room) => room.availableCount > 0);
    const allPlans = roomResults.flatMap((room) => room.ratePlans);
    const availablePlans = availableRoomsWithUnits.flatMap((room) =>
      room.ratePlans.filter((plan) => plan.availableCount > 0),
    );

    const everyRoomClosed = roomResults.length > 0 && roomResults.every((room) => room.closed);
    let status = 'available';
    if (availableRooms <= 0) status = everyRoomClosed ? 'closed' : 'sold_out';
    else if (availableRooms <= 1) status = 'limited';

    const minStays = availablePlans
      .map((plan) => plan.minStay)
      .filter((value) => value !== null && value !== undefined);
    const maxStayValues = availablePlans.map((plan) => plan.maxStay);
    const maxStay = availablePlans.length > 0 && maxStayValues.every((value) => value !== null && value !== undefined)
      ? Math.max(...maxStayValues.map(Number))
      : null;

    days.push({
      date: key,
      status,
      availableRooms,
      totalRooms,
      availableRoomTypes: availableRoomsWithUnits.length,
      closed: status === 'closed',
      minStay: minStays.length ? Math.min(...minStays.map(Number)) : null,
      maxStay,
      closedToArrival: allPlans.length > 0 && allPlans.every((plan) => plan.closedToArrival),
      closedToDeparture: allPlans.length > 0 && allPlans.every((plan) => plan.closedToDeparture),
      rooms: roomResults,
    });
  }

  return days;
}

module.exports = {
  ACTIVE_BOOKING_STATUSES,
  buildAvailabilityCalendar,
  occupancyLimit,
  ruleAppliesToDate,
  ruleAppliesToRoom,
};
