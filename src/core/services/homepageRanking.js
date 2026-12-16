/**
 * Homepage Ranking Algorithms
 *
 * Production-ready scoring functions for each homepage section.
 * Each function queries the database directly and returns pre-sorted
 * tour arrays ready for the frontend to render.
 *
 * SIGNALS USED (and why):
 *  - CONFIRMED + COMPLETED bookings → real demand (PENDING excluded: 30-40% fail)
 *  - Tour.averageRating with Bayesian smoothing → prevents 1-review 5.0 inflation
 *  - Tour.reviewCount → trust signal (more reviews = more reliable rating)
 *  - Event(name='tour.viewed') → view velocity for trending detection
 *  - WishlistItem → intent signal (people saving = future demand)
 *  - Tour.city/country → location-based recommendations
 *  - Tour.latitude/longitude → proximity search via PostGIS
 *  - Tour.createdAt → freshness for new experiences
 *  - Tour.tags + Tour.category → keyword matching for mood section
 *
 * SIGNALS NOT USED (and why):
 *  - PENDING bookings → 30-40% fail at checkout, unreliable
 *  - CANCELLED/REFUNDED/NO_SHOW → zero demand signal
 *  - Tour.viewCount (monotonic) → stale for "what's hot now"
 *  - Simulated bookings → test data
 *
 * @version 1.0.0
 */

const prisma = require('./prismaClient');
const { Prisma } = require('@prisma/client');
const cache = require('./cacheHelper');
const { cheapestRetailPrice } = require('./tourHelpers');
const { resolvePlace, normalizeRegion } = require('./placeResolver');
const { buildAttractionIndex, canonicalFor } = require('./attractionMatch');

/**
 * Ghana platform scope — filters tour queries to tours published on
 * TravioGhana (active TravioGhanaTour record). Expedition behavior is
 * unchanged when ghanaOnly is false (the default).
 */
function ghanaScope(ghanaOnly) {
  return ghanaOnly ? { travioGhanaTour: { isActive: true } } : {};
}

/**
 * Expedition platform scope — filters tour queries to tours the admin has
 * published to the Expedition storefront (active ExpeditionTour record).
 * Unchanged when expeditionOnly is false (the default).
 */
function expeditionScope(expeditionOnly) {
  return expeditionOnly ? { expeditionTour: { isActive: true } } : {};
}

// ─── Constants ────────────────────────────────────────────────────────
const BAYESIAN_C = 5;        // Confidence parameter (equivalent to 5 "virtual" reviews)
const BAYESIAN_M = 3.0;      // Global prior (average rating across all tours)
const MIN_REVIEWS_TOP_RATED = 1;
const MIN_BOOKINGS_SELL_OUT = 2;
const MIN_VIEWS_TRENDING = 10;
const TRENDING_GROWTH_CAP = 5; // Cap growth at 5x to prevent outliers
const DEFAULT_LIMIT = 12;

// ─── Keyword Categories ──────────────────────────────────────────────
// Imported from standalone module (zero deps) to avoid circular dependency issues.
const KEYWORD_CATEGORIES = require('./keywordCategories');

// Pre-computed: flat Set of ALL keywords across all categories (lowercased)
// Used for O(1) membership checks when matching tour tags to categories.
const ALL_CATEGORY_KEYWORDS = new Set(
  Object.values(KEYWORD_CATEGORIES).flat()
);

// Pre-computed: reverse map from keyword → category name
// Used to quickly find which category a tour tag belongs to.
const KEYWORD_TO_CATEGORY = new Map();
for (const [category, keywords] of Object.entries(KEYWORD_CATEGORIES)) {
  for (const kw of keywords) {
    KEYWORD_TO_CATEGORY.set(kw, category);
  }
}

// ─── Mood Keywords: Category Relevance Scoring ───────────────────────
// Minimum relevance threshold: tours below this score are excluded from
// representing a category, preventing cross-category image contamination.
const MIN_CATEGORY_RELEVANCE = 0.3;

// Mapping from KEYWORD_CATEGORIES display names → AI category slugs
// (must match CATEGORY_SLUG_MAP in aiContentAnalyzer.js)
const CATEGORY_NAME_TO_SLUG = {
  'Sports & Adventure': 'sports_adventure',
  'Food & Drink': 'food_drink',
  'Art & Museums': 'art_museums',
  'Architecture': 'architecture',
  'Music & Shows': 'music_shows',
  'Culture & Heritage': 'culture_heritage',
  'Animals & Nature': 'animals_nature',
  'Water Activities': 'water_activities',
  'Winter & Snow': 'winter_snow',
  'Desert & Safari': 'desert_safari',
  'Nature & Outdoors': 'nature_outdoors',
  'City & Walking Tours': 'city_walking',
  'Seasonal & Events': 'seasonal_events',
  'Wellness & Relaxation': 'wellness_relaxation',
  'Royalty & History': 'royalty_history',
  'Pop Culture & Media': 'pop_culture',
  'Mystery & Horror': 'mystery_horror',
  'Nightlife & Party': 'nightlife_party',
  'Religion & Spirituality': 'religion_spirituality',
  'Transportation': 'transportation',
};

/**
 * Scores how well a tour matches a keyword category.
 *
 * Uses AI metadata (if available) as the primary signal, with tag-overlap
 * as fallback for tours not yet processed by MiMo.
 *
 * AI-powered path (when aiPrimaryCategory exists):
 *   - Primary category match → 1.0
 *   - Secondary category match → 0.6
 *   - No match → 0.1 (AI says it's something else)
 *
 * Fallback path (no AI data):
 *   - Tag overlap ratio (matching tags / total mapped tags)
 *
 * @param {Object} tour - Tour object with tags, aiPrimaryCategory, aiSecondaryCategories
 * @param {string} categoryName - Key from KEYWORD_CATEGORIES (e.g. "Sports & Adventure")
 * @returns {number} Relevance score 0.0–1.0
 */
function computeCategoryRelevance(tour, categoryName) {
  // AI-powered relevance (highest priority)
  if (tour.aiPrimaryCategory) {
    const targetSlug = CATEGORY_NAME_TO_SLUG[categoryName];
    if (!targetSlug) return 0.5; // Unknown category — neutral score

    if (tour.aiPrimaryCategory === targetSlug) return 1.0;
    if ((tour.aiSecondaryCategories || []).includes(targetSlug)) return 0.6;
    return 0.1; // AI says it's something else
  }

  // BM25 fallback: score the tour against the category keywords as a query
  const bm25 = require('./bm25Index');
  if (bm25.isReady()) {
    const categoryKeywords = KEYWORD_CATEGORIES[categoryName] || [];
    if (categoryKeywords.length > 0) {
      const query = categoryKeywords.join(' ');
      const tokens = bm25.tokenize(query);
      const score = bm25.scoreDocument(tokens, tour.id);
      // Normalize BM25 score to 0-1 range (empirical max ~10)
      return Math.min(1, score / 10);
    }
  }

  // Final fallback: tag overlap (for tours not yet processed by AI)
  const categoryKeywords = KEYWORD_CATEGORIES[categoryName] || [];
  if (!categoryKeywords.length || !tour.tags?.length) return 0;

  const tourTagsLower = tour.tags.map(t => t.toLowerCase());
  const matchingTags = tourTagsLower.filter(t => categoryKeywords.includes(t));

  if (matchingTags.length === 0) return 0;

  // Count how many tour tags map to ANY known category (not just this one)
  const totalMappedTags = tourTagsLower.filter(t => ALL_CATEGORY_KEYWORDS.has(t)).length;

  // Ratio of matching tags to total mapped tags
  // Penalizes tours where most tags belong to OTHER categories
  return matchingTags.length / (totalMappedTags + 1);
}

// ─── Helpers ──────────────────────────────────────────────────────────

/**
 * Bayesian average — prevents a single 5-star review from ranking
 * equal to 200 reviews at 4.8 stars.
 *
 * Formula: (C * m + n * avg) / (C + n)
 * Where C = confidence, m = global prior, n = review count, avg = raw average
 */
function bayesianRating(avg, count) {
  if (!count || count === 0) return BAYESIAN_M;
  const raw = parseFloat(avg) || 0;
  return (BAYESIAN_C * BAYESIAN_M + count * raw) / (BAYESIAN_C + count);
}

/**
 * Normalize a value to [0, 1] against a max value.
 * Returns 0 when max is 0 (prevents division by zero).
 */
function normalize(value, max) {
  return max > 0 ? value / max : 0;
}

// ─── Location Matching (city + visiting tours) ────────────────────────

/**
 * Escape LIKE metacharacters so a user-supplied city can never act as a
 * wildcard (e.g. "100%_off"). Used together with `ESCAPE '\'` in the query.
 */
function escapeLike(str) {
  return String(str).replace(/[\\%_]/g, (ch) => '\\' + ch);
}

/**
 * Resolve a searched city to the set of tour IDs whose location is relevant.
 *
 * A tour is relevant when:
 *   - its `city` or `destinationCity` matches (case-insensitive), OR
 *   - its `region` matches the term (with or without the " Region" suffix), OR
 *   - one of its `attractions` word-matches the city, OR
 *   - one of its `tags` word-matches the city, OR
 *   - one of its `itineraryCities` / `itineraryRegions` word-matches it.
 *
 * Title/description mentions are deliberately NOT matched: a passing mention is
 * not a location, and matching it put tours from other regions at the top of a
 * scoped section (a Greater-Accra quad-bike tour led "Top Rated in Ashanti
 * Region" purely because its copy mentions Ashanti).
 *
 * "Word-matches" means equal, or the city appears as a whole word inside the
 * value — so searching "Cape Coast" matches the attraction "Cape Coast Castle"
 * while "Ho" does NOT match "Hotel".
 *
 * Returns tour IDs only; tiers are re-derived in-memory by locationTier().
 * Cached per city (5 min) and coalesced by cacheHelper's singleflight, so the
 * unified homepage endpoint runs this scan once even across all sections.
 *
 * @param {string} city
 * @param {boolean} ghanaOnly
 * @param {boolean} expeditionOnly
 * @returns {Promise<string[]>}
 */
async function getLocationTourIds(city, ghanaOnly = false, expeditionOnly = false) {
  const normalized = (city || '').trim();
  if (normalized.length < 2) return [];

  const lower = normalized.toLowerCase();
  const cacheKey = `hp:loctier:${lower}${ghanaOnly ? ':ghana' : ''}${expeditionOnly ? ':exp' : ''}`;
  const ttl = 300;

  return cache.getOrSet(cacheKey, async () => {
    const platformJoin = ghanaOnly
      ? Prisma.sql`JOIN "TravioGhanaTour" tgt ON tgt."tourId" = t.id AND tgt."isActive" = true`
      : expeditionOnly
        ? Prisma.sql`JOIN "ExpeditionTour" et ON et."tourId" = t.id AND et."isActive" = true`
        : Prisma.empty;

    const escaped = escapeLike(lower);
    const regionWithSuffix = escaped + ' region';
    const likeStarts = `${escaped} %`;
    const likeEnds = `% ${escaped}`;
    const likeWord = `% ${escaped} %`;

    const rows = await prisma.$queryRaw`
      SELECT t.id
      FROM "Tour" t
      JOIN "SupplierProfile" sp ON sp."userId" = t."supplierId"
      ${platformJoin}
      WHERE t.status = 'ACTIVE'
        AND sp.status = 'ACTIVE'
        AND (
          LOWER(t.city) = ${lower}
          OR LOWER(t."destinationCity") = ${lower}
          OR LOWER(t.region) = ${lower}
          OR LOWER(t.region) LIKE ${regionWithSuffix} ESCAPE '\\'
          OR EXISTS (
            SELECT 1 FROM unnest(t.attractions) AS a(val)
            WHERE LOWER(val) = ${lower}
               OR LOWER(val) LIKE ${likeStarts} ESCAPE '\\'
               OR LOWER(val) LIKE ${likeEnds} ESCAPE '\\'
               OR LOWER(val) LIKE ${likeWord} ESCAPE '\\'
          )
          OR EXISTS (
            SELECT 1 FROM unnest(t.tags) AS a(val)
            WHERE LOWER(val) = ${lower}
               OR LOWER(val) LIKE ${likeStarts} ESCAPE '\\'
               OR LOWER(val) LIKE ${likeEnds} ESCAPE '\\'
               OR LOWER(val) LIKE ${likeWord} ESCAPE '\\'
          )
          OR EXISTS (
            SELECT 1 FROM unnest(t."itineraryCities") AS a(val)
            WHERE LOWER(val) = ${lower}
               OR LOWER(val) LIKE ${likeStarts} ESCAPE '\\'
               OR LOWER(val) LIKE ${likeEnds} ESCAPE '\\'
               OR LOWER(val) LIKE ${likeWord} ESCAPE '\\'
          )
          OR EXISTS (
            SELECT 1 FROM unnest(t."itineraryRegions") AS a(val)
            WHERE LOWER(val) = ${lower}
               OR LOWER(val) LIKE ${likeStarts} ESCAPE '\\'
               OR LOWER(val) LIKE ${likeEnds} ESCAPE '\\'
               OR LOWER(val) LIKE ${likeWord} ESCAPE '\\'
          )
        )
    `;

    return rows.map((r) => r.id);
  }, ttl);
}

