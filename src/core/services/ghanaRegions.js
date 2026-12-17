/**
 * Ghana's 16 administrative regions and their capitals.
 *
 * Single source of truth: the attractions XLSX import and the homepage
 * "Popular Destinations" section both bucket places by region, so they must
 * agree on which city represents a region.
 */

const GHANA_REGION_CAPITALS = {
  'Greater Accra': 'Accra',
  Ashanti: 'Kumasi',
  Central: 'Cape Coast',
  Eastern: 'Koforidua',
  Western: 'Sekondi-Takoradi',
  Volta: 'Ho',
  Bono: 'Sunyani',
  Northern: 'Tamale',
  Oti: 'Dambai',
  'Bono East': 'Techiman',
  Ahafo: 'Goaso',
  Savannah: 'Damongo',
  'North East': 'Nalerigu',
  'Upper East': 'Bolgatanga',
  'Upper West': 'Wa',
  'Western North': 'Sefwi Wiawso',
};

const GHANA_REGION_KEYS = new Map(
  Object.keys(GHANA_REGION_CAPITALS).map((r) => [r.toLowerCase(), r])
);

/**
 * Fixed coordinates for Ghana's 16 region capitals.
 *
 * Proximity must not depend on which tours happen to have coordinates stored:
 * deriving "Kumasi" from the average of tour rows returned null whenever no
 * active tour carried city="Kumasi", silently breaking distance sorting for
 * every nearby rail. These are stable geographic facts for the capital cities.
 */
const GHANA_CAPITAL_COORDS = {
  Accra: { lat: 5.6037, lng: -0.1870 },
  Kumasi: { lat: 6.6885, lng: -1.6244 },
  'Cape Coast': { lat: 5.1053, lng: -1.2466 },
  Koforidua: { lat: 6.0940, lng: -0.2591 },
  'Sekondi-Takoradi': { lat: 4.9048, lng: -1.7786 },
  Ho: { lat: 6.6115, lng: 0.4713 },
  Sunyani: { lat: 7.3399, lng: -2.3268 },
  Tamale: { lat: 9.4034, lng: -0.8424 },
  Dambai: { lat: 8.0667, lng: 0.1833 },
  Techiman: { lat: 7.5909, lng: -1.9344 },
  Goaso: { lat: 6.8036, lng: -2.5172 },
  Damongo: { lat: 9.0833, lng: -1.8167 },
  Nalerigu: { lat: 10.5236, lng: -0.3694 },
  Bolgatanga: { lat: 10.7856, lng: -0.8514 },
  Wa: { lat: 10.0601, lng: -2.5099 },
  'Sefwi Wiawso': { lat: 6.2167, lng: -2.4833 },
};

function normalizePlaceKey(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const CAPITAL_REGION_BY_KEY = new Map(
  Object.entries(GHANA_REGION_CAPITALS).map(([region, capital]) => [
    normalizePlaceKey(capital),
    region,
  ])
);

// Common spellings GeoIP/form inputs use for the same capital.
const CAPITAL_ALIASES = {
  takoradi: 'Sekondi-Takoradi',
  sekondi: 'Sekondi-Takoradi',
};

/**
 * Resolve a city, capital alias or region name to its canonical capital + fixed
 * coordinates. Returns null for anything outside the 16-capital gazetteer.
 */
function resolveGhanaCapital(query) {
  const raw = String(query || '').trim();
  if (raw.length < 2) return null;

  const canonicalRegion = canonicalGhanaRegion(raw);
  let region = canonicalRegion;

  if (!region) {
    const key = normalizePlaceKey(raw);
    const alias = CAPITAL_ALIASES[key];
    const target = normalizePlaceKey(alias || raw);
    region = CAPITAL_REGION_BY_KEY.get(target) || null;
  }
  if (!region) return null;

  const city = GHANA_REGION_CAPITALS[region];
  const coords = GHANA_CAPITAL_COORDS[city];
  if (!coords) return null;
  return { city, region, lat: coords.lat, lng: coords.lng };
}

/**
 * The canonical bare region name ("Eastern") for any spelling the catalog uses
 * ("Eastern", "Eastern Region", "eastern region"), or null when it is not one
 * of Ghana's 16 regions.
 */
function canonicalGhanaRegion(region) {
  const s = String(region || '').trim().replace(/\s+region$/i, '').trim();
  if (!s) return null;
  return GHANA_REGION_KEYS.get(s.toLowerCase()) || null;
}

/**
 * The capital city for a region in any of its spellings, or null when the
 * region is unknown.
 */
function capitalForRegion(region) {
  const canonical = canonicalGhanaRegion(region);
  return canonical ? GHANA_REGION_CAPITALS[canonical] : null;
}

/** The bare region for a capital city ("Accra" → "Greater Accra"), or null. */
function regionForCapital(city) {
  const target = String(city || '').trim().toLowerCase();
  if (!target) return null;
  for (const [region, capital] of Object.entries(GHANA_REGION_CAPITALS)) {
    if (capital.toLowerCase() === target) return region;
  }
  return null;
}

module.exports = {
  GHANA_REGION_CAPITALS,
  GHANA_CAPITAL_COORDS,
  canonicalGhanaRegion,
  capitalForRegion,
  regionForCapital,
  resolveGhanaCapital,
};
