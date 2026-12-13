const {
  SECTIONS,
  SECTION_ORDER,
  RANKING_KEYS,
  NIGHTLIFE_SLUGS,
  ROMANTIC_SLUGS,
  FREE_SLUGS,
  sectionForPlace,
  sectionTitle,
  sectionKind,
  isSectionKey,
  isTypeSection,
  isCuratedSection,
  isInCurated,
  curatedSlugs,
  normalize,
} = require('../../src/core/services/placeSections');

/** A place as the catalogue stores it: category label + name, no copy. */
function place(overrides = {}) {
  return {
    slug: 'place',
    name: 'Place',
    category: 'Nature & Wildlife',
    ...overrides,
  };
}

/**
 * The prototype's section list, verbatim, in the order it renders. If this
 * changes, the storefront page changed, and the taxonomy has to follow it.
 */
const PROTOTYPE_ORDER = [
  'Explore Ghana by Region',
  'Places Nearby',
  'Top Attractions in Ghana',
  'Trending Places Right Now',
  'Beaches & Coastal Escapes',
  'History, Culture & Heritage',
  'Nature & Wildlife',
  'Waterfalls, Lakes & Rivers',
  'Discover Hidden Gems',
  'Adventure & Recreation',
  'Family-Friendly Places',
  'Museums, Art & Galleries',
  'Markets & Shopping',
  'Parks, Gardens & Outdoor Spaces',
  'Nightlife & Entertainment',
  'Romantic Places for Couples',
  'Free Places to Explore',
  'Picture-Perfect Places',
  'Local Favourites',
  "Travellers' Favourites",
  'Newly Added Places',
];

describe('placeSections — the 21-section taxonomy', () => {
  it('presents exactly the prototype sections, in the prototype order', () => {
    expect(SECTIONS).toHaveLength(21);
    expect(SECTIONS.map((section) => section.title)).toEqual(PROTOTYPE_ORDER);
    expect(SECTION_ORDER).toHaveLength(21);
    expect(new Set(SECTION_ORDER).size).toBe(21);
  });

  it('has one region tile section, one nearby rail, ten types, two curated and seven rankings', () => {
    const byKind = (kind) => SECTIONS.filter((section) => section.kind === kind);
    expect(byKind('regions')).toHaveLength(1);
    expect(byKind('nearby')).toHaveLength(1);
    expect(byKind('type')).toHaveLength(10);
    expect(byKind('curated')).toHaveLength(2);
    expect(byKind('ranking')).toHaveLength(7);
    expect(RANKING_KEYS).toEqual([
      'topAttractions',
      'trending',
      'hiddenGems',
      'picturePerfect',
      'localFavourites',
      'travellersFavourites',
      'newlyAdded',
    ]);
  });

  it('resolves keys and titles but never treats the region tiles as a place rail', () => {
    expect(sectionTitle('waterfalls')).toBe('Waterfalls, Lakes & Rivers');
    expect(sectionTitle('nope')).toBeNull();
    expect(sectionKind('nearby')).toBe('nearby');
    expect(isSectionKey('topAttractions')).toBe(true);
    expect(isSectionKey('regions')).toBe(false);
    expect(isTypeSection('beaches')).toBe(true);
    expect(isCuratedSection('romantic')).toBe(true);
  });
});