/**
 * In-memory tier for a tour relative to the searched city.
 *   1 = the tour is based in the city (tour.city)
 *   2 = the tour visits the city (attractions)
 *   3 = the tour is tagged with the city (tags)
 *   null = not a location match (backfill candidate)
 *
 * Single source of truth for tiering; the SQL query is a superset prefilter.
 * Tiers are only a deterministic tie-breaker — location tours are ranked
 * together by each section's own score.
 */
function locationTier(tour, city) {
  if (!tour || !city) return null;
  const target = city.trim().toLowerCase();
  if (!target) return null;

  if (tour.city && tour.city.toLowerCase() === target) return 1;
  // destinationCity is a base-location field too (the SQL prefilter matches it).
  if (tour.destinationCity && tour.destinationCity.toLowerCase() === target) return 1;

  // Region match — DB stores "Ashanti Region", input is "ashanti"
  if (tour.region) {
    const r = tour.region.toLowerCase();
    if (r === target || r.replace(/\s+region$/, '') === target) return 1;
  }

  const matchesArray = (arr) => {
    if (!Array.isArray(arr)) return false;
    for (const raw of arr) {
      if (!raw || typeof raw !== 'string') continue;
      const value = raw.toLowerCase();
      if (value === target) return true;
      if (
        value.startsWith(`${target} `) ||
        value.endsWith(` ${target}`) ||
        value.includes(` ${target} `)
      ) {
        return true;
      }
    }
    return false;
  };

  if (matchesArray(tour.attractions)) return 2;
  // The tour's itinerary visits the city / region (not just its base).
  if (matchesArray(tour.itineraryCities)) return 2;
  if (matchesArray(tour.itineraryRegions)) return 2;
  if (matchesArray(tour.tags)) return 3;
  return null;
}

/**
 * Canonical ordering for a scored section: highest score first, ties broken by
 * the stronger location tier.
 *
 * Every section MUST sort its scored rows with this. A scorer that computes
 * `_score` but leaves rows in database order lets a raw 5.0 with one review
 * outrank a Bayesian-smoothed 4.8 with hundreds — the exact thing the smoothing
 * exists to prevent. `mergeLocationFirst` is only applied on the non-scoped
 * path, so scorers used by city-scoped paths must sort themselves.
 */
function byScore(a, b) {
  if (b._score !== a._score) return b._score - a._score;
  return (a._locationTier ?? 99) - (b._locationTier ?? 99);
}

/**
 * Rank location-relevant tours first (by the section's own score), then the
 * global backfill — so a section is never empty when a city has few tours.
 * `local` and `backfill` are scored arrays carrying `_score` and
 * `_locationTier`. Ties break toward the stronger location tier.
 */
function mergeLocationFirst(local, backfill, limit) {
  local.sort(byScore);
  backfill.sort(byScore);

  return [...local, ...backfill].slice(0, limit);
}

/**
 * Scoped ordering: strongest location tier first (base city/region, then
 * itinerary, then attraction, then tag), then the section's own score.
 *
 * The scoped path used to sort by score with the tier as a mere tie-breaker,
 * which let a tour that only *visits* a region outrank the tours based there —
 * the reason "Top Rated in Ashanti Region" led with Cape Coast and Accra
 * experiences while the region's own tour sat third.
 */
function byTierThenScore(a, b) {
  const tier = (a._locationTier ?? 99) - (b._locationTier ?? 99);
  if (tier !== 0) return tier;
  return (b._score ?? 0) - (a._score ?? 0);
}

/** Minimum rail size, so a sparse region still shows a few nearby options. */
const RAIL_MIN = 4;

/**
 * How many nearby/global tours may pad a scoped section.
 *
 * Filler never leads and never exceeds half the row, so a region with little
 * supply cannot look like it is full of local experiences. A region with no
 * local tours at all gets the labelled rail only.
 */
function railBudget(limit, localCount) {
  if (localCount <= 0) return limit;
  return Math.max(RAIL_MIN, Math.floor(limit / 2));
}

/**
 * Assemble a location-scoped section: local results first, then a capped rail
 * of nearby/global tours carrying `backfill.label` for the UI divider.
 *
 * `tours` deliberately EXCLUDES the rail — the storefront appends
 * `backfill.tours` itself, so including them here (as it used to) rendered
 * every backfill card twice.
 */
function assembleScopedSection({ local, backfill, limit, city, section }) {
  const tours = local.slice(0, limit);
  const budget = Math.min(railBudget(limit, tours.length), Math.max(0, limit - tours.length));
  const railTours = budget > 0 && backfill && Array.isArray(backfill.tours)
    ? backfill.tours.slice(0, budget)
    : [];
  const rail = railTours.length > 0
    ? { label: backfill.label || `More experiences near ${city}`, tours: railTours }
    : null;

  // Thin regional supply is a recruiting signal, not just a ranking detail.
  if (rail && tours.length < RAIL_MIN) {
    console.warn(
      `[Homepage] thin regional supply: "${city}" ${section} — ${tours.length} local, ${rail.tours.length} nearby`
    );
  }

  return { tours, backfill: rail };
}

/**
 * City-scoped result for the sections that share "local matches + generic
 * backfill": tier-ordered local rows, then the capped nearby rail.
 */
async function scopedSectionResult({ localTours, scope, city, limit, scoreTours, section }) {
  const local = scoreTours(localTours).sort(byTierThenScore);
  const budget = railBudget(limit, Math.min(local.length, limit));
  if (budget <= 0) return { tours: local.slice(0, limit), backfill: null };

  const { backfill } = await getBackfillTours(
    scope,
    local.slice(0, limit).map((t) => t.id),
    budget,
    city,
    scoreTours
  );
  return assembleScopedSection({ local, backfill, limit, city, section });
}

/**
 * Backfill helper: when a city-scoped section has fewer tours than `limit`,
 * fill the gap with tours from nearby regions (50km radius) then global tours.
 *
 * Returns `{ tours, backfill }` where `backfill` is null when no backfill was
 * needed (the section title should not show a divider in that case).
 *
 * @param {Object} scope - Prisma where clause (status, platform scope)
 * @param {string[]} excludeIds - Tour IDs already in local results
 * @param {number} needed - How many more tours are needed
 * @param {string} city - The searched city name
 * @param {Function} scoreToursFn - Scoring function for the section
 * @param {Object} [extraSelect] - Additional fields to select (e.g. specialOfferTargets)
 * @returns {Promise<{tours: Array, backfill: {label: string, tours: Array} | null}>}
 */
async function getBackfillTours(scope, excludeIds, needed, city, scoreToursFn, extraSelect = null) {
  if (needed <= 0) return { tours: [], backfill: null };

  const excludeSet = new Set(excludeIds);
  const select = extraSelect || TOUR_SELECT;

  // Step 0: REGION — top up from the city's region (resolved via the curated
  // Attraction table) BEFORE widening. A small town then leads with its own
  // region's experiences rather than jumping straight to nearby/global.
  let allBackfill = [];
  let regionLabel = null;
  if (city) {
    // Resolve through the full place resolver (Attraction table + geocoder) so
    // a town absent from the XLSX still gets its region from the geocoder.
    const resolvedCity = await resolvePlace(city).catch(() => null);
    const rawRegion = resolvedCity?.region || null;
    if (rawRegion) {
      const normalized = normalizeRegion(rawRegion);
      const bare = normalized.replace(/\s+region$/i, '');
      const regionTours = await prisma.tour.findMany({
        where: {
          ...scope,
          id: { notIn: [...excludeSet] },
          // Based in the region OR merely VISITS it — an itinerary stop is in
          // the region (e.g. an Accra-based tour whose itinerary hits Volta).
          OR: [
            { region: { in: [normalized, bare], mode: 'insensitive' } },
            { itineraryRegions: { hasSome: [normalized, bare] } },
          ],
        },
        select,
        orderBy: { totalBookings: 'desc' },
        take: needed * 3,
      });
      if (regionTours.length > 0) {
        allBackfill = regionTours.slice(0, needed);
        regionLabel = normalized;
      }
    }
  }

  // Step 1: NEARBY (within 50km of the city centroid from the local tours).
  if (allBackfill.length < needed) {
    const have = new Set([...excludeSet, ...allBackfill.map((t) => t.id)]);
    const localCoords = excludeIds.length > 0
      ? await prisma.tour.findMany({
          where: { ...scope, id: { in: excludeIds }, latitude: { not: null }, longitude: { not: null } },
          select: { latitude: true, longitude: true },
          take: 20,
        })
      : [];

    if (localCoords.length > 0) {
      const cLat = localCoords.reduce((s, t) => s + t.latitude, 0) / localCoords.length;
      const cLng = localCoords.reduce((s, t) => s + t.longitude, 0) / localCoords.length;
      const deltaLat = NEARBY_RADIUS_KM / 111;
      const deltaLng = NEARBY_RADIUS_KM / ((111 * Math.cos((cLat * Math.PI) / 180)) || 1);

      const nearbyCandidates = await prisma.tour.findMany({
        where: {
          ...scope,
          id: { notIn: [...have] },
          latitude: { gte: cLat - deltaLat, lte: cLat + deltaLat },
          longitude: { gte: cLng - deltaLng, lte: cLng + deltaLng },
        },
        select,
        orderBy: { totalBookings: 'desc' },
        take: needed * 3,
      });

      const nearbyTours = nearbyCandidates
        .map((t) => ({
          tour: t,
          distance: (t.latitude != null && t.longitude != null)
            ? haversineKm(cLat, cLng, t.latitude, t.longitude)
            : Infinity,
        }))
        .filter((x) => x.distance <= NEARBY_RADIUS_KM)
        .sort((a, b) => a.distance - b.distance)
        .map((x) => x.tour)
        .slice(0, needed - allBackfill.length);

      allBackfill = [...allBackfill, ...nearbyTours];
    }
  }

  // Step 2: GLOBAL fallback if still short.
  if (allBackfill.length < needed) {
    const have = new Set([...excludeSet, ...allBackfill.map((t) => t.id)]);
    const globalTours = await prisma.tour.findMany({
      where: {
        ...scope,
        id: { notIn: [...have] },
      },
      select,
      orderBy: { totalBookings: 'desc' },
      take: needed - allBackfill.length,
    });
    allBackfill = [...allBackfill, ...globalTours];
  }

  // Score and tag backfill tours
  const scored = scoreToursFn(allBackfill);
  for (const t of scored) {
    t._isBackfill = true;
  }

  // Determine label — region-aware when the region tier contributed.
  const label = regionLabel
    ? `More experiences in ${regionLabel}`
    : `More experiences near ${city || 'this area'}`;

  return {
    tours: scored.slice(0, needed),
    backfill: { label, tours: scored.slice(0, needed) },
  };
}

/**
 * Map a raw tour row to the card shape the frontend expects.
 */
function mapTourCard(t) {
  const price = extractStartingPrice(t.schedulesAndPricing);
  const durationStr = t.durationMinutes
    ? t.durationMinutes >= 1440
      ? `${Math.round(t.durationMinutes / 1440)} days`
      : `${Math.round(t.durationMinutes / 60)} hours`
    : '';

  // Active special offers attached to the tour (only projected by queries
  // that include the specialOfferTargets join, e.g. New Experiences) —
  // flatten the target rows to the same shape the tour-detail endpoint
  // projects so the frontend can render offer tags without extra lookups.
  let specialOffers = undefined;
  if (Array.isArray(t.specialOfferTargets) && t.specialOfferTargets.length > 0) {
    specialOffers = t.specialOfferTargets
      .filter((target) => target && target.specialOffer)
      .map((target) => ({
        id: target.specialOffer.id,
        name: target.specialOffer.name || '',
        offerType: target.specialOffer.offerType,
        discountType: target.specialOffer.discountType,
        discountPercentage: target.specialOffer.discountPercentage,
        fixedDiscountValue: target.specialOffer.fixedDiscountValue,
        startDate: target.specialOffer.startDate,
        endDate: target.specialOffer.endDate,
        promoCode: target.specialOffer.promoCode || null,
        timeSlotMode: target.specialOffer.timeSlotMode,
        specificWeekdays: target.specialOffer.specificWeekdays || [],
        capacityType: target.specialOffer.capacityType,
        maxSpots: target.specialOffer.maxSpots,
        spotsSold: target.specialOffer.spotsSold,
        minQuantity: target.specialOffer.minQuantity,
        minSpendAmount: target.specialOffer.minSpendAmount,
        maxRedemptionsPerCustomer: target.specialOffer.maxRedemptionsPerCustomer,
        stackable: target.specialOffer.stackable,
        earlyBirdAdvanceDays: target.specialOffer.earlyBirdAdvanceDays,
        lastMinuteWindowHours: target.specialOffer.lastMinuteWindowHours,
        targets: [{
          tourId: t.id,
          tourOptionKey: target.tourOptionKey ?? null,
          tourOptionLabel: target.tourOptionLabel ?? null,
        }],
      }));
  }

  return {
    id: t.id,
    title: t.title,
    slug: t.slug,
    coverPhoto: t.coverPhoto,
    photos: t.photos,
    category: t.category,
    city: t.city,
    country: t.country,
    // TOUR_SELECT already reads `region`; the mapper used to drop it, so the
    // storefront could not scope the homepage to a clicked tour's region the
    // way a search-suggestion click does. Kept nullable to match `city`.
    region: t.region ?? null,
    // Coordinates feed the Place detail map pins for tours linked to a place.
    latitude: t.latitude ?? null,
    longitude: t.longitude ?? null,
    averageRating: t.averageRating ? parseFloat(t.averageRating) : null,
    reviewCount: t.reviewCount || 0,
    totalBookings: t.totalBookings || 0,
    startingPrice: price,
    currency: 'USD',
    duration: durationStr,
    durationMinutes: t.durationMinutes,
    difficulty: t.difficulty,
    tags: t.tags || [],
    specialOffers,
    supplier: t.supplier ? {
      id: t.supplier.id,
      name: t.supplier.name,
      photo: t.supplier.photoURL,
      rating: t.supplier.supplierProfile?.averageRating
        ? parseFloat(t.supplier.supplierProfile.averageRating)
        : null,
    } : null,
  };
}

