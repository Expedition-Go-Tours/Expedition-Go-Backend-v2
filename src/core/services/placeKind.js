/**
 * Semantic kind for a Places record.
 *
 * Primary source: the official TravioGhana 356-place catalogue classification
 * (Listing Group / Primary Category / Place Type), imported into Attraction by
 * placesCategorisationImport.js. Legacy/unimported rows fall back to the
 * conservative name/category rules. Destination rows (City / Town) always win
 * over catalogue groups.
 */

const PLACE_KINDS = [
  'attraction',
  'city',
  'town',
  'nightlife',
  'transport',
  'landmark',
  'shopping',
  'leisure',
  'other',
];

const NIGHTLIFE_CATEGORY = /^(?:bar\s*&\s*grill|bars?\s*&\s*clubs?|night\s*club|nightlife)$/i;
const SHOPPING_NAME = /\b(?:mall|hypermarket|retail cent(?:re|er)|shopping cent(?:re|er)|supermarket)\b/i;
const SHOPPING_LEAD = /^the shop\b/i;
const SHOPPING_EXCEPTION = /^(?:game it up|silverbird cinemas)\b/i;
const AIRPORT_NAME = /\bairport\b/i;

const CULTURE_OR_NATURE_GROUP = /^(?:historical\s*&\s*cultural\s+attractions|nature\s*&\s*outdoor\s+attractions)$/i;
const ACTIVITIES_GROUP = /^activities\s*&\s*experiences$/i;
const ARTS_GROUP = /^arts,\s*education\s*&\s*entertainment$/i;
const SHOPPING_GROUP = /^shopping$/i;
const LEISURE_GROUP = /^resorts?\s*&\s*leisure$/i;
const TRANSPORT_CIVIC_GROUP = /^transport\s*&\s*civic\s+landmarks$/i;

function placeKindFor(place = {}) {
  const category = String(place.category || '').trim();
  const name = String(place.name || '').trim();
  const placeType = String(place.placeType || '').trim();
  const listingGroup = String(place.listingGroup || '').trim();
  const primaryCategory = String(place.primaryCategory || '').trim();

  if (/^city\s*\/\s*town$/i.test(category)) {
    return /major city|regional capital/i.test(placeType) ? 'city' : 'town';
  }

  if (listingGroup) {
    // Nightlife is the one Primary Category override inside the Arts group
    // (jazz clubs, bars, nightclubs, beachfront nightlife venues).
    if (/^nightlife\s*&\s*entertainment$/i.test(primaryCategory)) return 'nightlife';
    if (SHOPPING_GROUP.test(listingGroup)) return 'shopping';
    if (LEISURE_GROUP.test(listingGroup)) return 'leisure';
    if (TRANSPORT_CIVIC_GROUP.test(listingGroup)) {
      return /airport|airfield|transport hub|international airport/i.test(`${placeType} ${name}`)
        ? 'transport'
        : 'landmark';
    }
    if (ARTS_GROUP.test(listingGroup) || ACTIVITIES_GROUP.test(listingGroup) || CULTURE_OR_NATURE_GROUP.test(listingGroup)) {
      return 'attraction';
    }
  }

  // Fallback for rows without the imported catalogue classification.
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