describe('placeSections — one owner per place', () => {
  // Every category label in the live catalogue (twelve, six of them
  // duplicates of the others) maps to a type section.
  const CATALOGUE_CATEGORIES = [
    'Heritage & History',
    'Arts, Crafts & Culture',
    'Nature & Wildlife',
    'Family & Recreation',
    'Beaches & Waterfronts',
    'Adventure & Surf',
    'Family recreation',
    'Gallery and visual arts',
    'Art gallery',
    'Adventure venue',
    'Scenic landmark',
    'Beach and waterfront',
  ];

  it('folds every catalogue category into a type section', () => {
    for (const category of CATALOGUE_CATEGORIES) {
      const section = sectionForPlace(place({ category }));
      expect(isTypeSection(section)).toBe(true);
      expect(section).not.toBeNull();
    }
  });

  it('sends city and town rows to no place rail', () => {
    expect(sectionForPlace(place({ name: 'Accra', category: 'City / Town' }))).toBeNull();
    expect(sectionForPlace(place({ name: 'Elmina', category: 'City / Town', placeType: 'Town' }))).toBeNull();
  });

  it('splits culture by what the place is, using its name', () => {
    expect(sectionForPlace(place({ name: 'National Museum of Ghana', category: 'Heritage & History' }))).toBe('museums');
    expect(sectionForPlace(place({ name: 'Gallery 1957', category: 'Arts, Crafts & Culture' }))).toBe('museums');
    expect(sectionForPlace(place({ name: 'Makola Market', category: 'Arts, Crafts & Culture' }))).toBe('markets');
    expect(sectionForPlace(place({ name: 'Aburi Crafts Village', category: 'Arts, Crafts & Culture' }))).toBe('markets');
    expect(sectionForPlace(place({ name: 'Bonwire Kente Weaving', category: 'Arts, Crafts & Culture' }))).toBe('markets');
    expect(sectionForPlace(place({ name: 'Cape Coast Castle', category: 'Heritage & History' }))).toBe('heritage');
  });

  it('splits nature into water, wildlife and outdoor spaces', () => {
    expect(sectionForPlace(place({ name: 'Wli Waterfalls', category: 'Nature & Wildlife' }))).toBe('waterfalls');
    expect(sectionForPlace(place({ name: 'Lake Bosumtwi', category: 'Nature & Wildlife' }))).toBe('waterfalls');
    expect(sectionForPlace(place({ name: 'Mole National Park', category: 'Nature & Wildlife' }))).toBe('nature');
    expect(sectionForPlace(place({ name: 'Aburi Botanical Gardens', category: 'Nature & Wildlife' }))).toBe('parks');
    expect(sectionForPlace(place({ name: 'Bunso Eco Park (Bunso Arboretum)', category: 'Nature & Wildlife' }))).toBe('parks');
    expect(sectionForPlace(place({ name: 'Adomi Bridge Viewpoint', category: 'Scenic landmark' }))).toBe('parks');
  });

  it('puts the signed-off nightlife list first, ahead of the category', () => {
    for (const slug of NIGHTLIFE_SLUGS) {
      expect(sectionForPlace({ slug, name: 'Whatever', category: 'Family & Recreation' })).toBe('nightlife');
    }
    // A cinema that is not on the list still reads as an evening out.
    expect(sectionForPlace(place({ name: 'Somewhere Cinema', category: 'Family & Recreation' }))).toBe('nightlife');
    // …but a swimming club is not nightlife.
    expect(sectionForPlace(place({ name: 'Jay Swim and Fitness Club', category: 'Family & Recreation' }))).toBe('family');
  });

  it('keeps adventure activities out of the family playgrounds', () => {
    expect(sectionForPlace(place({ name: 'We-Ape Mega Zipline & Adventure Park', category: 'Family & Recreation' }))).toBe('adventure');
    expect(sectionForPlace(place({ name: 'Paintball Aburi', category: 'Family & Recreation' }))).toBe('adventure');
    expect(sectionForPlace(place({ name: 'Family World Park', category: 'Family & Recreation' }))).toBe('family');
    expect(sectionForPlace(place({ name: 'Holy Trinity Spa and Health Farm', category: 'Family & Recreation' }))).toBe('family');
  });
});

describe('placeSections — curated lists', () => {
  it('keeps the signed-off curated lists non-empty and free of duplicates', () => {
    for (const list of [NIGHTLIFE_SLUGS, ROMANTIC_SLUGS, FREE_SLUGS]) {
      expect(list.length).toBeGreaterThan(0);
      expect(new Set(list).size).toBe(list.length);
    }
  });

  it('answers curated membership by slug, not by category', () => {
    expect(isInCurated('free', 'makola-market')).toBe(true);
    expect(isInCurated('free', 'cape-coast-castle')).toBe(false);
    expect(isInCurated('romantic', 'lake-bosumtwi')).toBe(true);
    expect(isInCurated('missing', 'lake-bosumtwi')).toBe(false);
    expect(curatedSlugs('romantic')).toEqual(ROMANTIC_SLUGS);
    expect(curatedSlugs('romantic')).not.toBe(ROMANTIC_SLUGS); // a copy
    expect(curatedSlugs('missing')).toEqual([]);
  });
});

describe('placeSections — normalize', () => {
  it('strips accents, punctuation and ampersands so labels compare safely', () => {
    expect(normalize('Beaches & Waterfronts')).toBe('beaches waterfronts');
    expect(normalize('Alliance Française d’Accra')).toBe('alliance francaise d accra');
    expect(normalize(null)).toBe('');
  });
});