/**
 * Extract the "From $X" price for a card — the lowest ADULT-tier per-person
 * price (base + tier prices), falling back to the per-group minimum band,
 * uniform price, or legacy schedule prices. Delegates to
 * tourHelpers.cheapestRetailPrice so every homepage section quotes the same
 * adult price as the listings and the booking widget.
 */
function extractStartingPrice(schedulesAndPricing) {
  return cheapestRetailPrice(schedulesAndPricing);
}

const TOUR_SELECT = {
  id: true, title: true, slug: true, coverPhoto: true, photos: true,
  category: true, city: true, country: true, region: true, averageRating: true,
  reviewCount: true, combinedRating: true, combinedReviewCount: true,
  totalBookings: true, schedulesAndPricing: true,
  durationMinutes: true, difficulty: true, tags: true, attractions: true,
  itineraryCities: true, itineraryRegions: true,
  latitude: true, longitude: true, createdAt: true,
  supplier: {
    select: {
      id: true, name: true, photoURL: true,
      supplierProfile: { select: { averageRating: true } },
    },
  },
};

// ─── 1. LIKELY TO SELL OUT ────────────────────────────────────────────
/**
 * Tours with booking momentum in the last 14 days.
 *
 * Signal: CONFIRMED + COMPLETED bookings in last 14 days.
 * Why 14 days: Short enough to be "current demand", long enough
 * to avoid noise from single-day spikes.
 *
 * Fallback: If no tours meet the minimum threshold, return
 * tours sorted by lifetime totalBookings (most popular overall).
 */
async function getLikelySellOut(limit = DEFAULT_LIMIT, userId = null, ghanaOnly = false, expeditionOnly = false, city = null) {
  const cacheKey = `hp:sellout:${limit}:${userId || 'anon'}${city ? `:${city.toLowerCase()}` : ''}${ghanaOnly ? ':ghana' : ''}${expeditionOnly ? ':exp' : ''}`;
  const ttl = 300; // 5 minutes

  return cache.getOrSet(cacheKey, async () => {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 14);

    // Get booking velocity per tour (last 14 days, CONFIRMED + COMPLETED only)
    const velocity = await prisma.booking.groupBy({
      by: ['tourId'],
      where: {
        status: { in: ['CONFIRMED', 'COMPLETED'] },
        createdAt: { gte: cutoff },
      },
      _count: { id: true },
      orderBy: { _count: { id: 'desc' } },
      take: limit * 3, // Over-fetch to filter
    });

    const velocityMap = new Map(velocity.map(v => [v.tourId, v._count.id]));

    const scope = {
      status: 'ACTIVE',
      supplier: { supplierProfile: { status: 'ACTIVE' } },
      ...ghanaScope(ghanaOnly),
      ...expeditionScope(expeditionOnly),
    };

    // XGBoost personalization boost (light — 10% weight)
    const categoryAffinity = {};
    if (userId) {
      const thirtyDaysAgo = new Date();
      thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
      const viewEvents = await prisma.event.findMany({
        where: { userId, name: 'tour.viewed', createdAt: { gte: thirtyDaysAgo } },
        select: { properties: true },
        take: 50,
      });
      for (const evt of viewEvents) {
        const cat = evt.properties?.category;
        if (cat) categoryAffinity[cat] = (categoryAffinity[cat] || 0) + 1;
      }
    }

    // Score: normalized velocity (primary), lifetime bookings (secondary)
    const scoreTours = (tours) => {
      if (tours.length === 0) return [];
      const maxVelocity = Math.max(...tours.map(t => velocityMap.get(t.id) || 0), 1);
      const maxBookings = Math.max(...tours.map(t => t.totalBookings || 0), 1);
      return tours.map(t => {
        const vel = velocityMap.get(t.id) || 0;
        const nVel = normalize(vel, maxVelocity);
        const nBook = normalize(t.totalBookings || 0, maxBookings);

        let score = (nVel * 0.7) + (nBook * 0.3);

        // Light personalization boost (10%)
        if (t.category && categoryAffinity[t.category]) {
          score *= 1.0 + Math.min(categoryAffinity[t.category], 3) * 0.03;
        }

        return {
          ...mapTourCard(t),
          _score: Math.round(score * 10000) / 10000,
          _velocity14d: vel,
          _locationTier: locationTier(t, city),
        };
      })
        // Same as Top Rated: the city-scoped path slices this directly, so it
        // must be score-ordered rather than left in database order.
        .sort(byScore);
    };

    // City-scoped: local (tier-ordered) tours, then a capped nearby rail.
    if (city) {
      const locIds = await getLocationTourIds(city, ghanaOnly, expeditionOnly);
      const localTours = locIds.length
        ? await prisma.tour.findMany({ where: { ...scope, id: { in: locIds } }, select: TOUR_SELECT })
        : [];
      return scopedSectionResult({ localTours, scope, city, limit, scoreTours, section: 'sellOut' });
    }

    // Global: velocity leaders, then most-booked fill.
    const tourIds = velocity.map(v => v.tourId);
    let tours = [];
    if (tourIds.length > 0) {
      tours = await prisma.tour.findMany({
        where: { ...scope, id: { in: tourIds } },
        select: TOUR_SELECT,
      });
    }

    if (tours.length < limit) {
      const existingIds = new Set(tours.map(t => t.id));
      const fillTours = await prisma.tour.findMany({
        where: {
          ...scope,
          totalBookings: { gte: MIN_BOOKINGS_SELL_OUT },
          id: { notIn: [...existingIds] },
        },
        select: TOUR_SELECT,
        orderBy: { totalBookings: 'desc' },
        take: limit - tours.length,
      });
      tours = [...tours, ...fillTours];
    }

    return mergeLocationFirst(scoreTours(tours), [], limit);
  }, ttl);
}

// ─── 2. TOP RATED ─────────────────────────────────────────────────────
/**
 * Tours with genuinely high quality — Bayesian-smoothed ratings.
 *
 * Why Bayesian: A tour with 1 review at 5.0 should NOT rank equal
 * to a tour with 200 reviews at 4.8. Bayesian smoothing pulls
 * low-review-count tours toward the global average.
 *
 * Minimum 3 reviews to qualify (avoids single-review inflation).
 */
async function getTopRated(limit = DEFAULT_LIMIT, userId = null, ghanaOnly = false, expeditionOnly = false, city = null) {
  const cacheKey = `hp:toprated:${limit}:${userId || 'anon'}${city ? `:${city.toLowerCase()}` : ''}${ghanaOnly ? ':ghana' : ''}${expeditionOnly ? ':exp' : ''}`;
  const ttl = 300;

  return cache.getOrSet(cacheKey, async () => {
    // External reviews are an Expedition-only feature: only the Expedition
    // storefront displays them, so only its ranking may count them. Ghana and
    // the default storefront keep ranking on in-app reviews, matching what they
    // show. (The combined columns stay populated for every tour regardless.)
    const useCombined = expeditionOnly === true;

    // Rank on the COMBINED rating/count (in-app + counted external platforms)
    // for Expedition, so a tour with strong TripAdvisor/GetYourGuide reviews
    // but few in-app reviews is selected and ordered on its real standing.
    const scope = {
      status: 'ACTIVE',
      ...(useCombined
        ? { combinedReviewCount: { gte: MIN_REVIEWS_TOP_RATED }, combinedRating: { not: null } }
        : { reviewCount: { gte: MIN_REVIEWS_TOP_RATED }, averageRating: { not: null } }),
      supplier: { supplierProfile: { status: 'ACTIVE' } },
      ...ghanaScope(ghanaOnly),
      ...expeditionScope(expeditionOnly),
    };
    const orderBy = useCombined
      ? [{ combinedRating: 'desc' }, { combinedReviewCount: 'desc' }]
      : [{ averageRating: 'desc' }, { reviewCount: 'desc' }];

    // XGBoost personalization boost (light — 10% weight)
    const categoryAffinity = {};
    if (userId) {
      const thirtyDaysAgo = new Date();
      thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
      const viewEvents = await prisma.event.findMany({
        where: { userId, name: 'tour.viewed', createdAt: { gte: thirtyDaysAgo } },
        select: { properties: true },
        take: 50,
      });
      for (const evt of viewEvents) {
        const cat = evt.properties?.category;
        if (cat) categoryAffinity[cat] = (categoryAffinity[cat] || 0) + 1;
      }
    }

    // Compute Bayesian ratings and normalize
    const scoreTours = (tours) => {
      if (tours.length === 0) return [];
      // Combined stats only for Expedition; other storefronts rank on internal.
      const ratingOf = (t) => (useCombined && t.combinedRating != null ? t.combinedRating : t.averageRating);
      const countOf = (t) => (useCombined && t.combinedReviewCount != null ? t.combinedReviewCount : (t.reviewCount || 0));

      const bayesianScores = tours.map(t => bayesianRating(ratingOf(t), countOf(t)));
      const maxBayesian = Math.max(...bayesianScores, 1);
      const maxReviews = Math.max(...tours.map(t => countOf(t)), 1);
      const maxBookings = Math.max(...tours.map(t => t.totalBookings || 0), 1);

      return tours.map((t, i) => {
        const bay = bayesianScores[i];
        const nBay = normalize(bay, maxBayesian);
        const nRev = normalize(countOf(t), maxReviews);
        const nBook = normalize(t.totalBookings || 0, maxBookings);

        let score = (nBay * 0.50) + (nRev * 0.30) + (nBook * 0.20);

        // Light personalization boost (10%)
        if (t.category && categoryAffinity[t.category]) {
          score *= 1.0 + Math.min(categoryAffinity[t.category], 3) * 0.03;
        }

        return {
          ...mapTourCard(t),
          _score: Math.round(score * 10000) / 10000,
          _bayesianRating: Math.round(bay * 100) / 100,
          _locationTier: locationTier(t, city),
        };
      })
        // Sort here, not only in mergeLocationFirst: the city-scoped path
        // slices this array directly and would otherwise keep database order.
        .sort(byScore);
    };

    // City-scoped: local (tier-ordered) tours, then a capped nearby rail.
    if (city) {
      const locIds = await getLocationTourIds(city, ghanaOnly, expeditionOnly);
      const localTours = locIds.length
        ? await prisma.tour.findMany({
            where: { ...scope, id: { in: locIds } },
            select: TOUR_SELECT,
          })
        : [];
      return scopedSectionResult({ localTours, scope, city, limit, scoreTours, section: 'topRated' });
    }

    const tours = await prisma.tour.findMany({
      where: scope,
      select: TOUR_SELECT,
      orderBy,
      take: limit * 3, // Over-fetch for re-ranking
    });

    if (tours.length === 0) return [];
    return mergeLocationFirst(scoreTours(tours), [], limit);
  }, ttl);
}

// ─── 3. TRENDING NOW ──────────────────────────────────────────────────
/**
 * Tours with accelerating interest — breakout tours.
 *
 * Compares last 7 days vs prior 7 days for:
 * - View velocity (from Event table)
 * - Booking velocity (from Booking table)
 * - Wishlist velocity (from WishlistItem table)
 *
 * Growth capped at 5x to prevent 1→5 views = 500% growth dominating.
 * Minimum 10 views in last 7 days to qualify (avoids noise).
 */
