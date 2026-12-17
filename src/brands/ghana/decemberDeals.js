/**
 * Travio Ghana Massive December Deals — campaign configuration and combo rules.
 *
 * Three tiers (all discounts sit on top of each tour's existing automatic
 * special offers; the offer engine applies those first, then this module
 * computes the extra combo discount per item):
 *
 *  - COMBO      "Combo Deal"            any 2 hero tours, no extra discount
 *  - SPECIAL    "TravioGhana Special"   any 3 hero tours, optionally + 1 tour
 *                                        of the customer's choice; 1.5% off
 *                                        that fourth tour only when added
 *  - SUPER_SALE "TravioGhana Super Sale" all 4 hero tours at December Sale
 *                                        prices; no discount on the four —
 *                                        unlocks a one-time 3% reward on the
 *                                        customer's next other (non-hero) tour
 *                                        booked with the same email (valid
 *                                        until CAMPAIGN_END).
 *
 * Prices are dollars with two decimals. Percentage maths runs in integer cents
 * so every allocation sums exactly.
 */

const HERO_TOUR_IDS = [
  // Cape Coast Castle, Elmina Castle & Kakum National Park Tour
  'cmt8hjkii00bo646phdiznmrr',
  // Accra Guided City Tour: Cultural and Historical Experience
  'cmt8ij61a00oc646p0sq1d8xq',
  // Accra: Shai Hills Safari & Akosombo Boat Cruise Day Tour
  'cmud56vnk00ftqggg0re7h3wn',
  // From Accra : Waterfalls, Aburi Gardens & Cocoa Farm Tour (Boti Falls)
  'cmt8hizsj00bk646ppg06lw18',
];

const HERO_TOUR_LABELS = {
  cmt8hjkii00bo646phdiznmrr: 'Cape Coast & Kakum Tour',
  cmt8ij61a00oc646p0sq1d8xq: 'Accra City Tour',
  cmud56vnk00ftqggg0re7h3wn: 'Shai Hills Tour',
  cmt8hizsj00bk646ppg06lw18: 'Boti Falls Tour',
};

const CAMPAIGN_START = '2026-12-01T00:00:00.000Z';
// End of day, 10 January 2027 (Ghana is UTC+0).
const CAMPAIGN_END = '2027-01-10T23:59:59.999Z';

// Super Sale: booking all four hero tours earns one 3% reward on the next
// other tour booked with the same (signed-in) customer email.
const SUPER_SALE_NEXT_TOUR_PCT = 3;
const SUPER_SALE_REWARD_EXPIRES_AT = CAMPAIGN_END;

const TIERS = {
  COMBO: {
    key: 'COMBO',
    name: 'Combo Deal',
    description: 'Any 2 hero tours at their December Sale prices.',
    heroCount: 2,
    extraCount: 0,
    discountPct: 0,
    discountOn: 'none',
  },
  SPECIAL: {
    key: 'SPECIAL',
    name: 'TravioGhana Special',
    description: 'Any 3 hero tours at their December Sale prices — optionally add any other tour operated by Expedition-Go Tours for 1.5% off that fourth tour.',
    heroCount: 3,
    extraCount: 1,
    discountPct: 1.5,
    discountOn: 'extra',
  },
  SUPER_SALE: {
    key: 'SUPER_SALE',
    name: 'TravioGhana Super Sale',
    description:
      'Book all 4 hero tours at December Sale prices and unlock 3% off your next other tour operated by Expedition-Go Tours with the same email — valid until 10 January 2027.',
    heroCount: 4,
    extraCount: 0,
    discountPct: 0,
    discountOn: 'none',
    nextTourDiscountPct: SUPER_SALE_NEXT_TOUR_PCT,
  },
};

const HERO_SET = new Set(HERO_TOUR_IDS);

// The operator whose own tours are eligible for the December combo discounts.
// Matches the canonical supplierName returned by the API; compared loosely so
// display-name casing/punctuation differences never reject the real operator.
const EXPEDITION_GO_SUPPLIER_NAME = 'Expedition-Go Tours LTD';

function normalizeSupplierName(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\blimited\b/g, 'ltd')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const EXPEDITION_GO_SUPPLIER_KEY = normalizeSupplierName(EXPEDITION_GO_SUPPLIER_NAME);

/**
 * Whether a supplier name (or a tour carrying `supplier.name`/`supplierName`)
 * belongs to Expedition-Go Tours. Fails closed when the name is missing.
 */
function isExpeditionGoSupplier(value) {
  const raw = typeof value === 'string'
    ? value
    : value?.supplier?.name || value?.supplierName || '';
  if (!raw) return false;
  return normalizeSupplierName(raw) === EXPEDITION_GO_SUPPLIER_KEY;
}

function parseMaybe(value) {
  if (!value) return {};
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return {}; }
  }
  return typeof value === 'object' ? value : {};
}

function isHeroTourId(tourId) {
  return HERO_SET.has(String(tourId || ''));
}

/** Does booking this tour require the traveller to confirm a pickup location? */
function tourRequiresPickup(tour) {
  if (!tour) return false;
  const bt = parseMaybe(tour.bookingAndTickets);
  if (bt.meetingMode === 'meeting_point' || bt.meetingMode === 'none') return false;
  if (bt.meetingMode === 'pickup') return true;
  return bt.pickupProvided === true || bt.pickupAvailable === true || bt.pickupIncluded === true || bt.pickupType != null;
}

