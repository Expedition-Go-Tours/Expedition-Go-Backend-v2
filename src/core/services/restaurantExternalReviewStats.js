/**
 * External review aggregates for restaurants — sync and recompute.
 *
 * Mirrors the tour external-review pipeline (externalReviewStats.js) but for
 * RestaurantVenue + RestaurantVenueExternalStat. The key differences are
 * intentional:
 *
 *  - Identity is explicit (venueId / venueSlug / googlePlaceId). NO fuzzy title
 *    matching. The tour pipeline needed fuzzy matching because scraped products
 *    came by platform title; restaurants already have stable keys, and fuzzy
 *    matching is what caused misattributed tour reviews.
 *  - Counting policy lives in restaurantVenueStats.js (GOOGLE + TRIPADVISOR
 *    count; 1★ is NOT stripped; Google is a real source here). Do not reuse the
 *    tour combiner.
 *  - After a sync we recompute venue stats AND city ranks for affected cities,
 *    because the public "#N in City" ordinal moves when another venue changes.
 */

const prisma = require('./prismaClient');
const cache = require('./cacheHelper');
const {
  VENUE_COUNTED_SOURCES,
  recomputeRecentStats,
  recomputeVenueStats,
  recomputeCityRanks,
} = require('./restaurantVenueStats');

