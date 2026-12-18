/**
 * Places home — the rails behind the storefront's Places index.
 *
 * The page presents 21 sections in a fixed order (`placeSections` owns that
 * list): region tiles, a nearby rail, ten themed type rails, two curated
 * lists, and seven ranking rails. Every rail is a scored, cached slice of the
 * catalogue rather than a raw database page.
 *
 * All copy/taxonomy rules live here so the storefront only renders.
 */

const prisma = require('./prismaClient');
const cache = require('./cacheHelper');
const { haversineKm } = require('./locationGeo');
const { placeKindFor } = require('./placeKind');
const { MOODS, matchesMood, computePlaceTags, computeCardChips } = require('./placeMoods');
const {
  SECTIONS,
  SECTION_ORDER,
  sectionForPlace,
  isTypeSection,
  isCuratedSection,
  isInCurated,
  curatedSlugs,
} = require('./placeSections');

const CACHE_TTL = 600;
const RAIL_SIZE = 10;
const CITY_SIZE = 12;

/**
 * Tripadvisor reviews are thin, so a 5.0 from four people should not outrank a
 * 4.6 from two thousand. Shrink each score toward the catalogue mean with a
 * 20-review prior — the same shape Tripadvisor itself uses for its ranking.
 */
const QUALITY_PRIOR_REVIEWS = 20;
const QUALITY_PRIOR_RATING = 4.15;
/** A place may lead three ranking rails; type and curated rails do not count. */
const MAX_RANKING_APPEARANCES = 3;

/** Region capitals and the towns travellers actually stay in. */
const MAJOR_CITIES = new Set([
  'accra', 'kumasi', 'cape coast', 'ho', 'tamale', 'takoradi', 'koforidua',
  'sunyani', 'bolgatanga', 'wa', 'techiman', 'sefwi wiawso', 'dambai',
  'goaso', 'nalerigu', 'damongo',
]);

/**
 * Curated region artwork. The place catalogue's own hero images are a mix of
 * stock fallbacks (a snow-capped range for Volta, a beach for inland Ashanti),
 * which reads as fake at card size. These are real Ghanaian photographs from
 * Wikimedia Commons, one per region. Replace with owned photography as it
 * arrives; the map is only a fallback for the rail image, never for a place.
 */
const REGION_IMAGES = {
  'greater accra': 'https://commons.wikimedia.org/wiki/Special:FilePath/Independence_Arch%2C_Accra.jpg?width=800',
  central: 'https://commons.wikimedia.org/wiki/Special:FilePath/Cape_Coast_Castle.jpg?width=800',
  volta: 'https://commons.wikimedia.org/wiki/Special:FilePath/The_Volta_Lake_%40_Ghana.jpg?width=800',
  ashanti: 'https://commons.wikimedia.org/wiki/Special:FilePath/Manhyia_Palace_Museum.jpg?width=800',
  eastern: 'https://commons.wikimedia.org/wiki/Special:FilePath/Botanical_Gardens%2C_Aburi_%28P1090818%29.jpg?width=800',
  savannah: 'https://commons.wikimedia.org/wiki/Special:FilePath/Larabanga_Mosque_Ghana.jpg?width=800',
  'upper east': 'https://commons.wikimedia.org/wiki/Special:FilePath/Crocodile_at_Paga_crocodile_pond.jpg?width=800',
  'upper west': 'https://commons.wikimedia.org/wiki/Special:FilePath/Wa_Naa_Palace.jpg?width=800',
  northern: 'https://commons.wikimedia.org/wiki/Special:FilePath/Tamale_Central_Mosque_2024_View.jpg?width=800',
  'bono east': 'https://commons.wikimedia.org/wiki/Special:FilePath/Kintampo_waterfalls_view.jpg?width=800',
  bono: 'https://commons.wikimedia.org/wiki/Special:FilePath/Kintampo_waterfalls_view.jpg?width=800',
  ahafo: 'https://commons.wikimedia.org/wiki/Special:FilePath/Goaso_Ahafo_Regional_capital_Round_About.jpg?width=800',
  oti: 'https://commons.wikimedia.org/wiki/Special:FilePath/Local_canoe_transportation_service_at_Dambai.jpg?width=800',
  'western north': 'https://commons.wikimedia.org/wiki/Special:FilePath/A_glance_at_the_Sefwi_Wiawso_Town.jpg?width=800',
  western: 'https://commons.wikimedia.org/wiki/Special:FilePath/Nzulezo_stilt_village.jpg?width=800',
};

function regionImage(region, fallback) {
  const key = normalize(region);
  return REGION_IMAGES[key] || fallback || null;
}

