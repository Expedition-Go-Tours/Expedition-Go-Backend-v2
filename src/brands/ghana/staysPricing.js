/**
 * Stays pricing engine — one source of truth for rate-plan inheritance,
 * room/date overrides, special offers and quote breakdowns.
 *
 * Frontend (`src/features/stays/utils/ratePlans.ts` + `stayPricing.ts`) mirrors
 * these rules; the server remains authoritative for quotes and bookings.
 */

const DAY_MS = 86400000;
const WEEKDAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTH_NAMES = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];

function roundMoney(value) {
  return Math.round(((Number(value) || 0) + Number.EPSILON) * 100) / 100;
}

function objectOrEmpty(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function isDerivedPlan(plan) {
  return plan?.pricingModel === 'Derived from room base rate';
}

function parseDateKey(value) {
  if (!value) return null;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

function dateKeyMs(value) {
  const key = parseDateKey(value);
  if (!key) return null;
  return Date.UTC(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 1, Number(key.slice(8, 10)));
}

function weekdayOfKey(dateKey) {
  const [y, m, d] = String(dateKey || '').split('-').map(Number);
  return new Date(Date.UTC(y, (m || 1) - 1, d || 1)).getUTCDay();
}

function isWeekendNight(dateKey) {
  if (!dateKey) return false;
  const day = weekdayOfKey(dateKey);
  return day === 5 || day === 6;
}

function basePlanForRoom(room, plans = []) {
  const roomPlans = (plans || []).filter((plan) => plan?.roomId === room?.id);
  return (
    roomPlans.find((plan) => plan.isBase === true) ||
    roomPlans.find((plan) => plan.id === `plan-${room?.id}`) ||
    roomPlans[0] ||
    null
  );
}

function hasExplicitBase(room, plans = []) {
  return (plans || []).some((plan) => plan?.roomId === room?.id && plan.isBase === true);
}

function isPlanBase(plan, room, plans = []) {
  if (!plan) return false;
  if (plan.isBase === true) return true;
  if (hasExplicitBase(room, plans)) return false;
  const fallback = basePlanForRoom(room, plans);
  return Boolean(fallback && fallback.id === plan.id);
}

function roomNightlyRate(room, weekend, roomOverridePrice) {
  if (roomOverridePrice != null && Number.isFinite(Number(roomOverridePrice))) {
    return roundMoney(roomOverridePrice);
  }
  if (weekend && room?.weekend != null && room.weekend !== '') {
    const weekendPrice = Number(room.weekend);
    if (Number.isFinite(weekendPrice) && weekendPrice > 0) return roundMoney(weekendPrice);
  }
  return roundMoney(room?.price);
}

function planNightlyRate(plan, room, plans, options = {}, seen = new Set()) {
  if (options.planOverridePrice != null && Number.isFinite(Number(options.planOverridePrice))) {
    return roundMoney(options.planOverridePrice);
  }
  const weekend = options.weekendNight !== undefined
    ? options.weekendNight
    : isWeekendNight(options.dateKey);

  if (isPlanBase(plan, room, plans)) {
    const base = roomNightlyRate(room, weekend, options.roomOverridePrice);
    return roundMoney(base * (1 + (Number(plan?.adjustmentPct) || 0) / 100));
  }

  if (isDerivedPlan(plan)) {
    const id = String(plan?.id || '');
    if (id) seen.add(id);
    let parent = null;
    if (plan.basePlanId && plan.basePlanId !== id) {
      const candidate = (plans || []).find(
        (row) => row.id === plan.basePlanId && row.roomId === room?.id && !seen.has(row.id),
      );
      if (candidate) parent = candidate;
    }
    let basePrice;
    if (parent) basePrice = planNightlyRate(parent, room, plans, options, seen);
    else basePrice = roomNightlyRate(room, weekend, options.roomOverridePrice);
    return roundMoney(basePrice * (1 + (Number(plan?.adjustmentPct) || 0) / 100));
  }

  if (weekend && plan?.weekend != null && plan.weekend !== '') {
    const weekendPrice = Number(plan.weekend);
    if (Number.isFinite(weekendPrice) && weekendPrice > 0) return roundMoney(weekendPrice);
  }
  return roundMoney(plan?.price);
}

function planPrice(plan, room, plans = [], options = {}) {
  return planNightlyRate(plan, room, plans || [], options, new Set());
}

function resolvePlanNightlyRate(plan, room, plans = [], options = {}) {
  return planPrice(plan, room, plans, options);
}

/** Resolve a plan for a given date using the availability override maps. */
function resolveNightlyForDate({
  plan,
  room,
  plans,
  dateKey,
  roomOverride,
  planOverride,
}) {
  const planOverridePrice = planOverride?.price != null ? Number(planOverride.price) : null;
  const roomOverridePrice = roomOverride?.price != null ? Number(roomOverride.price) : null;
  return resolvePlanNightlyRate(plan, room, plans, {
    dateKey,
    roomOverridePrice,
    planOverridePrice,
  });
}

function deriveFromPrice(data) {
  const rooms = Array.isArray(data?.rooms) ? data.rooms : [];
  const plans = Array.isArray(data?.ratePlans) ? data.ratePlans : [];
  const prices = [];
  for (const room of rooms) {
    const roomPlans = plans.filter((plan) => plan?.roomId === room.id);
    if (roomPlans.length === 0) {
      if (Number(room?.price) > 0) prices.push(roundMoney(room.price));
      continue;
    }
    const base = basePlanForRoom(room, roomPlans);
    for (const plan of roomPlans) {
      const effective = base && plan.id === base.id
        ? { ...plan, isBase: true, pricingModel: 'Derived from room base rate' }
        : plan;
      const price = planPrice(effective, room, roomPlans);
      if (price > 0) prices.push(price);
    }
  }
  if (prices.length === 0 && Number(data?.pricePerNight) > 0) {
    return roundMoney(data.pricePerNight);
  }
  return prices.length ? Math.min(...prices) : 0;
}


/** Validate explicit pricing writes. Returns an error message or null. */
function validatePricingData(input) {
  const data = objectOrEmpty(input);
  const rooms = Array.isArray(data.rooms) ? data.rooms : [];
  const plans = Array.isArray(data.ratePlans) ? data.ratePlans : [];
  const roomIds = new Set(rooms.map((room) => room.id));
  const ids = new Set();
  for (const plan of plans) {
    if (!plan?.id) return 'Every rate plan needs an id';
    if (ids.has(plan.id)) return `Duplicate rate plan id: ${plan.id}`;
    ids.add(plan.id);
    if (!roomIds.has(plan.roomId)) return 'Rate plan must target a room on this property';
  }
  for (const room of rooms) {
    const roomPlans = plans.filter((plan) => plan.roomId === room.id);
    if (roomPlans.filter((plan) => plan.isBase === true).length > 1) {
      return 'A room can only have one base rate plan';
    }
    const byId = new Map(roomPlans.map((plan) => [plan.id, plan]));
    for (const plan of roomPlans) {
      if (!plan.basePlanId) continue;
      if (plan.isBase === true) return 'A base rate plan cannot follow another plan';
      if (plan.basePlanId === plan.id) return 'A rate plan cannot follow itself';
      const parent = byId.get(plan.basePlanId);
      if (!parent) return 'Base rate plan must belong to the same room';
      const seen = new Set([plan.id]);
      let cursor = parent;
      while (cursor) {
        if (seen.has(cursor.id)) return 'Rate plan inheritance cannot form a cycle';
        seen.add(cursor.id);
        if (!cursor.basePlanId) break;
        cursor = byId.get(cursor.basePlanId);
      }
    }
  }
  return null;
}

/** Normalise the pricing graph without mutating the caller's data. */
function normalizePricingData(input) {
  const data = { ...objectOrEmpty(input) };
  const rooms = Array.isArray(data.rooms) ? data.rooms.map((room) => ({ ...room })) : [];
  const plans = Array.isArray(data.ratePlans) ? data.ratePlans.map((plan) => ({ ...plan })) : [];

  for (const room of rooms) {
    const roomPlans = plans.filter((plan) => plan.roomId === room.id);
    if (roomPlans.length === 0) continue;
    let base = roomPlans.find((plan) => plan.isBase === true);
    if (!base) {
      base =
        roomPlans.find((plan) => plan.id === `plan-${room.id}`) ||
        roomPlans.find((plan) => plan.pricingModel === 'Fixed nightly rate' && Number(plan.price) === Number(room.price)) ||
        roomPlans[0];
      base.isBase = true;
    }
    for (const plan of roomPlans) {
      if (plan.id !== base.id) plan.isBase = false;
    }
    base.pricingModel = 'Derived from room base rate';
    base.basePlanId = null;
    base.adjustmentPct = 0;
    base.price = roundMoney(room.price);
    base.weekend = roundMoney(room.weekend || room.price);

    for (const plan of roomPlans) {
      if (plan.id === base.id) continue;
      if (!isDerivedPlan(plan)) {
        plan.basePlanId = null;
        plan.price = roundMoney(plan.price);
        plan.weekend = roundMoney(plan.weekend || plan.price);
        continue;
      }
      let parent = plan.basePlanId
        ? roomPlans.find((candidate) => candidate.id === plan.basePlanId)
        : base;
      if (!plan.basePlanId) parent = base;
      if (!parent || parent.id === plan.id) parent = base;
      let cursor = parent;
      const visited = new Set([plan.id]);
      while (cursor) {
        if (!cursor.id || visited.has(cursor.id)) {
          parent = base;
          break;
        }
        visited.add(cursor.id);
        if (cursor.id === base.id || !cursor.basePlanId) break;
        cursor = roomPlans.find((candidate) => candidate.id === cursor.basePlanId);
      }
      plan.basePlanId = parent.id;
    }

    for (const plan of plans.filter((row) => row.roomId === room.id)) {
      if (plan.id === base.id) {
        plan.price = roundMoney(room.price);
        plan.weekend = roundMoney(room.weekend || room.price);
      } else if (isDerivedPlan(plan)) {
        plan.price = roundMoney(planPrice(plan, room, plans));
        plan.weekend = roundMoney(planPrice(plan, room, plans, { dateKey: '2026-01-02' }));
      } else {
        plan.price = roundMoney(plan.price);
        plan.weekend = roundMoney(plan.weekend || plan.price);
      }
    }
  }

  for (const room of rooms) {
    room.price = roundMoney(room.price);
    if (room.weekend != null && room.weekend !== '') room.weekend = roundMoney(room.weekend);
  }
  data.rooms = rooms;
  data.ratePlans = plans;
  data.pricePerNight = deriveFromPrice(data).toFixed(2);
  return data;
}

/* ── Special offers ─────────────────────────────────────────────────────── */

function normalizeWeekdays(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out = new Set();
  for (const value of raw) {
    if (typeof value === 'number' && value >= 0 && value <= 6) out.add(value);
    else if (typeof value === 'string') {
      const lowered = value.trim().toLowerCase();
      const idx = WEEKDAY_NAMES.indexOf(lowered);
      if (idx >= 0) out.add(idx);
      else if (/^[0-6]$/.test(lowered)) out.add(Number(lowered));
    }
  }
  return out.size ? out : null;
}

function nightMatchesMonths(dateKey, rawMonths) {
  if (!Array.isArray(rawMonths) || rawMonths.length === 0) return true;
  const yearMonth = dateKey.slice(0, 7);
  const monthNumber = Number(dateKey.slice(5, 7));
  const monthName = MONTH_NAMES[monthNumber - 1];
  return rawMonths.some((value) => {
    if (typeof value !== 'string') return false;
    const lowered = value.trim().toLowerCase();
    return lowered === yearMonth || lowered === monthName || lowered === String(monthNumber);
  });
}

function offerKind(offer) {
  if (offer?.promotionKind) return String(offer.promotionKind).toUpperCase();
  if (offer?.offerType === 'EARLY_BIRD') return 'EARLY_BOOKER';
  if (offer?.offerType === 'LAST_MINUTE') return 'LAST_MINUTE';
  return 'BASIC_DEAL';
}

function offerTargetsPropertyAndRoom(offer, propertyId, roomId, planId) {
  const targets = Array.isArray(offer?.targets) ? offer.targets : [];
  const propertyTargets = targets.filter((target) => target?.propertyId === propertyId);
  if (propertyTargets.length === 0) return false;
  const roomTargets = propertyTargets.filter((target) => !target.roomId || target.roomId === roomId);
  if (roomTargets.length === 0) return false;
  const config = objectOrEmpty(offer?.promotionConfig);
  const roomIds = Array.isArray(config.roomIds) ? config.roomIds : [];
  if (roomIds.length && !roomIds.includes(roomId)) return false;
  const ratePlanIds = Array.isArray(config.ratePlanIds) ? config.ratePlanIds : [];
  if (planId && ratePlanIds.length && !ratePlanIds.includes(planId)) return false;
  return true;
}

function offerAudienceAllows(offer, context = {}) {
  const config = objectOrEmpty(offer?.promotionConfig);
  const audience = String(config.audience || 'EVERYONE').toUpperCase();
  if (['MEMBERS', 'MEMBER', 'SECRET'].includes(audience)) {
    return ['MEMBERS', 'MEMBER', 'SECRET', 'AUTHENTICATED_MEMBER'].includes(
      String(context.audience || '').toUpperCase(),
    );
  }
  return true;
}

function offerPassesCapacity(offer, context = {}) {
  if (String(offer?.capacityType || 'UNLIMITED').toUpperCase() === 'CAPPED') {
    const max = Number(offer.maxSpots) || 0;
    const sold = Number(offer.spotsSold) || 0;
    if (max > 0 && sold >= max) return true;
  }
  const maxPerCustomer = Number(offer?.maxRedemptionsPerCustomer) || 0;
  if (maxPerCustomer > 0) {
    const used = Number(context.customerUsage?.[offer.id]) || 0;
    if (used >= maxPerCustomer) return true;
  }
  return false;
}

function offerPassesGates({
  offer,
  property,
  room,
  plan,
  checkIn,
  nights,
  ratesBeforeOffers,
  context = {},
}) {
  if (!offer || offer.isActive === false) return false;
  if (!offerTargetsPropertyAndRoom(offer, property?.id, room?.id, plan?.id)) return false;
  const kind = offerKind(offer);
  const config = objectOrEmpty(offer?.promotionConfig);
  const now = context.now ? new Date(context.now) : new Date();
  const nowMs = now.getTime();
  const todayKey = now.toISOString().slice(0, 10);

  if (!offerAudienceAllows(offer, context)) return false;
  const promoCode = String(context.promoCode || '').trim().toUpperCase();
  const offerCode = String(offer.promoCode || '').trim().toUpperCase();
  if (offerCode && offerCode !== promoCode) return false;
  if (offerPassesCapacity(offer, context)) return false;

  if (kind !== 'PROPERTY_DEAL') {
    const stayStart = parseDateKey(offer.startDate);
    const stayEnd = parseDateKey(offer.endDate);
    if (stayStart && checkIn < stayStart) return false;
    if (stayEnd) {
      const lastNight = nights[nights.length - 1];
      if (lastNight && lastNight > stayEnd) return false;
    }
  }

  let bookStart = null;
  let bookEnd = null;
  if (kind === 'PROPERTY_DEAL') {
    bookStart = dateKeyMs(offer.startDate);
    bookEnd = dateKeyMs(offer.endDate);
    if (bookEnd != null) bookEnd += DAY_MS - 1;
  } else {
    bookStart = dateKeyMs(config.bookStartAt ?? config.bookStart);
    bookEnd = dateKeyMs(config.bookEndAt ?? config.bookEnd);
    if (bookEnd != null) bookEnd += DAY_MS - 1;
  }
  if (bookStart != null && nowMs < bookStart) return false;
  if (bookEnd != null && nowMs > bookEnd) return false;

  const bookWindow = config.bookWindow && typeof config.bookWindow === 'object' ? config.bookWindow : null;
  let leadMode = bookWindow?.mode ? String(bookWindow.mode).toUpperCase() : 'NONE';
  let leadDays = Number(bookWindow?.days) || 0;
  let leadHours = Number(bookWindow?.hours) || 0;
  if (leadMode === 'NONE') {
    if (kind === 'EARLY_BOOKER' && Number(offer.earlyBirdAdvanceDays) > 0) {
      leadMode = 'MIN_DAYS';
      leadDays = Number(offer.earlyBirdAdvanceDays);
    } else if (kind === 'LAST_MINUTE' && Number(offer.lastMinuteWindowHours) > 0) {
      leadMode = 'MAX_HOURS';
      leadHours = Number(offer.lastMinuteWindowHours);
    }
  }
  if (leadMode === 'MIN_DAYS' && leadDays > 0) {
    const diffDays = Math.floor((dateKeyMs(checkIn) - dateKeyMs(todayKey)) / DAY_MS);
    if (diffDays < leadDays) return false;
  } else if (leadMode === 'MAX_DAYS' && leadDays > 0) {
    const diffDays = Math.floor((dateKeyMs(checkIn) - dateKeyMs(todayKey)) / DAY_MS);
    if (diffDays < 0 || diffDays > leadDays) return false;
  } else if (leadMode === 'MAX_HOURS' && leadHours > 0) {
    const [hh, mm] = String(property?.checkin || '14:00').split(':').map(Number);
    const checkInMs = dateKeyMs(checkIn) + ((Number.isFinite(hh) ? hh : 14) * 60 + (Number.isFinite(mm) ? mm : 0)) * 60000;
    const remaining = checkInMs - nowMs;
    if (remaining < 0 || remaining > leadHours * 3600000) return false;
  }

  const lengthMode = String(config.lengthOfStay?.mode || config.stayRule || '').toUpperCase();
  let minNights = 0;
  if (lengthMode !== 'RATE_PLAN' && lengthMode !== 'MIN_DAYS') {
    const configMin = Number(config.minimumNights) || 0;
    const legacyMin = Number(offer.minQuantity) || 0;
    minNights = lengthMode === 'MIN_NIGHTS' || configMin > 0 ? configMin : legacyMin;
  }
  if (minNights > 0 && nights.length < minNights) return false;
  const maxNights = Number(config.maximumNights) || 0;
  if (maxNights > 0 && nights.length > maxNights) return false;

  const beforeTotal = ratesBeforeOffers.reduce((sum, value) => sum + value, 0);
  if (Number(offer.minSpendAmount) > 0 && beforeTotal < Number(offer.minSpendAmount)) return false;

  const weekdays = String(offer.timeSlotMode || 'ALL_DAYS').toUpperCase() === 'SPECIFIC_WEEKDAYS'
    ? normalizeWeekdays(offer.specificWeekdays)
    : null;
  const months = Array.isArray(config.availableMonths) && config.availableMonths.length
    ? config.availableMonths
    : null;
  let anyEligibleNight = false;
  for (let index = 0; index < nights.length; index += 1) {
    const night = nights[index];
    const weekdayOk = !weekdays || weekdays.has(weekdayOfKey(night));
    const monthOk = !months || nightMatchesMonths(night, months);
    if (weekdayOk && monthOk && ratesBeforeOffers[index] > 0) anyEligibleNight = true;
  }
  return anyEligibleNight;
}

function applyOffersToRate(rate, offers) {
  let result = roundMoney(rate);
  const sorted = [...offers].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  for (const offer of sorted) {
    if (String(offer.discountType).toUpperCase() === 'FIXED_AMOUNT') continue;
    const pct = Math.min(100, Math.max(0, Number(offer.discountPercentage) || 0));
    result = roundMoney(result * (1 - pct / 100));
  }
  for (const offer of sorted) {
    if (String(offer.discountType).toUpperCase() !== 'FIXED_AMOUNT') continue;
    const fixed = Math.max(0, Number(offer.fixedDiscountValue) || 0);
    result = roundMoney(Math.max(0, result - fixed));
  }
  return Math.max(0, result);
}

function selectStayOffers({
  property,
  room,
  plan,
  checkIn,
  nights,
  ratesBeforeOffers,
  offers = [],
  context = {},
}) {
  const candidates = [];
  for (const offer of offers) {
    if (!offerPassesGates({
      offer,
      property,
      room,
      plan,
      checkIn,
      nights,
      ratesBeforeOffers,
      context,
    })) continue;
    const config = objectOrEmpty(offer.promotionConfig);
    const weekdays = String(offer.timeSlotMode || 'ALL_DAYS').toUpperCase() === 'SPECIFIC_WEEKDAYS'
      ? normalizeWeekdays(offer.specificWeekdays)
      : null;
    const months = Array.isArray(config.availableMonths) && config.availableMonths.length
      ? config.availableMonths
      : null;
    const eligibleNights = nights.map((night) => {
      const weekdayOk = !weekdays || weekdays.has(weekdayOfKey(night));
      const monthOk = !months || nightMatchesMonths(night, months);
      return weekdayOk && monthOk;
    });
    if (!eligibleNights.some(Boolean)) continue;
    candidates.push({ offer, eligibleNights });
  }
  if (candidates.length === 0) return { selected: [], nightEligibility: {} };

  const savingFor = (group) => {
    let totalDiscount = 0;
    nights.forEach((_night, index) => {
      const active = group
        .filter((candidate) => candidate.eligibleNights[index])
        .map((candidate) => candidate.offer);
      if (active.length === 0) return;
      const rate = ratesBeforeOffers[index];
      totalDiscount += rate - applyOffersToRate(rate, active);
    });
    return roundMoney(totalDiscount);
  };

  const options = [];
  const stackable = candidates.filter((candidate) => Boolean(candidate.offer.stackable));
  if (stackable.length) options.push(stackable);
  for (const candidate of candidates) {
    if (!candidate.offer.stackable) options.push([candidate]);
  }
  if (!options.length) for (const candidate of candidates) options.push([candidate]);

  let best = options[0];
  let bestSaving = savingFor(best);
  const sortIds = (group) => group.map((item) => String(item.offer.id)).sort().join('|');
  for (const option of options.slice(1)) {
    const saving = savingFor(option);
    const better = saving > bestSaving ||
      (saving === bestSaving && (
        option.length < best.length ||
        (option.length === best.length && sortIds(option) < sortIds(best))
      ));
    if (better) {
      best = option;
      bestSaving = saving;
    }
  }
  const nightEligibility = {};
  for (const candidate of best) nightEligibility[String(candidate.offer.id)] = candidate.eligibleNights;
  return { selected: best.map((candidate) => candidate.offer), nightEligibility };
}

/** Normalise a promo code and common promotionConfig fields on write. */
function normalizeOfferDataInput(fields) {
  const next = { ...fields };
  if (typeof next.promoCode === 'string') {
    next.promoCode = next.promoCode.trim().toUpperCase() || null;
  }
  const config = objectOrEmpty(next.promotionConfig);
  const normalizedConfig = { ...config };
  if (normalizedConfig.audience) {
    normalizedConfig.audience = String(normalizedConfig.audience).toUpperCase();
  }
  if (next.minQuantity != null && normalizedConfig.minimumNights == null) {
    normalizedConfig.minimumNights = Number(next.minQuantity) || null;
    if (!normalizedConfig.lengthOfStay) {
      normalizedConfig.lengthOfStay = { mode: 'MIN_NIGHTS', nights: Number(next.minQuantity) || 1 };
    }
  }
  if (next.offerType === 'EARLY_BIRD' && !normalizedConfig.bookWindow && next.earlyBirdAdvanceDays) {
    normalizedConfig.bookWindow = { mode: 'MIN_DAYS', days: Number(next.earlyBirdAdvanceDays) || 1 };
  }
  if (next.offerType === 'LAST_MINUTE' && !normalizedConfig.bookWindow && next.lastMinuteWindowHours) {
    normalizedConfig.bookWindow = { mode: 'MAX_HOURS', hours: Number(next.lastMinuteWindowHours) || 1 };
  }
  next.promotionConfig = normalizedConfig;
  return next;
}

module.exports = {
  roundMoney,
  objectOrEmpty,
  isDerivedPlan,
  parseDateKey,
  isWeekendNight,
  basePlanForRoom,
  isPlanBase,
  planPrice,
  resolvePlanNightlyRate,
  resolveNightlyForDate,
  deriveFromPrice,
  validatePricingData,
  normalizePricingData,
  offerKind,
  offerPassesGates,
  applyOffersToRate,
  selectStayOffers,
  normalizeOfferDataInput,
};