async function getTrending(limit = DEFAULT_LIMIT, ghanaOnly = false, expeditionOnly = false, city = null) {
  const cacheKey = `hp:trending:${limit}${city ? `:${city.toLowerCase()}` : ''}${ghanaOnly ? ':ghana' : ''}${expeditionOnly ? ':exp' : ''}`;
  const ttl = 300;

  return cache.getOrSet(cacheKey, async () => {
    const now = new Date();
    const d7 = new Date(now); d7.setDate(d7.getDate() - 7);
    const d14 = new Date(now); d14.setDate(d14.getDate() - 14);

    // View velocity: last 7d vs prior 7d
    const [recentViews, priorViews] = await Promise.all([
      prisma.event.groupBy({
        by: ['resourceId'],
        where: { name: 'tour.viewed', createdAt: { gte: d7 }, resourceId: { not: null } },
        _count: { id: true },
      }),
      prisma.event.groupBy({
        by: ['resourceId'],
        where: { name: 'tour.viewed', createdAt: { gte: d14, lt: d7 }, resourceId: { not: null } },
        _count: { id: true },
      }),
    ]);

    // Booking velocity: last 7d vs prior 7d
    const [recentBookings, priorBookings] = await Promise.all([
      prisma.booking.groupBy({
        by: ['tourId'],
        where: { status: { in: ['CONFIRMED', 'COMPLETED'] }, createdAt: { gte: d7 } },
        _count: { id: true },
      }),
      prisma.booking.groupBy({
        by: ['tourId'],
        where: { status: { in: ['CONFIRMED', 'COMPLETED'] }, createdAt: { gte: d14, lt: d7 } },
        _count: { id: true },
      }),
    ]);

    // Wishlist velocity: last 7d vs prior 7d
    const [recentWishlists, priorWishlists] = await Promise.all([
      prisma.wishlistItem.groupBy({
        by: ['tourId'],
        where: { addedAt: { gte: d7 } },
        _count: { id: true },
      }),
      prisma.wishlistItem.groupBy({
        by: ['tourId'],
        where: { addedAt: { gte: d14, lt: d7 } },
        _count: { id: true },
      }),
    ]);

    // Build lookup maps
    const rvMap = new Map(recentViews.map(v => [v.resourceId, v._count.id]));
    const pvMap = new Map(priorViews.map(v => [v.resourceId, v._count.id]));
    const rbMap = new Map(recentBookings.map(b => [b.tourId, b._count.id]));
    const pbMap = new Map(priorBookings.map(b => [b.tourId, b._count.id]));
    const rwMap = new Map(recentWishlists.map(w => [w.tourId, w._count.id]));
    const pwMap = new Map(priorWishlists.map(w => [w.tourId, w._count.id]));

    // Collect all tour IDs that have any activity
    const allTourIds = new Set([
      ...rvMap.keys(), ...rbMap.keys(), ...rwMap.keys(),
    ]);

    // Filter: minimum 10 views in last 7 days
    const qualifiedIds = [...allTourIds].filter(id => (rvMap.get(id) || 0) >= MIN_VIEWS_TRENDING);

    if (qualifiedIds.length === 0) {
      // Fallback: newest tours
      return getNewExperiences(limit, ghanaOnly, expeditionOnly, city);
    }

    const scope = {
      status: 'ACTIVE',
      supplier: { supplierProfile: { status: 'ACTIVE' } },
      ...ghanaScope(ghanaOnly),
      ...expeditionScope(expeditionOnly),
    };

    const scoreTours = (tours) => tours.map(t => {
      const rv = rvMap.get(t.id) || 0;
      const pv = pvMap.get(t.id) || 1;
      const rb = rbMap.get(t.id) || 0;
      const pb = pbMap.get(t.id) || 1;
      const rw = rwMap.get(t.id) || 0;
      const pw = pwMap.get(t.id) || 1;

      // Growth ratios (capped at TRENDING_GROWTH_CAP)
      const viewGrowth = Math.min(rv / pv, TRENDING_GROWTH_CAP);
      const bookGrowth = Math.min(rb / pb, TRENDING_GROWTH_CAP);
      const wishGrowth = Math.min(rw / pw, TRENDING_GROWTH_CAP);

      return {
        ...mapTourCard(t),
        _score: (viewGrowth * 0.40) + (bookGrowth * 0.40) + (wishGrowth * 0.20),
        _views7d: rv,
        _bookings7d: rb,
        _wishlists7d: rw,
        _locationTier: locationTier(t, city),
      };
    });

    // City-scoped: local (tier-ordered) trending tours, then a capped nearby rail.
    if (city) {
      const locIds = await getLocationTourIds(city, ghanaOnly, expeditionOnly);
      const locIdSet = new Set(locIds);
      const localIds = qualifiedIds.filter(id => locIdSet.has(id));

      const localTours = localIds.length
        ? await prisma.tour.findMany({ where: { ...scope, id: { in: localIds } }, select: TOUR_SELECT })
        : [];
      const local = scoreTours(localTours).sort(byTierThenScore);
      const budget = railBudget(limit, Math.min(local.length, limit));

      if (budget <= 0) {
        return assembleScopedSection({ local, backfill: null, limit, city, section: 'trending' });
      }

      // Rail: other trending-qualified tours first, then the global pool.
      const localIdSet = new Set(local.slice(0, limit).map(t => t.id));
      const nearbyQualified = qualifiedIds.filter(id => !localIdSet.has(id));
      const nearbyTours = nearbyQualified.length > 0
        ? await prisma.tour.findMany({ where: { ...scope, id: { in: nearbyQualified } }, select: TOUR_SELECT })
        : [];
      const railTours = scoreTours(nearbyTours).sort((a, b) => b._score - a._score);

      if (railTours.length < budget) {
        const globalPool = await prisma.tour.findMany({ where: scope, select: TOUR_SELECT, orderBy: { totalBookings: 'desc' }, take: limit * 2 });
        const usedIds = new Set([...localIdSet, ...railTours.map(t => t.id)]);
        railTours.push(...scoreTours(globalPool.filter(t => !usedIds.has(t.id))));
      }

      return assembleScopedSection({
        local,
        backfill: { label: `More experiences near ${city}`, tours: railTours },
        limit,
        city,
        section: 'trending',
      });
    }

    const tours = await prisma.tour.findMany({
      where: { ...scope, id: { in: qualifiedIds } },
      select: TOUR_SELECT,
    });

    return mergeLocationFirst(scoreTours(tours), [], limit);
  }, ttl);
}

// ─── 4. RECOMMENDED FOR YOU ───────────────────────────────────────────
/**
 * Personalized recommendations based on user behavior + tour quality.
 *
 * For logged-in users:
 * 1. Extract category affinity from recent search + view events
 * 2. Find tours matching top categories
 * 3. Boost by proximity (if location available)
 * 4. Boost by tour quality (Bayesian rating)
 * 5. Exclude already-viewed tours
 * 6. Apply category diversity (max 2 per category in top 10)
 *
 * For anonymous users:
 * - Popularity score with category diversity
 * - Location-based boost if geolocation available
 *
 * @param {string|null} userId - Authenticated user ID
 * @param {number|null} lat - User latitude
 * @param {number|null} lng - User longitude
 * @param {number} limit - Max results
 */
async function getRecommended(userId, lat, lng, limit = DEFAULT_LIMIT, ghanaOnly = false, expeditionOnly = false, city = null) {
  const cacheKey = `hp:rec:${userId || 'anon'}:${lat || 0}:${lng || 0}:${limit}${city ? `:${city.toLowerCase()}` : ''}${ghanaOnly ? ':ghana' : ''}${expeditionOnly ? ':exp' : ''}`;
  const ttl = 300;

  return cache.getOrSet(cacheKey, async () => {
    const categoryAffinity = {};
    const viewedTourIds = new Set();

    if (userId) {
      // Get user's recent behavior (last 30 days)
      const thirtyDaysAgo = new Date();
      thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

      const [searchEvents, viewEvents] = await Promise.all([
        prisma.event.findMany({
          where: {
            userId,
            name: 'search.executed',
            createdAt: { gte: thirtyDaysAgo },
          },
          select: { properties: true, createdAt: true },
          orderBy: { createdAt: 'desc' },
          take: 50,
        }),
        prisma.event.findMany({
          where: {
            userId,
            name: 'tour.viewed',
            createdAt: { gte: thirtyDaysAgo },
          },
          select: { resourceId: true, properties: true, createdAt: true },
          orderBy: { createdAt: 'desc' },
          take: 50,
        }),
      ]);

      // Build category affinity from search queries
      for (const evt of searchEvents) {
        const props = evt.properties || {};
        if (props.category) {
          const age = (Date.now() - new Date(evt.createdAt).getTime()) / (1000 * 60 * 60 * 24);
          const recencyWeight = Math.max(1, 30 - age) / 30; // 1.0 for today, 0 for 30 days ago
          categoryAffinity[props.category] = (categoryAffinity[props.category] || 0) + recencyWeight;
        }
        // Also extract keywords from search query
        if (props.query) {
          const words = props.query.toLowerCase().split(/\s+/).filter(w => w.length > 2);
          for (const word of words) {
            categoryAffinity[word] = (categoryAffinity[word] || 0) + 0.5;
          }
        }
      }

      // Build category affinity from viewed tours
      for (const evt of viewEvents) {
        if (evt.resourceId) viewedTourIds.add(evt.resourceId);
        const props = evt.properties || {};
        if (props.category) {
          const age = (Date.now() - new Date(evt.createdAt).getTime()) / (1000 * 60 * 60 * 24);
          const recencyWeight = Math.max(1, 30 - age) / 30;
          categoryAffinity[props.category] = (categoryAffinity[props.category] || 0) + recencyWeight * 0.5;
        }
      }
    }

    // Get top categories by affinity
    const topCategories = Object.entries(categoryAffinity)
      .sort(([, a], [, b]) => b - a)
      .slice(0, 3)
      .map(([cat]) => cat);

    // Build query conditions (nested AND — a bare top-level OR would collide
    // with the location OR and silently drop one of them).
    const scope = {
      status: 'ACTIVE',
      supplier: { supplierProfile: { status: 'ACTIVE' } },
      ...ghanaScope(ghanaOnly),
      ...expeditionScope(expeditionOnly),
    };
    const viewedArr = [...viewedTourIds];
    const categoryFilter = topCategories.length > 0
      ? {
          OR: [
            { category: { in: topCategories } },
            { tags: { hasSome: topCategories } },
          ],
        }
      : {};
    // External reviews count for Expedition only (see getTopRated).
    const useCombined = expeditionOnly === true;

    const orderBy = useCombined
      ? [{ combinedRating: 'desc' }, { combinedReviewCount: 'desc' }, { totalBookings: 'desc' }]
      : [{ averageRating: 'desc' }, { reviewCount: 'desc' }, { totalBookings: 'desc' }];

    // Score each tour using XGBoost ranking service
    const xgboost = require('./xgboostService');

    // Build tag affinity from user behavior
    const userTagAffinity = {};
    for (const [key, val] of Object.entries(categoryAffinity)) {
      userTagAffinity[key] = val;
    }

    const buildScored = (tours) => {
      if (tours.length === 0) return [];
      const ranked = xgboost.rankTours(tours, {
        userCategoryAffinity: categoryAffinity,
        userTagAffinity,
        userLat: lat,
        userLng: lng,
        useCombined,
      });
      return ranked.map(t => ({
        ...mapTourCard(t),
        _score: Math.round((t._xgboostScore || 0) * 10000) / 10000,
        _locationTier: locationTier(t, city),
      }));
    };

    // Apply category diversity: max 2 per category in top results
    const applyDiversity = (scored, cap) => {
      const diversified = [];
      const categoryCount = {};
      for (const tour of scored) {
        const cat = tour.category || 'Uncategorized';
        if ((categoryCount[cat] || 0) >= 2 && diversified.length >= 6) continue;
        categoryCount[cat] = (categoryCount[cat] || 0) + 1;
        diversified.push(tour);
        if (diversified.length >= cap) break;
      }
      return diversified;
    };

    // City-scoped: location-relevant tours, backfill from nearby if short.
    if (city) {
      const locIds = await getLocationTourIds(city, ghanaOnly, expeditionOnly);

      const localTours = locIds.length
        ? await prisma.tour.findMany({
            where: {
              ...scope,
              id: { in: locIds, ...(viewedArr.length ? { notIn: viewedArr } : {}) },
            },
            select: TOUR_SELECT,
          })
        : [];
      // Diversity first, then location tier — the tier must win, so a tour based
      // in the searched place always precedes one that merely visits it.
      const local = applyDiversity(buildScored(localTours), limit).sort(byTierThenScore);
      const backfillScope = {
        ...scope,
        ...(viewedArr.length ? { id: { notIn: viewedArr } } : {}),
      };
      const budget = railBudget(limit, Math.min(local.length, limit));
      const { backfill } = budget > 0
        ? await getBackfillTours(backfillScope, local.slice(0, limit).map(t => t.id), budget, city, buildScored)
        : { backfill: null };
      return assembleScopedSection({ local, backfill, limit, city, section: 'recommended' });
    }

    let tours = await prisma.tour.findMany({
      where: {
        ...scope,
        ...(viewedArr.length ? { id: { notIn: viewedArr } } : {}),
        ...categoryFilter,
      },
      select: TOUR_SELECT,
      orderBy,
      take: limit * 3,
    });

    // If not enough results with category filter, broaden
    if (tours.length < limit) {
      const existingIds = new Set(tours.map(t => t.id));
      const broadTours = await prisma.tour.findMany({
        where: {
          ...scope,
          id: { notIn: [...existingIds, ...viewedArr] },
        },
        select: TOUR_SELECT,
        orderBy: { totalBookings: 'desc' },
        take: limit - tours.length,
      });
      tours = [...tours, ...broadTours];
    }

    const diversified = applyDiversity(buildScored(tours), limit);

    // Re-rank by distance: nearest first
    if (lat && lng) {
      for (const tour of diversified) {
        tour._distance = (tour.latitude && tour.longitude)
          ? Math.round(haversineKm(lat, lng, tour.latitude, tour.longitude) * 10) / 10
          : null;
      }
      diversified.sort((a, b) => {
        if (a._distance === null) return 1;
        if (b._distance === null) return -1;
        return a._distance - b._distance;
      });
    }

    return diversified;
  }, ttl);
}

