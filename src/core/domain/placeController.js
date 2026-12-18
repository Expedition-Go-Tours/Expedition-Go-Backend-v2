/**
 * Place endpoints for the search bar — resolve a query to a canonical place
 * (or null), and suggest grouped results the way GetYourGuide does:
 * "Places to see" (destinations + attractions) and "Things to do" (tours).
 *
 * Read-only, cheap, cached. `scope` selects the catalog (lite/expedition =
 * expedition catalog, ghana = TravioGhana catalog, default = all).
 */

const crypto = require('crypto');
const prisma = require('../services/prismaClient');
const cache = require('../services/cacheHelper');
const catchAsync = require('../services/catchAsync');
const { resolvePlace } = require('../services/placeResolver');
const { listMajorCities, searchPlaces } = require('../services/destinationCities');
const { getPlacesHome } = require('../services/placesHome');
const { computePlaceTags } = require('../services/placeMoods');
const { placeKindFor } = require('../services/placeKind');

/** Map the `scope` query param to a resolver scope. */
function parseScope(req) {
  const s = String(req.query.scope || '').toLowerCase();
  if (s === 'ghana' || s === 'travioghana') return { ghanaOnly: true };
  if (s === 'lite' || s === 'expedition') return { expeditionOnly: true };
  return {};
}

/** Catalog scope filter for Prisma queries. */
function scopeWhere(scope) {
  if (scope.ghanaOnly) return { travioGhanaTour: { isActive: true } };
  if (scope.expeditionOnly) return { expeditionTour: { isActive: true } };
  return {};
}

const SOCIAL_KEYS = ['facebook', 'instagram', 'tiktok', 'youtube', 'x', 'linkedin'];

/**
 * Shape the visit-info row for the storefront. Nulls are kept (the UI decides
 * what to hide) but the social object and Tripadvisor block are only present
 * when they carry something.
 */
function buildVisitInfo(visitInfo) {
  if (!visitInfo) return null;
  const social = {};
  for (const key of SOCIAL_KEYS) {
    if (visitInfo[key]) social[key] = visitInfo[key];
  }
  return {
    phone: visitInfo.phone || null,
    email: visitInfo.email || null,
    website: visitInfo.website || null,
    address: visitInfo.address || null,
    postalCode: visitInfo.postalCode || null,
    hours: visitInfo.hours || null,
    alternativeHours: visitInfo.alternativeHours || null,
    hoursAdvisory: visitInfo.hoursAdvisory || null,
    hoursStatus: visitInfo.hoursStatus || null,
    background: visitInfo.background || null,
    visitorNotes: visitInfo.visitorNotes || null,
    accessNote: visitInfo.accessNote || null,
    bookingNotes: visitInfo.bookingNotes || null,
    mapsUrl: visitInfo.googleMapsUrl || null,
    social: Object.keys(social).length > 0 ? social : null,
    tripadvisor:
      visitInfo.tripadvisorRating != null
        ? {
          rating: visitInfo.tripadvisorRating,
          reviews: visitInfo.tripadvisorReviewCount,
          url: visitInfo.tripadvisorUrl || null,
        }
        : null,
  };
}

/**
 * GET /api/places/home?lat=&lng=
 *
 * The eight scored rails behind the storefront's Places index. Cached; the
 * location is bucketed so GPS jitter does not fragment the cache.
 */
exports.home = catchAsync(async (req, res) => {
  const lat = req.query.lat != null && req.query.lat !== '' ? Number(req.query.lat) : null;
  const lng = req.query.lng != null && req.query.lng !== '' ? Number(req.query.lng) : null;
  const data = await getPlacesHome({
    lat: Number.isFinite(lat) ? lat : null,
    lng: Number.isFinite(lng) ? lng : null,
  });
  res.json({ status: 'success', data });
});

/**
 * GET /api/places/sitemap
 *
 * Every active place slug (plus its last update) for the storefront sitemap.
 * The directory endpoint caps at 100 rows, which silently dropped most of the
 * catalogue from the sitemap; this returns all of them.
 */
exports.sitemap = catchAsync(async (req, res) => {
  const rows = await prisma.attraction.findMany({
    where: { status: 'ACTIVE' },
    select: { slug: true, updatedAt: true, lastComputedAt: true },
    orderBy: [{ tourCount: 'desc' }, { name: 'asc' }],
    take: 5000,
  });
  res.json({
    status: 'success',
    data: {
      places: rows
        .filter((r) => r.slug)
        .map((r) => ({
          slug: r.slug,
          updatedAt: r.updatedAt || r.lastComputedAt || null,
        })),
    },
  });
});

