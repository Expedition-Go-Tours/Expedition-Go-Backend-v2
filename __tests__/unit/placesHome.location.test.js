const {
  buildSections,
  signals,
  isLocalToCountry,
  homeCacheKey,
  sortPlaceRows,
  isPlaceSortKey,
  GHANA_BBOX,
  LOCATION_WEIGHT,
  PROXIMITY_SCALE_KM,
} = require('../../src/core/services/placesHome');

const CLOUD = 'https://res.cloudinary.com/demo/image/upload/v1/places/sample.jpg';

/** Minimal Attraction row for buildSections (neutral copy: no theme matches). */
function place(overrides = {}) {
  return {
    id: 'p',
    name: 'Place',
    slug: 'place',
    town: 'Town',
    region: 'Region',
    category: 'Attraction',
    placeType: 'Attraction',
    about: 'A place worth visiting.',
    aliases: null,
    heroImage: CLOUD,
    latitude: null,
    longitude: null,
    tourCount: 0,
    avgRating: null,
    totalBookings: 0,
    startingPrice: null,
    isFeatured: false,
    priority: 'Standard',
    createdAt: new Date('2020-01-01'),
    media: [],
    ...overrides,
  };
}

// Kumasi: far from the Central-region user used in the "localized" cases.
const FAR = place({
  id: 'far',
  name: 'Ashanti Fort',
  slug: 'ashanti-fort',
  town: 'Kumasi',
  region: 'Ashanti',
  category: 'Castle and museum',
  latitude: 6.6885,
  longitude: -1.6244,
  avgRating: 4.8,
  tourCount: 11,
  totalBookings: 250,
  isFeatured: true,
  priority: 'High',
});

// Elmina: the localized user stands here (~0 km).
const NEAR = place({
  id: 'near',
  name: 'Elmina Castle',
  slug: 'elmina-castle',
  town: 'Elmina',
  region: 'Central',
  category: 'Castle and museum',
  latitude: 5.0846,
  longitude: -1.3509,
  avgRating: 4.8,
  tourCount: 7,
  totalBookings: 6,
  isFeatured: true,
});

const ACCRA = place({
  id: 'accra',
  name: 'Accra',
  slug: 'accra',
  town: 'Accra',
  region: 'Greater Accra',
  category: 'City / Town',
  placeType: 'Major City',
  latitude: 5.6037,
  longitude: -0.187,
  avgRating: 4.6,
  tourCount: 20,
});

const ATTRIBUTIONS = { lat: 5.0846, lng: -1.3509 }; // standing in Elmina

function sections(lat, lng) {
  return buildSections({
    places: [FAR, NEAR],
    cities: [ACCRA],
    tours: [],
    lat,
    lng,
  });
}

function rail(home, key) {
  return home.rails.find((r) => r.key === key).places.map((p) => p.id);
}

