jest.mock('../../src/core/services/prismaClient', () => ({
  attraction: { findMany: jest.fn() },
}));

const prisma = require('../../src/core/services/prismaClient');
const { searchPlaces } = require('../../src/core/services/destinationCities');

function placeRow(overrides = {}) {
  return {
    id: 'p',
    name: 'Place',
    slug: 'place',
    town: 'Accra',
    region: 'Greater Accra',
    category: 'Attraction',
    placeType: 'Town',
    about: 'A place worth visiting.',
    aliases: null,
    heroImage: null,
    latitude: 5.6,
    longitude: -0.2,
    tourCount: 2,
    avgRating: 4.5,
    reviewAvgRating: null,
    reviewCount: 0,
    startingPrice: null,
    totalBookings: 0,
    isFeatured: false,
    priority: 'Standard',
    createdAt: new Date('2020-01-01'),
    media: [],
    visitInfo: null,
    ...overrides,
  };
}

describe('searchPlaces proximity', () => {
  beforeEach(() => {
    prisma.attraction.findMany.mockReset();
  });

  it('orders nearby places by distance from the supplied point and returns distanceKm', async () => {
    const far = placeRow({
      id: 'far',
      name: 'Kumasi Fort',
      slug: 'kumasi-fort',
      town: 'Kumasi',
      region: 'Ashanti',
      latitude: 6.6885,
      longitude: -1.6244,
    });
    const near = placeRow({
      id: 'near',
      name: 'Mmofra Place',
      slug: 'mmofra-place',
      town: 'Dzorwulu',
      latitude: 5.6123073,
      longitude: -0.203837,
    });
    prisma.attraction.findMany.mockResolvedValue([far, near]);

    const result = await searchPlaces('', 10, null, '', '', 'nearby', {
      lat: 5.6097,
      lng: -0.1995,
    });

    expect(result.map((place) => place.slug)).toEqual(['mmofra-place', 'kumasi-fort']);
    expect(result[0].placeKind).toBe('attraction');
    expect(result[0].distanceKm).toBeGreaterThanOrEqual(0);
    expect(result[0].distanceKm).toBeLessThan(2);
    expect(result[1].distanceKm).toBeGreaterThan(100);
  });

  it('includes distanceKm on query results when a position is supplied', async () => {
    prisma.attraction.findMany.mockResolvedValue([
      placeRow({
        id: 'arts',
        name: 'Accra Arts Centre',
        slug: 'accra-arts-centre',
        latitude: 5.6037,
        longitude: -0.187,
      }),
    ]);

    const result = await searchPlaces('accra', 10, null, '', '', '', {
      lat: 5.6097,
      lng: -0.1995,
    });

    expect(result).toHaveLength(1);
    expect(result[0].distanceKm).toBeGreaterThanOrEqual(0);
    expect(result[0].distanceKm).toBeLessThan(3);
  });

  it('returns no nearby results when there is no Ghana coordinate origin', async () => {
    prisma.attraction.findMany.mockResolvedValue([
      placeRow({ id: 'near', slug: 'mmofra-place', latitude: 5.6123, longitude: -0.2038 }),
    ]);

    const result = await searchPlaces('', 10, null, '', '', 'nearby', {});

    expect(result).toEqual([]);
  });
});
