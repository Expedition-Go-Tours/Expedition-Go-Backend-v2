/**
 * Places home — the eight sections behind the storefront's Places index.
 *
 * Mirrors the tour homepage's section architecture: every rail is a scored,
 * cached slice of the catalogue rather than a raw database page. The signals
 * are the ones the Attraction row already carries (rating, bookings, tour
 * count, editorial priority, imagery) plus a location-aware nearby rail.
 *
 * All copy/taxonomy rules live here so the storefront only renders.
 */

const prisma = require('./prismaClient');
const cache = require('./cacheHelper');
const { haversineKm } = require('./locationGeo');
const { MOODS, matchesMood, computePlaceTags, computeCardChips } = require('./placeMoods');

const CACHE_TTL = 600;
const RAIL_SIZE = 10;
const CITY_SIZE = 12;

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
  popular: 0.10,
  hiddenGems: 0.15,
  history: 0.12,
  nature: 0.12,
  trending: 0.08,
  free: 0.12,
  mostLoved: 0.10,
  newlyAdded: 0.05,
  family: 0.12,
  photography: 0.12,
  localFavourites: 0.15,
  explore: 0.12,
  different: 0.10,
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

/** Stable cache key for a fix; coords inside one bucket share one payload. */
function homeCacheKey(lat, lng) {
  const hasLocation = Number.isFinite(lat) && Number.isFinite(lng);
  const bucket = (value) => (Math.round(value / LOCATION_BUCKET_DEG) * LOCATION_BUCKET_DEG).toFixed(3);
  return `hp:places:home:${hasLocation ? bucket(lat) : 'global'}:${hasLocation ? bucket(lng) : 'global'}`;
}

const FAMILY_PATTERN = /\b(park|parks|garden|gardens|beach|beaches|museum|museums|wildlife|zoo|aquarium|lake|nature|family|playground|resort)\b/i;
const FAMILY_EXCLUDE = /\b(bar|bars|club|clubs|nightlife|party|pub|casino|adult|adults only)\b/i;
const FAMILY_TOUR_PATTERN = /\b(family|kid|kids|child|children|child-friendly|family-friendly)\b/i;
const SCENIC_PATTERN = /\b(waterfall|waterfalls|falls|lake|mountain|mountains|beach|beaches|coast|coastal|forest|rainforest|river|garden|gardens|national park|viewpoint|hill|hills|island|lagoon|volta|scenic)\b/i;

// Editorial taxonomy classifiers. Each scores 0..1 from how strongly a place's
// category + name + about match the theme. Two-or-more keyword hits saturate.
const HISTORY_PATTERN = /\b(castle|castles|fort|forts|museum|museums|memorial|mosque|mosques|palace|heritage|lighthouse|lighthouses|mausoleum|monument|temple|shrine|cathedral|basilica|slave|history|historic|colonial|trading|craft market|culture|cultural|landmark|gate|arch|monastery|tomb|kente|palace museum|prempeh|mystic stone|defence wall)\b/i;
const NATURE_PATTERN = /\b(national park|park|parks|waterfall|waterfalls|falls|forest|rainforest|wildlife|reserve|garden|gardens|botanical|beach|beaches|lagoon|lake|river|mountain|mountains|hill|hills|canopy|sanctuary|safari|nature|rapids|spring|island|coast|coastal|hippo|crocodile|elephant|bird|baobab|grove|wetland|delta|valley|falls)\b/i;
const FREE_PATTERN = /\b(market|markets|landmark|bridge|square|street|neighbourhood|neighborhood|beach|beaches|monument|gate|arch|statue|lighthouse|mosque|cathedral|basilica|shrine|garden|gardens|park|parks|walkway|fountain|plaza|town|village|cemetery|mausoleum)\b/i;
const LOCAL_PATTERN = /\b(market|markets|craft|artisan|weaving|pottery|textile|kente|bead|beads|fishing|fisher|village|community|street food|food|drum|dance|clan|chief|festival|herbal|spice|shea|carving|carpentry|smith|dyeing)\b/i;
const DIFFERENT_PATTERN = /\b(mystic stone|stilt village|crocodile pond|defence wall|sacred|grove|eco village|slave wells|baobab|cave|caves|salt|ostrich|hippo|weaving|dyeing|shea|witch|camp|mushroom|snail|surf|raceway|zip|canopy walk|hammock|floating)\b/i;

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