describe('placesHome — location awareness', () => {
  describe('isLocalToCountry', () => {
    it('accepts a fix inside Ghana and rejects one abroad or missing', () => {
      expect(isLocalToCountry(5.6, -0.19)).toBe(true);
      expect(isLocalToCountry(51.5, -0.12)).toBe(false); // London
      expect(isLocalToCountry(-33.9, 18.4)).toBe(false); // Cape Town
      expect(isLocalToCountry(null, null)).toBe(false);
      expect(isLocalToCountry(NaN, 1)).toBe(false);
      expect(isLocalToCountry(GHANA_BBOX.minLat, GHANA_BBOX.minLng)).toBe(true);
    });
  });

  describe('proximity signal', () => {
    it('decays smoothly and is neutral without a fix or coordinates', () => {
      const here = signals(FAR, FAR.latitude, FAR.longitude);
      expect(here.p).toBe(1);

      const atScale = signals({ ...FAR, latitude: 5.0846 + PROXIMITY_SCALE_KM / 111.32, longitude: -1.3509 }, ATTRIBUTIONS.lat, ATTRIBUTIONS.lng);
      expect(atScale.p).toBeGreaterThan(0.45);
      expect(atScale.p).toBeLessThan(0.55);

      const noUserFix = signals(FAR, null, null);
      expect(noUserFix.p).toBe(0.5);
      expect(noUserFix.distanceKm).toBeNull();

      const noPlaceCoords = signals({ ...FAR, latitude: null, longitude: null }, ATTRIBUTIONS.lat, ATTRIBUTIONS.lng);
      expect(noPlaceCoords.p).toBe(0.5);
      expect(noPlaceCoords.distanceKm).toBeNull();
    });
  });

  describe('national mode (no fix)', () => {
    const home = sections(null, null);

    it('keeps the supply-led national order', () => {
      expect(rail(home, 'topAttractions')).toEqual(['far', 'near']);
      expect(rail(home, 'travellersFavourites')).toEqual(['far', 'near']);
    });

    it('orders regions by supply and returns no distances', () => {
      expect(home.regions.map((r) => r.name)).toEqual(['Ashanti', 'Central']);
      expect(home.regions.every((r) => r.distanceKm === null)).toBe(true);
    });

    it('omits the nearby rail rather than dressing a national list as nearby', () => {
      expect(home.rails.some((r) => r.key === 'nearby')).toBe(false);
    });
  });

  describe('localized mode (user standing in Elmina)', () => {
    const home = sections(ATTRIBUTIONS.lat, ATTRIBUTIONS.lng);

    it('re-ranks quality-led rails toward the nearby place', () => {
      // topAttractions: base gap (0.08) is inside the proximity pull (0.12).
      expect(rail(home, 'topAttractions')[0]).toBe('near');
      // travellersFavourites: rating-led, same flip.
      expect(rail(home, 'travellersFavourites')[0]).toBe('near');
    });

    it('keeps demand-led rails demand-led', () => {
      // The legacy popular sort still weighs bookings heaviest.
      const rows = [{ id: 'far', ...FAR, totalBookings: 250 }, { id: 'near', ...NEAR, totalBookings: 6 }];
      const sorted = sortPlaceRows(rows, 'popular', ATTRIBUTIONS);
      expect(sorted[0].id).toBe('far');
    });

    it('distance-sorts the nearby rail once enough places are in range', () => {
      const near2 = place({ id: 'near2', name: 'Cape Coast Castle', slug: 'cape-coast-castle', latitude: 5.1036, longitude: -1.2421, tourCount: 1 });
      const near3 = place({ id: 'near3', name: 'Kakum National Park', slug: 'kakum-national-park', latitude: 5.35, longitude: -1.38, tourCount: 1 });
      const home3 = buildSections({
        places: [FAR, NEAR, near2, near3],
        cities: [],
        tours: [],
        ...ATTRIBUTIONS,
      });
      expect(rail(home3, 'nearby')[0]).toBe('near');
      expect(home3.rails.find((r) => r.key === 'nearby').places[0].distanceKm).toBe(0);
    });

    it('falls back to the national mix when fewer than three places are in range', () => {
      // Only NEAR and ACCRA sit inside 150 km here.
      expect(rail(home, 'nearby')[0]).toBe('far');
    });

    it('orders regions by the nearest place in each', () => {
      expect(home.regions[0].name).toBe('Central');
      expect(home.regions[0].distanceKm).toBe(0);
      expect(home.regions.map((r) => r.name)).toContain('Ashanti');
    });
  });

  describe('outside-Ghana fix', () => {
    const home = sections(51.5, -0.12); // London

    it('behaves exactly like the national payload', () => {
      expect(rail(home, 'topAttractions')).toEqual(['far', 'near']);
      expect(home.rails.some((r) => r.key === 'nearby')).toBe(false);
      expect(home.regions.map((r) => r.name)).toEqual(['Ashanti', 'Central']);
    });
  });

  describe('nearby thresholds', () => {
    it('widens to 150 km when fewer than six places are close, and falls back nationally when empty', () => {
      // A single place 120 km away: outside the 50 km ring, inside the widen ring.
      const mid = place({ id: 'mid', latitude: 5.0846 + 120 / 111.32, longitude: -1.3509, tourCount: 2 });
      const one = buildSections({ places: [mid], cities: [], tours: [], lat: ATTRIBUTIONS.lat, lng: ATTRIBUTIONS.lng });
      expect(rail(one, 'nearby')).toContain('mid');

      // Nothing within 150 km: the national quality mix takes over.
      const far = buildSections({ places: [FAR], cities: [], tours: [], lat: 4.9, lng: 0.5 });
      expect(rail(far, 'nearby')).toEqual(['far']);
      expect(far.rails.find((r) => r.key === 'nearby').places[0].distanceKm).toBeGreaterThan(150);
    });
  });

  describe('cache keying', () => {
    it('shares one payload per ~2 km bucket and keeps a global key without a fix', () => {
      expect(homeCacheKey(5.0846, -1.3509)).toBe(homeCacheKey(5.0895, -1.352));
      expect(homeCacheKey(5.0846, -1.3509)).not.toBe(homeCacheKey(5.14, -1.3509));
      expect(homeCacheKey(null, null)).toContain('global');
    });
  });

  describe('location weight table', () => {
    it('is bounded and never overrides nearby, which is distance-first', () => {
      expect(LOCATION_WEIGHT.nearby).toBeUndefined();
      for (const weight of Object.values(LOCATION_WEIGHT)) {
        expect(weight).toBeGreaterThan(0);
        expect(weight).toBeLessThanOrEqual(0.2);
      }
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────
// The 21-section Places index: order, exclusivity, reuse cap and card fields.
// ─────────────────────────────────────────────────────────────────────────
const PROTOTYPE_RAIL_KEYS = [
  'nearby',
  'topAttractions',
  'trending',
  'beaches',
  'heritage',
  'nature',
  'waterfalls',
  'hiddenGems',
  'adventure',
  'family',
  'museums',
  'markets',
  'parks',
  'nightlife',
  'romantic',
  'free',
  'picturePerfect',
  'localFavourites',
  'travellersFavourites',
  'newlyAdded',
];

/** One place per themed rail, plus enough rows that the ranking cap holds. */
const REPRESENTATIVES = [
  place({ id: 'kakum', name: 'Kakum National Park', slug: 'kakum-national-park', category: 'Nature & Wildlife' }),
  place({ id: 'wli', name: 'Wli Waterfalls', slug: 'wli-waterfalls', category: 'Nature & Wildlife' }),
  place({ id: 'lake', name: 'Lake Bosumtwi', slug: 'lake-bosumtwi', category: 'Nature & Wildlife' }),
  place({ id: 'aburi', name: 'Aburi Botanical Gardens', slug: 'aburi-botanical-gardens', category: 'Nature & Wildlife' }),
  place({ id: 'castle', name: 'Cape Coast Castle', slug: 'cape-coast-castle', category: 'Heritage & History' }),
  place({ id: 'museum', name: 'National Museum of Ghana', slug: 'national-museum-of-ghana', category: 'Heritage & History' }),
  place({ id: 'makola', name: 'Makola Market', slug: 'makola-market', category: 'Arts, Crafts & Culture' }),
  place({ id: 'beach', name: 'Busua Beach', slug: 'busua-beach', category: 'Beaches & Waterfronts' }),
  place({ id: 'zipline', name: 'Paintball Aburi', slug: 'paintball-aburi', category: 'Family & Recreation' }),
  place({ id: 'fun', name: 'Family World Park', slug: 'family-world-park', category: 'Family & Recreation' }),
  place({ id: 'cinema', name: 'Silverbird Cinemas Accra Mall', slug: 'silverbird-cinemas-accra-mall', category: 'Family & Recreation' }),
];

function catalogue(size = 40) {
  const generated = Array.from({ length: size }, (_, i) => place({
    id: `p${i}`,
    name: `Place ${i}`,
    slug: `place-${i}`,
    region: ['Central', 'Ashanti', 'Volta', 'Greater Accra'][i % 4],
    town: ['Elmina', 'Kumasi', 'Ho', 'Accra'][i % 4],
    latitude: 5.0 + (i % 9) * 0.1,
    longitude: -1.3 + (i % 7) * 0.1,
    tourCount: i % 5,
    avgRating: 4 + (i % 10) / 10,
  }));
  return [...REPRESENTATIVES, ...generated];
}

function homeFor(places, lat = null, lng = null) {
  return buildSections({ places, cities: [], tours: [], lat, lng });
}

describe('placesHome — section model', () => {
  it('renders every section in the prototype order once there is a fix', () => {
    const home = homeFor(catalogue(), 5.0846, -1.3509);
    expect(home.rails.map((r) => r.key)).toEqual(
      PROTOTYPE_RAIL_KEYS.filter((key) => home.rails.some((r) => r.key === key)),
    );
    expect(home.rails.map((r) => r.key)).toEqual(PROTOTYPE_RAIL_KEYS);
  });

  it('keeps the same order without a fix, minus the nearby rail', () => {
    const home = homeFor(catalogue());
    expect(home.rails.map((r) => r.key)).toEqual(
      PROTOTYPE_RAIL_KEYS.filter((key) => key !== 'nearby'),
    );
  });

  it('gives each place exactly one themed rail', () => {
    const home = homeFor(catalogue());
    const typeKeys = new Set(['beaches', 'heritage', 'nature', 'waterfalls', 'adventure', 'family', 'museums', 'markets', 'parks', 'nightlife']);
    const seen = new Map();
    for (const rail of home.rails.filter((r) => typeKeys.has(r.key))) {
      for (const card of rail.places) {
        expect(seen.has(card.slug)).toBe(false);
        seen.set(card.slug, rail.key);
      }
    }
    expect(seen.size).toBeGreaterThan(0);
  });

  it('lets a place lead at most three ranking rails', () => {
    const home = homeFor(catalogue(60));
    const rankingKeys = new Set(['topAttractions', 'trending', 'hiddenGems', 'picturePerfect', 'localFavourites', 'travellersFavourites', 'newlyAdded']);
    const uses = new Map();
    for (const rail of home.rails.filter((r) => rankingKeys.has(r.key))) {
      for (const card of rail.places) uses.set(card.slug, (uses.get(card.slug) || 0) + 1);
    }
    expect(uses.size).toBeGreaterThan(0);
    for (const count of uses.values()) expect(count).toBeLessThanOrEqual(3);
  });

  it('omits an empty rail instead of rendering a heading with nothing under it', () => {
    // One nature place: the beach and nightlife rails have no candidates.
    const home = homeFor([place({ id: 'one', name: 'Mole National Park', slug: 'mole', category: 'Nature & Wildlife' })]);
    expect(home.rails.map((r) => r.key)).toContain('nature');
    expect(home.rails.map((r) => r.key)).not.toContain('beaches');
    expect(home.rails.map((r) => r.key)).not.toContain('nightlife');
  });

  it('carries the Tripadvisor snapshot and the Travio review mean onto the card', () => {
    const placeWithScores = place({
      id: 'scores',
      name: 'Kakum National Park',
      slug: 'kakum-national-park',
      category: 'Nature & Wildlife',
      avgRating: 4.7,
      reviewAvgRating: 4.6,
      reviewCount: 12,
      visitInfo: { tripadvisorRating: 4.5, tripadvisorReviewCount: 3210 },
    });
    const home = homeFor([placeWithScores]);
    const card = home.rails.find((r) => r.key === 'nature').places[0];
    expect(card.tripadvisorRating).toBe(4.5);
    expect(card.tripadvisorReviewCount).toBe(3210);
    expect(card.reviewAvgRating).toBe(4.6);
    expect(card.reviewCount).toBe(12);
  });
});

describe('placesHome — view-all sorting', () => {
  it('recognises section keys regardless of casing and keeps legacy links working', () => {
    for (const key of PROTOTYPE_RAIL_KEYS) expect(isPlaceSortKey(key)).toBe(true);
    expect(isPlaceSortKey('TopAttractions')).toBe(true);
    expect(isPlaceSortKey('hidden-gems')).toBe(true);
    expect(isPlaceSortKey('recommended')).toBe(true);
    expect(isPlaceSortKey('regions')).toBe(false);
    expect(isPlaceSortKey('nonsense')).toBe(false);
  });

  it('filters a themed sort to that section only', () => {
    const rows = [
      place({ id: 'fall', name: 'Wli Waterfalls', slug: 'wli', category: 'Nature & Wildlife' }),
      place({ id: 'mole', name: 'Mole National Park', slug: 'mole', category: 'Nature & Wildlife' }),
      place({ id: 'aburi', name: 'Aburi Botanical Gardens', slug: 'aburi', category: 'Nature & Wildlife' }),
      place({ id: 'beach', name: 'Busua Beach', slug: 'busua', category: 'Beaches & Waterfronts' }),
    ];
    const waterfalls = sortPlaceRows(rows, 'waterfalls').map((r) => r.id);
    expect(waterfalls).toEqual(['fall']);
    const nature = sortPlaceRows(rows, 'nature').map((r) => r.id);
    expect(nature).toEqual(['mole']);
    const parks = sortPlaceRows(rows, 'parks').map((r) => r.id);
    expect(parks).toEqual(['aburi']);
  });

  it('orders a curated sort by the signed-off list, not by score', () => {
    const rows = [
      place({ id: 'later', name: 'Kintampo Falls', slug: 'kintampo-falls', category: 'Nature & Wildlife' }),
      place({ id: 'first', name: 'Lake Bosumtwi', slug: 'lake-bosumtwi', category: 'Nature & Wildlife' }),
      place({ id: 'not-listed', name: 'Mole National Park', slug: 'mole', category: 'Nature & Wildlife' }),
    ];
    expect(sortPlaceRows(rows, 'romantic').map((r) => r.id)).toEqual(['first', 'later']);
  });

  it('returns no nearby rows without a fix and sorts by distance with one', () => {
    const rows = [FAR, NEAR];
    // No fix: distance cannot be the order, so nothing is returned rather than
    // a quality list pretending to be "nearest".
    expect(sortPlaceRows(rows, 'nearby')).toEqual([]);
    expect(sortPlaceRows(rows, 'nearby', { lat: null, lng: null })).toEqual([]);
    // Outside Ghana is also no fix for this purpose.
    expect(sortPlaceRows(rows, 'nearby', { lat: 51.5, lng: -0.12 })).toEqual([]);
    // A real fix: nearest first.
    expect(sortPlaceRows(rows, 'nearby', ATTRIBUTIONS).map((r) => r.id)).toEqual(['near', 'far']);
  });
});