// ─── 5. NEW EXPERIENCES ───────────────────────────────────────────────
/**
 * Tours created in the last 30 days.
 * Simple freshness filter — no complex scoring needed.
 */
async function getNewExperiences(limit = DEFAULT_LIMIT, ghanaOnly = false, expeditionOnly = false, city = null) {
  const cacheKey = `hp:new:${limit}${city ? `:${city.toLowerCase()}` : ''}${ghanaOnly ? ':ghana' : ''}${expeditionOnly ? ':exp' : ''}`;
  const ttl = 600; // 10 minutes (changes less frequently)

  return cache.getOrSet(cacheKey, async () => {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 30);

    const scope = {
      status: 'ACTIVE',
      createdAt: { gte: cutoff },
      supplier: { supplierProfile: { status: 'ACTIVE' } },
      ...ghanaScope(ghanaOnly),
      ...expeditionScope(expeditionOnly),
    };
    const select = {
      ...TOUR_SELECT,
      // New tours with active special offers appear here alongside the
      // Special Offers section; project the offers so the cards can render
      // the offer tag/countdown/promo price without extra lookups. Tours relate to
      // offers through specialOfferTargets (the join table) — the targets
      // are flattened to `specialOffers` in mapTourCard.
      specialOfferTargets: {
        where: {
          specialOffer: {
            isActive: true,
            AND: [
              { OR: [{ startDate: null }, { startDate: { lte: new Date() } }] },
              { OR: [{ endDate: null }, { endDate: { gte: new Date() } }] },
            ],
          },
        },
        include: { specialOffer: true },
      },
    };

    // Deduplicate by coverPhoto — prefer tours with unique images. Location
    // tours are deduped first so a backfill tour can never push one out.
    const dedupe = (tours, seenPhotos) => {
      const unique = [];
      for (const tour of tours) {
        if (tour.coverPhoto && seenPhotos.has(tour.coverPhoto)) continue;
        if (tour.coverPhoto) seenPhotos.add(tour.coverPhoto);
        unique.push(tour);
      }
      return unique;
    };

    // Feed the target rows to mapTourCard as `specialOffers` — it expects the
    // join rows (with a nested .specialOffer) and flattens them.
    const toCards = (tours) => tours.map((t) =>
      mapTourCard(t.specialOfferTargets ? { ...t, specialOffers: t.specialOfferTargets } : t)
    );

    // City-scoped: location-relevant tours, backfill from nearby if short.
    if (city) {
      const locIds = await getLocationTourIds(city, ghanaOnly, expeditionOnly);
      const localTours = locIds.length
        ? await prisma.tour.findMany({
            where: { ...scope, id: { in: locIds } },
            select,
            orderBy: { createdAt: 'desc' },
            take: limit * 2,
          })
        : [];

      const seenPhotos = new Set();
      const uniqueTours = dedupe(localTours, seenPhotos);
      if (uniqueTours.length < limit) {
        for (const tour of localTours) {
          if (!uniqueTours.includes(tour)) uniqueTours.push(tour);
          if (uniqueTours.length >= limit) break;
        }
      }
      // Newest first within the strongest location tier.
      uniqueTours.sort((a, b) => (locationTier(a, city) ?? 99) - (locationTier(b, city) ?? 99));
      const local = toCards(uniqueTours.slice(0, limit));
      const budget = railBudget(limit, Math.min(local.length, limit));

      if (budget <= 0) {
        return assembleScopedSection({ local, backfill: null, limit, city, section: 'new' });
      }

      // Rail: the most recent other tours.
      const localIdSet = new Set(uniqueTours.slice(0, limit).map(t => t.id));
      const backfillTours = await prisma.tour.findMany({
        where: { ...scope, id: { notIn: [...localIdSet] } },
        select,
        orderBy: { createdAt: 'desc' },
        take: budget,
      });
      const scoredBackfill = toCards(dedupe(backfillTours, seenPhotos));

      return assembleScopedSection({
        local,
        backfill: { label: `More experiences near ${city}`, tours: scoredBackfill },
        limit,
        city,
        section: 'new',
      });
    }

    const tours = await prisma.tour.findMany({
      where: scope,
      select,
      orderBy: { createdAt: 'desc' },
      take: limit * 2, // Over-fetch to allow dedup
    });

    const seenPhotos = new Set();
    const uniqueTours = dedupe(tours, seenPhotos);
    // Fill with remaining tours if dedup removed too many
    if (uniqueTours.length < limit) {
      for (const tour of tours) {
        if (!uniqueTours.includes(tour)) uniqueTours.push(tour);
        if (uniqueTours.length >= limit) break;
      }
    }

    return toCards(uniqueTours.slice(0, limit));
  }, ttl);
}

// ─── 6. ATTRACTIONS ───────────────────────────────────────────────────
/**
 * Attractions for the "Top Attractions Nearby" section.
 *
 * When lat/lng provided: filters within ~50km radius, sorts by distance.
 * When no location: sorts by popularity (featured, tourCount, rating).
 *
 * Fast path: reads from the Attraction table (AI-curated images, cached metadata).
 * Fallback: if Attraction table is empty (pre-backfill), derives from tour data
 * using the legacy algorithm with improved image selection.
 */
const NEARBY_RADIUS_KM = 50;

async function getAttractions(limit = DEFAULT_LIMIT, lat = null, lng = null, ghanaOnly = false, expeditionOnly = false, city = null) {
  const hasLocation = lat != null && lng != null;
  const cacheKey = `hp:attractions:${limit}:${hasLocation ? `${lat}:${lng}` : 'global'}${city ? `:${city.toLowerCase()}` : ''}${ghanaOnly ? ':ghana' : ''}${expeditionOnly ? ':exp' : ''}`;
  const ttl = hasLocation ? 300 : 600; // shorter TTL for location-based (more variants)

  return cache.getOrSet(cacheKey, async () => {
    // Alias index: an itinerary stop ("Boti Waterfalls") resolves to its
    // curated attraction ("Boti Falls"). Without this the section hides every
    // attraction whose tour stops are spelled differently.
    const allAttractions = await prisma.attraction.findMany({
      select: { id: true, name: true, aliases: true },
    });
    const attractionIndex = buildAttractionIndex(allAttractions);
    const canonicalName = (stop) => {
      const match = canonicalFor(attractionIndex, stop);
      return (match ? match.name : stop).trim().toLowerCase();
    };

    // ── Platform scope: attraction names present on platform-published tours ──
    // The Attraction table is global (not platform-scoped), so restrict it to
    // names that actually appear on the platform's curated tours.
    let platformNames = null;
    if (ghanaOnly || expeditionOnly) {
      const curatedTours = await prisma.tour.findMany({
        where: ghanaOnly
          ? { travioGhanaTour: { isActive: true } }
          : { expeditionTour: { isActive: true } },
        select: { attractions: true },
      });
      platformNames = new Set();
      for (const t of curatedTours) {
        for (const n of (t.attractions || [])) {
          if (n && typeof n === 'string' && n.trim()) platformNames.add(canonicalName(n));
        }
      }
      if (platformNames.size === 0) return getAttractionsLegacy(limit, lat, lng, ghanaOnly, expeditionOnly);
    }

    // ── Fast path: Attraction table (AI-curated) ──
    const attractionCount = await prisma.attraction.count({ where: { status: 'ACTIVE' } });

    // When a place is searched, match the ATTRACTION's own location — its
    // `region`/`town` — rather than the tours that mention or visit it.
    //
    // The old tour-derived set made Kakum (Central) and Aburi (Eastern) lead
    // "Top Attractions Nearby in Ashanti Region": a multi-day tour that visits
    // Ashanti also stops at Kakum, so every stop of that tour counted as local
    // and Ashanti and Kumasi produced identical lists. An attraction is local
    // only when it is actually in the searched place.
    const placeTarget = city ? city.trim().toLowerCase().replace(/\s+region$/, '') : null;
    const placeTier = (attraction) => {
      if (!placeTarget) return 99;
      const town = (attraction.town || '').trim().toLowerCase();
      if (town && town === placeTarget) return 1; // in the searched town
      const region = (attraction.region || '').trim().toLowerCase().replace(/\s+region$/, '');
      if (region && region === placeTarget) return 2; // in the searched region
      return 99; // not local
    };
    const localWhere = placeTarget
      ? {
          OR: [
            { town: { equals: placeTarget, mode: 'insensitive' } },
            { region: { equals: placeTarget, mode: 'insensitive' } },
            { region: { equals: `${placeTarget} Region`, mode: 'insensitive' } },
          ],
        }
      : null;

    if (attractionCount > 0) {
      const baseWhere = {
        status: 'ACTIVE',
        tourCount: { gte: 1 },  // exclude zero-tour junk
        // Placeholders and uncurated rows are not attractions: `City / Town`
        // covers 800 bare place names, and `not` also drops NULL categories.
        category: { not: 'City / Town' },
      };
      const attractionOrder = [
        { isFeatured: 'desc' },
        { tourCount: 'desc' },
        { avgRating: 'desc' },
      ];

      // Place-matched attractions first, then a global pool for backfill.
      let attractions = [];
      if (localWhere) {
        attractions = await prisma.attraction.findMany({
          where: { ...baseWhere, ...localWhere },
          orderBy: attractionOrder,
          take: limit * 3,
        });
      }
      if (!localWhere || attractions.length < limit) {
        const global = await prisma.attraction.findMany({
          where: baseWhere,
          orderBy: attractionOrder,
          take: hasLocation ? Math.max(limit * 5, 50) : limit * 3, // over-fetch for filtering
        });
        const seenNames = new Set(attractions.map(a => a.name));
        for (const a of global) {
          if (!seenNames.has(a.name)) {
            seenNames.add(a.name);
            attractions.push(a);
          }
        }
      }

      // Filter out logistics/transport/junk attractions
      const JUNK_PATTERNS = /airport|dropoff|arrival|return back|nightlife|night life|pub |bar |transport|municipality|metropolis|municipal district/i;
      const LOGISTICS_PATTERNS = /pickup|dropoff|transfer|shuttle|drive to|drive back/i;

      const filtered = attractions.filter(a => {
        const name = a.name || '';
        if (JUNK_PATTERNS.test(name)) return false;
        if (LOGISTICS_PATTERNS.test(name)) return false;
        if (name.length < 3) return false;
        if (platformNames && !platformNames.has(name.trim().toLowerCase())) return false;
        return true;
      });

      // XGBoost rank attractions
      const xgboost = require('./xgboostService');

      const ranked = filtered.map(a => {
        const tourCountScore = Math.log10((a.tourCount || 0) + 1) / 2;
        const bookingsScore = Math.log10((a.totalBookings || 0) + 1) / 4;
        const ratingScore = a.avgRating ? parseFloat(a.avgRating) / 5 : 0.4;
        const featuredScore = a.isFeatured ? 0.3 : 0;
        const hasImageScore = a.heroImage ? 0.1 : 0;

        let distanceScore = 0.5;
        if (hasLocation && a.latitude && a.longitude) {
          const dist = xgboost.haversineKm(lat, lng, a.latitude, a.longitude);
          distanceScore = Math.max(0, 1 - dist / NEARBY_RADIUS_KM);
        }

        const score = (tourCountScore * 0.20) + (bookingsScore * 0.25) + (ratingScore * 0.25) +
                      (featuredScore) + (hasImageScore) + (distanceScore * 0.15);
        return { ...a, _score: score, _placeTier: placeTier(a) };
      });

      // Attractions in the searched place lead — the town itself before the
      // wider region — and only then does the section score decide.
      ranked.sort((a, b) => (a._placeTier - b._placeTier) || (b._score - a._score));

      let results = ranked.map(a => ({
        name: a.name,
        slug: a.slug || null,
        tourCount: a.tourCount,
        heroImage: a.heroImage,
        manualOverride: a.manualOverride,
        avgRating: a.avgRating,
        totalBookings: a.totalBookings,
        startingPrice: a.startingPrice,
        lat: a.latitude,
        lng: a.longitude,
      }));

      if (hasLocation) {
        // Compute distance and filter by radius
        results = results
          .map(r => ({
            ...r,
            _distance: (r.lat != null && r.lng != null)
              ? Math.round(haversineKm(lat, lng, r.lat, r.lng) * 10) / 10
              : null,
          }))
          .filter(r => r._distance !== null && r._distance <= NEARBY_RADIUS_KM)
          .sort((a, b) => a._distance - b._distance)
          .slice(0, limit);

        // If too few nearby, fill with popular ones
        if (results.length < limit) {
          const nearbyNames = new Set(results.map(r => r.name));
          const popular = ranked
            .filter(a => !nearbyNames.has(a.name))
            .slice(0, limit - results.length)
            .map(a => ({
              name: a.name,
              tourCount: a.tourCount,
              heroImage: a.heroImage,
              avgRating: a.avgRating,
              totalBookings: a.totalBookings,
              startingPrice: a.startingPrice,
              lat: a.latitude,
              lng: a.longitude,
              _distance: (a.latitude != null && a.longitude != null)
                ? Math.round(haversineKm(lat, lng, a.latitude, a.longitude) * 10) / 10
                : null,
            }));
          results = [...results, ...popular];
        }
      } else {
        results = results.slice(0, limit);
      }

      // ── Thumbnails: a tour cover photo per attraction, never repeated ──────
      // Every tile shows the cover photo of a tour that actually includes the
      // attraction, and the pick is made so one picture cannot illustrate two
      // attractions (Manhyia Palace Museum, Bonwire Kente Weaving Village and
      // Prempeh II Jubilee Museum all used to show the same image). Tours are
      // ranked best-first, so the strongest tour's photo leads. An admin's own
      // image (manualOverride) wins for its attraction and is then withheld from
      // the pool so nothing can duplicate it.
      {
        const nameKey = (n) => canonicalName(n);
        const resultNames = new Set(results.map((r) => nameKey(r.name)));
        const usedImages = new Set(results.filter((r) => r.manualOverride && r.heroImage).map((r) => r.heroImage));

        const candidateTours = await prisma.tour.findMany({
          where: {
            status: 'ACTIVE',
            attractions: { isEmpty: false },
            OR: [{ coverPhoto: { not: null } }, { photos: { isEmpty: false } }],
            ...ghanaScope(ghanaOnly),
            ...expeditionScope(expeditionOnly),
          },
          select: { attractions: true, coverPhoto: true, photos: true, averageRating: true, totalBookings: true },
          orderBy: [{ averageRating: 'desc' }, { totalBookings: 'desc' }],
          take: 400,
        });

        const poolByAttraction = new Map();
        for (const t of candidateTours) {
          // The cover first, then the tour's own gallery: five attractions that
          // share one tour need five different pictures, and a tour usually
          // carries several.
          const images = [t.coverPhoto, ...(t.photos || [])].filter(Boolean);
          if (images.length === 0) continue;
          for (const raw of t.attractions || []) {
            const key = nameKey(raw); // alias index resolves loose tour spellings
            if (!resultNames.has(key)) continue;
            const list = poolByAttraction.get(key) || [];
            for (const url of images) {
              if (!list.includes(url)) list.push(url);
            }
            poolByAttraction.set(key, list);
          }
        }

        results = results.map((r) => {
          if (r.manualOverride && r.heroImage) return r;
          const pool = poolByAttraction.get(nameKey(r.name)) || [];
          const pick = pool.find((url) => !usedImages.has(url))
            || (r.heroImage && !usedImages.has(r.heroImage) ? r.heroImage : null)
            // Last resort: repeat a picture rather than ship a blank tile.
            || pool[0]
            || r.heroImage
            || null;
          if (pick) usedImages.add(pick);
          return { ...r, heroImage: pick };
        });
      }

      return results;
    }

    // ── Fallback: derive from tour data (pre-backfill) ──
    return getAttractionsLegacy(limit, lat, lng, ghanaOnly, expeditionOnly);
  }, ttl);
}

