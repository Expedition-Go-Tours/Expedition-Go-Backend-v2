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
const { MOODS, matchesMood, computePlaceTags } = require('./placeMoods');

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

const FAMILY_PATTERN = /\b(park|parks|garden|gardens|beach|beaches|museum|museums|wildlife|zoo|aquarium|lake|nature|family|playground|resort)\b/i;
const FAMILY_EXCLUDE = /\b(bar|bars|club|clubs|nightlife|party|pub|casino|adult|adults only)\b/i;
const FAMILY_TOUR_PATTERN = /\b(family|kid|kids|child|children|child-friendly|family-friendly)\b/i;
const SCENIC_PATTERN = /\b(waterfall|waterfalls|falls|lake|mountain|mountains|beach|beaches|coast|coastal|forest|rainforest|river|garden|gardens|national park|viewpoint|hill|hills|island|lagoon|volta|scenic)\b/i;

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
  const p = distanceKm == null ? 0.5 : clamp01(1 - distanceKm / 50);
  return { q, d, r, e, i, p, distanceKm };
}

function quantile(values, q) {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
}

function toCard(place, extra = {}, tagCtx = {}) {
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
    about: place.about,
    category: place.category,
    tourCount: place.tourCount || 0,
    avgRating: place.avgRating,
    startingPrice: place.startingPrice,
    tags: computePlaceTags(place, tagCtx),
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
    const family = familyScore(place, familyShareFor(place));
    const scenic = scenicScore(place);
    return { place, s, family, scenic };
  });

  const tagCtx = (() => {
    const all = [...places, ...cities];
    return {
      bookingsP90: quantile(all.map((p) => p.totalBookings || 0), 0.9),
      tourCountP90: quantile(all.map((p) => p.tourCount || 0), 0.9),
    };
  })();

  // 1. Recommended — quality-led, editorially balanced, location-aware.
  const recommended = pickDiverse(
    [...enriched].sort((a, b) => {
      const score = (x) => (lat != null && lng != null
        ? 0.28 * x.s.q + 0.23 * x.s.d + 0.18 * x.s.e + 0.13 * x.s.r + 0.08 * x.s.i + 0.10 * x.s.p
        : 0.32 * x.s.q + 0.26 * x.s.d + 0.20 * x.s.e + 0.14 * x.s.r + 0.08 * x.s.i);
      return score(b) - score(a);
    }),
    RAIL_SIZE,
    2,
  );

  // 2. Popular — what people actually book.
  const popular = [...enriched]
    .sort((a, b) => {
      const score = (x) => 0.40 * x.s.d + 0.30 * x.s.r + 0.20 * x.s.q + 0.10 * x.s.e;
      return score(b) - score(a);
    })
    .slice(0, RAIL_SIZE);

  // 3. Hidden gems — strong rating, small but real supply, outside the capitals.
  const hiddenGems = pickDiverse(
    enriched
      .filter((x) => (x.place.avgRating || 0) >= 4.3)
      .filter((x) => (x.place.tourCount || 0) >= 1 && (x.place.tourCount || 0) <= 8)
      .filter((x) => !MAJOR_CITIES.has(normalize(x.place.town)))
      .sort((a, b) => {
        const score = (x) => 0.45 * x.s.q + 0.25 * x.s.i + 0.20 * (1 - x.s.d) + 0.10 * x.s.e;
        return score(b) - score(a);
      }),
    RAIL_SIZE,
    1,
  );

  // 4. Family-friendly — category classifier + tour family signals.
  const family = enriched
    .filter((x) => x.family > 0)
    .sort((a, b) => {
      const score = (x) => 0.35 * x.s.q + 0.25 * x.family + 0.20 * x.s.r + 0.10 * x.s.i + 0.10 * x.s.e;
      return score(b) - score(a);
    })
    .slice(0, RAIL_SIZE);

  // 5. Scenic — image-led, landscape keywords.
  const scenic = enriched
    .filter((x) => x.place.heroImage && x.scenic > 0)
    .sort((a, b) => {
      const score = (x) => 0.35 * x.s.i + 0.30 * x.s.q + 0.20 * x.scenic + 0.15 * x.s.r;
      return score(b) - score(a);
    })
    .slice(0, RAIL_SIZE);

  // 6. Nearby — distance first, quality as the tie-break. Radius widens only
  // when the close ring cannot fill the rail. Without a location (or with too
  // few close results) fall back to the national shortlist so the section —
  // and its Top Attractions card UI — is never missing from the page.
  // Nearby mixes place hubs (cities/towns) with attractions, which is what the
  // section is for: somewhere to stay plus something to see.
  const enrichedCities = cities.map((place) => ({
    place,
    s: signals(place, lat, lng),
    family: 0,
    scenic: 0,
  }));
  const nearbyPool = [...enriched, ...enrichedCities];

  const nationalFallback = () => {
    const score = (x) => 0.45 * x.s.q + 0.30 * x.s.i + 0.15 * x.s.r + 0.10 * x.s.e;
    const rank = (rows) => [...rows].sort((a, b) => score(b) - score(a));
    const attractions = rank(enriched);
    const towns = rank(enrichedCities);
    const mixed = [];
    for (let i = 0; i < Math.max(attractions.length, towns.length); i += 1) {
      if (attractions[i]) mixed.push(attractions[i]);
      if (towns[i]) mixed.push(towns[i]);
    }
    return pickDiverse(mixed, RAIL_SIZE, 2);
  };

  let nearby = [];
  if (lat != null && lng != null) {
    const withDistance = nearbyPool.filter((x) => x.s.distanceKm != null);
    const close = withDistance.filter((x) => x.s.distanceKm <= 50);
    const pool = close.length >= 6 ? close : withDistance.filter((x) => x.s.distanceKm <= 150);
    nearby = pool
      .sort((a, b) => a.s.distanceKm - b.s.distanceKm || b.s.q - a.s.q)
      .slice(0, RAIL_SIZE);
    if (nearby.length < 3) nearby = nationalFallback();
  } else {
    nearby = nationalFallback();
  }

  // 7. Cities and towns.
  const cityCards = cities
    .map((place) => {
      const s = signals(place, lat, lng);
      return { place, score: 0.40 * s.r + 0.30 * s.d + 0.20 * s.e + 0.10 * s.i };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, CITY_SIZE);

  // 8. Regions — grouped totals, one representative image per region.
  const regionMap = new Map();
  for (const x of enriched) {
    const region = x.place.region;
    if (!region) continue;
    const entry = regionMap.get(region) || {
      region,
      count: 0,
      tourCount: 0,
      image: null,
      top: null,
      places: [],
    };
    entry.count += 1;
    entry.tourCount += x.place.tourCount || 0;
    entry.places.push(x.place);
    if (!entry.top || (x.place.tourCount || 0) > (entry.top.tourCount || 0)) entry.top = x.place;
    if (!entry.image && x.place.heroImage) entry.image = x.place.heroImage;
    regionMap.set(region, entry);
  }
  const regions = [...regionMap.values()]
    .map((entry) => {
      const ranked = [...entry.places].sort(
        (a, b) => (b.tourCount || 0) - (a.tourCount || 0)
          || (b.avgRating || 0) - (a.avgRating || 0),
      );
      return {
        name: entry.region,
        count: entry.count,
        tourCount: entry.tourCount,
        // Curated regional photography beats a place's stock fallback (snow in
        // Volta, a beach in Ashanti) at card size.
        image: regionImage(entry.region, entry.top?.heroImage || entry.image),
        slug: entry.top?.slug || null,
        topPlace: entry.top?.name || null,
        topPlaces: ranked.slice(0, 2).map((place) => place.name).filter(Boolean),
      };
    })
    .sort((a, b) => b.tourCount - a.tourCount || b.count - a.count);

  // 9. Moods — one card per entry point, with the count and a representative
  // image from the catalogue so the counts always match ?category= results.
  const usedMoodImages = new Set();
  const moods = MOODS.map((mood) => {
    const pool = mood.key === 'cities'
      ? cities
      : places.filter((place) => matchesMood(place, mood.key));
    if (pool.length === 0) return null;
    const ranked = [...pool].sort(
      (a, b) => (b.tourCount || 0) - (a.tourCount || 0)
        || (b.avgRating || 0) - (a.avgRating || 0),
    );
    // Prefer an image no other mood card is already using, so the rail does
    // not show the same castle photo three times.
    const withImage = ranked.find((place) => place.heroImage && !usedMoodImages.has(place.heroImage))
      || ranked.find((place) => place.heroImage);
    if (withImage?.heroImage) usedMoodImages.add(withImage.heroImage);
    return {
      key: mood.key,
      label: mood.label,
      count: pool.length,
      image: withImage?.heroImage || null,
    };
  }).filter(Boolean);

  return {
    moods,
    recommended: recommended.map((x) => toCard(x.place, { distanceKm: x.s.distanceKm }, tagCtx)),
    popular: popular.map((x) => toCard(x.place, { distanceKm: x.s.distanceKm }, tagCtx)),
    hiddenGems: hiddenGems.map((x) => toCard(x.place, { distanceKm: x.s.distanceKm }, tagCtx)),
    family: family.map((x) => toCard(x.place, { distanceKm: x.s.distanceKm }, tagCtx)),
    scenic: scenic.map((x) => toCard(x.place, { distanceKm: x.s.distanceKm }, tagCtx)),
    nearby: nearby.map((x) => toCard(x.place, { distanceKm: x.s.distanceKm }, tagCtx)),
    cities: cityCards.map((x) => toCard(x.place, {}, tagCtx)),
    regions,
  };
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
 * One cached payload for all eight index rails. Location buckets to ~5km so a
 * mobile audience shares cache entries instead of creating one per GPS fix.
 */
async function getPlacesHome({ lat = null, lng = null } = {}) {
  const hasLocation = Number.isFinite(lat) && Number.isFinite(lng);
  const latBucket = hasLocation ? Math.round(lat * 20) / 20 : null;
  const lngBucket = hasLocation ? Math.round(lng * 20) / 20 : null;
  const key = `hp:places:home:${latBucket ?? 'global'}:${lngBucket ?? 'global'}`;
  return cache.getOrSet(key, () => computePlacesHome(latBucket, lngBucket), CACHE_TTL);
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

module.exports = { getPlacesHome, buildSections, pickDiverse, signals, normalize, sortPlaceRows };