const PRIORITY_WEIGHT = {
  'very high': 1,
  high: 0.75,
  medium: 0.5,
  standard: 0.25,
};

// ── Location awareness ────────────────────────────────────────────────
/** A fix counts as "local" only when it lands in or around Ghana. */
const GHANA_BBOX = { minLat: 4.4, maxLat: 11.4, minLng: -3.4, maxLng: 1.4 };
/** Cache bucket for home payloads: 0.02° ≈ 2.2 km, so one bucket per area. */
const LOCATION_BUCKET_DEG = 0.02;
/** Proximity signal: smooth decay, halving at 25 km. */
const PROXIMITY_SCALE_KM = 25;

/**
 * How strongly each editorial section leans toward nearby places when the
 * user is local: score = (1 - w) * editorial + w * proximity. Every rail
 * keeps its own filters and base weights — this only re-ranks within them.
 * `nearby` is distance-first by design and absent here; `newlyAdded` moves
 * least so the section still reads as "new".
 */
const LOCATION_WEIGHT = {
  topAttractions: 0.12,
  trending: 0.08,
  beaches: 0.12,
  heritage: 0.12,
  nature: 0.12,
  waterfalls: 0.12,
  hiddenGems: 0.15,
  adventure: 0.12,
  family: 0.12,
  museums: 0.12,
  markets: 0.15,
  parks: 0.12,
  nightlife: 0.12,
  romantic: 0.10,
  free: 0.12,
  picturePerfect: 0.10,
  localFavourites: 0.15,
  travellersFavourites: 0.10,
  newlyAdded: 0.05,
  cities: 0.20,
};

/** True when a coordinate fix is in or around Ghana (localized ranking). */
function isLocalToCountry(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  return (
    lat >= GHANA_BBOX.minLat &&
    lat <= GHANA_BBOX.maxLat &&
    lng >= GHANA_BBOX.minLng &&
    lng <= GHANA_BBOX.maxLng
  );
}

/**
 * Stable cache key for a fix; coords inside one bucket share one payload.
 * v2: the 21-section taxonomy replaced the original fifteen rails.
 */
function homeCacheKey(lat, lng) {
  const hasLocation = Number.isFinite(lat) && Number.isFinite(lng);
  const bucket = (value) => (Math.round(value / LOCATION_BUCKET_DEG) * LOCATION_BUCKET_DEG).toFixed(3);
  // v4: listingGroup / primaryCategory / placeType added to home cards; bypass cached v3 responses.
  return `hp:places:home:v4:${hasLocation ? bucket(lat) : 'global'}:${hasLocation ? bucket(lng) : 'global'}`;
}

// Editorial classifiers used to rank *within* a section. A place's section is
// decided by name and category in `placeSections`; these only order the rows
// that already belong to it.
const FAMILY_PATTERN = /\b(park|parks|garden|gardens|beach|beaches|museum|museums|wildlife|zoo|aquarium|lake|nature|family|playground|resort)\b/i;
const FAMILY_EXCLUDE = /\b(bar|bars|club|clubs|nightlife|party|pub|casino|adult|adults only)\b/i;
const FAMILY_TOUR_PATTERN = /\b(family|kid|kids|child|children|child-friendly|family-friendly)\b/i;
const SCENIC_PATTERN = /\b(waterfall|waterfalls|falls|lake|mountain|mountains|beach|beaches|coast|coastal|forest|rainforest|river|garden|gardens|national park|viewpoint|hill|hills|island|lagoon|volta|scenic)\b/i;

// Two-or-more keyword hits saturate. Text includes category + name + about —
// unlike the section split, ranking copy is allowed to help.
const HISTORY_PATTERN = /\b(castle|castles|fort|forts|museum|museums|memorial|mosque|mosques|palace|heritage|lighthouse|lighthouses|mausoleum|monument|temple|shrine|cathedral|basilica|slave|history|historic|colonial|trading|craft market|culture|cultural|landmark|gate|arch|monastery|tomb|kente|palace museum|prempeh|mystic stone|defence wall)\b/i;
const LOCAL_PATTERN = /\b(market|markets|craft|artisan|weaving|pottery|textile|kente|bead|beads|fishing|fisher|village|community|street food|food|drum|dance|clan|chief|festival|herbal|spice|shea|carving|carpentry|smith|dyeing)\b/i;

function classifierScore(place, pattern) {
  const text = `${place.category || ''} ${place.name || ''} ${place.about || ''}`;
  const hits = String(text).match(new RegExp(pattern.source, 'gi'));
  return clamp01((hits ? hits.length : 0) / 2);
}

