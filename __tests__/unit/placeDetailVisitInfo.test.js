/**
 * The place detail payload is what the storefront's "Why travellers love this"
 * block renders. The Tripadvisor snapshot has to carry the listing URL, or the
 * "Read on Tripadvisor" action has nowhere to go; and a snapshot without a
 * rating must not render at all.
 */
jest.mock('../../src/core/services/prismaClient', () => ({
  attraction: { findFirst: jest.fn(), findMany: jest.fn() },
  placeMedia: { findMany: jest.fn(), findFirst: jest.fn() },
}));
jest.mock('../../src/core/services/cacheHelper', () => ({
  getOrSet: jest.fn(async (_key, fn) => fn()),
}));
jest.mock('../../src/core/services/placeMoods', () => ({ computePlaceTags: () => [] }));

const prisma = require('../../src/core/services/prismaClient');
const controller = require('../../src/core/domain/placeController');

function placeWithVisit(visitInfo) {
  return {
    id: 'p1',
    name: 'Kakum National Park',
    slug: 'kakum-national-park',
    town: 'Cape Coast',
    region: 'Central',
    category: 'Nature & Wildlife',
    placeType: 'Attraction',
    about: 'Rainforest reserve.',
    aliases: null,
    latitude: 5.35,
    longitude: -1.38,
    heroImage: null,
    tourCount: 2,
    avgRating: 4.9,
    totalBookings: 10,
    startingPrice: 110,
    reviewCount: 0,
    reviewAvgRating: null,
    visitInfo,
  };
}

async function getDetail(visitInfo) {
  prisma.attraction.findFirst.mockResolvedValue(placeWithVisit(visitInfo));
  prisma.attraction.findMany.mockResolvedValue([]);
  prisma.placeMedia.findMany.mockResolvedValue([]);
  prisma.placeMedia.findFirst.mockResolvedValue(null);

  const res = { json: jest.fn(), status: jest.fn(() => res) };
  await controller.detail({ params: { slug: 'kakum-national-park' }, query: {} }, res, jest.fn());
  return res.json.mock.calls[0][0];
}

describe('place detail — Tripadvisor snapshot', () => {
  afterEach(() => jest.clearAllMocks());

  it('carries the rating, review count and listing URL', async () => {
    const body = await getDetail({
      tripadvisorRating: 4.4,
      tripadvisorReviewCount: 447,
      tripadvisorUrl: 'https://www.tripadvisor.com/Attraction_Review-g293797-d123-Reviews-Kakum.html',
    });

    expect(body.data.place.visit.tripadvisor).toEqual({
      rating: 4.4,
      reviews: 447,
      url: 'https://www.tripadvisor.com/Attraction_Review-g293797-d123-Reviews-Kakum.html',
    });
  });

  it('keeps the snapshot but nulls the link when the directory has no URL', async () => {
    const body = await getDetail({
      tripadvisorRating: 4.4,
      tripadvisorReviewCount: 447,
      tripadvisorUrl: null,
    });

    expect(body.data.place.visit.tripadvisor).toEqual({
      rating: 4.4,
      reviews: 447,
      url: null,
    });
  });

  it('omits the snapshot entirely when there is no rating', async () => {
    const body = await getDetail({
      tripadvisorRating: null,
      tripadvisorReviewCount: null,
      tripadvisorUrl: 'https://www.tripadvisor.com/Attraction_Review-g293797-d123-Reviews-Kakum.html',
    });

    expect(body.data.place.visit.tripadvisor).toBeNull();
  });
});
