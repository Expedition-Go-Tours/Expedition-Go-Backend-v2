const {
  buildSections,
  signals,
  isLocalToCountry,
  homeCacheKey,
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
      expect(rail(home, 'popular')).toEqual(['far', 'near']);
      expect(rail(home, 'mostLoved')).toEqual(['far', 'near']);
    });

    it('orders regions by supply and returns no distances', () => {
      expect(home.regions.map((r) => r.name)).toEqual(['Ashanti', 'Central']);
      expect(home.regions.every((r) => r.distanceKm === null)).toBe(true);
    });

    it('falls back to the national nearby mix instead of distance sorting', () => {
      expect(rail(home, 'nearby')[0]).toBe('far');
    });
  });

  describe('localized mode (user standing in Elmina)', () => {
    const home = sections(ATTRIBUTIONS.lat, ATTRIBUTIONS.lng);

    it('re-ranks quality-led rails toward the nearby place', () => {
      // topAttractions: base gap (0.08) is inside the proximity pull (0.12).
      expect(rail(home, 'topAttractions')[0]).toBe('near');
      // mostLoved: rating-led, same flip.
      expect(rail(home, 'mostLoved')[0]).toBe('near');
    });

    it('keeps demand-led rails demand-led', () => {
      // popular's base gap (0.19) outruns its 0.10 proximity weight.
      expect(rail(home, 'popular')[0]).toBe('far');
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
      expect(rail(home, 'nearby')[0]).toBe('far');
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
