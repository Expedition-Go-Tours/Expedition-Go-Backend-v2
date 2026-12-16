/**
 * Canonical Tour ↔ Place links.
 *
 * A tour "includes" a place only when the supplier's structured itinerary
 * location resolves to an exact Attraction record and we persist a TourPlace
 * row. Reads never match on title/description/tags or slug tokens.
 */

const prisma = require('./prismaClient');
const logger = require('./logger');

const INCLUSION_ROLES = ['VISITED', 'ITINERARY'];

function norm(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function parseJson(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  if (typeof value !== 'string') return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function splitAliases(raw) {
  if (!raw) return [];
  return String(raw)
    .split(/[;,|]/)
    .map((part) => part.trim())
    .filter(Boolean);
}

async function loadPlaceIndex(db = prisma) {
  const attractionModel = db && db.attraction;
  if (!attractionModel || typeof attractionModel.findMany !== 'function') {
    return { byId: new Map(), byKey: new Map(), byToken: new Map(), places: [] };
  }
  const places = await attractionModel.findMany({
    where: { status: 'ACTIVE' },
    select: {
      id: true,
      name: true,
      slug: true,
      aliases: true,
      latitude: true,
      longitude: true,
      town: true,
      region: true,
    },
  });

  const byId = new Map();
  const byKey = new Map(); // exact normalized name / alias / slug -> Set<id>
  const byToken = new Map(); // canonical name key length >= 5 for safe phrase match
  const addKey = (map, key, id) => {
    if (!key) return;
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(id);
  };

  for (const place of places) {
    byId.set(place.id, place);
    const nameKey = norm(place.name);
    addKey(byKey, nameKey, place.id);
    if (nameKey.length >= 5) addKey(byToken, nameKey, place.id);
    addKey(byKey, norm(place.slug), place.id);
    for (const alias of splitAliases(place.aliases)) {
      const key = norm(alias);
      addKey(byKey, key, place.id);
      if (key.length >= 5) addKey(byToken, key, place.id);
    }
  }

  return { byId, byKey, byToken, places };
}

function locationEntries(tourData) {
  const pc = parseJson(tourData && tourData.productContent) || {};
  const entries = [];

  const pushEntry = (entry) => {
    if (!entry) return;
    if (typeof entry === 'string') {
      const name = entry.trim();
      if (name) entries.push({ name });
      return;
    }
    if (typeof entry !== 'object') return;
    const name = String(entry.name || entry.title || '').trim();
    const id = String(entry.attractionId || entry.placeId || '').trim();
    if (!name && !id) return;
    entries.push({
      id: id || null,
      name: name || null,
      slug: String(entry.slug || '').trim() || null,
      lat: entry.lat ?? entry.latitude ?? null,
      lng: entry.lng ?? entry.longitude ?? null,
    });
  };

  // Itinerary locations are the authoritative structured stops.
  if (Array.isArray(pc.locations)) pc.locations.forEach(pushEntry);
  // Some supplier payloads persist structured place objects in attractions.
  if (Array.isArray(pc.attractions)) {
    for (const item of pc.attractions) {
      if (item && typeof item === 'object') pushEntry(item);
    }
  }
  // Legacy rows whose locations blob is absent: the extracted names are still
  // the supplier's own stop names, matched strictly to canonical places.
  if (!Array.isArray(pc.locations) || pc.locations.length === 0) {
    if (Array.isArray(tourData && tourData.attractions)) tourData.attractions.forEach(pushEntry);
  }

  return entries;
}

function kmBetween(a, b) {
  if (!a || !b || a.lat == null || a.lng == null || b.lat == null || b.lng == null) return Infinity;
  const toRad = (n) => (n * Math.PI) / 180;
  const dLat = toRad(Number(b.lat) - Number(a.lat));
  const dLng = toRad(Number(b.lng) - Number(a.lng));
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(Number(a.lat))) * Math.cos(toRad(Number(b.lat))) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
}

/**
 * Resolve a tour's structured locations to canonical place IDs with high
 * precision. Returns { links, unresolved } — ambiguous/unmatched names are
 * left out (and reported for admin review), never guessed.
 */
function resolveTourPlaces(tourData, index) {
  const entries = locationEntries(tourData);
  const linked = new Map(); // attractionId -> { attractionId, name, source }
  const unresolved = [];

  const addPlace = (place, entry) => {
    if (!place) return;
    // If an entry has both name and id but they point at different places,
    // trust the explicit id only when it exists canonically.
    if (!linked.has(place.id)) {
      linked.set(place.id, {
        attractionId: place.id,
        name: place.name,
        matchedEntry: entry,
      });
    }
  };

  for (const entry of entries) {
    if (entry.id) {
      const byId = index.byId.get(entry.id);
      if (byId) {
        addPlace(byId, entry);
        continue;
      }
    }

    const candidates = new Set();
    for (const raw of [entry.name, entry.slug].filter(Boolean)) {
      const key = norm(raw);
      if (!key) continue;
      const exact = index.byKey.get(key);
      if (exact) exact.forEach((id) => candidates.add(id));
    }

    // Safe phrase containment against canonical names/aliases only (e.g.
    // "Kakum National Park Canopy Walkway" contains the canonical name).
    // Never do generic token/slug sibling expansion.
    if (candidates.size === 0 && entry.name) {
      const entryKey = ` ${norm(entry.name)} `;
      for (const [canonicalKey, ids] of index.byToken.entries()) {
        if (canonicalKey.length < 5) continue;
        if (entryKey.includes(` ${canonicalKey} `)) ids.forEach((id) => candidates.add(id));
      }
    }

    // Coordinate fallback only when a location is very close to exactly one
    // canonical place (supplier map-picked lat/lng).
    if (candidates.size === 0 && entry.lat != null && entry.lng != null) {
      const nearest = index.places
        .map((place) => ({ place, km: kmBetween({ lat: entry.lat, lng: entry.lng }, place) }))
        .filter(({ km }) => Number.isFinite(km) && km <= 0.25)
        .sort((a, b) => a.km - b.km);
      if (nearest.length === 1) candidates.add(nearest[0].place.id);
    }

    if (candidates.size === 1) {
      const [id] = candidates;
      addPlace(index.byId.get(id), entry);
      continue;
    }
    if (candidates.size > 1) {
      unresolved.push({ name: entry.name || entry.id, reason: 'ambiguous', candidates: [...candidates] });
    } else if (entry.name || entry.id) {
      unresolved.push({ name: entry.name || entry.id, reason: 'unmatched' });
    }
  }

  return {
    links: [...linked.values()].map(({ attractionId }) => ({ attractionId, role: 'VISITED' })),
    unresolved,
  };
}

/**
 * Replace a tour's supplier-derived TourPlace rows from its current itinerary.
 * Admin manual links are preserved. Safe no-op when the Prisma mock/client
 * doesn't expose the new relation (unit tests).
 */
async function syncTourPlaces(tourId, tourData, db = prisma, { source = 'SUPPLIER', index = null } = {}) {
  if (!tourId || !db || !db.tourPlace || !db.attraction) return { linked: 0, unresolved: [] };
  if (typeof db.tourPlace.deleteMany !== 'function' || typeof db.tourPlace.createMany !== 'function') {
    return { linked: 0, unresolved: [] };
  }
  if (typeof db.attraction.findMany !== 'function') return { linked: 0, unresolved: [] };

  try {
    const placeIndex = index || await loadPlaceIndex(db);
    const { links, unresolved } = resolveTourPlaces(tourData, placeIndex);

    await db.tourPlace.deleteMany({
      where: { tourId, source: { not: 'ADMIN_LINK' } },
    });
    if (links.length > 0) {
      await db.tourPlace.createMany({
        data: links.map((link) => ({
          tourId,
          attractionId: link.attractionId,
          role: link.role,
          source,
        })),
        skipDuplicates: true,
      });
    }
    return { linked: links.length, unresolved };
  } catch (err) {
    logger.warn(`[tourPlaces] sync failed for ${tourId}: ${err.message}`);
    return { linked: 0, unresolved: [{ reason: 'sync_error', error: err.message }] };
  }
}

/**
 * Backfill all tours from their structured productContent / attractions and
 * refresh each active place's tourCount from the canonical relation.
 */
async function syncAllTourPlaces(db = prisma, { dryRun = false } = {}) {
  const placeIndex = await loadPlaceIndex(db);
  const tours = await db.tour.findMany({
    select: { id: true, title: true, status: true, productContent: true, attractions: true },
  });

  const stats = {
    tours: tours.length,
    linkedTours: 0,
    linkedPlaces: 0,
    unresolved: [],
    errors: [],
  };

  for (const tour of tours) {
    const { links, unresolved } = resolveTourPlaces(tour, placeIndex);
    if (unresolved.length > 0) {
      stats.unresolved.push({ tourId: tour.id, title: tour.title, entries: unresolved });
    }
    if (links.length === 0) continue;
    stats.linkedTours += 1;
    stats.linkedPlaces += links.length;
    if (!dryRun) {
      const result = await syncTourPlaces(tour.id, tour, db, { source: 'BACKFILL', index: placeIndex });
      if (result.unresolved.length > 0) stats.errors.push({ tourId: tour.id, error: result.unresolved });
    }
  }

  if (!dryRun && db.attraction && db.tourPlace && typeof db.attraction.findMany === 'function') {
    try {
      const attractions = await db.attraction.findMany({
        where: { status: 'ACTIVE' },
        select: { id: true },
      });
      const counts = new Map();
      if (typeof db.tourPlace.groupBy === 'function') {
        const grouped = await db.tourPlace.groupBy({
          by: ['attractionId'],
          where: {
            role: { in: INCLUSION_ROLES },
            tour: { status: 'ACTIVE' },
          },
          _count: { _all: true },
        });
        for (const row of grouped) counts.set(row.attractionId, row._count?._all ?? row._count?.tourId ?? 0);
      }
      for (const place of attractions) {
        const count = counts.get(place.id) || 0;
        await db.attraction.update({
          where: { id: place.id },
          data: { tourCount: count },
        });
      }
    } catch (err) {
      stats.errors.push({ step: 'refresh_tour_counts', error: err.message });
    }
  }

  return stats;
}

module.exports = {
  INCLUSION_ROLES,
  norm,
  loadPlaceIndex,
  resolveTourPlaces,
  syncTourPlaces,
  syncAllTourPlaces,
};
