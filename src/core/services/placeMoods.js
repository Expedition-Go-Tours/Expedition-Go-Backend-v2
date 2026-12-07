/**
 * Place moods — the taxonomy behind the "What do you want to explore?" rail.
 *
 * The Attraction table's `category` free text is inconsistent ("Beach & Coast",
 * "Nature & Wildlife", "Family-Friendly"), so each mood is a keyword matcher
 * over category + name + about. The same matcher powers `/places/search?
 * category=`, keeping the card counts and the filtered results identical.
 */

const TAG_ORDER = ['featured', 'popular', 'hidden-gem', 'top-rated', 'family', 'scenic'];
const TAG_LABELS = {
  featured: 'Featured',
  popular: 'Popular',
  'hidden-gem': 'Hidden gem',
  'top-rated': 'Top rated',
  family: 'Family-friendly',
  scenic: 'Scenic',
};

const MOODS = [
  {
    key: 'heritage',
    label: 'Heritage & History',
    pattern: /\b(heritage|history|historic|castle|fort|museum|memorial|slave|colonial|monument)\b/i,
  },
  {
    key: 'nature',
    label: 'Nature & Wildlife',
    pattern: /\b(nature|wildlife|national park|forest|rainforest|reserve|safari|elephant|bird|primate)\b/i,
  },
  {
    key: 'beaches',
    label: 'Beaches & Coast',
    pattern: /\b(beach|beaches|coastline|island|lagoon|seaside|shore)\b/i,
  },
  {
    key: 'scenic',
    label: 'Scenic Landscapes',
    pattern: /\b(waterfall|waterfalls|falls|mountain|mountains|lake|hill|hills|viewpoint|volta|scenic|river)\b/i,
  },
  {
    key: 'culture',
    label: 'Culture & Markets',
    pattern: /\b(culture|cultural|market|markets|craft|festival|palace|chief|tradition|artisan)\b/i,
  },
  {
    key: 'family',
    label: 'Family-Friendly',
    pattern: /\b(family|families|garden|gardens|park|parks|zoo|aquarium|playground|nature trail)\b/i,
  },
  {
    key: 'cities',
    label: 'Cities & Towns',
    pattern: null,
  },
  {
    key: 'gardens',
    label: 'Gardens & Parks',
    pattern: /\b(garden|gardens|botanical|park|parks|trail|nature reserve)\b/i,
  },
];

const BY_KEY = new Map(MOODS.map((mood) => [mood.key, mood]));

function normalizeMoodKey(value) {
  return String(value || '').trim().toLowerCase();
}

function isCityRow(place) {
  return place.category === 'City / Town' || place.placeType === 'Major City' || place.placeType === 'Town';
}

function matchesMood(place, key) {
  const mood = BY_KEY.get(normalizeMoodKey(key));
  if (!mood) return false;
  if (mood.key === 'cities') return isCityRow(place);
  // Towns and cities belong in the Cities & Towns mood only; their descriptions
  // mention castles/parks and would otherwise leak into every other rail.
  if (isCityRow(place)) return false;
  if (!mood.pattern) return false;
  return mood.pattern.test(`${place.category || ''} ${place.name || ''} ${place.about || ''}`);
}

function moodLabel(key) {
  return BY_KEY.get(normalizeMoodKey(key))?.label || null;
}

/**
 * At most two tags per place, in the shared priority order. `popular` needs
 * catalogue-level thresholds (the home payload computes them); every other
 * tag is derivable from the row itself.
 */
