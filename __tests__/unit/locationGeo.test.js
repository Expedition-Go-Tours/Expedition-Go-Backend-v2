/**
 * Canonical Ghana gazetteer + centroid resolver unit tests.
 */

jest.mock('../../src/core/services/prismaClient', () => ({
  tour: { findMany: jest.fn() },
}));

jest.mock('../../src/core/services/cacheHelper', () => ({
  getOrSet: jest.fn((_key, fetchFn) => fetchFn()),
}));

const prisma = require('../../src/core/services/prismaClient');
const { resolveCityCentroid } = require('../../src/core/services/locationGeo');
const {
  GHANA_REGION_CAPITALS,
  resolveGhanaCapital,
} = require('../../src/core/services/ghanaRegions');

beforeEach(() => {
  jest.clearAllMocks();
  prisma.tour.findMany.mockResolvedValue([]);
});

describe('resolveGhanaCapital', () => {
  it.each(Object.entries(GHANA_REGION_CAPITALS))(
    'resolves the capital %s for %s',
    (region, city) => {
      expect(resolveGhanaCapital(city)).toMatchObject({ city, region });
      expect(resolveGhanaCapital(region)).toMatchObject({ city, region });
      expect(resolveGhanaCapital(`${region} Region`)).toMatchObject({ city, region });
    },
  );

  it('normalizes case, spacing and the Takoradi alias', () => {
    expect(resolveGhanaCapital('  cape   coast ')).toMatchObject({ city: 'Cape Coast' });
    expect(resolveGhanaCapital('Takoradi')).toMatchObject({ city: 'Sekondi-Takoradi', region: 'Western' });
    expect(resolveGhanaCapital('Sekondi')).toMatchObject({ city: 'Sekondi-Takoradi' });
  });

  it('returns null outside the gazetteer', () => {
    expect(resolveGhanaCapital('Zzz Nowhereville')).toBeNull();
    expect(resolveGhanaCapital('')).toBeNull();
  });
});

describe('resolveCityCentroid', () => {
  it.each(['Kumasi', 'Ho', 'Takoradi', 'Tamale', 'Koforidua', 'Sunyani', 'Wa'])(
    'resolves %s from fixed geography without reading tours',
    async (city) => {
      const centroid = await resolveCityCentroid(city);
      expect(centroid).toMatchObject({ source: 'gazetteer' });
      expect(Number.isFinite(centroid.lat)).toBe(true);
      expect(Number.isFinite(centroid.lng)).toBe(true);
      expect(prisma.tour.findMany).not.toHaveBeenCalled();
    },
  );

  it('falls back to the catalog average for an unknown locality', async () => {
    prisma.tour.findMany.mockResolvedValueOnce([
      { latitude: 5.0, longitude: -1.0 },
      { latitude: 5.2, longitude: -1.2 },
    ]);

    const centroid = await resolveCityCentroid('Some Small Town');

    expect(centroid).toMatchObject({
      lat: 5.1,
      lng: -1.1,
      city: 'Some Small Town',
      source: 'catalog',
    });
  });

  it('returns null when neither geography nor catalog knows the name', async () => {
    expect(await resolveCityCentroid('Zzz Nowhereville')).toBeNull();
  });
});
