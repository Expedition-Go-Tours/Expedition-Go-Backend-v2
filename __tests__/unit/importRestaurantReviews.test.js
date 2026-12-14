/**
 * The TravioGhana restaurant review collection dataset and importer mapping.
 */

const dataset = require('../../data/restaurant-reviews-909-2026-12-14.json');
const { buildReviewData } = require('../../scripts/import-restaurant-reviews');

describe('restaurant-reviews-909 dataset', () => {
  it('accounts for every restaurant and entry', () => {
    expect(dataset.restaurants).toHaveLength(909);
    expect(dataset.totals).toMatchObject({
      restaurants: 909,
      reviews: 18180,
      guest: 1242,
      fictional: 16938,
      highlights: 909,
      guestHighlights: 605,
      fictionalHighlights: 304,
      ratingUnavailable: 1,
    });
  });

  it('gives every restaurant 20 entries with exactly one highlight', () => {
    let ratingUnavailable = 0;
    for (const restaurant of dataset.restaurants) {
      expect(restaurant.reviews).toHaveLength(20);
      expect(restaurant.slug).toBeTruthy();
      expect(restaurant.reviews.filter((r) => r.highlight)).toHaveLength(1);
      expect(restaurant.reviews.every((r) => r.title && r.body)).toBe(true);
      ratingUnavailable += restaurant.reviews.filter((r) => r.rating == null).length;
    }
    expect(ratingUnavailable).toBe(1);
  });

  it('maps every restaurant to a unique slug', () => {
    const slugs = dataset.restaurants.map((r) => r.slug);
    expect(new Set(slugs).size).toBe(909);
  });
});

describe('importRestaurantReviews mapping', () => {
  const venue = { id: 'v1', slug: 'buka', name: 'Buka', city: 'Accra' };
  const generatedAt = '2026-12-14';

  it('maps a saved guest excerpt to an approved IMPORTED row', () => {
    const review = {
      order: 1,
      kind: 'GUEST',
      source: 'TRIPADVISOR',
      rating: 5,
      ratingUnavailable: false,
      title: 'Live music and sound',
      body: 'The band and singers were worth the entrance fee 150',
      highlight: true,
    };

    const data = buildReviewData(venue, review, 'u-tripadvisor', { generatedAt });

    expect(data.externalKey).toBe('rpdf909:buka:01');
    expect(data.create).toMatchObject({
      venueId: 'v1',
      authorId: 'u-tripadvisor',
      rating: 5,
      title: 'Live music and sound',
      body: 'The band and singers were worth the entrance fee 150',
      source: 'IMPORTED',
      externalSource: 'TRIPADVISOR',
      externalKey: 'rpdf909:buka:01',
      isSample: false,
      isHighlight: true,
      status: 'APPROVED',
      visitKey: 'import-rpdf909-01',
    });
    expect(data.update).not.toHaveProperty('status');
    expect(data.update).not.toHaveProperty('venueId');
  });

  it('stores fictional entries as archived samples', () => {
    const review = {
      order: 2,
      kind: 'FICTIONAL',
      source: null,
      rating: 4,
      ratingUnavailable: false,
      title: 'An easy first order',
      body: 'Generated sample body.',
      highlight: false,
    };

    const data = buildReviewData(venue, review, 'u-sample', { generatedAt });

    expect(data.sample).toBe(true);
    expect(data.create).toMatchObject({
      source: 'IMPORTED',
      externalSource: null,
      isSample: true,
      status: 'ARCHIVED',
    });
    expect(data.update).not.toHaveProperty('status');
  });

  it('keeps the one guest excerpt with no score as null rating', () => {
    const review = {
      order: 3,
      kind: 'GUEST',
      source: 'GOOGLE_MAPS',
      rating: null,
      ratingUnavailable: true,
      title: 'Guest impression',
      body: 'No score recorded.',
      highlight: false,
    };

    const data = buildReviewData(venue, review, 'u-google', { generatedAt });

    expect(data.create.rating).toBeNull();
    expect(data.create.isSample).toBe(false);
    expect(data.create.status).toBe('APPROVED');
  });
});
