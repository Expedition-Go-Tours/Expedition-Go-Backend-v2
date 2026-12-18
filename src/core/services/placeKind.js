/**
 * Semantic kind for a Places record.
 *
 * `Attraction.placeType` only distinguishes destination rows ("Major City" /
 * "Town"); imported points of interest leave it null. The storefront needs a
 * stable distinction between actual attractions and other catalogue entries
 * (airports, malls, bars/clubs), so classify once here and expose `placeKind`
 * from the place APIs. The rules are deliberately explicit and conservative:
 * anything not matched stays an attraction, and destination rows keep
 * city/town priority.
 */

const PLACE_KINDS = [
  'attraction',
  'city',
  'town',
  'nightlife',
  'transport',
  'shopping',
  'other',
];

const NIGHTLIFE_CATEGORY = /^(?:bar\s*&\s*grill|bars?\s*&\s*clubs?|night\s*club|nightlife)$/i;
const SHOPPING_NAME = /\b(?:mall|hypermarket|retail cent(?:re|er)|shopping cent(?:re|er)|supermarket)\b/i;
const SHOPPING_LEAD = /^the shop\b/i;
// Entertainment venues that happen to sit inside a mall are still attractions.
const SHOPPING_EXCEPTION = /^(?:game it up|silverbird cinemas)\b/i;
const AIRPORT_NAME = /\bairport\b/i;

function placeKindFor(place = {}) {
  const category = String(place.category || '').trim();
  const name = String(place.name || '').trim();
  const placeType = String(place.placeType || '').trim();

  if (/^city\s*\/\s*town$/i.test(category)) {
    return /major city|regional capital/i.test(placeType) ? 'city' : 'town';
  }
  if (NIGHTLIFE_CATEGORY.test(category)) return 'nightlife';
  if (AIRPORT_NAME.test(name)) return 'transport';
  if (
    !SHOPPING_EXCEPTION.test(name) &&
    (SHOPPING_NAME.test(name) || SHOPPING_LEAD.test(name))
  ) {
    return 'shopping';
  }
  return 'attraction';
}

function isAttractionKind(kind) {
  return kind === 'attraction';
}

module.exports = {
  PLACE_KINDS,
  placeKindFor,
  isAttractionKind,
};