/**
 * Legacy attraction derivation (fallback when Attraction table is empty).
 * Improved over the original: uses best-rated tour's cover photo first,
 * then gallery photos, avoiding the random-hash image mismatch bug.
 */
async function getAttractionsLegacy(limit = DEFAULT_LIMIT, lat = null, lng = null, ghanaOnly = false, expeditionOnly = false) {
  const tours = await prisma.tour.findMany({
    where: {
      status: 'ACTIVE',
      attractions: { isEmpty: false },
      supplier: { supplierProfile: { status: 'ACTIVE' } },
      ...ghanaScope(ghanaOnly),
      ...expeditionScope(expeditionOnly),
    },
    select: {
      id: true,
      attractions: true,
      coverPhoto: true,
      photos: true,
      averageRating: true,
      totalBookings: true,
      schedulesAndPricing: true,
      latitude: true,
      longitude: true,
      city: true,
      country: true,
    },
  });

  if (tours.length === 0) return [];

  // Build attraction map
  const attractionMap = new Map();

  for (const tour of tours) {
    if (!Array.isArray(tour.attractions)) continue;
    for (const name of tour.attractions) {
      if (!name || !name.trim()) continue;
      const key = name.trim();
      if (!attractionMap.has(key)) {
        attractionMap.set(key, {
          name: key,
          tourIds: [],
          tours: [], // store full tour objects for image selection
          totalRating: 0,
          ratingCount: 0,
          totalBookings: 0,
          latSum: 0,
          lngSum: 0,
          coordCount: 0,
          minPrice: Infinity,
        });
      }
      const a = attractionMap.get(key);
      a.tourIds.push(tour.id);
      a.tours.push(tour);
      if (tour.averageRating) {
        a.totalRating += parseFloat(tour.averageRating);
        a.ratingCount++;
      }
      a.totalBookings += tour.totalBookings || 0;
      if (tour.latitude && tour.longitude) {
        a.latSum += tour.latitude;
        a.lngSum += tour.longitude;
        a.coordCount++;
      }
      const price = extractStartingPrice(tour.schedulesAndPricing);
      if (price != null && price < a.minPrice) a.minPrice = price;
    }
  }

  // Filter: need at least 2 tours
  const candidates = [...attractionMap.values()].filter(a => a.tourIds.length >= 2);

  // Score and sort
  const maxTours = Math.max(...candidates.map(a => a.tourIds.length), 1);
  const maxBookings = Math.max(...candidates.map(a => a.totalBookings), 1);
  const hasLocation = lat != null && lng != null;

  const scored = candidates.map(a => {
    const nTours = a.tourIds.length / maxTours;
    const nBookings = a.totalBookings / maxBookings;
    const avgRating = a.ratingCount > 0 ? a.totalRating / a.ratingCount : 0;
    const centroidLat = a.coordCount > 0 ? a.latSum / a.coordCount : null;
    const centroidLng = a.coordCount > 0 ? a.lngSum / a.coordCount : null;
    const distance = (hasLocation && centroidLat != null && centroidLng != null)
      ? haversineKm(lat, lng, centroidLat, centroidLng)
      : null;
    // Proximity boost: closer attractions get higher score
    const proximityBoost = distance != null
      ? Math.max(0, 1 - distance / NEARBY_RADIUS_KM) * 0.3
      : 0;
    return {
      ...a,
      _distance: distance != null ? Math.round(distance * 10) / 10 : null,
      _score: (nTours * 0.5) + (nBookings * 0.3) + (avgRating / 5 * 0.2) + proximityBoost,
    };
  });

  scored.sort((a, b) => {
    // When location provided, prefer nearby attractions
    if (hasLocation) {
      const aNear = a._distance !== null && a._distance <= NEARBY_RADIUS_KM;
      const bNear = b._distance !== null && b._distance <= NEARBY_RADIUS_KM;
      if (aNear && !bNear) return -1;
      if (!aNear && bNear) return 1;
      if (aNear && bNear) return a._distance - b._distance;
    }
    return b._score - a._score;
  });

  // Image selection: prefer best-rated tour's cover photo, then gallery photos
  const usedImages = new Set();
  const results = [];

  for (const a of scored) {
    if (results.length >= limit) break;

    // Sort tours by rating (best first) for image priority
    const sortedTours = [...a.tours].sort((x, y) => {
      const rx = x.averageRating ? parseFloat(x.averageRating) : 0;
      const ry = y.averageRating ? parseFloat(y.averageRating) : 0;
      return ry - rx;
    });

    // Build ordered image list: cover photos first (best-rated tour first), then gallery
    const orderedImages = [];
    for (const t of sortedTours) {
      if (t.coverPhoto && !orderedImages.includes(t.coverPhoto)) {
        orderedImages.push(t.coverPhoto);
      }
    }
    for (const t of sortedTours) {
      if (Array.isArray(t.photos)) {
        for (const p of t.photos) {
          if (p && !orderedImages.includes(p)) orderedImages.push(p);
        }
      }
    }

    // Pick first unused image
    let heroImage = null;
    for (const img of orderedImages) {
      if (!usedImages.has(img)) {
        heroImage = img;
        break;
      }
    }

    if (!heroImage) continue;

    usedImages.add(heroImage);
    const avgRating = a.ratingCount > 0 ? Math.round((a.totalRating / a.ratingCount) * 10) / 10 : null;

    results.push({
      name: a.name,
      tourCount: a.tourIds.length,
      heroImage,
      avgRating,
      totalBookings: a.totalBookings,
      startingPrice: a.minPrice === Infinity ? null : a.minPrice,
      lat: a.coordCount > 0 ? Math.round((a.latSum / a.coordCount) * 10000) / 10000 : null,
      lng: a.coordCount > 0 ? Math.round((a.lngSum / a.coordCount) * 10000) / 10000 : null,
      _distance: a._distance,
    });
  }

  return results;
}

/**
 * Tours that visit a specific attraction.
 *
 * Filters by the attractions array containment (PostgreSQL @>).
 * Sorted by totalBookings desc (most popular first).
 *
 * @param {string} attractionName - The attraction name to filter by
 * @param {number} limit - Max results
 */
async function getAttractionTours(attractionName, limit = DEFAULT_LIMIT, ghanaOnly = false, expeditionOnly = false) {
  if (!attractionName) return [];

  const cacheKey = `hp:attrTours:${attractionName}:${limit}${ghanaOnly ? ':ghana' : ''}${expeditionOnly ? ':exp' : ''}`;
  const ttl = 300;

  return cache.getOrSet(cacheKey, async () => {
    // 1. Find the canonical attraction + its aliases.
    const attraction = await prisma.attraction.findFirst({
      where: {
        OR: [
          { name: { equals: attractionName, mode: 'insensitive' } },
          { aliases: { contains: attractionName, mode: 'insensitive' } },
        ],
      },
      select: { name: true, aliases: true },
    });

    // 2. Find sibling attractions — duplicates under variant spellings
    //    (e.g. "Komfo" vs "Okomfo").  Match by the longest non-trivial word
    //    from the attraction name appearing in the slug.
    const GENERIC_WORDS = new Set(['museum', 'center', 'centre', 'market', 'garden', 'gardens', 'park', 'village', 'castle', 'river', 'beach', 'island', 'hill', 'waterfall', 'shrine', 'palace', 'tower', 'bridge', 'square', 'monument', 'lighthouse']);
    const nameTokens = attractionName
      .toLowerCase().replace(/[^a-z0-9\s]/g, '').split(/\s+/)
      .filter(t => t.length >= 5 && !GENERIC_WORDS.has(t))          // skip short words and generic nouns
      .sort((a, b) => b.length - a.length); // longest first

    // Only use the top 1-2 most specific tokens to avoid over-matching
    const siblingTokens = nameTokens.slice(0, 2);
    const siblings = siblingTokens.length > 0
      ? await prisma.attraction.findMany({
          where: {
            OR: siblingTokens.map(t => ({ slug: { contains: t, mode: 'insensitive' } })),
          },
          select: { name: true, aliases: true },
        })
      : [];

    // 3. Build the full variant set: canonical name + all alias tokens + all sibling names/aliases.
    const addVariants = (set, att) => {
      if (att.name) set.add(att.name);
      if (att.aliases) {
        for (const a of att.aliases.split(/[,;|]/)) {
          const trimmed = a.trim();
          if (trimmed) set.add(trimmed);
        }
      }
    };

    const variants = new Set([attractionName]);
    if (attraction) addVariants(variants, attraction);
    for (const sib of siblings) addVariants(variants, sib);

    // Also add trimmed versions to handle trailing/leading spaces in tour attractions arrays
    const trimmedVariants = new Set();
    for (const v of variants) {
      const trimmed = v.trim();
      if (trimmed) trimmedVariants.add(trimmed);
    }

    const tours = await prisma.tour.findMany({
      where: {
        status: 'ACTIVE',
        attractions: { hasSome: [...trimmedVariants] },
        supplier: { supplierProfile: { status: 'ACTIVE' } },
        ...ghanaScope(ghanaOnly),
        ...expeditionScope(expeditionOnly),
      },
      select: TOUR_SELECT,
      orderBy: [
        { totalBookings: 'desc' },
        { averageRating: 'desc' },
      ],
      take: limit,
    });

    return tours.map(mapTourCard);
  }, ttl);
}

