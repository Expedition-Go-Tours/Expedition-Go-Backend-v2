jest.mock('../../src/core/services/prismaClient', () => ({
  attraction: { findMany: jest.fn(), update: jest.fn() },
  tour: { findMany: jest.fn() },
  tourPlace: { deleteMany: jest.fn(), createMany: jest.fn(), findMany: jest.fn(), groupBy: jest.fn() },
}));

jest.mock('../../src/core/services/logger', () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn() }));

const prisma = require('../../src/core/services/prismaClient');
const {
  loadPlaceIndex,
  resolveTourPlaces,
  syncTourPlaces,
  syncAllTourPlaces,
} = require('../../src/core/services/tourPlaces');

const PLACES = [
  { id: 'kakum', name: 'Kakum National Park', slug: 'kakum-national-park', aliases: null, latitude: 5.3536, longitude: -1.3834, town: 'Kakum', region: 'Central' },
  { id: 'mole', name: 'Mole National Park', slug: 'mole-national-park', aliases: null, latitude: 9.3, longitude: -1.8, town: 'Larabanga', region: 'Savannah' },
  { id: 'cape', name: 'Cape Coast Castle', slug: 'cape-coast-castle', aliases: 'Cape Coast Castle Museum', latitude: 5.1053, longitude: -1.2466, town: 'Cape Coast', region: 'Central' },
  { id: 'elmina', name: 'Elmina Castle', slug: 'elmina-castle', aliases: 'St George Castle', latitude: 5.083, longitude: -1.35, town: 'Elmina', region: 'Central' },
];

beforeEach(() => {
  jest.clearAllMocks();
  prisma.attraction.findMany.mockResolvedValue(PLACES);
  prisma.tourPlace.deleteMany.mockResolvedValue({ count: 0 });
  prisma.tourPlace.createMany.mockResolvedValue({ count: 0 });
  prisma.tour.findMany.mockResolvedValue([]);
  prisma.tourPlace.groupBy.mockResolvedValue([]);
  prisma.attraction.update.mockResolvedValue({});
});

describe('tourPlaces canonical resolution', () => {
  it('links only places the tour actually visits — never sibling "national" tokens', async () => {
    const index = await loadPlaceIndex(prisma);
    const result = resolveTourPlaces({
      productContent: {
        locations: [
          { name: 'Cape Coast Castle', city: 'Cape Coast' },
          { name: 'Elmina Castle', city: 'Elmina' },
          { name: 'Kakum National Park', city: 'Kakum' },
        ],
      },
      attractions: ['Cape Coast Castle', 'Elmina Castle', 'Kakum National Park'],
    }, index);

    expect(result.links.map((l) => l.attractionId).sort()).toEqual(['cape', 'elmina', 'kakum']);
    expect(result.links.some((l) => l.attractionId === 'mole')).toBe(false);
    expect(result.unresolved).toEqual([]);
  });

  it('does not link unrelated tours that touch no canonical place', async () => {
    const index = await loadPlaceIndex(prisma);
    const result = resolveTourPlaces({
      productContent: {
        locations: [
          { name: 'Accra International Airport', city: 'Accra' },
          { name: 'Black Star Square', city: 'Accra' },
        ],
      },
    }, index);
    expect(result.links).toEqual([]);
  });

  it('matches canonical aliases and safe phrase containment', async () => {
    const index = await loadPlaceIndex(prisma);
    const result = resolveTourPlaces({
      productContent: {
        locations: [
          { name: 'Cape Coast Castle Museum' },
          { name: 'Kakum National Park Canopy Walkway' },
        ],
      },
    }, index);
    expect(result.links.map((l) => l.attractionId).sort()).toEqual(['cape', 'kakum']);
  });

  it('marks ambiguous aliases unresolved instead of guessing', async () => {
    prisma.attraction.findMany.mockResolvedValue([
      ...PLACES,
      { id: 'same-a', name: 'Fort A', slug: 'fort-a', aliases: 'Shared Fort', latitude: null, longitude: null, town: null, region: null },
      { id: 'same-b', name: 'Fort B', slug: 'fort-b', aliases: 'Shared Fort', latitude: null, longitude: null, town: null, region: null },
    ]);
    const index = await loadPlaceIndex(prisma);
    const result = resolveTourPlaces({ productContent: { locations: [{ name: 'Shared Fort' }] } }, index);
    expect(result.links).toEqual([]);
    expect(result.unresolved[0].reason).toBe('ambiguous');
  });

  it('syncTourPlaces replaces supplier links but preserves admin links', async () => {
    const result = await syncTourPlaces('tour-1', {
      productContent: { locations: [{ name: 'Kakum National Park' }] },
    }, prisma, { source: 'SUPPLIER' });

    expect(result.linked).toBe(1);
    expect(prisma.tourPlace.deleteMany).toHaveBeenCalledWith({
      where: { tourId: 'tour-1', source: { not: 'ADMIN_LINK' } },
    });
    expect(prisma.tourPlace.createMany).toHaveBeenCalledWith({
      data: [{ tourId: 'tour-1', attractionId: 'kakum', role: 'VISITED', source: 'SUPPLIER' }],
      skipDuplicates: true,
    });
  });

  it('backfills all tours and refreshes active place counts', async () => {
    prisma.tour.findMany.mockResolvedValue([
      { id: 'tour-1', title: 'Kakum Day Tour', status: 'ACTIVE', productContent: { locations: [{ name: 'Kakum National Park' }] }, attractions: [] },
    ]);
    prisma.tourPlace.groupBy.mockResolvedValue([{ attractionId: 'kakum', _count: { _all: 1 } }]);

    const stats = await syncAllTourPlaces(prisma);
    expect(stats.linkedTours).toBe(1);
    expect(stats.linkedPlaces).toBe(1);
    expect(prisma.attraction.update).toHaveBeenCalledWith({
      where: { id: 'kakum' },
      data: { tourCount: 1 },
    });
  });
});