/**
 * GET /api/places/:slug/tours
 * Tours canonically linked to this place (TourPlace relation).
 */
exports.tours = catchAsync(async (req, res) => {
  const slug = String(req.params.slug || '').trim();
  if (!slug) return res.status(400).json({ status: 'error', message: 'slug is required' });

  const place = await prisma.attraction.findFirst({
    where: {
      status: 'ACTIVE',
      OR: [
        { slug },
        { slug: { equals: slug, mode: 'insensitive' } },
      ],
    },
    select: { id: true, name: true, slug: true },
  });
  if (!place) return res.status(404).json({ status: 'error', message: 'Place not found' });

  const limit = Math.min(Math.max(parseInt(req.query.limit) || 12, 1), 20);
  const ranking = require('../services/homepageRanking');
  const tours = await ranking.getToursForAttractionId(place.id, limit, true, false);
  res.json({ status: 'success', data: { place, tours } });
});

/**
 * GET /api/places/:slug
 *
 * One curated place (city, town or attraction) plus nearby places for the
 * storefront's Places detail page. Slug-first so URLs are stable when a name
 * changes; falls back to a name match for links created before slugs shipped.
 */
exports.detail = catchAsync(async (req, res) => {
  const slug = String(req.params.slug || '').trim();
  const name = String(req.query.name || '').trim();
  if (!slug && !name) {
    return res.status(400).json({ status: 'error', message: 'slug is required' });
  }

  // v3: listingGroup / primaryCategory / placeType added; bypass cached v2 responses.
  const cacheKey = `hp:place:detail:v3:${slug || name}`;
  const data = await cache.getOrSet(cacheKey, async () => {
    const place = slug
      ? await prisma.attraction.findFirst({
          where: {
            status: 'ACTIVE',
            OR: [
              { slug },
              { slug: { equals: slug, mode: 'insensitive' } },
              ...(name ? [{ name: { equals: name, mode: 'insensitive' } }] : []),
            ],
          },
          include: { visitInfo: true },
        })
      : await prisma.attraction.findFirst({
          where: { status: 'ACTIVE', name: { equals: name, mode: 'insensitive' } },
          include: { visitInfo: true },
        });

    if (!place) return { place: null, nearby: [] };

    // Nearby = same town first, then the rest of the region. Sorted in JS so
    // the town rows are not crowded out by a popular region-wide attraction.
    const nearby = await prisma.attraction.findMany({
      where: {
        status: 'ACTIVE',
        id: { not: place.id },
        OR: [
          ...(place.town ? [{ town: { equals: place.town, mode: 'insensitive' } }] : []),
          ...(place.region ? [{ region: { equals: place.region, mode: 'insensitive' } }] : []),
        ],
      },
      select: {
        name: true,
        slug: true,
        town: true,
        region: true,
        category: true,
        placeType: true,
        listingGroup: true,
        primaryCategory: true,
        heroImage: true,
        tourCount: true,
        avgRating: true,
        startingPrice: true,
      },
      orderBy: [{ tourCount: 'desc' }, { avgRating: 'desc' }],
      take: 24,
    });

    const town = String(place.town || '').toLowerCase();
    const sorted = nearby
      .map((row) => ({
        ...row,
        _sameTown: town && String(row.town || '').toLowerCase() === town ? 1 : 0,
      }))
      .sort((a, b) => b._sameTown - a._sameTown)
      .slice(0, 8)
      .map(({ _sameTown, ...row }) => ({ ...row, placeKind: placeKindFor(row) }));

    // Gallery — the place's own attached library images. All matched rows are
    // shown (rights are surfaced as credit/license under the gallery, not used
    // to hide the place's own photos), so a place never falls back to tour or
    // nearby images on the storefront.
    const gallery = await prisma.placeMedia.findMany({
      where: {
        attractionId: place.id,
        kind: 'library',
        mappingStatus: 'matched',
      },
      orderBy: { sortOrder: 'asc' },
      select: { url: true, credit: true, license: true },
      take: 12,
    });

    // The hero is excluded from the gallery above, so its credit has to travel
    // separately: most of the catalogue's heroes are CC BY / CC BY-SA, and an
    // unattributed hero is a licence breach, not a cosmetic gap. Matched by URL
    // because some heroes are library rows promoted later.
    const heroMedia = place.heroImage
      ? await prisma.placeMedia.findFirst({
          where: { attractionId: place.id, url: place.heroImage },
          select: { credit: true, license: true },
        })
      : null;

    return {
      place: {
        id: place.id,
        name: place.name,
        slug: place.slug,
        town: place.town,
        region: place.region,
        category: place.category,
        placeType: place.placeType,
        listingGroup: place.listingGroup ?? null,
        primaryCategory: place.primaryCategory ?? null,
        placeKind: placeKindFor(place),
        about: place.about,
        aliases: place.aliases,
        latitude: place.latitude,
        longitude: place.longitude,
        heroImage: place.heroImage,
        heroCredit: heroMedia ? heroMedia.credit : null,
        heroLicense: heroMedia ? heroMedia.license : null,
        tourCount: place.tourCount,
        avgRating: place.avgRating,
        // The displayed star: our review mean once reviews exist, falling
        // back to the tour-derived rating until the first review lands.
        reviewAvgRating: place.reviewAvgRating ?? null,
        reviewCount: place.reviewCount ?? 0,
        totalBookings: place.totalBookings,
        startingPrice: place.startingPrice,
        tags: computePlaceTags(place, {}),
        gallery,
        visit: buildVisitInfo(place.visitInfo),
      },
      nearby: sorted,
    };
  }, 600);

  if (!data.place) {
    return res.status(404).json({ status: 'error', message: 'Place not found' });
  }
  res.json({ status: 'success', data });
});

