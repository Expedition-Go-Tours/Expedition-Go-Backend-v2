/**
 * The TravioGhana-238 review collection dataset and importer mapping.
 *
 * The dataset is the source of truth for the import; these assertions keep a
 * regenerated file honest (counts, one highlight per place, no duplicates)
 * and the importer's production rules explicit (samples archived, published
 * imported rows approved, aggregates never written by the importer).
 */

const dataset = require('../../data/place-reviews-238-2026-12-14.json');
const { normalizeName, buildReviewData } = require('../../scripts/import-place-reviews');

describe('place-reviews-238 dataset', () => {
  it('accounts for every place and review', () => {
    expect(dataset.places).toHaveLength(238);
    expect(dataset.totals).toMatchObject({
      places: 238,
      mappedPlaces: 231,
      proposedAdditions: 7,
      reviews: 4760,
      published: 283,
      fictional: 4477,
      highlights: 238,
    });
  });

  it('gives every place 20 reviews with exactly one highlight', () => {
    for (const place of dataset.places) {
      expect(place.reviews).toHaveLength(20);
      const highlights = place.reviews.filter((r) => r.highlight);
      expect(highlights).toHaveLength(1);
      expect(place.reviews.every((r) => r.title && r.body)).toBe(true);
    }
  });

  it('maps catalogue places by slug and leaves the proposed additions staged', () => {
    const mapped = dataset.places.filter((p) => p.slug);
    const staged = dataset.places.filter((p) => !p.slug);
    expect(mapped).toHaveLength(231);
    expect(staged).toHaveLength(7);
    for (const place of staged) {
      expect(place.proposedAddition).toBe(true);
      expect(place.reviews.every((r) => r.kind === 'FICTIONAL')).toBe(true);
    }
  });

  it('resolves the one workbook naming difference to its slug', () => {
    const gallerie = dataset.places.find((p) => p.pdfName === 'Gallerie Saõk');
    expect(gallerie.slug).toBe('gallerie-sqok');
  });

  it('carries no duplicate import identities', () => {
    const keys = new Set();
    for (const place of dataset.places) {
      for (const review of place.reviews) {
        const key = `${place.slug || place.name}:${review.order}`;
        expect(keys.has(key)).toBe(false);
        keys.add(key);
      }
    }
    expect(keys.size).toBe(4760);
  });
});

describe('importPlaceReviews mapping', () => {
  const attraction = { id: 'a1', slug: 'a1-raceway', name: 'A1 Raceway' };
  const generatedAt = '2026-12-14';

  it('maps a published paraphrase to an approved IMPORTED row with external provenance', () => {
    const review = {
      order: 1,
      kind: 'PUBLISHED',
      source: 'TRIPADVISOR',
      publishedOn: '2017-09-23',
      visitedMonth: '2017-09',
      tripType: 'FRIENDS',
      rating: 4,
      title: 'First time karting in Ghana',
      body: 'A paraphrase.',
      highlight: true,
    };

    const data = buildReviewData(attraction, review, 'u-tripadvisor', { generatedAt });

    expect(data.externalKey).toBe('pdf238:a1-raceway:01');
    expect(data.create).toMatchObject({
      attractionId: 'a1',
      authorId: 'u-tripadvisor',
      rating: 4,
      companions: ['FRIENDS'],
      source: 'IMPORTED',
      externalSource: 'TRIPADVISOR',
      externalKey: 'pdf238:a1-raceway:01',
      isSample: false,
      isHighlight: true,
      status: 'APPROVED',
      visitKey: 'import-pdf238-01',
    });
    expect(data.create.externalPublishedOn.toISOString()).toBe('2017-09-23T00:00:00.000Z');
    expect(data.create.visitedAt.toISOString()).toBe('2017-09-01T00:00:00.000Z');
    expect(data.update).not.toHaveProperty('status');
    expect(data.update).not.toHaveProperty('attractionId');
  });

  it('stores fictional entries as approved samples', () => {
    const review = {
      order: 2,
      kind: 'FICTIONAL',
      source: null,
      publishedOn: null,
      visitedMonth: null,
      tripType: null,
      rating: 5,
      title: 'Sample title',
      body: 'Sample body.',
      highlight: false,
    };

    const data = buildReviewData(attraction, review, 'u-sample', { generatedAt });

    expect(data.sample).toBe(true);
    expect(data.create).toMatchObject({
      source: 'IMPORTED',
      externalSource: null,
      isSample: true,
      status: 'APPROVED',
      companions: [],
    });
    expect(data.create.externalPublishedOn).toBeNull();
    expect(data.create.visitedAt).toBeNull();
    expect(data.update).not.toHaveProperty('status');
  });

  it('normalises names for staging matches', () => {
    expect(normalizeName('Kumasi Fort - Ghana Armed Forces Museum')).toBe(
      'kumasi fort ghana armed forces museum',
    );
    expect(normalizeName('Gallerie Saõk')).toBe('gallerie saok');
  });
});
