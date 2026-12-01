const {
  norm,
  nameCityKey,
  listingIdsOf,
  indexManifestRecords,
  buildVenuePhotos,
  orderByScore,
} = require('../../scripts/build-restaurant-photo-payload');

/**
 * The photo payload builder attaches the December crawl's galleries to the
 * right venue. Two guarantees matter: a venue gets EVERY photo crawled under
 * any listing id of the same restaurant (the November import collapsed
 * duplicate listings), and a venue with no match keeps its existing photos
 * (the builder never writes an empty gallery).
 */

const rec = (over = {}) => ({
  key: `${over.listingId ?? '1'}-${over.hash ?? 'aaa'}`,
  listingId: '1',
  restaurant: 'Chez Marie',
  city: 'Aburi',
  url: 'https://res.cloudinary.com/dfpagrtoy/image/upload/restaurants/ghana/1-aaa.jpg',
  ...over,
});

describe('photo payload matching', () => {
  it('normalises names and cities forgivingly across crawls', () => {
    expect(norm('À La Lune Restaurant & Café')).toBe('alalunerestaurantandcafe');
    expect(norm('Kōzo')).toBe('kozo');
    expect(nameCityKey('Chez Marie', 'Aburi')).toBe('chezmarie|aburi');
  });

  it('reads the Tripadvisor listing id from the venue externals', () => {
    expect(listingIdsOf({
      external: [
        { source: 'TRIPADVISOR', productId: '28048768' },
        { source: 'GOOGLE', productId: 'g-1' },
      ],
    })).toEqual(['28048768']);
    expect(listingIdsOf({ external: [] })).toEqual([]);
    expect(listingIdsOf({})).toEqual([]);
  });

  it('indexes records by listing id and name+city, dropping duplicate keys', () => {
    const { byListing, byNameCity } = indexManifestRecords([
      rec({ key: '1-a', listingId: '1', hash: 'a' }),
      rec({ key: '1-a', listingId: '1', hash: 'a' }), // replayed manifest line
      rec({ key: '2-b', listingId: '2', hash: 'b' }),
    ]);

    expect(byListing.get('1')).toHaveLength(1);
    expect(byNameCity.get('chezmarie|aburi').map((r) => r.key)).toEqual(['1-a', '2-b']);
  });

  it('attaches photos by Tripadvisor listing id first, then sibling listings', () => {
    const indexed = indexManifestRecords([
      rec({ key: '1-a', listingId: '1', hash: 'a' }),
      rec({ key: '1-b', listingId: '1', hash: 'b' }),
      rec({ key: '2-c', listingId: '2', hash: 'c' }), // duplicate listing, same restaurant
    ]);

    const photos = buildVenuePhotos(
      {
        name: 'Chez Marie',
        city: 'Aburi',
        external: [{ source: 'TRIPADVISOR', productId: '1' }],
      },
      indexed,
    );

    expect(photos.map((r) => r.key)).toEqual(['1-a', '1-b', '2-c']);
  });

  it('matches by name+city even when the venue has no Tripadvisor id', () => {
    const indexed = indexManifestRecords([
      rec({ key: '2-c', listingId: '2', hash: 'c' }),
    ]);

    const photos = buildVenuePhotos({ name: 'Chez Marie', city: 'Aburi', external: [] }, indexed);
    expect(photos.map((r) => r.key)).toEqual(['2-c']);
  });

  it('returns nothing for a venue the crawl never matched', () => {
    const indexed = indexManifestRecords([rec({ key: '1-a', listingId: '1', hash: 'a' })]);

    expect(buildVenuePhotos({ name: 'Other Place', city: 'Kumasi', external: [] }, indexed)).toEqual([]);
    expect(buildVenuePhotos({ name: 'Chez Marie', city: 'Aburi', external: [] }, indexed)).toHaveLength(1);
  });

  it('does not double a photo matched through both tiers', () => {
    const indexed = indexManifestRecords([
      rec({ key: '1-a', listingId: '1', hash: 'a' }),
    ]);

    const photos = buildVenuePhotos(
      {
        name: 'Chez Marie',
        city: 'Aburi',
        external: [{ source: 'TRIPADVISOR', productId: '1' }],
      },
      indexed,
    );

    expect(photos).toHaveLength(1);
  });

  it('orders photos by looks-score so the best becomes the cover', () => {
    const recs = [
      rec({ key: '1-a', listingId: '1', hash: 'a' }),
      rec({ key: '1-b', listingId: '1', hash: 'b' }),
      rec({ key: '1-c', listingId: '1', hash: 'c' }),
    ];
    const scores = {
      '1-a': { score: 0.2 },
      '1-b': { score: 0.9 },
      '1-c': { score: 0.5 },
    };

    expect(orderByScore(recs, scores).map((r) => r.key)).toEqual(['1-b', '1-c', '1-a']);
    // Unscored photos fall behind scored ones, keeping their crawl order.
    expect(
      orderByScore([...recs, rec({ key: '1-d', listingId: '1', hash: 'd' })], scores).map((r) => r.key),
    ).toEqual(['1-b', '1-c', '1-a', '1-d']);
    // No scores -> crawl order untouched.
    expect(orderByScore(recs, null).map((r) => r.key)).toEqual(['1-a', '1-b', '1-c']);
  });
});