/**
 * GET /api/places/resolve?q=&scope=
 * Resolve a query to a canonical place with coordinates, or null. Used by the
 * storefront to decide whether to scope a listing to a place or text-search.
 */
exports.resolve = catchAsync(async (req, res) => {
  const q = (req.query.q || '').trim();
  const place = q.length >= 2 ? await resolvePlace(q, parseScope(req)) : null;
  res.json({ status: 'success', data: { query: q, place } });
});

/**
 * GET /api/places/cities
 *
 * The curated major-city picklist (Ghana's 16 region capitals). Suppliers
 * choose from this so a tour's city is canonical from creation, instead of
 * whatever the geocoder returns for an address ("La-Dade-Kotopon Municipal
 * District"). Cached — it only changes when the attractions XLSX does.
 */
exports.cities = catchAsync(async (req, res) => {
  const cities = await cache.getOrSet('hp:place:cities', () => listMajorCities(), 3600);
  res.json({ status: 'success', data: { cities } });
});

/**
 * GET /api/places/search?q=&limit=&types=
 *
 * Flat, typed autocomplete over the curated places catalog (cities, towns and
 * attractions — the XLSX import). Used by the supplier product builder's
 * location modal. `types` is a comma-separated subset of `city,town,attraction`
 * (e.g. a city picker sends `types=city,town`). Cached per query; empty `q`
 * returns major cities + top places.
 */
exports.search = catchAsync(async (req, res) => {
  const q = String(req.query.q || '').trim();
  const region = String(req.query.region || '').trim();
  const category = String(req.query.category || '').trim();
  const sort = String(req.query.sort || '').trim();
  const minRating = Number(req.query.minRating) || 0;
  const page = Math.max(1, Number(req.query.page) || 1);
  const paging = req.query.page != null && req.query.page !== '';
  const lat = req.query.lat != null && req.query.lat !== '' ? Number(req.query.lat) : null;
  const lng = req.query.lng != null && req.query.lng !== '' ? Number(req.query.lng) : null;
  const limit = Math.min(Math.max(parseInt(req.query.limit) || 25, 1), 100);
  // With paging, fetch the full filtered set once and slice per page below.
  const fetchLimit = paging ? 3000 : limit;
  const allowedTypes = new Set(['city', 'town', 'attraction']);
  const types = String(req.query.types || '')
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter((t) => allowedTypes.has(t));
  const typesKey = types.length > 0 ? [...types].sort().join(',') : 'all';
  // v3: listingGroup / primaryCategory / placeType added; bypass cached v2 responses.
  const key = `hp:place:search:v3:${crypto.createHash('md5').update(`${q.toLowerCase()}:${paging ? 'all' : limit}:${typesKey}:${region.toLowerCase()}:${category.toLowerCase()}:${sort.toLowerCase()}:${minRating}:${Number.isFinite(lat) ? lat : ''}:${Number.isFinite(lng) ? lng : ''}`).digest('hex')}`;
  const all = await cache.getOrSet(key, () => searchPlaces(q, fetchLimit, types.length > 0 ? types : null, region, category, sort, {
      lat: Number.isFinite(lat) ? lat : null,
      lng: Number.isFinite(lng) ? lng : null,
      minRating,
      paging,
    }), 3600);

  const total = all.length;
  const places = paging ? all.slice((page - 1) * limit, page * limit) : all;
  res.json({
    status: 'success',
    data: {
      places,
      total,
      page,
      pageSize: limit,
      pages: Math.max(1, Math.ceil(total / limit)),
    },
  });
});