function computePlaceTags(place, ctx = {}) {
  const tags = [];
  const isCity = isCityRow(place);
  const rating = Number(place.avgRating) || 0;
  const tours = place.tourCount || 0;

  const popularByBookings = ctx.bookingsP90 > 0 && (place.totalBookings || 0) >= ctx.bookingsP90;
  const popularByTours = !(ctx.bookingsP90 > 0) && ctx.tourCountP90 >= 2 && tours >= ctx.tourCountP90;

  if (place.isFeatured) tags.push('featured');
  if (popularByBookings || popularByTours) tags.push('popular');
  if (!isCity && rating >= 4.5 && tours >= 1 && tours <= 6) tags.push('hidden-gem');
  if (rating >= 4.8 && tours >= 1) tags.push('top-rated');
  if (!isCity && matchesMood(place, 'family')) tags.push('family');
  if (!isCity && matchesMood(place, 'scenic')) tags.push('scenic');

  return tags
    .sort((a, b) => TAG_ORDER.indexOf(a) - TAG_ORDER.indexOf(b))
    .slice(0, 2);
}

/**
 * Compact card chips in the prototype's badge style: up to three short labels
 * — a category descriptor, a highlight pulled from the description, and a
 * signal tag ("Top rated"). Kept short so a chip row never becomes chunky.
 */
const CHIP_CATEGORY_RULES = [
  { re: /\b(fort|castle|palace|mosque|memorial|heritage|ruins|landmark|slave|theatre|monument)\b/i, label: 'Historic site' },
  { re: /\b(museum|gallery|art space|art centre|art district)\b/i, label: 'Museum & art' },
  { re: /\bwaterfall/i, label: 'Waterfall' },
  { re: /\b(park|reserve|sanctuary|forest|garden|zoo|conservation|wildlife)\b/i, label: 'Nature & wildlife' },
  { re: /\b(craft|kente|weaving|pottery|carving|creative workshop)\b/i, label: 'Arts & craft' },
  { re: /\b(market|shopping|mall)\b/i, label: 'Local market' },
  { re: /\b(beach|waterfront|estuary|coast|island)\b/i, label: 'Beach & coast' },
  { re: /\b(dining|food|music|bar|grill|café|cafe|restaurant|night)\b/i, label: 'Food & nightlife' },
  { re: /\b(adventure|games|raceway|zipline|quad|amusement|water park|splash|cinema)\b/i, label: 'Adventure & fun' },
  { re: /\b(family outing|marina|resort|pleasure)\b/i, label: 'Family fun' },
  { re: /\b(mountain|hill|lake|river|dam|viewpoint|scenic|waterfall|bridge)\b/i, label: 'Scenic views' },
];

const CHIP_ABOUT_RULES = [
  { re: /canopy/i, label: 'Canopy walkway' },
  { re: /(slave trade|colonial|independence|history|historic)/i, label: 'History' },
  { re: /(wildlife|monkeys?|birds?|elephants?|antelope|butterfl)/i, label: 'Wildlife viewing' },
  { re: /(hik|trail|nature walk|walking)/i, label: 'Walking trails' },
  { re: /(kente|weav|craft|pottery|carving)/i, label: 'Kente & craft' },
  { re: /(waterfall|falls)/i, label: 'Waterfall views' },
  { re: /(beach|swim|ocean|coast|boat)/i, label: 'Beach time' },
  { re: /(market|trading|vendor|produce)/i, label: 'Local market' },
  { re: /(photograph|panoram|sunrise|sunset|viewpoint)/i, label: 'Photo spot' },
  { re: /(picnic|playground|kids|children|family)/i, label: 'Family-friendly' },
];

function computeCardChips(place, ctx = {}) {
  const chips = [];
  const where = `${place.category || ''} ${place.name || ''}`;
  const first = CHIP_CATEGORY_RULES.find((rule) => rule.re.test(where));
  if (first) chips.push(first.label);

  const about = place.about || '';
  const second = CHIP_ABOUT_RULES.find((rule) => rule.re.test(about) && rule.label !== chips[0]);
  if (second) chips.push(second.label);

  const signal = computePlaceTags(place, ctx)
    .map((tag) => TAG_LABELS[tag])
    .find((label) => label && !chips.includes(label));
  if (signal) chips.push(signal);

  return chips.slice(0, 3);
}

module.exports = { MOODS, matchesMood, moodLabel, normalizeMoodKey, computePlaceTags, computeCardChips, TAG_LABELS };