/** Newer places score higher; 0 after ~6 months. Drives "Newly Added" + "Trending". */
function recencyScore(place, now = Date.now()) {
  if (!place.createdAt) return 0;
  const ageDays = (now - new Date(place.createdAt).getTime()) / 86400000;
  return clamp01(1 - ageDays / 180);
}

function normalize(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function keywordHits(text, pattern) {
  const matches = String(text || '').match(new RegExp(pattern.source, 'gi'));
  return matches ? matches.length : 0;
}

function clamp01(value) {
  return Math.max(0, Math.min(1, value));
}

function editorialScore(place) {
  if (place.isFeatured) return 1;
  return PRIORITY_WEIGHT[String(place.priority || 'Standard').toLowerCase()] ?? 0.25;
}

/**
 * Tripadvisor's snapshot lives on the visit-info row; `places/search` flattens
 * it onto the row. Read both shapes so the same score works in every query.
 */
function tripadvisorOf(place) {
  const visit = place.visitInfo || {};
  return {
    rating: Number(place.tripadvisorRating ?? visit.tripadvisorRating) || 0,
    reviews: Number(place.tripadvisorReviewCount ?? visit.tripadvisorReviewCount) || 0,
  };
}

/**
 * Quality 0..1 for ranking. Tripadvisor first, Bayesian-smoothed so a handful
 * of reviews cannot beat a long track record; the catalogue's own average is
 * the fallback, and a neutral 0.35 keeps unrated rows visible without letting
 * them lead.
 */
function qualityScore(place) {
  const { rating, reviews } = tripadvisorOf(place);
  if (rating > 0) {
    const smoothed = (reviews * rating + QUALITY_PRIOR_REVIEWS * QUALITY_PRIOR_RATING)
      / (reviews + QUALITY_PRIOR_REVIEWS);
    return clamp01(smoothed / 5);
  }
  const own = Number(place.avgRating) || 0;
  return own > 0 ? clamp01(own / 5) : 0.35;
}

function signals(place, lat, lng) {
  const q = qualityScore(place);
  const d = clamp01(Math.log10((place.totalBookings || 0) + 1) / 4);
  const r = clamp01(Math.log10((place.tourCount || 0) + 1) / 2);
  const e = editorialScore(place);
  const i = place.heroImage ? 1 : 0;
  const distanceKm = lat != null && lng != null && place.latitude != null && place.longitude != null
    ? Math.round(haversineKm(lat, lng, place.latitude, place.longitude) * 10) / 10
    : null;
  // Smooth decay (p = 0.5 at 25 km); neutral 0.5 when the user has no fix.
  const p = distanceKm == null ? 0.5 : clamp01(1 / (1 + distanceKm / PROXIMITY_SCALE_KM));
  return { q, d, r, e, i, p, distanceKm };
}

function quantile(values, q) {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
}

function toCard(place, extra = {}, tagCtx = {}) {
  const photos = [place.heroImage, ...(place.media || []).map((m) => m && m.url)]
    .filter((url, i, arr) => Boolean(url) && arr.indexOf(url) === i)
    .slice(0, 6);
  const { rating: tripadvisorRating, reviews: tripadvisorReviewCount } = tripadvisorOf(place);
  return {
    id: place.id,
    name: place.name,
    slug: place.slug,
    type: place.placeType === 'Major City'
      ? 'city'
      : place.placeType === 'Town' || place.category === 'City / Town'
        ? 'town'
        : 'attraction',
    placeKind: placeKindFor(place),
    city: place.category === 'City / Town' ? place.name : place.town,
    town: place.town,
    region: place.region,
    lat: place.latitude,
    lng: place.longitude,
    image: place.heroImage,
    photos,
    about: place.about,
    category: place.category,
    placeType: place.placeType ?? null,
    listingGroup: place.listingGroup ?? null,
    primaryCategory: place.primaryCategory ?? null,
    tourCount: place.tourCount || 0,
    avgRating: place.avgRating,
    // The card's footer prefers Tripadvisor, then Travio's approved reviews.
    tripadvisorRating: tripadvisorRating || null,
    tripadvisorReviewCount: tripadvisorRating ? tripadvisorReviewCount : null,
    reviewAvgRating: place.reviewAvgRating ?? null,
    reviewCount: place.reviewCount || 0,
    startingPrice: place.startingPrice,
    tags: computePlaceTags(place, tagCtx),
    chips: computeCardChips(place, tagCtx),
    ...extra,
  };
}

/**
 * Keep a rail from turning into one city: each region contributes at most
 * `cap` rows, and the original score order is preserved inside a region.
 */
function pickDiverse(sorted, count, cap = 2) {
  const used = new Map();
  const out = [];
  for (const row of sorted) {
    const source = row.place || row;
    const key = normalize(source.region || source.town || 'unknown');
    const n = used.get(key) || 0;
    if (n >= cap) continue;
    used.set(key, n + 1);
    out.push(row);
    if (out.length >= count) break;
  }
  return out;
}

function isAttraction(place) {
  return place.category !== 'City / Town' && place.placeType !== 'Major City' && place.placeType !== 'Town';
}

function scenicScore(place) {
  const hits = keywordHits(`${place.category} ${place.name} ${place.about}`, SCENIC_PATTERN);
  return clamp01(hits / 3);
}

function familyScore(place, familyShare) {
  const text = `${place.category} ${place.name} ${place.about}`;
  if (FAMILY_EXCLUDE.test(text)) return 0;
  const categoryHit = FAMILY_PATTERN.test(text) ? 1 : 0;
  return Math.max(categoryHit * 0.7, familyShare);
}

/**
 * Share of a place's linked tours that carry a family signal. The Attraction
 * row has no tags of its own, so this reads the tours that visit it.
 */
function buildFamilyIndex(tours) {
  const stopToTours = new Map();
  const familyTour = [];
  tours.forEach((tour, index) => {
    const family = FAMILY_TOUR_PATTERN.test(
      [tour.title, tour.description, ...(tour.tags || [])].filter(Boolean).join(' '),
    );
    familyTour[index] = family;
    for (const stop of tour.attractions || []) {
      const key = normalize(stop);
      if (!key) continue;
      if (!stopToTours.has(key)) stopToTours.set(key, new Set());
      stopToTours.get(key).add(index);
    }
  });

  return (place) => {
    const variants = [place.name, ...String(place.aliases || '').split(/[;,|]/)]
      .map(normalize)
      .filter(Boolean);
    const linked = new Set();
    for (const variant of variants) {
      for (const index of stopToTours.get(variant) || []) linked.add(index);
    }
    if (linked.size === 0) return 0;
    let family = 0;
    for (const index of linked) if (familyTour[index]) family += 1;
    return family / linked.size;
  };
}

/** Add the ranking signals to a raw Attraction row. */
function enrichPlace(place, lat, lng, familyShare = 0) {
  return {
    place,
    s: signals(place, lat, lng),
    section: sectionForPlace(place),
    family: familyScore(place, familyShare),
    scenic: scenicScore(place),
    history: classifierScore(place, HISTORY_PATTERN),
    local: classifierScore(place, LOCAL_PATTERN),
    recency: recencyScore(place),
  };
}

/** The default order for a themed rail: quality, then editorial, then supply. */
const GENERIC_TYPE_SCORE = (x) => 0.40 * x.s.q + 0.25 * x.s.e + 0.20 * x.s.r + 0.15 * x.s.i;

/**
 * Every section's ranking. Type sections use their own theme signal, so the
 * waterfall rail is not just alphabetical after the score ties; the ranking
 * sections reuse the catalogue-wide signals.
 */
const SECTION_SCORE = {
  beaches: (x) => 0.35 * x.s.q + 0.25 * x.s.e + 0.20 * x.scenic + 0.10 * x.s.r + 0.10 * x.s.i,
  heritage: (x) => 0.35 * x.s.q + 0.25 * x.s.e + 0.20 * x.history + 0.10 * x.s.r + 0.10 * x.s.i,
  waterfalls: (x) => 0.35 * x.s.q + 0.25 * x.s.e + 0.20 * x.scenic + 0.10 * x.s.r + 0.10 * x.s.i,
  parks: (x) => 0.35 * x.s.q + 0.25 * x.s.e + 0.20 * x.scenic + 0.10 * x.s.r + 0.10 * x.s.i,
  family: (x) => 0.35 * x.s.q + 0.25 * x.s.e + 0.20 * x.family + 0.10 * x.s.r + 0.10 * x.s.i,
  markets: (x) => 0.35 * x.s.q + 0.25 * x.s.e + 0.20 * x.local + 0.10 * x.s.r + 0.10 * x.s.i,
  nightlife: (x) => 0.35 * x.s.q + 0.25 * x.s.e + 0.15 * x.s.r + 0.15 * x.s.i + 0.10 * x.local,
  topAttractions: (x) => 0.30 * x.s.q + 0.25 * x.s.e + 0.20 * x.s.r + 0.15 * x.s.d + 0.10 * x.s.i,
  trending: (x) => 0.35 * x.s.r + 0.25 * x.recency + 0.20 * x.s.q + 0.20 * x.s.d,
  hiddenGems: (x) => 0.45 * x.s.q + 0.25 * x.s.i + 0.20 * (1 - x.s.d) + 0.10 * x.s.e,
  picturePerfect: (x) => 0.35 * x.s.i + 0.30 * x.s.q + 0.25 * x.scenic + 0.10 * x.s.e,
  localFavourites: (x) => 0.35 * x.s.q + 0.25 * x.local + 0.20 * x.s.e + 0.10 * x.s.r + 0.10 * x.s.i,
  travellersFavourites: (x) => 0.60 * x.s.q + 0.15 * x.s.e + 0.15 * x.s.r + 0.10 * x.s.d,
  newlyAdded: (x) => 0.60 * x.recency + 0.20 * x.s.q + 0.20 * x.s.e,
};

function sectionScore(key, x) {
  return (SECTION_SCORE[key] || GENERIC_TYPE_SCORE)(x);
}

function buildSections({ places, cities, tours, lat, lng }) {
  const familyShareFor = buildFamilyIndex(tours);
  const enriched = places
    .map((place) => enrichPlace(place, lat, lng, familyShareFor(place)))
    // A City / Town row is not a place rail; it stays in the region tiles.
    .filter((x) => x.section);

  const tagCtx = (() => {
    const all = [...places, ...cities];
    return {
      bookingsP90: quantile(all.map((p) => p.totalBookings || 0), 0.9),
      tourCountP90: quantile(all.map((p) => p.tourCount || 0), 0.9),
    };
  })();

  const card = (x) => toCard(x.place, { distanceKm: x.s.distanceKm }, tagCtx);
  const byScore = (scoreFn) => (a, b) => scoreFn(b) - scoreFn(a);

  // Local users get proximity blended into every editorial section; a user
  // outside Ghana (or without a fix) keeps the national ranking untouched.
  const local = isLocalToCountry(lat, lng);
  const locate = (key, scoreFn) => (x) => {
    const base = scoreFn(x);
    const w = local ? LOCATION_WEIGHT[key] ?? 0 : 0;
    return w > 0 ? (1 - w) * base + w * x.s.p : base;
  };

  // ── Type sections — one owner per place, so no place repeats across the
  // ten themed rails. Large pools keep a two-per-region cap; small ones (the
  // nightlife list is ten places) stay whole.
  const typeRails = {};
  for (const section of SECTIONS) {
    if (section.kind !== 'type') continue;
    const pool = enriched.filter((x) => x.section === section.key);
    const sorted = [...pool].sort(byScore(locate(section.key, (x) => sectionScore(section.key, x))));
    typeRails[section.key] = pool.length >= 16
      ? pickDiverse(sorted, RAIL_SIZE, 2)
      : sorted.slice(0, RAIL_SIZE);
  }

  // ── Curated sections — the signed-off lists, kept in the order they were
  // written (romantic reads as a day; free reads as a walk).
  const curatedRails = {};
  for (const section of SECTIONS) {
    if (section.kind !== 'curated') continue;
    const order = new Map(curatedSlugs(section.key).map((slug, index) => [slug, index]));
    curatedRails[section.key] = enriched
      .filter((x) => isInCurated(section.key, x.place.slug))
      .sort((a, b) => (order.get(a.place.slug) ?? 999) - (order.get(b.place.slug) ?? 999))
      .slice(0, RAIL_SIZE);
  }

  // ── Ranking sections — allowed to reuse the catalogue, capped at three
  // appearances each so a single famous place cannot fill half the page.
  const rankingUse = new Map();
  const takeRanking = (list, { diverse = false, cap = 2 } = {}) => {
    const underCap = list.filter((x) => (rankingUse.get(x.place.id) || 0) < MAX_RANKING_APPEARANCES);
    // Every candidate has already led three rails. With a full catalogue that
    // never happens; with a tiny one, showing the section again beats hiding
    // it, so the cap yields rather than the rail disappearing.
    const available = underCap.length > 0 ? underCap : list;
    const chosen = diverse ? pickDiverse(available, RAIL_SIZE, cap) : available.slice(0, RAIL_SIZE);
    for (const x of chosen) rankingUse.set(x.place.id, (rankingUse.get(x.place.id) || 0) + 1);
    return chosen;
  };

  const rankingRails = {};
  rankingRails.topAttractions = takeRanking(
    [...enriched].sort(byScore(locate('topAttractions', (x) => sectionScore('topAttractions', x)))),
    { diverse: true, cap: 2 },
  );
  rankingRails.trending = takeRanking(
    [...enriched].sort(byScore(locate('trending', (x) => sectionScore('trending', x)))),
  );
  rankingRails.hiddenGems = takeRanking(
    enriched
      .filter((x) => !MAJOR_CITIES.has(normalize(x.place.town)))
      .filter((x) => (x.place.tourCount || 0) <= 8)
      .sort(byScore(locate('hiddenGems', (x) => sectionScore('hiddenGems', x)))),
    { diverse: true, cap: 1 },
  );
  rankingRails.picturePerfect = takeRanking(
    enriched
      .filter((x) => x.place.heroImage)
      .sort(byScore(locate('picturePerfect', (x) => sectionScore('picturePerfect', x)))),
    { diverse: true, cap: 2 },
  );
  rankingRails.localFavourites = takeRanking(
    enriched
      .filter((x) => x.local > 0)
      .sort(byScore(locate('localFavourites', (x) => sectionScore('localFavourites', x)))),
    { diverse: true, cap: 2 },
  );
  rankingRails.travellersFavourites = takeRanking(
    [...enriched].sort(byScore(locate('travellersFavourites', (x) => sectionScore('travellersFavourites', x)))),
    { diverse: true, cap: 2 },
  );
  rankingRails.newlyAdded = takeRanking(
    [...enriched].sort(byScore(locate('newlyAdded', (x) => sectionScore('newlyAdded', x)))),
  );

  // ── Nearby — distance first. This rail exists only for a request that
  // carries a fix: without one, ranking by distance is impossible and any
  // list under a "Nearby" heading is a lie, so it is omitted (the storefront
  // asks for a location in its place). A sparse local area still falls back
  // to the national list, which at least carries real distances.
  const enrichedCities = cities.map((place) => enrichPlace(place, lat, lng));
  const nearbyPool = [...enriched, ...enrichedCities];
  const nationalFallback = () => {
    const score = (x) => 0.45 * x.s.q + 0.30 * x.s.i + 0.15 * x.s.r + 0.10 * x.s.e;
    const rank = (rows) => [...rows].sort((a, b) => score(b) - score(a));
    const mixed = [];
    const att = rank(enriched);
    const towns = rank(enrichedCities);
    for (let i = 0; i < Math.max(att.length, towns.length); i += 1) {
      if (att[i]) mixed.push(att[i]);
      if (towns[i]) mixed.push(towns[i]);
    }
    return pickDiverse(mixed, RAIL_SIZE, 2);
  };
  let nearby = [];
  if (local) {
    const withDistance = nearbyPool.filter((x) => x.s.distanceKm != null);
    const close = withDistance.filter((x) => x.s.distanceKm <= 50);
    const pool = close.length >= 6 ? close : withDistance.filter((x) => x.s.distanceKm <= 150);
    nearby = pool.sort((a, b) => a.s.distanceKm - b.s.distanceKm || b.s.q - a.s.q).slice(0, RAIL_SIZE);
    if (nearby.length < 3) nearby = nationalFallback();
  }

  // ── Regions — grouped totals, curated regional imagery.
  const regionMap = new Map();
  for (const x of enriched) {
    const region = x.place.region;
    if (!region) continue;
    const entry = regionMap.get(region) || { region, count: 0, tourCount: 0, image: null, top: null, places: [], distanceKm: Infinity };
    entry.count += 1;
    entry.tourCount += x.place.tourCount || 0;
    entry.places.push(x.place);
    if (x.s.distanceKm != null && x.s.distanceKm < entry.distanceKm) entry.distanceKm = x.s.distanceKm;
    if (!entry.top || (x.place.tourCount || 0) > (entry.top.tourCount || 0)) entry.top = x.place;
    if (!entry.image && x.place.heroImage) entry.image = x.place.heroImage;
    regionMap.set(region, entry);
  }
  const regions = [...regionMap.values()]
    .map((entry) => {
      const ranked = [...entry.places].sort(
        (a, b) => (b.tourCount || 0) - (a.tourCount || 0) || (b.avgRating || 0) - (a.avgRating || 0),
      );
      return {
        name: entry.region,
        count: entry.count,
        tourCount: entry.tourCount,
        image: regionImage(entry.region, entry.top?.heroImage || entry.image),
        slug: entry.top?.slug || null,
        topPlace: entry.top?.name || null,
        topPlaces: ranked.slice(0, 2).map((place) => place.name).filter(Boolean),
        distanceKm: Number.isFinite(entry.distanceKm) ? Math.round(entry.distanceKm) : null,
      };
    })
    .sort((a, b) => {
      // Local users see their nearest regions first; the national order is
      // supply-first, which stays the fallback for everyone else.
      if (local) {
        const ax = a.distanceKm == null ? Infinity : a.distanceKm;
        const bx = b.distanceKm == null ? Infinity : b.distanceKm;
        if (ax !== bx) return ax - bx;
      }
      return b.tourCount - a.tourCount || b.count - a.count;
    });

  // ── Moods — category entry points for the filter rail (?category=).
  const usedMoodImages = new Set();
  const moods = MOODS.map((mood) => {
    const pool = mood.key === 'cities'
      ? cities
      : places.filter((place) => matchesMood(place, mood.key));
    if (pool.length === 0) return null;
    const ranked = [...pool].sort(
      (a, b) => (b.tourCount || 0) - (a.tourCount || 0) || (b.avgRating || 0) - (a.avgRating || 0),
    );
    const withImage = ranked.find((place) => place.heroImage && !usedMoodImages.has(place.heroImage))
      || ranked.find((place) => place.heroImage);
    if (withImage?.heroImage) usedMoodImages.add(withImage.heroImage);
    return { key: mood.key, label: mood.label, count: pool.length, image: withImage?.heroImage || null };
  }).filter(Boolean);

  const cityCards = cities
    .map((place) => {
      const s = signals(place, lat, lng);
      const base = 0.40 * s.r + 0.30 * s.d + 0.20 * s.e + 0.10 * s.i;
      const w = local ? LOCATION_WEIGHT.cities : 0;
      return { place, score: w > 0 ? (1 - w) * base + w * s.p : base };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, CITY_SIZE);

  // ── Rails, in the order the page presents them. `regions` is rendered as
  // tiles by the storefront, so it stays a sibling of `rails`; an empty rail
  // is omitted rather than shown as a heading with nothing under it.
  const rowsFor = (section) => {
    if (section.kind === 'nearby') return local ? nearby : [];
    if (section.kind === 'type') return typeRails[section.key] || [];
    if (section.kind === 'curated') return curatedRails[section.key] || [];
    if (section.kind === 'ranking') return rankingRails[section.key] || [];
    return [];
  };
  const rails = SECTIONS
    .filter((section) => section.kind !== 'regions')
    .map((section) => ({ section, rows: rowsFor(section) }))
    .filter(({ rows }) => rows.length > 0)
    .map(({ section, rows }) => ({
      key: section.key,
      title: section.title,
      places: rows.map(card),
    }));

  return { rails, regions, moods, cities: cityCards.map((x) => toCard(x.place, {}, tagCtx)) };
}

async function computePlacesHome(lat, lng) {
  const [rows, tours] = await Promise.all([
    prisma.attraction.findMany({
      where: { status: 'ACTIVE' },
      select: {
        id: true,
        name: true,
        slug: true,
        town: true,
        region: true,
        category: true,
        placeType: true,
        listingGroup: true,
        primaryCategory: true,
        about: true,
        aliases: true,
        heroImage: true,
        latitude: true,
        longitude: true,
        tourCount: true,
        avgRating: true,
        reviewAvgRating: true,
        reviewCount: true,
        totalBookings: true,
        startingPrice: true,
        isFeatured: true,
        priority: true,
        createdAt: true,
        // Tripadvisor's attributed snapshot lives on the 1:1 visit-info row.
        visitInfo: {
          select: { tripadvisorRating: true, tripadvisorReviewCount: true },
        },
        // Card carousels: hero first, then the place's own gallery photos.
        media: {
          where: { kind: 'library', mappingStatus: 'matched' },
          orderBy: { sortOrder: 'asc' },
          take: 5,
          select: { url: true },
        },
      },
      orderBy: [{ tourCount: 'desc' }, { avgRating: 'desc' }],
    }),
    prisma.tour.findMany({
      where: { status: 'ACTIVE' },
      select: { title: true, description: true, tags: true, attractions: true },
    }),
  ]);

  const places = rows.filter(isAttraction);
  const cities = rows.filter((row) => row.category === 'City / Town' || row.placeType === 'Major City' || row.placeType === 'Town');
  return buildSections({ places, cities, tours, lat, lng });
}

/**
 * GET /places/home?lat=&lng=
 *
 * One cached payload for all index rails. Location buckets to ~2 km so a
 * mobile audience shares cache entries instead of creating one per GPS fix;
 * distances are computed from the bucket centre so the payload is identical
 * for everyone who shares it (error stays inside half a bucket).
 */
async function getPlacesHome({ lat = null, lng = null } = {}) {
  const hasLocation = Number.isFinite(lat) && Number.isFinite(lng);
  const bucket = (value) => Math.round(value / LOCATION_BUCKET_DEG) * LOCATION_BUCKET_DEG;
  const latBucket = hasLocation ? bucket(lat) : null;
  const lngBucket = hasLocation ? bucket(lng) : null;
  return cache.getOrSet(homeCacheKey(lat, lng), () => computePlacesHome(latBucket, lngBucket), CACHE_TTL);
}

function isCityRow(place) {
  return place.category === 'City / Town' || place.placeType === 'Major City' || place.placeType === 'Town';
}

/** Old storefront links still say `hidden-gems`; the section key is camelCase. */
const LEGACY_SORT_ALIASES = { 'hidden-gems': 'hiddenGems' };

/**
 * `section=` arrives in whatever case the link was written. Resolve it to the
 * canonical key once, then every comparison downstream is exact.
 */
const SORT_KEY_BY_LOWER = new Map([
  ...SECTION_ORDER
    .filter((key) => key !== 'regions')
    .map((key) => [key.toLowerCase(), key]),
  ['hidden-gems', 'hiddenGems'],
  ['recommended', 'recommended'],
  ['popular', 'popular'],
]);

function resolveSortKey(sort) {
  return SORT_KEY_BY_LOWER.get(String(sort || '').trim().toLowerCase()) || null;
}

/** True when `/places/search?sort=` names a rail this module can rank. */
function isPlaceSortKey(sort) {
  return resolveSortKey(sort) != null;
}

/** Section score with the same proximity blend the home rails use. */
function blendScore(key, x, local) {
  const base = sectionScore(key, x);
  const w = local ? LOCATION_WEIGHT[key] ?? 0 : 0;
  return w > 0 ? (1 - w) * base + w * x.s.p : base;
}

/**
 * Sort a flat row set the way one of the home rails does. Used by
 * /places/search?sort= so a "View all" link shows the ranked list behind the
 * rail, with the same filters: a type section returns only its own places, a
 * curated section only its signed-off slugs.
 */
function sortPlaceRows(rows, sort, opts = {}) {
  const raw = String(sort || '').trim();
  const key = resolveSortKey(raw) || LEGACY_SORT_ALIASES[raw] || raw;
  const lat = opts.lat ?? null;
  const lng = opts.lng ?? null;
  const local = isLocalToCountry(lat, lng);
  const enriched = rows.map((r) => enrichPlace(r, lat, lng));
  const byScore = (scoreFn) => (a, b) => scoreFn(b) - scoreFn(a);
  const done = (pool) => pool.map((x) => x.place);

  // Legacy names kept for old links.
  if (key === 'recommended') {
    const score = lat != null && lng != null
      ? (x) => 0.28 * x.s.q + 0.23 * x.s.d + 0.18 * x.s.e + 0.13 * x.s.r + 0.08 * x.s.i + 0.10 * x.s.p
      : (x) => 0.32 * x.s.q + 0.26 * x.s.d + 0.20 * x.s.e + 0.14 * x.s.r + 0.08 * x.s.i;
    return done(enriched.sort(byScore(score)));
  }
  if (key === 'popular') {
    return done(enriched.sort(byScore((x) => 0.40 * x.s.d + 0.30 * x.s.r + 0.20 * x.s.q + 0.10 * x.s.e)));
  }

  if (key === 'nearby') {
    // Distance is the whole point of this sort. Without a fix every row's
    // distance is null, and ordering by quality would dress an unrelated list
    // as "nearest" — return nothing instead so the caller shows a location
    // prompt rather than a lie.
    if (!local) return [];
    return done(enriched.sort(
      (a, b) => (a.s.distanceKm ?? Infinity) - (b.s.distanceKm ?? Infinity) || b.s.q - a.s.q,
    ));
  }

  if (key === 'hiddenGems') {
    return done(enriched
      .filter((x) => !isCityRow(x.place))
      .filter((x) => (x.place.tourCount || 0) <= 8)
      .filter((x) => !MAJOR_CITIES.has(normalize(x.place.town)))
      .sort(byScore((x) => blendScore(key, x, local))));
  }

  if (isCuratedSection(key)) {
    const order = new Map(curatedSlugs(key).map((slug, index) => [slug, index]));
    return done(enriched
      .filter((x) => isInCurated(key, x.place.slug))
      .sort((a, b) => (order.get(a.place.slug) ?? 999) - (order.get(b.place.slug) ?? 999)));
  }

  if (isTypeSection(key)) {
    return done(enriched
      .filter((x) => x.section === key)
      .sort(byScore((x) => blendScore(key, x, local))));
  }

  if (SECTION_SCORE[key]) {
    return done(enriched.sort(byScore((x) => blendScore(key, x, local))));
  }

  return rows;
}

module.exports = {
  getPlacesHome,
  buildSections,
  pickDiverse,
  signals,
  normalize,
  sortPlaceRows,
  isPlaceSortKey,
  isLocalToCountry,
  homeCacheKey,
  GHANA_BBOX,
  LOCATION_WEIGHT,
  PROXIMITY_SCALE_KM,
  LOCATION_BUCKET_DEG,
};