function toNumber(value) {
  if (value === null || value === undefined) return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function normalizeDistribution(input) {
  if (!input || typeof input !== 'object') return null;
  const out = {};
  let any = false;
  for (const star of [5, 4, 3, 2, 1]) {
    const raw = input[star] !== undefined ? input[star] : input[String(star)];
    const value = Math.max(0, Math.floor(toNumber(raw)));
    out[star] = value;
    if (value > 0) any = true;
  }
  return any ? out : null;
}

function norm(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function buildVenueIndex(venues) {
  const byId = new Map();
  const bySlug = new Map();
  const byGooglePlaceId = new Map();
  for (const venue of venues) {
    if (venue.id) byId.set(venue.id, venue);
    if (venue.slug) bySlug.set(norm(venue.slug).toLowerCase(), venue);
    if (venue.googlePlaceId) byGooglePlaceId.set(norm(venue.googlePlaceId), venue);
  }
  return { byId, bySlug, byGooglePlaceId };
}

/**
 * Resolve a payload row to a venue. Explicit identity only, in priority order.
 * For GOOGLE rows a googlePlaceId match is accepted (stable Places identity).
 */
function resolveVenue(product, index) {
  const venueId = norm(product.venueId);
  if (venueId && index.byId.has(venueId)) return { venue: index.byId.get(venueId), by: 'venueId' };

  const venueSlug = norm(product.venueSlug || product.slug);
  if (venueSlug && index.bySlug.has(venueSlug.toLowerCase())) {
    return { venue: index.bySlug.get(venueSlug.toLowerCase()), by: 'venueSlug' };
  }

  const googlePlaceId = norm(product.googlePlaceId);
  if (googlePlaceId && index.byGooglePlaceId.has(googlePlaceId)) {
    return { venue: index.byGooglePlaceId.get(googlePlaceId), by: 'googlePlaceId' };
  }

  return null;
}

function normalizeProduct(product) {
  if (!product || typeof product !== 'object') return { error: 'invalid-product' };
  const source = norm(product.source).toUpperCase();
  if (!VENUE_COUNTED_SOURCES.includes(source)) return { error: 'unsupported-source' };

  const reviewCount = Math.max(0, Math.floor(toNumber(product.reviewCount)));
  const rawRating = toNumber(product.rating);
  if (reviewCount <= 0 || rawRating <= 0) return { error: 'no-official-totals' };

  return {
    value: {
      source,
      rating: Math.min(5, Math.round(rawRating * 100) / 100),
      reviewCount,
      distribution: normalizeDistribution(product.distribution),
      productId: norm(product.productId) || null,
      productUrl: norm(product.productUrl || product.url) || null,
    },
  };
}

/**
 * Sync external restaurant review aggregates.
 *
 * @param {{ products?: any[], dryRun?: boolean }} payload
 * @returns {Promise<object>} summary
 */
async function syncRestaurantExternalReviewStats(payload = {}) {
  const products = Array.isArray(payload.products) ? payload.products : [];
  const syncStartedAt = new Date();

  const venues = await prisma.restaurantVenue.findMany({
    select: { id: true, slug: true, googlePlaceId: true, city: true, region: true, name: true },
  });
  const index = buildVenueIndex(venues);

  const touchedSources = new Set();
  const rows = [];
  const unmatched = [];
  const seen = new Set();

  for (const product of products) {
    const normalized = normalizeProduct(product);
    if (normalized.error) {
      if (normalized.error !== 'invalid-product') {
        unmatched.push({
          source: norm(product && product.source).toUpperCase() || null,
          venueSlug: norm(product && (product.venueSlug || product.slug)) || null,
          googlePlaceId: norm(product && product.googlePlaceId) || null,
          reason: normalized.error,
        });
      }
      continue;
    }

    const match = resolveVenue(product, index);
    if (!match) {
      unmatched.push({
        source: normalized.value.source,
        venueSlug: norm(product.venueSlug || product.slug) || null,
        googlePlaceId: norm(product.googlePlaceId) || null,
        reason: 'no-venue-match',
      });
      continue;
    }

    const row = { venueId: match.venue.id, city: match.venue.city || null, ...normalized.value };
    const dedupeKey = `${row.venueId}:${row.source}`;
    if (seen.has(dedupeKey)) {
      const i = rows.findIndex((r) => `${r.venueId}:${r.source}` === dedupeKey);
      if (i >= 0 && row.reviewCount > rows[i].reviewCount) rows[i] = row;
      continue;
    }
    seen.add(dedupeKey);
    rows.push(row);
    touchedSources.add(row.source);
  }

  const touchedVenueIds = [...new Set(rows.map((r) => r.venueId))];
  const affectedCities = [...new Set(rows.map((r) => r.city).filter(Boolean))];

  if (payload.dryRun) {
    return {
      dryRun: true,
      matched: rows.length,
      venues: touchedVenueIds.length,
      sources: [...touchedSources],
      unmatched,
    };
  }

  if (rows.length > 0) {
    await prisma.$transaction(
      rows.map((row) =>
        prisma.restaurantVenueExternalStat.upsert({
          where: { venueId_source: { venueId: row.venueId, source: row.source } },
          create: {
            venueId: row.venueId,
            source: row.source,
            rating: row.rating,
            reviewCount: row.reviewCount,
            distribution: row.distribution,
            productId: row.productId,
            productUrl: row.productUrl,
            syncedAt: syncStartedAt,
          },
          update: {
            rating: row.rating,
            reviewCount: row.reviewCount,
            distribution: row.distribution,
            productId: row.productId,
            productUrl: row.productUrl,
            syncedAt: syncStartedAt,
          },
        })
      )
    );
  }

  // Remove stale rows for sources this run covered but did not refresh.
  // Default (tours parity): prune globally for touched sources so a complete
  // dataset removes rows no longer present. For partial syncs pass
  // pruneStale:false to only prune within venues touched by this payload.
  const orphanedVenueIds = [];
  const orphanedCities = [];
  const pruneStale = payload.pruneStale !== false;
  if (touchedSources.size > 0) {
    const staleWhere = {
      source: { in: [...touchedSources] },
      syncedAt: { lt: syncStartedAt },
      ...(pruneStale ? {} : { venueId: { in: touchedVenueIds } }),
    };
    const stale = touchedVenueIds.length > 0 || pruneStale
      ? await prisma.restaurantVenueExternalStat.findMany({
          where: staleWhere,
          select: { id: true, venueId: true, venue: { select: { city: true } } },
        })
      : [];
    if (stale.length > 0) {
      await prisma.restaurantVenueExternalStat.deleteMany({
        where: { id: { in: stale.map((r) => r.id) } },
      });
    }
    for (const row of stale) {
      orphanedVenueIds.push(row.venueId);
      if (row.venue && row.venue.city) orphanedCities.push(row.venue.city);
    }
  }

  const allTouchedVenueIds = [...new Set([...touchedVenueIds, ...orphanedVenueIds])];
  const allAffectedCities = [...new Set([...affectedCities, ...orphanedCities])];

  // Recent window feeds the blended rating used by recomputeVenueStats.
  if (allTouchedVenueIds.length > 0) {
    await recomputeRecentStats(allTouchedVenueIds);
    await recomputeVenueStats(allTouchedVenueIds);
  }

  for (const city of allAffectedCities) {
    await recomputeCityRanks(city).catch(() => {});
  }

  // Restaurant listings are cached; clear so the new headline/rank shows up.
  await cache.invalidateKeys(['restaurant:*']).catch(() => {});

  return {
    matched: rows.length,
    venues: touchedVenueIds.length,
    recomputed: allTouchedVenueIds.length,
    sources: [...touchedSources],
    staleDeleted: orphanedVenueIds.length,
    unmatched,
  };
}

module.exports = {
  syncRestaurantExternalReviewStats,
  resolveVenue,
  buildVenueIndex,
  normalizeProduct,
};
