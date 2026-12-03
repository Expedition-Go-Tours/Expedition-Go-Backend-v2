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

module.exports = { MOODS, matchesMood, moodLabel, normalizeMoodKey, computePlaceTags, TAG_LABELS };
