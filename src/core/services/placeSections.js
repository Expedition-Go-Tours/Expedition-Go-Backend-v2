/**
 * Places sections — the 21 headings of the Places index, in the order the page
 * presents them, plus the rule that gives every place exactly one of them.
 *
 * The catalogue is the source of truth, not the copy. A place's `category` is
 * one of twelve labels, of which six are duplicates of the others
 * ("Beach and waterfront" for "Beaches & Waterfronts", "Art gallery" for
 * "Gallery and visual arts", …). This module folds those labels into ten
 * canonical type sections, then splits the two broad ones — culture and
 * nature — by what the place actually is, using its *name*. Description copy
 * is deliberately not used: it produced "Wildlife viewing" chips on Accra Mall.
 *
 * Every place therefore belongs to exactly one type section, so the nine cards
 * a traveller sees in "Markets & Shopping" cannot also appear in "History,
 * Culture & Heritage". The ranking sections (Top Attractions, Trending, …) are
 * the only ones allowed to reuse a place, and `placesHome` caps how often.
 *
 * Nightlife, Romantic and Free are curated: they are the lists a human signed
 * off on, not a keyword guess. Nightlife claims its places before the category
 * rules run, so a cinema in "Family & Recreation" is not offered as a family
 * day out.
 */

/**
 * A place's canonical section, before the name-based splits. Keys are already
 * normalized (`normalize()` strips the ampersand), so they read as they are
 * matched rather than as the category is written in the catalogue.
 */
const CATEGORY_SECTION = {
  'beaches waterfronts': 'beaches',
  'beach and waterfront': 'beaches',
  'beach coast': 'beaches',
  'heritage history': 'heritage',
  'nature wildlife': 'nature',
  'family recreation': 'family',
  'arts crafts culture': 'culture',
  'gallery and visual arts': 'museums',
  'art gallery': 'museums',
  'adventure surf': 'adventure',
  'adventure venue': 'adventure',
  'scenic landmark': 'parks',
  'city town': null,
  // Labels from the wider directory import. Harmless when absent; they keep a
  // future import from silently falling through to Nature & Wildlife.
  'castle and museum': 'heritage',
  fort: 'heritage',
  'churches cathedrals': 'heritage',
  'points of interest landmarks': 'heritage',
  waterfall: 'waterfalls',
  beach: 'beaches',
  beaches: 'beaches',
  'beach and dining': 'beaches',
  'game entertainment centers': 'family',
  'shopping malls': 'markets',
  'art galleries': 'museums',
  spas: 'family',
  'bars clubs': 'nightlife',
  'specialty gift shops': 'markets',
  'market and street food': 'markets',
};

// Name patterns. Checked against the place's name only — see the note above.
const WATER_NAME = /\b(waterfalls?|falls|lakes?|lagoons?|river)\b/i;
const GARDEN = /\b(gardens?|botanical|arboretum|eco park)\b/i;
const OUTDOOR = /\b(park|parks|green|viewpoint|bridge|grove|promenade)\b/i;
const AMUSEMENT = /\b(water ?park|theme park|amusement|fun ?world|funworld|funhouse|family world|wonderland|play|playground|play yard|play zone|splash|trampoline|arcade|zipline|zip ?line)\b/i;
const MARKET = /\b(markets?|mall|shopping|shops?|store|boutique|crafts? village|crafts? market|crafts? cent(re|er)|carving|kente|beads?|pottery|weaving|dyeing|adinkra|basket|handicrafts?|fair trade|factory|artisan|carpentry|workshop)\b/i;
const MUSEUM = /\b(museums?|galleries|gallery|art cent(re|er)|arts cent(re|er)|foundation|art district|studio|library|cultural cent(re|er)|art space)\b/i;
// Living villages in the culture bucket are heritage, not exhibitions.
const VILLAGE_HERITAGE = /\b(stilt village|eco village|traditional buildings)\b/i;
const FARM_PATTERN = /\bfarms?\b/i;
// Night names inside the family bucket. Deliberately narrower than the
// curated list: "Jay Swim and Fitness Club" is not a night out.
const NIGHT_NAME = /\b(cinema|cinemas|gaming|gamez|arcade|night ?club|night ?market|theatres?|theaters?|live music|bowling|karaoke)\b/i;
const ADVENTURE = /\b(surf|atv|raceway|paintball|zipline|zip ?line|escape room|quad bike|golf|horse ?riding|adventure)\b/i;
const NATURE = /\b(national park|game reserve|resource reserve|forest|rainforest|reserve|conservation|sanctuary|wildlife|zoo|sacred grove|caves?|mountains?|mount|hills?|rock|bee|hippo|crocodile|monkey|wetland)\b/i;