function signals(place, lat, lng) {
  const q = place.avgRating ? clamp01(place.avgRating / 5) : 0.35;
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
  return {
    id: place.id,
    name: place.name,
    slug: place.slug,
    type: place.placeType === 'Major City'
      ? 'city'
      : place.placeType === 'Town' || place.category === 'City / Town'
        ? 'town'
        : 'attraction',
    city: place.category === 'City / Town' ? place.name : place.town,
    town: place.town,
    region: place.region,
    lat: place.latitude,
    lng: place.longitude,
    image: place.heroImage,
    photos,
    about: place.about,
    category: place.category,
    tourCount: place.tourCount || 0,
    avgRating: place.avgRating,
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

function buildSections({ places, cities, tours, lat, lng }) {
  const familyShareFor = buildFamilyIndex(tours);
  const enriched = places.map((place) => {
    const s = signals(place, lat, lng);
    return {
      place,
      s,
      family: familyScore(place, familyShareFor(place)),
      scenic: scenicScore(place),
      history: classifierScore(place, HISTORY_PATTERN),
      nature: classifierScore(place, NATURE_PATTERN),
      free: classifierScore(place, FREE_PATTERN),
      local: classifierScore(place, LOCAL_PATTERN),
      different: classifierScore(place, DIFFERENT_PATTERN),
      recency: recencyScore(place),
    };
  });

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

  // ── 1. Top Attractions — editorial quality + rating + supply, region-diverse.
  const topAttractions = pickDiverse(
    [...enriched].sort(byScore(locate('topAttractions', (x) => 0.30 * x.s.q + 0.25 * x.s.e + 0.20 * x.s.r + 0.15 * x.s.d + 0.10 * x.s.i))),
    RAIL_SIZE, 2,
  );

  // ── 2. Popular — demand + supply + rating.
  const popular = [...enriched]
    .sort(byScore(locate('popular', (x) => 0.40 * x.s.d + 0.30 * x.s.r + 0.20 * x.s.q + 0.10 * x.s.e)))
    .slice(0, RAIL_SIZE);

  // ── 3. Hidden Gems — strong rating, small but real supply, outside capitals.
  const hiddenGems = pickDiverse(
    enriched
      .filter((x) => (x.place.avgRating || 0) >= 4.2)
      .filter((x) => (x.place.tourCount || 0) <= 8)
      .filter((x) => !MAJOR_CITIES.has(normalize(x.place.town)))
      .sort(byScore(locate('hiddenGems', (x) => 0.45 * x.s.q + 0.25 * x.s.i + 0.20 * (1 - x.s.d) + 0.10 * x.s.e))),
    RAIL_SIZE, 1,
  );

  // ── 4. Historical & Cultural Landmarks — theme classifier.
  const history = enriched
    .filter((x) => x.history > 0)
    .sort(byScore(locate('history', (x) => 0.35 * x.s.q + 0.25 * x.history + 0.20 * x.s.e + 0.10 * x.s.r + 0.10 * x.s.i)))
    .slice(0, RAIL_SIZE);

  // ── 5. Explore Nature & Wildlife — theme classifier.
  const nature = enriched
    .filter((x) => x.nature > 0)
    .sort(byScore(locate('nature', (x) => 0.30 * x.s.q + 0.25 * x.nature + 0.20 * x.s.r + 0.15 * x.s.i + 0.10 * x.s.e)))
    .slice(0, RAIL_SIZE);

  // ── 6. Nearby — distance first; national fallback keeps it non-empty.
  const enrichedCities = cities.map((place) => ({
    place, s: signals(place, lat, lng), family: 0, scenic: 0,
    history: 0, nature: 0, free: 0, local: 0, different: 0, recency: 0,
  }));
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
  } else {
    nearby = nationalFallback();
  }

  // ── 7. Trending — recently active + supply + rating (momentum proxy).
  const trending = enriched
    .sort(byScore(locate('trending', (x) => 0.35 * x.s.r + 0.25 * x.recency + 0.20 * x.s.q + 0.20 * x.s.d)))
    .slice(0, RAIL_SIZE);

  // ── 8. Free Places — free-entry classifier, quality-ordered.
  const free = enriched
    .filter((x) => x.free > 0)
    .sort(byScore(locate('free', (x) => 0.35 * x.s.q + 0.25 * x.free + 0.20 * x.s.e + 0.10 * x.s.r + 0.10 * x.s.i)))
    .slice(0, RAIL_SIZE);

  // ── 9. Most Loved — highest rating, rating then supply.
  const mostLoved = enriched
    .filter((x) => (x.place.avgRating || 0) >= 4)
    .sort(byScore(locate('mostLoved', (x) => 0.60 * x.s.q + 0.20 * x.s.r + 0.10 * x.s.d + 0.10 * x.s.e)))
    .slice(0, RAIL_SIZE);

  // ── 10. Newly Added — newest first, quality tie-break.
  const newlyAdded = [...enriched]
    .sort(byScore(locate('newlyAdded', (x) => 0.60 * x.recency + 0.20 * x.s.q + 0.20 * x.s.e)))
    .slice(0, RAIL_SIZE);

  // ── 11. Perfect for Families — category + tour family signals.
  const family = enriched
    .filter((x) => x.family > 0)
    .sort(byScore(locate('family', (x) => 0.35 * x.s.q + 0.25 * x.family + 0.20 * x.s.r + 0.10 * x.s.i + 0.10 * x.s.e)))
    .slice(0, RAIL_SIZE);

  // ── 13. Beautiful Places for Photography — image-led, landscape keywords.
  const photography = enriched
    .filter((x) => x.place.heroImage && x.scenic > 0)
    .sort(byScore(locate('photography', (x) => 0.35 * x.s.i + 0.30 * x.s.q + 0.20 * x.scenic + 0.15 * x.s.r)))
    .slice(0, RAIL_SIZE);

  // ── 14. Recommended by Locals — local-culture classifier.
  const localFavourites = enriched
    .filter((x) => x.local > 0)
    .sort(byScore(locate('localFavourites', (x) => 0.35 * x.s.q + 0.25 * x.local + 0.20 * x.s.e + 0.10 * x.s.r + 0.10 * x.s.i)))
    .slice(0, RAIL_SIZE);

  // ── 15. Places Worth Exploring — diverse quality fallback (not already top).
  const topIds = new Set(topAttractions.map((x) => x.place.id));
  const explore = pickDiverse(
    enriched
      .filter((x) => !topIds.has(x.place.id))
      .sort(byScore(locate('explore', (x) => 0.35 * x.s.q + 0.25 * x.s.e + 0.20 * x.s.r + 0.10 * x.s.i + 0.10 * x.s.d))),
    RAIL_SIZE, 2,
  );

  // ── 16. Discover Something Different — off-beat classifier, region-diverse.
  const different = pickDiverse(
    enriched
      .filter((x) => x.different > 0)
      .sort(byScore(locate('different', (x) => 0.35 * x.different + 0.25 * x.s.q + 0.20 * x.s.e + 0.10 * x.s.r + 0.10 * x.s.i))),
    RAIL_SIZE, 1,
  );

  // ── Regions (section 12) — grouped totals, curated regional imagery.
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

  // Ordered rails, one per requested section header (regions is rendered as
  // tiles by the storefront, so it stays a sibling of `rails`).
  const rails = [
    { key: 'topAttractions', title: 'Top Attractions in Ghana', places: topAttractions.map(card) },
    { key: 'popular', title: 'Popular Places to Visit', places: popular.map(card) },
    { key: 'hiddenGems', title: 'Discover Hidden Gems', places: hiddenGems.map(card) },
    { key: 'history', title: 'Historical & Cultural Landmarks', places: history.map(card) },
    { key: 'nature', title: 'Explore Nature & Wildlife', places: nature.map(card) },
    { key: 'nearby', title: 'Places Nearby', places: nearby.map(card) },
    { key: 'trending', title: 'Trending Places', places: trending.map(card) },
    { key: 'free', title: 'Free Places to Explore', places: free.map(card) },
    { key: 'mostLoved', title: 'Most Loved by Travellers', places: mostLoved.map(card) },
    { key: 'newlyAdded', title: 'Newly Added Places', places: newlyAdded.map(card) },
    { key: 'family', title: 'Perfect for Families', places: family.map(card) },
    { key: 'photography', title: 'Beautiful Places for Photography', places: photography.map(card) },
    { key: 'localFavourites', title: 'Recommended by Locals', places: localFavourites.map(card) },
    { key: 'explore', title: 'Places Worth Exploring', places: explore.map(card) },
    { key: 'different', title: 'Discover Something Different', places: different.map(card) },
  ];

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
        about: true,
        aliases: true,
        heroImage: true,
        latitude: true,
        longitude: true,
        tourCount: true,
        avgRating: true,
        totalBookings: true,
        startingPrice: true,
        isFeatured: true,
        priority: true,
        createdAt: true,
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

/**
 * Sort a flat row set the way one of the home rails does. Used by
 * /places/search?sort= so a "View all" link shows the full ranked list.
 */
function sortPlaceRows(rows, sort, opts = {}) {
  const lat = opts.lat ?? null;
  const lng = opts.lng ?? null;
  const enriched = rows.map((r) => ({ place: r, s: signals(r, lat, lng) }));
  const score = {
    recommended: (x) => (lat != null && lng != null
      ? 0.28 * x.s.q + 0.23 * x.s.d + 0.18 * x.s.e + 0.13 * x.s.r + 0.08 * x.s.i + 0.10 * x.s.p
      : 0.32 * x.s.q + 0.26 * x.s.d + 0.20 * x.s.e + 0.14 * x.s.r + 0.08 * x.s.i),
    popular: (x) => 0.40 * x.s.d + 0.30 * x.s.r + 0.20 * x.s.q + 0.10 * x.s.e,
    'hidden-gems': (x) => 0.45 * x.s.q + 0.25 * x.s.i + 0.20 * (1 - x.s.d) + 0.10 * x.s.e,
    nearby: (x) => (x.s.distanceKm == null ? x.s.q : -x.s.distanceKm),
  }[sort];

  if (!score) return rows;
  let pool = enriched;
  if (sort === 'hidden-gems') {
    pool = enriched.filter((x) => {
      const rating = x.place.avgRating || 0;
      const tours = x.place.tourCount || 0;
      return rating >= 4.5 && tours >= 1 && tours <= 6 && !isCityRow(x.place);
    });
  }
  return pool.sort((a, b) => score(b) - score(a)).map((x) => x.place);
}

module.exports = {
  getPlacesHome,
  buildSections,
  pickDiverse,
  signals,
  normalize,
  sortPlaceRows,
  isLocalToCountry,
  homeCacheKey,
  GHANA_BBOX,
  LOCATION_WEIGHT,
  PROXIMITY_SCALE_KM,
  LOCATION_BUCKET_DEG,
};
