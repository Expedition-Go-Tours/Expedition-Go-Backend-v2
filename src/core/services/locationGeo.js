/**
 * Location geo helpers — resolve a city name to a centroid and measure
 * great-circle distance. Used by the tours listing to order results
 * "closest to the searched location first".
 *
 * The centroid is cached under the `hp:loctier:*` family so it is cleared
 * together with the rest of the homepage/location caches when a tour changes.
 */

const prisma = require('./prismaClient');
const cache = require('./cacheHelper');
const { resolveGhanaCapital } = require('./ghanaRegions');

/** Great-circle distance in kilometres between two lat/lng points. */
function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Resolve a city or region name to the centroid (average lat/lng) of its
 * ACTIVE, geolocated tours. Cached for an hour; returns null when the name
 * matches neither a city nor a region with geolocated tours (the listing then
 * simply falls back to its default order).
 *
 * Region-shaped names are first-class callers: the location filter stores
 * REGIONS ("Greater Accra Region"), and a city-equality miss therefore falls
 * back to matching `region` with and without the " Region" suffix — stored
 * region values are mostly suffixed, with occasional bare strays
 * ("Greater Accra"), so both forms are attempted.
 *
 * @param {string} city
 * @returns {Promise<{ lat: number, lng: number, city: string } | null>}
 */
async function resolveCityCentroid(city) {
  const name = (city || '').trim();
  if (name.length < 2) return null;

  // Static Ghana gazetteer first: deterministic even when no tour in that city
  // has coordinates yet (Kumasi, Ho, Takoradi, Tamale...). Versioned cache key
  // below keeps stale nulls from the old catalogue-only resolver out of the
  // way after deploy.
  const known = resolveGhanaCapital(name);
  if (known) {
    return {
      lat: known.lat,
      lng: known.lng,
      city: known.city,
      region: known.region,
      source: 'gazetteer',
    };
  }

  const key = `hp:loctier:centroid:v2:${name.toLowerCase()}`;
  return cache.getOrSet(key, async () => {
    const geolocated = { latitude: { not: null }, longitude: { not: null } };
    let rows = await prisma.tour.findMany({
      where: {
        status: 'ACTIVE',
        city: { equals: name, mode: 'insensitive' },
        ...geolocated,
      },
      select: { latitude: true, longitude: true },
      take: 200,
    });
    if (rows.length === 0) {
      const bare = name.replace(/\s+Region$/i, '');
      const regionForms = [...new Set([name, bare, `${bare} Region`])];
      rows = await prisma.tour.findMany({
        where: {
          status: 'ACTIVE',
          region: { in: regionForms, mode: 'insensitive' },
          ...geolocated,
        },
        select: { latitude: true, longitude: true },
        take: 200,
      });
    }
    if (rows.length === 0) return null;
    const lat = rows.reduce((s, r) => s + r.latitude, 0) / rows.length;
    const lng = rows.reduce((s, r) => s + r.longitude, 0) / rows.length;
    return { lat, lng, city: name, region: null, source: 'catalog' };
  }, 3600);
}

/**
 * Cities that have ACTIVE, geolocated tours within `radiusKm` of a point,
 * nearest first. Powers the "no experiences here yet" fallback, where we
 * suggest close-by destinations instead of a dead end.
 *
 * @param {number} lat
 * @param {number} lng
 * @param {number} radiusKm
 * @param {number} limit
 * @param {string} [excludeCity] - skip the searched city itself
 * @returns {Promise<Array<{ city: string, country: string|null, tourCount: number, coverPhoto: string|null, distanceKm: number }>>}
 */
async function findNearbyCities(lat, lng, radiusKm = 150, limit = 8, excludeCity = '') {
  if (lat == null || lng == null) return [];
  const meters = radiusKm * 1000;
  try {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT t.city,
              t.country,
              COUNT(*)::int AS "tourCount",
              MIN(ST_DistanceSphere(t.location_geom::geometry, ST_SetSRID(ST_MakePoint($1, $2), 4326))) / 1000.0 AS "distanceKm",
              (SELECT t2."coverPhoto" FROM "Tour" t2
                 WHERE t2.city = t.city AND t2.status = 'ACTIVE' AND t2."coverPhoto" IS NOT NULL
                 ORDER BY t2."averageRating" DESC NULLS LAST, t2."reviewCount" DESC
                 LIMIT 1) AS "coverPhoto"
         FROM "Tour" t
        WHERE t.status = 'ACTIVE'
          AND t.city IS NOT NULL
          AND t.location_geom IS NOT NULL
          AND ST_DWithin(t.location_geom, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography, $3)
          AND ($4 = '' OR LOWER(t.city) <> LOWER($4))
        GROUP BY t.city, t.country
        ORDER BY "distanceKm" ASC
        LIMIT $5`,
      lng, lat, meters, excludeCity || '', limit
    );
    return rows.map((r) => ({
      city: r.city,
      country: r.country,
      tourCount: r.tourCount,
      coverPhoto: r.coverPhoto || null,
      distanceKm: Math.round(parseFloat(r.distanceKm) * 10) / 10,
    }));
  } catch {
    return [];
  }
}

/**
 * Region centroid — average lat/lng of ACTIVE, geolocated tours in a region.
 * Used when a search resolves to an administrative region (e.g. "Volta Region").
 *
 * @param {string} region
 * @returns {Promise<{ lat: number, lng: number, region: string } | null>}
 */
async function resolveRegionCentroid(region) {
  const name = (region || '').trim();
  if (name.length < 2) return null;

  const key = `hp:loctier:regioncentroid:${name.toLowerCase()}`;
  return cache.getOrSet(key, async () => {
    const rows = await prisma.tour.findMany({
      where: {
        status: 'ACTIVE',
        region: { equals: name, mode: 'insensitive' },
        latitude: { not: null },
        longitude: { not: null },
      },
      select: { latitude: true, longitude: true },
      take: 200,
    });
    if (rows.length === 0) return null;
    const lat = rows.reduce((s, r) => s + r.latitude, 0) / rows.length;
    const lng = rows.reduce((s, r) => s + r.longitude, 0) / rows.length;
    return { lat, lng, region: name };
  }, 3600);
}

module.exports = { haversineKm, resolveCityCentroid, resolveRegionCentroid, findNearbyCities };