/**
 * Nightlife, signed off by hand. These places would otherwise be filed under
 * "Family & Recreation" (cinemas, gaming lounges) or "Arts, Crafts & Culture"
 * (the National Theatre), which is how a Friday night out ends up looking like
 * a day out with the kids.
 */
const NIGHTLIFE_SLUGS = [
  'the-national-theatre',
  'alliance-francaise-d-accra',
  'silverbird-cinemas-accra-mall',
  'watch-and-dine-cinema',
  'cheeky-monkey-club',
  'cypher-zone-labone',
  'the-cave-gaming-lounge',
  'lemon-arcades-vr-centre',
  'turbo-gamez',
  'wine-and-art-studio',
];

/**
 * Romantic places. Nothing in the catalogue records "romantic", and keyword
 * matching on the copy found nothing usable, so this is the editorial list:
 * lakeside, coastline, forest and a stilt village, ordered as a day would be.
 */
const ROMANTIC_SLUGS = [
  'lake-bosumtwi',
  'cape-three-points',
  'busua-beach',
  'wli-waterfalls',
  'aburi-botanical-gardens',
  'ada-foah-beach-and-estuary',
  'nzulezu-stilt-village',
  'the-royal-senchi',
  'sogakope-beach-resort-spa',
  'adomi-bridge-viewpoint',
  'boti-falls',
  'kintampo-falls',
];

/**
 * Free to walk into. Ghana's markets, squares, cathedrals and art galleries
 * are free or donation-based; paid attractions are deliberately absent.
 */
const FREE_SLUGS = [
  'independence-square',
  'makola-market',
  'kejetia-market',
  'osu-night-market',
  'koforidua-beads-and-craft-market',
  'aburi-crafts-village',
  'bolgatanga-craft-village',
  'artists-alliance-gallery',
  'gallery-1957',
  'nubuke-foundation',
  'jamestown-fishing-harbour',
  'holy-trinity-anglican-cathedral',
];

/**
 * The 21 sections, in the prototype's order. `kind` decides who fills the
 * rail: a `type` section owns places exclusively, a `curated` section is a
 * signed-off list, a `ranking` section re-ranks the whole catalogue.
 */
const SECTIONS = [
  { key: 'regions', title: 'Explore Ghana by Region', kind: 'regions' },
  { key: 'nearby', title: 'Places Nearby', kind: 'nearby' },
  { key: 'topAttractions', title: 'Top Attractions in Ghana', kind: 'ranking' },
  { key: 'trending', title: 'Trending Places Right Now', kind: 'ranking' },
  { key: 'beaches', title: 'Beaches & Coastal Escapes', kind: 'type' },
  { key: 'heritage', title: 'History, Culture & Heritage', kind: 'type' },
  { key: 'nature', title: 'Nature & Wildlife', kind: 'type' },
  { key: 'waterfalls', title: 'Waterfalls, Lakes & Rivers', kind: 'type' },
  { key: 'hiddenGems', title: 'Discover Hidden Gems', kind: 'ranking' },
  { key: 'adventure', title: 'Adventure & Recreation', kind: 'type' },
  { key: 'family', title: 'Family-Friendly Places', kind: 'type' },
  { key: 'museums', title: 'Museums, Art & Galleries', kind: 'type' },
  { key: 'markets', title: 'Markets & Shopping', kind: 'type' },
  { key: 'parks', title: 'Parks, Gardens & Outdoor Spaces', kind: 'type' },
  { key: 'nightlife', title: 'Nightlife & Entertainment', kind: 'type' },
  { key: 'romantic', title: 'Romantic Places for Couples', kind: 'curated' },
  { key: 'free', title: 'Free Places to Explore', kind: 'curated' },
  { key: 'picturePerfect', title: 'Picture-Perfect Places', kind: 'ranking' },
  { key: 'localFavourites', title: 'Local Favourites', kind: 'ranking' },
  { key: 'travellersFavourites', title: "Travellers' Favourites", kind: 'ranking' },
  { key: 'newlyAdded', title: 'Newly Added Places', kind: 'ranking' },
];