function campaignState(now = new Date()) {
  const start = new Date(CAMPAIGN_START);
  const end = new Date(CAMPAIGN_END);
  return {
    startDate: CAMPAIGN_START,
    endDate: CAMPAIGN_END,
    active: now >= start && now <= end,
  };
}

function getDecemberDealsConfig(now = new Date()) {
  const state = campaignState(now);
  return {
    campaign: {
      slug: 'december-deals',
      title: 'TravioGhana Massive December Deals',
      ...state,
    },
    heroTourIds: HERO_TOUR_IDS,
    heroTourLabels: HERO_TOUR_LABELS,
    tiers: Object.values(TIERS).map((tier) => ({ ...tier })),
    pickupForWholeCombo: true,
    checkoutEnabled: state.active && process.env.DECEMBER_COMBO_CHECKOUT !== 'off',
  };
}

/**
 * Classify a set of combo items into a tier. `items` is anything with a
 * `tourId` field. Returns `{ ok: true, tier, extraTourId? }` or
 * `{ ok: false, reason }`.
 */
function classifyCombo(items) {
  if (!Array.isArray(items) || items.length < 2) {
    return { ok: false, reason: 'Choose at least two hero tours to build a combo.' };
  }
  if (items.length > 4) {
    return { ok: false, reason: 'A combo can include at most four tours.' };
  }
  const ids = items.map((item) => item && item.tourId).filter(Boolean).map(String);
  if (ids.length !== items.length) {
    return { ok: false, reason: 'Each combo item needs a tour.' };
  }
  if (new Set(ids).size !== ids.length) {
    return { ok: false, reason: 'Each tour can only be selected once in a combo.' };
  }
  const heroIds = ids.filter((id) => HERO_SET.has(id));
  const extraIds = ids.filter((id) => !HERO_SET.has(id));

  if (heroIds.length === 4 && extraIds.length === 0) {
    return { ok: true, tier: TIERS.SUPER_SALE };
  }
  if (heroIds.length === 3 && extraIds.length <= 1) {
    return {
      ok: true,
      tier: TIERS.SPECIAL,
      ...(extraIds.length === 1 ? { extraTourId: extraIds[0] } : {}),
    };
  }
  if (heroIds.length === 2 && extraIds.length === 0) {
    return { ok: true, tier: TIERS.COMBO };
  }
  return { ok: false, reason: 'This selection is not one of the December combo deals.' };
}

const COMBO_DUPLICATE_DATE_MESSAGE =
  "Each tour in the combo must be on a different date. You can't choose the same date for all packages.";

/**
 * The shared traveler group cannot attend two combo tours on the same day.
 * Returns the first duplicated YYYY-MM-DD date, or null when every chosen
 * tour has its own date (or dates were not supplied).
 */
function findDuplicateComboDate(items) {
  if (!Array.isArray(items)) return null;
  const seen = new Set();
  for (const item of items) {
    const date = item && typeof item.travelDate === 'string' ? item.travelDate.slice(0, 10) : '';
    if (!date) continue;
    if (seen.has(date)) return date;
    seen.add(date);
  }
  return null;
}

function toCents(amount) {
  return Math.round(Number(amount || 0) * 100);
}

/**
 * Extra combo discount per tour, in dollars.
 *
 * `pricedItems` = [{ tourId, afterOfferTotal }] where afterOfferTotal is the
 * tour price after any existing special offer, in dollars.
 * Returns `{ discount, shares: { [tourId]: amount } }` (all dollars, 2 dp).
 */
function computeComboDiscount(classification, pricedItems) {
  const shares = Object.fromEntries(pricedItems.map((item) => [item.tourId, 0]));
  if (!classification || !classification.ok) return { discount: 0, shares };

  const tier = classification.tier;
  if (tier.key === 'COMBO') return { discount: 0, shares };

  if (tier.key === 'SPECIAL') {
    const extra = pricedItems.find((item) => item.tourId === classification.extraTourId);
    if (!extra || extra.expeditionGo === false) return { discount: 0, shares };
    const extraCents = toCents(extra.afterOfferTotal);
    const discountCents = Math.round((extraCents * tier.discountPct) / 100);
    shares[extra.tourId] = discountCents / 100;
    return { discount: discountCents / 100, shares };
  }

  // SUPER_SALE discounts the four hero tours by 0%: its benefit is the
  // email-bound 3% reward on the customer's next non-hero tour, issued when
  // the paid group settles (see superSaleReward.js).
  if (tier.key === 'SUPER_SALE') return { discount: 0, shares };

  return { discount: 0, shares };
}

module.exports = {
  HERO_TOUR_IDS,
  HERO_TOUR_LABELS,
  CAMPAIGN_START,
  CAMPAIGN_END,
  SUPER_SALE_NEXT_TOUR_PCT,
  SUPER_SALE_REWARD_EXPIRES_AT,
  COMBO_DUPLICATE_DATE_MESSAGE,
  EXPEDITION_GO_SUPPLIER_NAME,
  TIERS,
  isHeroTourId,
  normalizeSupplierName,
  isExpeditionGoSupplier,
  tourRequiresPickup,
  campaignState,
  getDecemberDealsConfig,
  classifyCombo,
  findDuplicateComboDate,
  computeComboDiscount,
};