exports.suggest = catchAsync(async (req, res) => {
  const q = (req.query.q || '').trim();
  const limit = Math.min(parseInt(req.query.limit) || 6, 10);
  const scope = parseScope(req);

  if (q.length < 2) {
    return res.json({ status: 'success', data: { query: q, placesToSee: [], thingsToDo: [] } });
  }

  const cacheKey = `hp:place:suggest:${scope.ghanaOnly ? 'ghana' : scope.expeditionOnly ? 'exp' : 'all'}:${crypto.createHash('md5').update(`${q.toLowerCase()}:${limit}`).digest('hex')}`;
  const scopeFilter = scopeWhere(scope);

  const data = await cache.getOrSet(cacheKey, async () => {
    // Destinations — catalog cities matching the query, most tours first.
    const cities = await prisma.tour.groupBy({
      by: ['city', 'country'],
      where: { status: 'ACTIVE', city: { contains: q, mode: 'insensitive' }, ...scopeFilter },
      _count: { _all: true },
      orderBy: { _count: { city: 'desc' } },
      take: limit,
    }).catch(() => []);

    // Attractions — curated names matching the query.
    const attractions = await prisma.attraction.findMany({
      where: { status: 'ACTIVE', name: { contains: q, mode: 'insensitive' } },
      select: { name: true, slug: true, heroImage: true, tourCount: true, region: true },
      orderBy: [{ tourCount: 'desc' }, { avgRating: 'desc' }],
      take: limit,
    }).catch(() => []);

    // Regions — match Ghana region names.
    const GHANA_REGIONS = [
      'Ahafo','Ashanti','Bono','Bono East','Central','Eastern',
      'Greater Accra','North East','Northern','Oti','Savannah',
      'Upper East','Upper West','Volta','Western','Western North',
    ];
    const nq = String(q || '').toLowerCase().trim();
    const regionMatches = GHANA_REGIONS
      .filter(r => r.toLowerCase().includes(nq) || `${r} Region`.toLowerCase().includes(nq))
      .slice(0, 3)
      .map(r => ({
        id: `region-${r}`,
        type: 'region',
        name: `${r} Region`,
        region: r,
        city: null,
        country: null,
        tourCount: 0,
        image: null,
      }));

    // Tours — title matches, most reviewed first.
    const tours = await prisma.tour.findMany({
      where: { status: 'ACTIVE', title: { contains: q, mode: 'insensitive' }, ...scopeFilter },
      select: { id: true, title: true, slug: true, coverPhoto: true, city: true, country: true, averageRating: true },
      orderBy: [{ reviewCount: 'desc' }, { totalBookings: 'desc' }],
      take: limit,
    }).catch(() => []);

    const placesToSee = [
      ...cities
        .filter((c) => c.city)
        .map((c) => ({
          id: `dest-${c.city}`,
          type: 'destination',
          name: c.city,
          city: c.city,
          country: c.country || null,
          tourCount: c._count?._all ?? 0,
          image: null,
        })),
      ...attractions.map((a) => ({
        id: `attr-${a.name}`,
        type: 'attraction',
        name: a.name,
        slug: a.slug || null,
        city: null,
        country: null,
        region: a.region || null,
        tourCount: a.tourCount ?? 0,
        image: a.heroImage || null,
      })),
      ...regionMatches,
    ].slice(0, limit * 2);

    const thingsToDo = tours.map((t) => ({
      id: t.id,
      title: t.title,
      slug: t.slug,
      image: t.coverPhoto || null,
      city: t.city || null,
      country: t.country || null,
      rating: t.averageRating != null ? Number(t.averageRating) : null,
    }));

    return { query: q, placesToSee, thingsToDo };
  }, 300);

  res.json({ status: 'success', data });
});