const CURATED = {
  romantic: ROMANTIC_SLUGS,
  free: FREE_SLUGS,
};

const BY_KEY = new Map(SECTIONS.map((section) => [section.key, section]));
const CURATED_SETS = Object.fromEntries(
  Object.entries(CURATED).map(([key, slugs]) => [key, new Set(slugs)]),
);

function normalize(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function sectionTitle(key) {
  return BY_KEY.get(key)?.title ?? null;
}

function sectionKind(key) {
  return BY_KEY.get(key)?.kind ?? null;
}

/** True for a key the Places index renders as a place rail. */
function isSectionKey(key) {
  const section = BY_KEY.get(String(key || '').trim());
  return Boolean(section && section.kind !== 'regions');
}

function isTypeSection(key) {
  return sectionKind(key) === 'type';
}

function isCuratedSection(key) {
  return sectionKind(key) === 'curated';
}

function curatedSlugs(key) {
  return CURATED[key] ? [...CURATED[key]] : [];
}

/**
 * The one type section a place belongs to. Curated lists win first (a cinema
 * is nightlife even though its category says family), then the category fold,
 * then a name split for the two sections that carry too much: culture
 * (museums vs markets) and nature (water vs wildlife vs parks).
 */
function sectionForPlace(place) {
  const slug = String(place?.slug || '').trim();
  if (slug && NIGHTLIFE_SLUGS.includes(slug)) return 'nightlife';

  const name = String(place?.name || '');
  const bucket = Object.prototype.hasOwnProperty.call(CATEGORY_SECTION, normalize(place?.category))
    ? CATEGORY_SECTION[normalize(place?.category)]
    : 'nature';

  switch (bucket) {
    case 'culture':
      // Buying something (craft village, kente, pottery) before exhibiting
      // it; a weaving studio is a workshop, not a gallery.
      if (MARKET.test(name)) return 'markets';
      if (MUSEUM.test(name)) return 'museums';
      if (VILLAGE_HERITAGE.test(name)) return 'heritage';
      if (FARM_PATTERN.test(name)) return 'parks';
      return 'museums';
    case 'nature':
      // Water first: the lake, lagoon, river and falls names are unambiguous.
      if (WATER_NAME.test(name)) return 'waterfalls';
      // A garden or arboretum is an outdoor space even when the row says
      // "Nature & Wildlife"; a national park stays wildlife.
      if (GARDEN.test(name)) return 'parks';
      if (NATURE.test(name)) return 'nature';
      if (OUTDOOR.test(name)) return 'parks';
      return 'nature';
    case 'family':
      if (NIGHT_NAME.test(name)) return 'nightlife';
      // Activities before playgrounds: a zipline or raceway is adventure even
      // when the catalogue files it under family fun.
      if (ADVENTURE.test(name)) return 'adventure';
      if (AMUSEMENT.test(name)) return 'family';
      if (MARKET.test(name)) return 'markets';
      if (GARDEN.test(name) || OUTDOOR.test(name)) return 'parks';
      return 'family';
    case 'adventure':
      return 'adventure';
    case 'parks':
      // "Scenic landmark" rows are bridges, lighthouses and viewpoints: the
      // outdoor spaces section reads better than hiding them in wildlife.
      return 'parks';
    case 'beaches':
      return 'beaches';
    case 'heritage':
      // Museums are their own section even though the catalogue files them
      // under heritage. Forts, castles and cathedrals stay in heritage.
      if (MUSEUM.test(name)) return 'museums';
      return 'heritage';
    default:
      // `null` for a City / Town row: cities are not a place rail.
      return bucket || null;
  }
}

/** True when a place is one of a curated section's signed-off picks. */
function isInCurated(key, slug) {
  const set = CURATED_SETS[key];
  return Boolean(set && set.has(String(slug || '').trim()));
}

/** The rail keys a place may appear in as a ranking pick, in display order. */
const RANKING_KEYS = SECTIONS.filter((section) => section.kind === 'ranking').map((section) => section.key);

module.exports = {
  SECTIONS,
  SECTION_ORDER: SECTIONS.map((section) => section.key),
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
};