// ─── 7. MOOD KEYWORDS ────────────────────────────────────────────────
/**
 * Dynamic keywords for the "What do you want to do?" section.
 *
 * Sources:
 * 1. User's recent search queries (last 30 days)
 * 2. Categories of tours the user viewed
 * 3. Global trending keywords (most searched terms in last 7 days)
 * 4. Supplier-defined keyword categories (from dashboard step 6)
 *
 * Architecture: Single-pass — one DB query fetches all active tours with
 * tags, then an in-memory inverted index maps keywords → tours. Categories
 * are scored by unique tour count. Personalization (Sources 1-3) boosts
 * specific categories on top of the popularity baseline.
 *
 * Performance:
 * - DB queries: 2 (user events + all tours with tags)
 * - In-memory: O(N × M) where N = active tours, M = avg tags per tour
 * - Cache: L1 memory + L2 Redis via cache.getOrSet (5 min TTL)
 *
 * @param {string|null} userId - Authenticated user ID
 * @param {number} limit - Max keywords to return
 */
async function getMoodKeywords(userId, limit = 8, ghanaOnly = false, expeditionOnly = false, city = null) {
  const cacheKey = `hp:mood:${userId || 'anon'}:${limit}${city ? `:${city.toLowerCase()}` : ''}${ghanaOnly ? ':ghana' : ''}${expeditionOnly ? ':exp' : ''}`;
  const ttl = 300;

  return cache.getOrSet(cacheKey, async () => {
    // ── Sources 1-3: User behavior signals (unchanged) ──────────────
    const categoryScores = {};  // scores keyed by category name
    const subKeywordScores = {}; // scores keyed by individual keyword

    if (userId) {
      const thirtyDaysAgo = new Date();
      thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

      const userSearches = await prisma.event.findMany({
        where: {
          userId,
          name: 'search.executed',
          createdAt: { gte: thirtyDaysAgo },
        },
        select: { properties: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: 100,
      });

      for (const evt of userSearches) {
        const props = evt.properties || {};
        const age = (Date.now() - new Date(evt.createdAt).getTime()) / (1000 * 60 * 60 * 24);
        const recencyWeight = Math.max(1, 30 - age) / 30;

        if (props.category) {
          const cat = KEYWORD_TO_CATEGORY.get(props.category.toLowerCase());
          if (cat) {
            categoryScores[cat] = (categoryScores[cat] || 0) + recencyWeight * 2;
          }
        }
        if (props.query) {
          const words = props.query.toLowerCase().split(/\s+/).filter(w => w.length > 3);
          for (const word of words) {
            subKeywordScores[word] = (subKeywordScores[word] || 0) + recencyWeight;
          }
        }
      }

      const userViews = await prisma.event.findMany({
        where: {
          userId,
          name: 'tour.viewed',
          createdAt: { gte: thirtyDaysAgo },
        },
        select: { properties: true, createdAt: true },
        take: 100,
      });

      for (const evt of userViews) {
        const props = evt.properties || {};
        if (props.category) {
          const age = (Date.now() - new Date(evt.createdAt).getTime()) / (1000 * 60 * 60 * 24);
          const recencyWeight = Math.max(1, 30 - age) / 30;
          const cat = KEYWORD_TO_CATEGORY.get(props.category.toLowerCase());
          if (cat) {
            categoryScores[cat] = (categoryScores[cat] || 0) + recencyWeight;
          }
        }
      }
    }

    // Source 3: Global trending searches (map individual keywords to categories)
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

    const globalSearches = await prisma.event.groupBy({
      by: ['properties'],
      where: {
        name: 'search.executed',
        createdAt: { gte: sevenDaysAgo },
      },
      _count: { id: true },
      orderBy: { _count: { id: 'desc' } },
      take: 200,
    });

    for (const row of globalSearches) {
      const props = row.properties || {};
      if (props.category) {
        const cat = KEYWORD_TO_CATEGORY.get(props.category.toLowerCase());
        if (cat) {
          categoryScores[cat] = (categoryScores[cat] || 0) + row._count.id * 0.1;
        }
      }
      if (props.query) {
        const words = props.query.toLowerCase().split(/\s+/).filter(w => w.length > 3);
        for (const word of words) {
          subKeywordScores[word] = (subKeywordScores[word] || 0) + row._count.id * 0.05;
        }
      }
    }

    // ── Source 4: Keyword categories from supplier tags ─────────────
    // Fetch active tours with tags, ordered by popularity. When a city is
    // searched, start from that city's tours and backfill with tours from
    // nearby locations (by distance) and, if still short, globally — so the
    // category rail never collapses to a single card when the location has
    // only one tour. Limit to 5000 to prevent OOM on large datasets.
    const scope = { status: 'ACTIVE', ...ghanaScope(ghanaOnly), ...expeditionScope(expeditionOnly) };
    const MOOD_TOUR_SELECT = {
      id: true, tags: true, coverPhoto: true, photos: true,
      category: true, totalBookings: true, city: true,
      latitude: true, longitude: true,
      // AI enrichment (null for unprocessed tours — fallback to tag-based scoring)
      aiPrimaryCategory: true, aiSecondaryCategories: true,
      aiMoodTags: true, aiActivityLevel: true, aiConfidence: true,
    };

    // A location needs at least this many tours before we stop backfilling.
    const MIN_LOCATION_TOURS = 8;
    let allTours;
    if (city) {
      // Use getLocationTourIds to match by region name (handles "Ashanti" → "Ashanti Region")
      const locationTourIds = await getLocationTourIds(city, ghanaOnly, expeditionOnly);
      const cityTours = locationTourIds.length > 0
        ? await prisma.tour.findMany({
            where: { ...scope, id: { in: locationTourIds } },
            select: MOOD_TOUR_SELECT,
            orderBy: { totalBookings: 'desc' },
            take: 200,
          })
        : [];

      if (cityTours.length >= MIN_LOCATION_TOURS) {
        allTours = cityTours;
      } else {
        // Nearby: tours within NEARBY_RADIUS_KM of the city's centroid.
        const withCoords = cityTours.filter((t) => t.latitude != null && t.longitude != null);
        let nearby = [];
        if (withCoords.length > 0) {
          const cLat = withCoords.reduce((s, t) => s + t.latitude, 0) / withCoords.length;
          const cLng = withCoords.reduce((s, t) => s + t.longitude, 0) / withCoords.length;
          const deltaLat = NEARBY_RADIUS_KM / 111;
          const deltaLng = NEARBY_RADIUS_KM / ((111 * Math.cos((cLat * Math.PI) / 180)) || 1);
          const candidates = await prisma.tour.findMany({
            where: {
              ...scope,
              city: { not: city },
              latitude: { gte: cLat - deltaLat, lte: cLat + deltaLat },
              longitude: { gte: cLng - deltaLng, lte: cLng + deltaLng },
            },
            select: MOOD_TOUR_SELECT,
            orderBy: { totalBookings: 'desc' },
            take: 400,
          });
          nearby = candidates
            .map((t) => ({
              tour: t,
              distance: (t.latitude != null && t.longitude != null)
                ? haversineKm(cLat, cLng, t.latitude, t.longitude)
                : Infinity,
            }))
            .filter((x) => x.distance <= NEARBY_RADIUS_KM)
            .sort((a, b) => a.distance - b.distance)
            .map((x) => x.tour);
        }

        let merged = [...cityTours, ...nearby];
        // Global fallback if the location + nearby still isn't enough.
        if (merged.length < MIN_LOCATION_TOURS) {
          const haveIds = new Set(merged.map((t) => t.id));
          const global = await prisma.tour.findMany({
            where: { ...scope, id: { notIn: [...haveIds] } },
            select: MOOD_TOUR_SELECT,
            orderBy: { totalBookings: 'desc' },
            take: MIN_LOCATION_TOURS * 2,
          });
          merged = [...merged, ...global];
        }
        allTours = merged;
      }
    } else {
      allTours = await prisma.tour.findMany({
        where: scope,
        select: MOOD_TOUR_SELECT,
        orderBy: { totalBookings: 'desc' },
        take: 5000,
      });
    }

    // Build inverted index: keyword → Set<tourId>
    const keywordTourMap = new Map();
    for (const tour of allTours) {
      if (!tour.tags?.length) continue;
      for (const tag of tour.tags) {
        const tagLower = tag.toLowerCase();
        if (!ALL_CATEGORY_KEYWORDS.has(tagLower)) continue;
        let set = keywordTourMap.get(tagLower);
        if (!set) {
          set = new Set();
          keywordTourMap.set(tagLower, set);
        }
        set.add(tour.id);
      }
    }

    // Score each keyword category by unique tour count
    const categoryTourCounts = new Map();
    const categoryTourIds = new Map();
    for (const [categoryName, keywords] of Object.entries(KEYWORD_CATEGORIES)) {
      const tourIdSet = new Set();
      for (const kw of keywords) {
        const ids = keywordTourMap.get(kw);
        if (ids) {
          for (const id of ids) tourIdSet.add(id);
        }
      }
      categoryTourCounts.set(categoryName, tourIdSet.size);
      categoryTourIds.set(categoryName, tourIdSet);
      // Add popularity signal (weight 0.01 per tour, same scale as old Source 4)
      categoryScores[categoryName] = (categoryScores[categoryName] || 0) + tourIdSet.size * 0.01;
    }

    // Also boost individual sub-keywords that are trending (for fallback scoring)
    const allSubKeywords = new Map(); // keyword → tour count
    for (const [kw, tourIds] of keywordTourMap) {
      allSubKeywords.set(kw, tourIds.size);
    }

    // ── Merge and rank ─────────────────────────────────────────────
    // Filter out non-activity categories (logistics, transport)
    const SKIP_CATEGORIES = new Set(['Transportation']);

    // Sort categories by composite score (user behavior + popularity)
    const rankedCategories = Object.entries(KEYWORD_CATEGORIES)
      .map(([name]) => ({
        name,
        score: categoryScores[name] || 0,
        tourCount: categoryTourCounts.get(name) || 0,
      }))
      .filter(c => c.tourCount > 0 && !SKIP_CATEGORIES.has(c.name))
      .sort((a, b) => b.score - a.score || b.tourCount - a.tourCount);

    // ── Find representative tours ──────────────────────────────────
    // Build a lookup: tourId → tour object (avoid repeated scans)
    const tourById = new Map(allTours.map(t => [t.id, t]));
    const usedTourIds = new Set();
    const usedImages = new Set();
    const results = [];

    for (const cat of rankedCategories) {
      if (results.length >= limit) break;

      const catTourIds = categoryTourIds.get(cat.name);
      if (!catTourIds?.size) continue;

      // Find best available tour using RELEVANCE-WEIGHTED hybrid scoring.
      // Pure booking count is replaced by: (relevance × 0.70) + (normalizedBookings × 0.30).
      // This prevents food tours from representing "Sports & Adventure" just because
      // they have one generic tag like "games" and high booking counts.
      let bestTour = null;
      let bestScore = -1;
      for (const tourId of catTourIds) {
        if (usedTourIds.has(tourId)) continue;
        const tour = tourById.get(tourId);
        if (!tour || !tour.coverPhoto) continue;

        const relevance = computeCategoryRelevance(tour, cat.name);
        if (relevance < MIN_CATEGORY_RELEVANCE) continue;

        const normalizedBookings = Math.log10((tour.totalBookings || 0) + 1) / 6;
        const hybridScore = (relevance * 0.70) + (normalizedBookings * 0.30);

        if (hybridScore > bestScore) {
          bestScore = hybridScore;
          bestTour = tour;
        }
      }

      if (bestTour) {
        usedTourIds.add(bestTour.id);

        // Use the best tour's cover photo. If already used, try other photos
        // from the same tour or from other tours in this category.
        let heroImage = bestTour.coverPhoto;
        if (usedImages.has(heroImage)) {
          // Try other photos from the best tour
          for (const photo of (bestTour.photos || [])) {
            if (photo && !usedImages.has(photo)) {
              heroImage = photo;
              break;
            }
          }
          // Still duplicated? Try cover photos from other tours in this category
          if (usedImages.has(heroImage)) {
            for (const tourId of catTourIds) {
              if (usedTourIds.has(tourId)) continue;
              const t = tourById.get(tourId);
              if (!t || !t.coverPhoto) continue;
              if (!usedImages.has(t.coverPhoto)) {
                heroImage = t.coverPhoto;
                break;
              }
              for (const photo of (t.photos || [])) {
                if (photo && !usedImages.has(photo)) {
                  heroImage = photo;
                  break;
                }
              }
              if (!usedImages.has(heroImage)) break;
            }
          }
        }

        // Image dedup: prefer unique images across keywords.
        if (usedImages.has(heroImage)) {
          for (const photo of (bestTour.photos || [])) {
            if (photo && !usedImages.has(photo)) {
              heroImage = photo;
              break;
            }
          }
        }

        // Skip if we still couldn't find an unused image
        if (!heroImage || usedImages.has(heroImage)) continue;
        usedImages.add(heroImage);

        results.push({
          keyword: cat.name,
          image: heroImage,
          tourCount: cat.tourCount,
          category: cat.name,
          city: null,
        });
      }
    }

    // ── Fallback: sub-keyword slots ────────────────────────────────
    // If fewer than `limit` categories matched, fill remaining slots with
    // the most popular individual sub-keywords from KEYWORD_CATEGORIES
    // that aren't already represented by a matched category.
    if (results.length < limit) {
      const matchedCategories = new Set(results.map(r => r.keyword));
      const usedKeywords = new Set();

      // Collect candidate sub-keywords: must belong to a category, have tours,
      // and not be part of an already-matched category.
      const subCandidates = [];
      for (const [kw, tourCount] of allSubKeywords) {
        const parentCat = KEYWORD_TO_CATEGORY.get(kw);
        if (!parentCat || matchedCategories.has(parentCat)) continue;
        if (usedKeywords.has(kw)) continue;
        // Boost by sub-keyword trending score from Sources 1-3
        const trendBoost = subKeywordScores[kw] || 0;
        subCandidates.push({ kw, tourCount, trendBoost, score: tourCount * 0.01 + trendBoost });
      }

      subCandidates.sort((a, b) => b.score - a.score || b.tourCount - a.tourCount);

      for (const sub of subCandidates) {
        if (results.length >= limit) break;
        usedKeywords.add(sub.kw);

        // Find a representative tour for this keyword with relevance check
        const kwTourIds = keywordTourMap.get(sub.kw);
        if (!kwTourIds?.size) continue;

        let bestTour = null;
        let bestScore = -1;
        const parentCat = KEYWORD_TO_CATEGORY.get(sub.kw);
        for (const tourId of kwTourIds) {
          if (usedTourIds.has(tourId)) continue;
          const tour = tourById.get(tourId);
          if (!tour || !tour.coverPhoto) continue;

          // Relevance check: the tour's tag overlap with the parent category
          const relevance = parentCat ? computeCategoryRelevance(tour, parentCat) : 0.5;
          if (relevance < MIN_CATEGORY_RELEVANCE) continue;

          const normalizedBookings = Math.log10((tour.totalBookings || 0) + 1) / 6;
          const hybridScore = (relevance * 0.70) + (normalizedBookings * 0.30);

          if (hybridScore > bestScore) {
            bestScore = hybridScore;
            bestTour = tour;
          }
        }

        if (bestTour) {
          usedTourIds.add(bestTour.id);

          // Image dedup: ensure unique images across all keywords
          let heroImage = bestTour.coverPhoto;
          if (usedImages.has(heroImage)) {
            for (const photo of (bestTour.photos || [])) {
              if (photo && !usedImages.has(photo)) {
                heroImage = photo;
                break;
              }
            }
          }

          if (!heroImage || usedImages.has(heroImage)) continue;
          usedImages.add(heroImage);

          results.push({
            keyword: sub.kw.charAt(0).toUpperCase() + sub.kw.slice(1),
            image: heroImage,
            tourCount: sub.tourCount,
            category: KEYWORD_TO_CATEGORY.get(sub.kw) || null,
            city: null,
          });
        }
      }
    }

    return results;
  }, ttl);
}

// ─── 8. POPULAR DESTINATIONS ──────────────────────────────────────────
/**
 * Cities with the most tours, bookings, and strong reviews.
 *
 * Derived from actual tour data — no hardcoded values.
 *
 * @param {number} limit - Max destinations
 */
async function getPopularDestinations(limit = 10, userId = null, lat = null, lng = null, ghanaOnly = false, expeditionOnly = false, city = null) {
  const cacheKey = `hp:destinations:${limit}:${userId || 'anon'}:${lat || 0}:${lng || 0}${city ? `:${city.toLowerCase()}` : ''}${ghanaOnly ? ':ghana' : ''}${expeditionOnly ? ':exp' : ''}`;
  const ttl = 3600; // 1 hour (changes infrequently)

  return cache.getOrSet(cacheKey, async () => {
    // Expedition lists curated major cities (see destinationCities.js) so the
    // section never shows supplier-typed districts or villages.
    if (expeditionOnly) {
      return getPopularDestinationsCurated(limit, lat, lng, city);
    }

    // Platform scope: restrict to tours published on TravioGhana / Expedition.
    // Prisma.sql/Prisma.empty are required — a plain `${string}` interpolation
    // would be parameterized (escaped as a literal), not inlined as SQL.
    const platformJoin = ghanaOnly
      ? Prisma.sql`JOIN "TravioGhanaTour" tgt ON tgt."tourId" = t.id AND tgt."isActive" = true`
      : expeditionOnly
        ? Prisma.sql`JOIN "ExpeditionTour" et ON et."tourId" = t.id AND et."isActive" = true`
        : Prisma.empty;

    // When city is provided, exclude it from popular destinations (user is already viewing it)
    const cityExclude = city ? Prisma.sql`AND LOWER(t.city) != ${city.toLowerCase()}` : Prisma.empty;

    // Get cities with aggregated stats
    const cities = await prisma.$queryRaw`
      SELECT
        t.city,
        t.country,
        COUNT(*)::int AS "tourCount",
        COALESCE(SUM(t."totalBookings"), 0)::int AS "totalBookings",
        ROUND(AVG(CASE WHEN t."averageRating" IS NOT NULL THEN t."averageRating"::numeric END), 2) AS "avgRating",
        ROUND(AVG(t."latitude")::numeric, 4) AS "latitude",
        ROUND(AVG(t."longitude")::numeric, 4) AS "longitude",
        (SELECT t2."coverPhoto" FROM "Tour" t2
         WHERE t2.city = t.city AND t2.status = 'ACTIVE' AND t2."coverPhoto" IS NOT NULL
         ORDER BY t2."averageRating" DESC NULLS LAST, t2."reviewCount" DESC LIMIT 1) AS "heroImage"
      FROM "Tour" t
      JOIN "SupplierProfile" sp ON sp."userId" = t."supplierId"
      ${platformJoin}
      WHERE t.status = 'ACTIVE'
        AND t.city IS NOT NULL
        AND sp.status = 'ACTIVE'
        ${cityExclude}
      GROUP BY t.city, t.country
      HAVING COUNT(*) >= 1
      ORDER BY "totalBookings" DESC, "avgRating" DESC NULLS LAST, "tourCount" DESC
      LIMIT ${limit + 10}
    `;

    // XGBoost rank destinations by user relevance
    const xgboost = require('./xgboostService');

    const ranked = cities.map(c => {
      const tourCountScore = Math.log10((c.tourCount || 0) + 1) / 2;
      const bookingsScore = Math.log10((c.totalBookings || 0) + 1) / 4;
      const ratingScore = c.avgRating ? parseFloat(c.avgRating) / 5 : 0.5;

      // Distance from user (if available)
      let distanceScore = 0.5;
      if (lat && lng && c.latitude && c.longitude) {
        const dist = xgboost.haversineKm(lat, lng, parseFloat(c.latitude), parseFloat(c.longitude));
        distanceScore = Math.max(0, 1 - dist / 500);
      }

      const score = (tourCountScore * 0.25) + (bookingsScore * 0.30) + (ratingScore * 0.30) + (distanceScore * 0.15);
      return { ...c, _score: score };
    });

    ranked.sort((a, b) => b._score - a._score);

    // Dedup: ensure no two destinations share the same hero image.
    // If a destination's hero image is already used, pick a different
    // image from tours in that city.
    const usedDestImages = new Set();
    for (const dest of ranked) {
      if (dest.heroImage && usedDestImages.has(dest.heroImage)) {
        // Image already used — find an alternative from tours in this city
        const cityTours = await prisma.tour.findMany({
          where: { city: dest.city, status: 'ACTIVE', ...ghanaScope(ghanaOnly), ...expeditionScope(expeditionOnly) },
          select: { coverPhoto: true, photos: true },
          take: 10,
        });

        let found = false;
        for (const t of cityTours) {
          for (const img of [t.coverPhoto, ...(t.photos || [])]) {
            if (img && !usedDestImages.has(img)) {
              dest.heroImage = img;
              found = true;
              break;
            }
          }
          if (found) break;
        }
      }
      if (dest.heroImage) usedDestImages.add(dest.heroImage);
    }

    // Image dedup: ensure no two cities share the same hero image
    const usedImages = new Set();
    const results = [];

    for (const c of ranked) {
      if (results.length >= limit) break;
      const heroImage = c.heroImage;
      if (heroImage && usedImages.has(heroImage)) continue;
      if (heroImage) usedImages.add(heroImage);

      results.push({
        city: c.city,
        country: c.country,
        tourCount: c.tourCount,
        totalBookings: c.totalBookings,
        avgRating: c.avgRating ? parseFloat(c.avgRating) : null,
        heroImage,
      });
    }

    return results;
  }, ttl);
}

/**
 * Curated "Popular Destinations" for Expedition.
 *
 * Reads the persisted `Tour.destinationCity` (see destinationCities.js) — one of
 * Ghana's 16 region capitals for Ghana tours, the tour's own city otherwise — so
 * the section is a single indexed GROUP BY and never lists supplier-typed
 * districts or villages. NULL means "no destination" and is excluded.
 */
async function getPopularDestinationsCurated(limit, lat, lng, excludeCity) {
  const { buildMajorCityIndex, normalizePlace } = require('./destinationCities');

  const where = {
    status: 'ACTIVE',
    ...expeditionScope(true),
    supplier: { supplierProfile: { status: 'ACTIVE' } },
    destinationCity: { not: null },
  };
  if (excludeCity) {
    where.NOT = { destinationCity: { equals: excludeCity.trim(), mode: 'insensitive' } };
  }

  const groups = await prisma.tour.groupBy({
    by: ['destinationCity', 'country'],
    where,
    _count: { _all: true },
    _sum: { totalBookings: true },
    _avg: { averageRating: true },
  });

  if (groups.length === 0) return [];

  // Hero image per city: the best-rated tour's cover photo.
  const heroTours = await prisma.tour.findMany({
    where: {
      ...where,
      destinationCity: { in: groups.map((g) => g.destinationCity) },
      coverPhoto: { not: null },
    },
    select: { destinationCity: true, coverPhoto: true },
    orderBy: [{ averageRating: 'desc' }, { reviewCount: 'desc' }],
  });
  const heroByCity = new Map();
  for (const t of heroTours) {
    if (!heroByCity.has(t.destinationCity)) heroByCity.set(t.destinationCity, t.coverPhoto);
  }

  const index = await buildMajorCityIndex();
  const xgboost = require('./xgboostService');

  const ranked = groups.map((g) => {
    const city = g.destinationCity;
    const curated = index.cityByKey.get(normalizePlace(city));
    const tourCount = g._count._all;
    const totalBookings = g._sum.totalBookings || 0;
    const avgRating = g._avg.averageRating != null ? Number(g._avg.averageRating) : null;

    const tourCountScore = Math.log10(tourCount + 1) / 2;
    const bookingsScore = Math.log10(totalBookings + 1) / 4;
    const ratingScore = avgRating ? avgRating / 5 : 0.5;

    let distanceScore = 0.5;
    if (lat && lng && curated && curated.lat != null && curated.lng != null) {
      const dist = xgboost.haversineKm(lat, lng, curated.lat, curated.lng);
      distanceScore = Math.max(0, 1 - dist / 500);
    }

    const score = (tourCountScore * 0.25) + (bookingsScore * 0.30) + (ratingScore * 0.30) + (distanceScore * 0.15);
    return {
      city,
      country: g.country || null,
      tourCount,
      totalBookings,
      avgRating,
      heroImage: heroByCity.get(city) || null,
      _score: score,
    };
  });

  ranked.sort((a, b) => b._score - a._score);

  // Never repeat a hero image across cards — a duplicate is worse than none
  // (the card falls back to its placeholder).
  const usedImages = new Set();
  const results = [];
  for (const c of ranked) {
    if (results.length >= limit) break;
    let heroImage = c.heroImage;
    if (heroImage && usedImages.has(heroImage)) heroImage = null;
    if (heroImage) usedImages.add(heroImage);

    results.push({
      city: c.city,
      country: c.country,
      tourCount: c.tourCount,
      totalBookings: c.totalBookings,
      avgRating: c.avgRating,
      heroImage,
    });
  }

  return results;
}

// ─── Haversine distance helper ────────────────────────────────────────
function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

module.exports = {
  getLikelySellOut,
  getTopRated,
  getTrending,
  getRecommended,
  getNewExperiences,
  getAttractions,
  getAttractionTours,
  getMoodKeywords,
  getPopularDestinations,
  getLocationTourIds,
  locationTier,
  mergeLocationFirst,
  byTierThenScore,
  railBudget,
  assembleScopedSection,
  scopedSectionResult,
  getBackfillTours,
  escapeLike,
  extractStartingPrice,
  mapTourCard,
  KEYWORD_CATEGORIES,
  CATEGORY_NAME_TO_SLUG,
  computeCategoryRelevance,
};
