const crypto = require('crypto');
const prisma = require('./services/prismaClient');
const catchAsync = require('./services/catchAsync');
const AppError = require('./services/appError');
const cache = require('./services/cacheHelper');
const { sendEmail, sendSupplierCancellationEmail } = require('./services/emailService');
const { enqueueEvent, enqueueEmail, enqueueNotification } = require('./services/queue');
const { validateTravelerInfo, generateBookingNumber, evaluateCancellationPolicy, customerModifyState, isValidEmail } = require('./services/bookingHelpers');
const { releaseUnsettledPayment } = require('./services/releaseUnsettledPayment');
const { syncOfferSeats } = require('./services/offerSeats');
const { checkTourAvailability, calculateTourPrice, cheapestRetailPrice } = require('./services/tourHelpers');
const { evaluateBookingAvailability, resolveSlotCutoffHours, cutoffLabel, getTourTimezone, zonedDateKey, zonedTimeToUtc, toDateKey, travelerCount, parseBlob, cutoffAnchorUtc } = require('./services/availabilityCore');
const { travelerParts } = require('./services/travelerBreakdown');
const { resolvePickupSelection, normalizePickupSnapshot } = require('./services/geoUtils');
const { pickupChange } = require('./services/pickupChange');
const { validatePassengerMix } = require('./services/passengerMix');
const { createPaymentIntent, createCheckoutSession, createCustomCheckoutPaymentIntent, createCustomerSession, calculateCommission, getStripe, ensureStripeCustomer } = require('./services/stripeHelpers');
const payments = require('./services/payments');
const { cardSummaryFromIntent } = require('./services/stripeCardSummary');
const { resolveAllowedClientUrl } = require('./services/clientOrigin');
const { acquireHold, releaseHold, HOLD_MINUTES } = require('./services/checkoutHold');
const { findConflictingBooking, resolveCheckoutConflict } = require('./services/bookingConflict');
const { validateEmailDomain } = require('./services/bookingEmail');
const { notifyAdmin } = require('./services/adminNotificationService');
const { notifyAdminBookingCancelled } = require('./services/bookingCancelledNotice');
const getConfig = require('./services/getConfig');
const { haversineKm, resolveCityCentroid } = require('./services/locationGeo');
const { placeTourIds } = require('./services/placeListing');
const { placeRankFor, normalizeRegion } = require('./services/placeResolver');
const { detachBookingFromActiveRequests } = require('./services/financeHelpers');
const { detachBookingFromInvoices } = require('./services/invoiceService');
const { logActivity } = require('./services/auditLogger');
const {
  quoteBookingModification,
  applyBookingModification,
  discardParkedChange,
  capturePaypalTopUp,
  refundCancelledBooking,
} = require('./services/bookingModify');
const { shouldCountTourView } = require('./services/viewTracking');
const ranking = require('./services/homepageRanking');
const eventEmitter = require('./services/eventEmitter');
const { sanitizeBookingPaymentInternals } = require('./services/sanitizeBookings');
const { withChoiceToken } = require('./services/cancellationReasons');
const { bookingRefundState } = require('./services/bookingRefundState');
const { tourMatchWhere, isTourIdParam } = require('./services/tourLookup');
const { notifyDiscord } = require('./services/discordNotifier');
const { salesBookingCancelled } = require('./services/channelEmbeds');

const { getBrand, eventNamespaceForSource } = require('../../config/brands');
const { isEnabled } = require('./services/featureFlags');
const {
  toPublicVenue,
  offerInclude,
  BRANDS: RESTAURANT_BRANDS,
} = require('./services/restaurantVenueService');
function makeStorefrontController(brandKey) {
  const BRAND = getBrand(brandKey);

  const CACHE_PREFIX = BRAND.cachePrefix;

  const controller = {};
const LIST_CACHE_KEY = `${CACHE_PREFIX}tours:list`;
const FEATURED_CACHE_KEY = `${CACHE_PREFIX}tours:featured`;
const DETAIL_CACHE_KEY = (slug) => `${CACHE_PREFIX}detail:${slug}`;
const SITEMAP_CACHE_KEY = `${CACHE_PREFIX}sitemap`;

const CHECKOUT_CACHE_TTL = 60;

/**
 * Cheapest price a card can quote as "From $X" — the lowest price of the
 * ADULT tier (per-person base + tier prices, min across schedules), falling
 * back to the per-group minimum band / uniform price / legacy schedule
 * prices. Delegates to tourHelpers.cheapestRetailPrice so every surface
 * (homepage, listings, blog, promo previews) quotes the same adult price.
 */
function extractStartingPrice(schedulesAndPricing) {
  return cheapestRetailPrice(schedulesAndPricing);
}

function extractCurrency(schedulesAndPricing) {
  if (!schedulesAndPricing) return 'USD';
  try {
    const sp = typeof schedulesAndPricing === 'string'
      ? JSON.parse(schedulesAndPricing)
      : schedulesAndPricing;
    return sp?.pricingSchedules?.currency || 'USD';
  } catch {
    return 'USD';
  }
}

/**
 * Place-sort relevance tier for a listing row:
 *   0-3 = in-place (based there / title / attractions-tags / description)
 *   4   = nearby (within the place radius)
 *   null = no place scope
 * Drives the storefront's "place" sort so a tour based in the searched place
 * always leads, ahead of nearby tours that merely pass through it.
 */
function computePlaceRank(tour, placeName, localIds, nearIds) {
  if (localIds && localIds.has(tour.id)) {
    const rank = placeRankFor(tour, placeName);
    return rank != null ? rank : 3;
  }
  if (nearIds && nearIds.has(tour.id)) return 4;
  return null;
}

function transformForListing(tour, expeditionRecord, centroid = null, placeMatch = false, placeRank = null) {
  // Map specialOfferTargets to the shape the frontend expects
  const specialOffers = Array.isArray(tour.specialOfferTargets)
    ? tour.specialOfferTargets
        .filter((t) => t && t.specialOffer)
        .map((t) => ({
          id: t.specialOffer.id,
          name: t.specialOffer.name || '',
          offerType: t.specialOffer.offerType,
          discountType: t.specialOffer.discountType,
          discountPercentage: t.specialOffer.discountPercentage,
          fixedDiscountValue: t.specialOffer.fixedDiscountValue,
          startDate: t.specialOffer.startDate,
          endDate: t.specialOffer.endDate,
          promoCode: t.specialOffer.promoCode || null,
        }))
    : undefined;

  // Distance from the searched location (when a `near` city was resolved) so
  // the storefront can order results "closest first".
  const distanceKm =
    centroid && tour.latitude != null && tour.longitude != null
      ? Math.round(haversineKm(centroid.lat, centroid.lng, tour.latitude, tour.longitude) * 10) / 10
      : null;

  return {
    id: tour.id,
    title: tour.title,
    slug: tour.slug,
    description: tour.description
      ? tour.description.length > 300
        ? tour.description.slice(0, 297) + '...'
        : tour.description
      : null,
    coverPhoto: tour.coverPhoto || null,
    photos: Array.isArray(tour.photos) ? tour.photos : [],
    category: tour.category,
    durationMinutes: tour.durationMinutes,
    startingPrice: extractStartingPrice(tour.schedulesAndPricing),
    currency: extractCurrency(tour.schedulesAndPricing),
    averageRating: tour.averageRating ? Number(tour.averageRating) : null,
    reviewCount: tour.reviewCount,
    viewCount: tour.viewCount,
    city: tour.city,
    country: tour.country,
    latitude: tour.latitude ?? null,
    longitude: tour.longitude ?? null,
    distanceKm,
    placeMatch,
    placeRank,
    supplierName: tour.supplier?.name || null,
    supplierPhoto: tour.supplier?.photoURL
      ? tour.supplier.photoURL
      : null,
    bookingFlow: expeditionRecord?.bookingFlow || null,
    externalUrl: expeditionRecord?.externalUrl || null,
    ...(BRAND.policies.includesSpecialOffers && specialOffers ? { specialOffers } : {}),
  };
}

function buildTourSchemaUrl(tour) {
  return {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: tour.title,
    description: tour.description ? tour.description.slice(0, 500) : undefined,
    image: tour.coverPhoto || (tour.photos?.[0]) || undefined,
    offers: {
      '@type': 'Offer',
      price: tour.startingPrice ?? undefined,
      priceCurrency: tour.currency ?? 'USD',
      availability: 'https://schema.org/InStock',
      url: tour.id
      ? `${BRAND.storefrontUrl}/tour/${tour.id}/${tour.slug}`
      : `${BRAND.storefrontUrl}/tour/${tour.slug}`,
    },
    // Structured data must report the same standing customers see (in-app +
    // external), falling back to the internal stats when combined is absent.
    ...((tour.combinedRating != null ? tour.combinedRating : tour.averageRating)
      ? {
          aggregateRating: {
            '@type': 'AggregateRating',
            ratingValue: tour.combinedRating != null ? tour.combinedRating : tour.averageRating,
            reviewCount: tour.combinedReviewCount != null ? tour.combinedReviewCount : (tour.reviewCount || 0),
          },
        }
      : {}),
  };
}

async function invalidateCaches(slug) {
  await cache.invalidateKeys([LIST_CACHE_KEY, FEATURED_CACHE_KEY, SITEMAP_CACHE_KEY]);
  if (slug) {
    await cache.invalidateKeys([DETAIL_CACHE_KEY(slug)]);
  }
}

// ================================
// PUBLIC ENDPOINTS
// ================================

controller.getTours = catchAsync(async (req, res) => {
  const { page = 1, limit = 12, search, category, city, country, minPrice, maxPrice, sortBy, mood, near, place, q } = req.query;

  const cacheKey = `${LIST_CACHE_KEY}:${crypto.createHash('md5').update(JSON.stringify(req.query)).digest('hex')}`;

  const result = await cache.getOrSet(cacheKey, async () => {
    const tourWhere = {
      status: 'ACTIVE',
      supplier: { supplierProfile: { status: 'ACTIVE' } },
    };
    if (category) tourWhere.category = category;
    if (city) tourWhere.city = city;
    if (country) tourWhere.country = country;
    // `near` = order results by proximity to this city (keep all). Resolve the
    // city centroid once; every returned tour then carries a `distanceKm`.
    const centroid = near ? await resolveCityCentroid(near) : null;
    // `place=<name>` = GYG-style place scope. `q=<raw>` = the unified form where
    // the SERVER decides: resolve the query, scope to the place when it is one
    // (with region fallback), otherwise fall back to a plain text search.
    // Resolving once here is what removes the client's second round-trip.
    let placeCentroid = null;
    let placeLocalIds = null;
    let placeNearIds = null;
    let placeName = null;
    // Scope metadata returned to the client so it can label the result set
    // ("we don't have tours in X yet — here are experiences across Y") and know
    // which mode the server picked.
    let placeScope = null;
    let effectiveSearch = search;
    const placeQuery = place || q;
    if (placeQuery) {
      const { resolved, ids, localIds, nearIds, regionFallback } = await placeTourIds(placeQuery, { [BRAND.placeScope]: true });
      if (resolved && ids) {
        // Region fallback: the place itself has no tours, so widen to its
        // region (never the whole catalogue). These tours are not "in" the
        // place, so skip place proximity/ranking — they sort by popularity.
        const useRegionFallback = localIds.size === 0 && !!regionFallback && regionFallback.ids.size > 0;
        const effectiveIds = useRegionFallback ? new Set([...regionFallback.ids, ...nearIds]) : ids;

        placeName = resolved.name;
        placeScope = {
          requested: resolved.name,
          displayName: resolved.displayName || resolved.name,
          mode: useRegionFallback ? 'region-fallback' : 'place',
          fallbackRegion: useRegionFallback ? regionFallback.region : null,
          // The region the place actually sits in — the client uses it to
          // personalize the homepage, so it is sent for BOTH modes (fallback
          // above only exists when the place itself has no tours).
          region: normalizeRegion(regionFallback?.region || resolved.region || '') || null,
        };

        // Region tours are not "in" the place — skip place proximity/ranking.
        if (!useRegionFallback) {
          placeLocalIds = localIds;
          placeNearIds = nearIds;
          if (resolved.lat != null && resolved.lng != null) {
            placeCentroid = { lat: resolved.lat, lng: resolved.lng };
          }
        }

        if (tourWhere.id?.in) {
          tourWhere.id = { in: tourWhere.id.in.filter((id) => effectiveIds.has(id)) };
        } else {
          tourWhere.id = { in: [...effectiveIds] };
        }
      } else if (q && !place) {
        // Unified query that isn't a place → plain text search, decided here
        // rather than by a second client request.
        effectiveSearch = q;
        placeScope = { requested: q, displayName: q, mode: 'text', fallbackRegion: null, region: null };
      } else {
        // `place` explicitly set but unresolvable — return nothing so the
        // client can fall back to its own text search.
        tourWhere.id = { in: [] };
      }
    }
    const distanceOrigin = placeCentroid || centroid;
    // Mood keyword filtering: case-insensitive tag matching
    let moodTourIds = null;
    if (mood) {
      const KEYWORD_CATEGORIES = require('./services/keywordCategories');
      if (KEYWORD_CATEGORIES && KEYWORD_CATEGORIES[mood]) {
        const keywords = KEYWORD_CATEGORIES[mood].map(k => k.toLowerCase());
        if (keywords.length > 0) {
          const matchingTours = await prisma.tour.findMany({
            where: { status: 'ACTIVE' },
            select: { id: true, tags: true },
          });
          moodTourIds = matchingTours
            .filter(t => t.tags.some(tag => keywords.includes(tag.toLowerCase())))
            .map(t => t.id);
          if (moodTourIds.length === 0) {
            moodTourIds = ['__no_match__'];
          }
        }
      }
    }
    if (moodTourIds) {
      // Preserve any place scope: intersect place ∩ mood rather than letting
      // the mood filter replace the place filter outright.
      if (tourWhere.id?.in) {
        const moodSet = new Set(moodTourIds);
        tourWhere.id = { in: tourWhere.id.in.filter((id) => moodSet.has(id)) };
      } else {
        tourWhere.id = { in: moodTourIds };
      }
    }
    if (effectiveSearch) {
      // Use BM25 for relevance-ranked search when available
      const bm25 = require('./services/bm25Index');
      if (bm25.isReady()) {
        const results = bm25.search(effectiveSearch, 100);
        if (results.length > 0) {
          const bm25Ids = results.map(r => r.tourId);
          // Intersect with existing ID filter if present
          if (tourWhere.id?.in) {
            tourWhere.id.in = tourWhere.id.in.filter(id => bm25Ids.includes(id));
          } else {
            tourWhere.id = { in: bm25Ids };
          }
        } else {
          // No BM25 results — return empty
          tourWhere.id = { in: [] };
        }
      } else {
        // Fallback to substring matching when BM25 index isn't ready
        tourWhere.OR = [
          { title: { contains: effectiveSearch, mode: 'insensitive' } },
          { description: { contains: effectiveSearch, mode: 'insensitive' } },
          { city: { contains: effectiveSearch, mode: 'insensitive' } },
          { country: { contains: effectiveSearch, mode: 'insensitive' } },
          { category: { contains: effectiveSearch, mode: 'insensitive' } },
        ];
      }
    }

    const orderBy = [{ displayOrder: 'asc' }];
    // Sort by the combined (in-app + external) stats — the Expedition
    // storefront displays the combined number, so ordering must match it.
    // `combinedRating` is nullable and PostgreSQL sorts NULLs FIRST on DESC,
    // which put unrated tours at the top; force nulls last on the relation.
    if (sortBy === 'rating') {
      // Highest combined rating first, ties broken by the larger review count
      // (more reviews = more trustworthy), then the curated display order.
      orderBy.unshift(
        { tour: { combinedRating: { sort: 'desc', nulls: 'last' } } },
        { tour: { combinedReviewCount: 'desc' } },
      );
    }
    else if (sortBy === 'newest') orderBy.unshift({ createdAt: 'desc' });
    else if (sortBy === 'popular') orderBy.unshift({ tour: { combinedReviewCount: 'desc' } });
    else if (sortBy === 'views') orderBy.unshift({ tour: { viewCount: 'desc' } });
    else if (sortBy === 'price_asc' || sortBy === 'price_desc') {
      orderBy.unshift({ createdAt: sortBy === 'price_asc' ? 'asc' : 'desc' });
    }

    const skip = (parseInt(page) - 1) * Math.min(parseInt(limit), 50);
    const take = Math.min(parseInt(limit), 50);

    const fetchLimit = sortBy === 'price_asc' || sortBy === 'price_desc'
      ? Math.min(500, Math.max(take, parseInt(page) * take))
      : take;

    let records = await prisma[BRAND.listingModel].findMany({
      where: { isActive: true, tour: tourWhere },
      orderBy,
      skip: sortBy === 'price_asc' || sortBy === 'price_desc' ? 0 : skip,
      take: fetchLimit,
      include: {
        tour: {
          select: {
            id: true, title: true, slug: true, description: true,
            coverPhoto: true, photos: true, category: true,
            durationMinutes: true, averageRating: true, reviewCount: true, viewCount: true,
            city: true, region: true, country: true, attractions: true, tags: true,
            latitude: true, longitude: true, schedulesAndPricing: true,
            supplier: { select: { name: true, photoURL: true } },
            specialOfferTargets: {
              where: {
                specialOffer: {
                  isActive: true,
                  AND: [
                    { OR: [{ startDate: null }, { startDate: { lte: new Date() } }] },
                    { OR: [{ endDate: null }, { endDate: { gte: new Date() } }] },
                  ],
                },
              },
              include: { specialOffer: true },
            },
          },
        },
      },
    });

    if (sortBy === 'price_asc' || sortBy === 'price_desc') {
      records.sort((a, b) => {
        const priceA = extractStartingPrice(a.tour.schedulesAndPricing) ?? Infinity;
        const priceB = extractStartingPrice(b.tour.schedulesAndPricing) ?? Infinity;
        return sortBy === 'price_asc' ? priceA - priceB : priceB - priceA;
      });
      records = records.slice(skip, skip + take);
    }

    if (minPrice !== undefined || maxPrice !== undefined) {
      records = records.filter((r) => {
        const price = extractStartingPrice(r.tour.schedulesAndPricing);
        if (price === null) return false;
        if (minPrice !== undefined && price < Number(minPrice)) return false;
        if (maxPrice !== undefined && price > Number(maxPrice)) return false;
        return true;
      });
    }

    const totalCount = await prisma[BRAND.listingModel].count({ where: { isActive: true, tour: tourWhere } });
    const totalPages = Math.ceil(totalCount / take);

    return {
      status: 'success',
      data: {
        placeScope,
        tours: records.map((r) => ({
          id: r.id,
          displayOrder: r.displayOrder,
          isFeatured: r.isFeatured,
          bookingFlow: r.bookingFlow,
          externalUrl: r.externalUrl,
          tour: transformForListing(
            r.tour,
            r,
            distanceOrigin,
            placeLocalIds ? placeLocalIds.has(r.tour.id) : false,
            placeName ? computePlaceRank(r.tour, placeName, placeLocalIds, placeNearIds) : null,
          ),
        })),
      },
      pagination: {
        currentPage: parseInt(page),
        totalPages,
        totalCount,
        limit: take,
      },
    };
  }, 300);

  res.status(200).json(result);
});

controller.getFeaturedTours = catchAsync(async (req, res) => {
  const result = await cache.getOrSet(FEATURED_CACHE_KEY, async () => {
    const records = await prisma[BRAND.listingModel].findMany({
      where: { isActive: true, isFeatured: true, tour: { status: 'ACTIVE', supplier: { supplierProfile: { status: 'ACTIVE' } } } },
      orderBy: { displayOrder: 'asc' },
      take: 8,
      include: {
        tour: {
          select: {
            id: true, title: true, slug: true, description: true,
            coverPhoto: true, photos: true, category: true,
            durationMinutes: true, averageRating: true, reviewCount: true, viewCount: true,
            city: true, country: true, schedulesAndPricing: true,
            supplier: { select: { name: true, photoURL: true } },
          },
        },
      },
    });

    return {
      status: 'success',
      data: {
        tours: records.map((r) => ({
          id: r.id,
          displayOrder: r.displayOrder,
          isFeatured: r.isFeatured,
          bookingFlow: r.bookingFlow,
          externalUrl: r.externalUrl,
          tour: transformForListing(r.tour, r),
        })),
      },
    };
  }, 300);

  res.status(200).json(result);
});

/**
 * GET /expedition/tours/badges
 *
 * Lightweight endpoint returning only badge fields for all active tours.
 * Used by the frontend to enrich tour cards with "Pickup included",
 * "Free cancellation", "English Guide" badges without fetching full tour data.
 */
controller.getTourBadges = catchAsync(async (req, res) => {
  const result = await cache.getOrSet(`${BRAND.cachePrefix}badges`, async () => {
    const tours = await prisma.tour.findMany({
      where: {
        status: 'ACTIVE',
        supplier: { supplierProfile: { status: 'ACTIVE' } },
      },
      select: {
        id: true,
        slug: true,
        difficulty: true,
        bookingAndTickets: true,
        productContent: true,
        categorization: true,
      },
    });

    // Extract badge fields from JSON blobs server-side for a smaller payload
    const badges = tours.map((t) => {
      const bt = typeof t.bookingAndTickets === 'object' && t.bookingAndTickets !== null ? t.bookingAndTickets : {};
      const pc = typeof t.productContent === 'object' && t.productContent !== null ? t.productContent : {};
      const cat = typeof t.categorization === 'object' && t.categorization !== null ? t.categorization : {};

      return {
        id: t.id,
        slug: t.slug,
        difficulty: t.difficulty || null,
        pickupIncluded: bt.pickupProvided || bt.pickupAvailable || false,
        cancellationPolicy: typeof bt.cancellationPolicy === 'string'
          ? bt.cancellationPolicy
          : bt.cancellationPolicy?.label || null,
        languages: pc.writingLanguage ? [pc.writingLanguage] : (cat.languages || []),
        meetingMode: bt.meetingMode || null,
        accommodationIncluded: !!cat.accommodationIncluded,
      };
    });

    return { status: 'success', data: { tours: badges } };
  }, 300);

  res.status(200).json(result);
});

controller.getTourReviews = catchAsync(async (req, res, next) => {
  const { slug } = req.params;
  const { page = 1, limit = 10, sortBy = 'newest' } = req.query;
  const cacheKey = `${CACHE_PREFIX}reviews:${slug}:${page}:${limit}:${sortBy}`;

  const result = await cache.getOrSet(cacheKey, async () => {
    const expeditionTour = await prisma[BRAND.listingModel].findFirst({
      where: { tour: tourMatchWhere(slug), isActive: true },
      select: { tourId: true },
    });

    if (!expeditionTour) return null;

    const skip = (parseInt(page) - 1) * Math.min(parseInt(limit), 50);
    const take = Math.min(parseInt(limit), 50);

    const orderBy = sortBy === 'highest' ? { rating: 'desc' }
      : sortBy === 'lowest' ? { rating: 'asc' }
      : { createdAt: 'desc' };

    const where = { tourId: expeditionTour.tourId, status: 'APPROVED' };

    const [reviews, totalCount, aggregateRating] = await Promise.all([
      prisma.review.findMany({
        where,
        orderBy,
        skip,
        take,
        include: { customer: { select: { id: true, name: true, photoURL: true } } },
      }),
      prisma.review.count({ where }),
      prisma.review.aggregate({ where, _avg: { rating: true } }),
    ]);

    const totalPages = Math.ceil(totalCount / take);

    return {
      status: 'success',
      data: {
        reviews,
        averageRating: aggregateRating._avg.rating ? Math.round(aggregateRating._avg.rating * 10) / 10 : null,
        totalCount,
      },
      pagination: { currentPage: parseInt(page), totalPages, totalCount, limit: take },
    };
  }, 300);

  if (!result) return next(new AppError('Tour not found', 404));
  res.status(200).json(result);
});

controller.getSimilarTours = catchAsync(async (req, res, next) => {
  const { slug } = req.params;
  const cacheKey = `${CACHE_PREFIX}similar:${slug}`;

  const result = await cache.getOrSet(cacheKey, async () => {
    const expeditionTour = await prisma[BRAND.listingModel].findFirst({
      where: { tour: tourMatchWhere(slug), isActive: true },
      include: {
        tour: {
          select: {
            id: true, category: true, tags: true, city: true, country: true,
            latitude: true, longitude: true, averageRating: true, totalBookings: true,
            clipEmbedding: true, aiPrimaryCategory: true, aiMoodTags: true,
            schedulesAndPricing: true,
          },
        },
      },
    });

    if (!expeditionTour) return null;

    const currentTour = expeditionTour.tour;

    // Fetch candidates: same category OR same city OR same AI category
    const candidates = await prisma[BRAND.listingModel].findMany({
      where: {
        isActive: true,
        tour: {
          status: 'ACTIVE',
          supplier: { supplierProfile: { status: 'ACTIVE' } },
          id: { not: currentTour.id },
          OR: [
            { category: currentTour.category },
            { city: currentTour.city },
            { aiPrimaryCategory: currentTour.aiPrimaryCategory },
          ],
        },
      },
      take: 20, // over-fetch for ranking
      include: {
        tour: {
          select: {
            id: true, title: true, slug: true, coverPhoto: true, photos: true,
            category: true, durationMinutes: true, averageRating: true,
            reviewCount: true, city: true, country: true, tags: true,
            latitude: true, longitude: true, totalBookings: true,
            clipEmbedding: true, aiPrimaryCategory: true, aiMoodTags: true,
            schedulesAndPricing: true,
            supplier: { select: { name: true, photoURL: true } },
          },
        },
      },
    });

    // Score each candidate using CLIP + XGBoost
    const xgboost = require('./services/xgboostService');
    const currentTags = new Set([...(currentTour.tags || []), ...(currentTour.aiMoodTags || [])]);

    // Parse current tour price for range similarity
    let currentPrice = 0;
    try {
      const pricing = currentTour.schedulesAndPricing;
      if (pricing?.pricingSchedules?.[0]?.price) {
        currentPrice = parseFloat(pricing.pricingSchedules[0].price) || 0;
      }
    } catch {}

    const scored = candidates.map(r => {
      const t = r.tour;
      let score = 0;

      // 1. Category match (30%)
      if (t.category === currentTour.category) score += 0.30;
      else if (t.aiPrimaryCategory === currentTour.aiPrimaryCategory) score += 0.20;

      // 2. Tag overlap (20%)
      const candidateTags = new Set([...(t.tags || []), ...(t.aiMoodTags || [])]);
      let tagOverlap = 0;
      for (const tag of currentTags) {
        if (candidateTags.has(tag)) tagOverlap++;
      }
      const tagScore = currentTags.size > 0 ? tagOverlap / currentTags.size : 0;
      score += tagScore * 0.20;

      // 3. CLIP embedding similarity (25%)
      if (currentTour.clipEmbedding && t.clipEmbedding) {
        const similarity = xgboost.cosineSimilarity(currentTour.clipEmbedding, t.clipEmbedding);
        score += similarity * 0.25;
      } else {
        // No CLIP data — distribute weight to other signals
        score += 0.125; // neutral
      }

      // 4. Location proximity (15%)
      if (currentTour.latitude && currentTour.longitude && t.latitude && t.longitude) {
        const dist = xgboost.haversineKm(currentTour.latitude, currentTour.longitude, t.latitude, t.longitude);
        const proximityScore = Math.max(0, 1 - dist / 200); // 200km range
        score += proximityScore * 0.15;
      } else if (t.city === currentTour.city) {
        score += 0.10; // same city bonus
      }

      // 5. Quality signal (10%)
      const ratingScore = t.averageRating ? parseFloat(t.averageRating) / 5 : 0.5;
      score += ratingScore * 0.10;

      return { record: r, _score: score };
    });

    scored.sort((a, b) => b._score - a._score);
    const topTours = scored.slice(0, 4);

    return {
      status: 'success',
      data: {
        tours: topTours.map(({ record: r }) => ({
          id: r.id,
          tour: transformForListing(r.tour),
        })),
      },
    };
  }, 600); // Cache for 10 minutes

  if (!result) return next(new AppError('Tour not found', 404));
  res.status(200).json(result);
});

/**
 * GET /expedition/tours/recommended?tourId=xxx
 *
 * Returns 6 recommended tours near the given tour's location. Used by the
 * booking workspace to show "More popular experiences near {city}".
 *
 * The source tour is looked up by ID. We then find other active Expedition
 * tours in the same city, falling back to the same country if fewer than 3
 * city matches exist. The source tour is excluded from results.
 *
 * Optional query params:
 *   - limit (1-12, default 6)
 *   - exclude (tourId to exclude, defaults to the source tour)
 */
controller.getRecommendedTours = catchAsync(async (req, res, next) => {
  const { tourId } = req.query;
  if (!tourId) return next(new AppError('tourId is required', 400));

  const limit = Math.min(parseInt(req.query.limit) || 6, 12);
  const cacheKey = `${CACHE_PREFIX}recommended:${tourId}:${limit}`;

  const result = await cache.getOrSet(cacheKey, async () => {
    // 1. Look up the source tour to get its location
    const source = await prisma.tour.findUnique({
      where: { id: tourId },
      select: { id: true, city: true, country: true, category: true, productContent: true },
    });

    if (!source) return null;

    // Resolve city/country from indexed fields or fall back to productContent.location
    const pc = source.productContent && typeof source.productContent === 'object' ? source.productContent : {};
    const sourceCity = source.city || pc.location?.city || null;
    const sourceCountry = source.country || pc.location?.country || null;

    // 2. Same-city tours first (highest relevance)
    let tours = await prisma[BRAND.listingModel].findMany({
      where: {
        isActive: true,
        tour: {
          status: 'ACTIVE',
          supplier: { supplierProfile: { status: 'ACTIVE' } },
          id: { not: source.id },
          ...(sourceCity ? { city: sourceCity } : {}),
        },
      },
      take: limit,
      orderBy: [{ tour: { combinedRating: { sort: 'desc', nulls: 'last' } } }, { tour: { combinedReviewCount: 'desc' } }],
      include: {
        tour: {
          select: {
            id: true, title: true, slug: true, description: true,
            coverPhoto: true, photos: true, category: true,
            durationMinutes: true, averageRating: true, reviewCount: true, viewCount: true,
            city: true, country: true, schedulesAndPricing: true, createdAt: true,
            supplier: { select: { name: true, photoURL: true } },
            specialOfferTargets: {
              where: { specialOffer: { isActive: true } },
              include: { specialOffer: { select: { id: true, name: true, offerType: true, discountType: true, discountPercentage: true, fixedDiscountValue: true, startDate: true, endDate: true, promoCode: true } } },
            },
          },
        },
      },
    });

    // 3. If fewer than 3 city matches, backfill with same-country tours
    if (sourceCountry && tours.length < 3) {
      const existingIds = new Set([source.id, ...tours.map((r) => r.tour.id)]);
      const countryTours = await prisma[BRAND.listingModel].findMany({
        where: {
          isActive: true,
          tour: {
            status: 'ACTIVE',
            supplier: { supplierProfile: { status: 'ACTIVE' } },
            id: { notIn: [...existingIds] },
            country: sourceCountry,
          },
        },
        take: limit - tours.length,
        orderBy: [{ tour: { combinedRating: { sort: 'desc', nulls: 'last' } } }, { tour: { combinedReviewCount: 'desc' } }],
        include: {
          tour: {
            select: {
              id: true, title: true, slug: true, description: true,
              coverPhoto: true, photos: true, category: true,
              durationMinutes: true, averageRating: true, reviewCount: true, viewCount: true,
              city: true, country: true, schedulesAndPricing: true,
              supplier: { select: { name: true, photoURL: true } },
              specialOfferTargets: {
                where: { specialOffer: { isActive: true } },
                include: { specialOffer: { select: { id: true, name: true, offerType: true, discountType: true, discountPercentage: true, fixedDiscountValue: true, startDate: true, endDate: true, promoCode: true } } },
              },
            },
          },
        },
      });
      tours = [...tours, ...countryTours];
    }

    // 4. 404 fallback: if still no tours, try broad fetch
    if (tours.length === 0) {
      tours = await prisma[BRAND.listingModel].findMany({
        where: {
          isActive: true,
          tour: {
            status: 'ACTIVE',
            supplier: { supplierProfile: { status: 'ACTIVE' } },
            id: { not: source.id },
          },
        },
        take: limit,
        orderBy: [{ tour: { combinedReviewCount: 'desc' } }],
        include: {
          tour: {
            select: {
              id: true, title: true, slug: true, description: true,
              coverPhoto: true, photos: true, category: true,
              durationMinutes: true, averageRating: true, reviewCount: true, viewCount: true,
              city: true, country: true, schedulesAndPricing: true,
              supplier: { select: { name: true, photoURL: true } },
              specialOfferTargets: {
                where: { specialOffer: { isActive: true } },
                include: { specialOffer: { select: { id: true, name: true, offerType: true, discountType: true, discountPercentage: true, fixedDiscountValue: true, startDate: true, endDate: true, promoCode: true } } },
              },
            },
          },
        },
      });
    }

    // Tag results with the site-wide signals the cards render: "New" for
    // tours created in the last 30 days (same window as the homepage New
    // Experiences section) and "Likely to sell out" when the tour is already
    // on the homepage sell-out list — matching how the rest of the site tags
    // cards so the BookingWorkspace recommended carousel stays consistent.
    const NEW_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
    const sellOutIds = new Set();
    try {
      const sellOutTours = await ranking.getLikelySellOut(50, null, false, true);
      for (const t of (sellOutTours || [])) {
        if (t && t.id) sellOutIds.add(t.id);
      }
    } catch (err) {
      console.warn('[expedition] recommended sell-out lookup failed:', err.message);
    }

    return {
      status: 'success',
      data: {
        location: sourceCity || sourceCountry || '',
        tours: tours.map((r) => {
          const listing = transformForListing(r.tour, r);
          const createdAt = r.tour.createdAt ? new Date(r.tour.createdAt) : null;
          listing.isNew = !!(createdAt && !Number.isNaN(createdAt.getTime()) && (Date.now() - createdAt.getTime()) <= NEW_WINDOW_MS);
          listing.likelyToSellOut = sellOutIds.has(r.tour.id);
          return { id: r.id, tour: listing };
        }),
      },
    };
  }, 300);

  if (!result) return next(new AppError('Source tour not found', 404));
  res.status(200).json(result);
});

controller.getSupplierTours = catchAsync(async (req, res, next) => {
  const { supplierId } = req.params;
  const excludeTourId = req.query.exclude || null;
  const limit = Math.min(parseInt(req.query.limit) || 8, 20);

  const cacheKey = `${CACHE_PREFIX}supplier-tours:${supplierId}:${excludeTourId || 'none'}:${limit}`;

  const result = await cache.getOrSet(cacheKey, async () => {
    const tours = await prisma[BRAND.listingModel].findMany({
      where: {
        isActive: true,
        tour: {
          status: 'ACTIVE',
          supplierId,
          supplier: { supplierProfile: { status: 'ACTIVE' } },
          ...(excludeTourId ? { id: { not: excludeTourId } } : {}),
        },
      },
      take: limit,
      orderBy: { tour: { combinedRating: { sort: 'desc', nulls: 'last' } } },
      include: {
        tour: {
          select: {
            id: true, title: true, slug: true, description: true,
            coverPhoto: true, photos: true, category: true,
            durationMinutes: true, averageRating: true, reviewCount: true,
            city: true, country: true, tags: true,
            // Price lives in schedulesAndPricing, not on the row —
            // transformForListing derives startingPrice/currency from it, and
            // `startingPrice` is not a column, so selecting it made every
            // request fail Prisma validation.
            schedulesAndPricing: true,
            supplier: { select: { id: true, name: true, photoURL: true } },
          },
        },
      },
    });

    return tours.map(r => ({
      id: r.id,
      tour: transformForListing(r.tour),
    }));
  }, 600);

  // Always the same envelope. The empty branch used to return
  // `{ status, data: { tours: [] } }` while the populated branch returned the
  // bare array, so every storefront caller reading `data.tours` silently got an
  // empty rail whenever there was something to show — the one case where it
  // matters. Both branches now answer `{ status, data: { tours } }`.
  res.status(200).json({ status: 'success', data: { tours: result || [] } });
});

controller.getTourBySlug = catchAsync(async (req, res, next) => {
  const { slug } = req.params;

  const loadTour = async () => {
    const record = await prisma[BRAND.listingModel].findFirst({
      where: { isActive: true, tour: { ...tourMatchWhere(slug), status: 'ACTIVE', supplier: { supplierProfile: { status: 'ACTIVE' } } } },
      include: {
        tour: {
          include: {
            supplier: {
              select: {
                id: true, name: true, photoURL: true,
                supplierProfile: {
                  select: { averageRating: true, totalBookings: true },
                },
              },
            },
            _count: {
              // APPROVED only, to match the `Tour.reviewCount` column the
              // listing cards use — that column is maintained exclusively by
              // ratingHelper's add/remove/updateApprovedRating, and the review
              // list endpoint also filters to APPROVED. Counting every row
              // here put PENDING, REJECTED and FLAGGED reviews in a badge
              // sitting next to an approved-only rating from the same row.
              select: { reviews: { where: { status: 'APPROVED' } } },
            },
          },
        },
      },
    });

    if (!record) return null;

    const t = record.tour;
    const productContent =
      typeof t.productContent === 'string'
        ? JSON.parse(t.productContent)
        : t.productContent || {};
    const bookingAndTickets =
      typeof t.bookingAndTickets === 'string'
        ? JSON.parse(t.bookingAndTickets)
        : t.bookingAndTickets || {};

    const tourData = {
      id: t.id,
      title: t.title,
      slug: t.slug,
      description: t.description,
      coverPhoto: t.coverPhoto || null,
    photos: Array.isArray(t.photos) ? t.photos : [],
      category: t.category,
      durationMinutes: t.durationMinutes,
      startingPrice: extractStartingPrice(t.schedulesAndPricing),
      currency: extractCurrency(t.schedulesAndPricing),
      averageRating: t.averageRating ? Number(t.averageRating) : null,
      reviewCount: t._count?.reviews || 0,
      // Combined (in-app + external) stats — additive fields used for
      // structured data / SEO. The storefront still receives the internal
      // numbers above and merges external ones client-side, so these extra
      // fields do not double-count on the card.
      combinedRating: t.combinedRating != null ? Number(t.combinedRating) : null,
      combinedReviewCount: t.combinedReviewCount || 0,
      city: t.city,
      country: t.country,
      highlights: productContent.highlights || [],
      included: productContent.included || [],
      whatToBring: productContent.whatToBring || [],
      meetingPoint: bookingAndTickets.meetingPoint || null,
      pickup: {
        pickupType: bookingAndTickets.pickupType || null,
        pickupAreas: Array.isArray(bookingAndTickets.pickupAreas) ? bookingAndTickets.pickupAreas : [],
        pickupLocations: Array.isArray(bookingAndTickets.pickupLocations) ? bookingAndTickets.pickupLocations : [],
        pickupDescription: bookingAndTickets.pickupDescription || '',
        pickupTiming: bookingAndTickets.pickupTiming || null,
        pickupAtSpecificTime: !!bookingAndTickets.pickupAtSpecificTime,
        pickupFinalLocationTiming: bookingAndTickets.pickupFinalLocationTiming || null,
        referenceStartTime: bookingAndTickets.referenceStartTime || '',
        planPickupTimes: !!bookingAndTickets.planPickupTimes,
        pickupStartTime: bookingAndTickets.pickupStartTime || null,
        dropoffProvided: !!bookingAndTickets.dropoffProvided,
        dropoffLocation: bookingAndTickets.dropoffLocation || null,
      },
      cancellationPolicy: bookingAndTickets.cancellationPolicy || null,
      confirmationType: bookingAndTickets.confirmationType || null,
      // Manual-confirmation tours (instantConfirmation === false) hold bookings
      // PENDING (paid) until the supplier accepts them.
      instantConfirmation: bookingAndTickets.instantConfirmation !== false,
      // Sellable options (multi-option tours). >1 ⇒ the storefront shows an
      // option picker; defaultOptionId is what option-agnostic requests use.
      options: require('./services/tourOptions').optionSummaries(t),
      defaultOptionId: (Array.isArray(productContent.options) && productContent.options.length > 0
        ? (productContent.options[0] && productContent.options[0].id) || null
        : null) || null,
      supplierName: t.supplier?.name || null,
      supplierPhoto: t.supplier?.photoURL
        ? t.supplier.photoURL
        : null,
      supplierRating: t.supplier?.supplierProfile?.averageRating
        ? Number(t.supplier.supplierProfile.averageRating)
        : null,
      supplierTotalBookings:
        t.supplier?.supplierProfile?.totalBookings || 0,
    };

    return {
      status: 'success',
      data: {
        tour: {
          id: record.id,
          displayOrder: record.displayOrder,
          isFeatured: record.isFeatured,
          tour: tourData,
          tourSchema: buildTourSchemaUrl(tourData),
        },
      },
    };
  };

  // Slug requests keep the cached fast path. Id-shaped params (legacy links)
  // bypass it: invalidateCaches() only removes slug-keyed detail entries, so
  // an id-keyed copy could outlive a tour edit until its TTL expires.
  const result = isTourIdParam(slug)
    ? await loadTour()
    : await cache.getOrSet(DETAIL_CACHE_KEY(slug), loadTour, 300);

  if (!result) {
    return next(new AppError('Tour not found', 404));
  }

  // View tracking — count each unique external visitor once per 30 minutes.
  // Admins, expedition staff, the tour owner and ACTIVE suppliers are excluded.
  const tourSupId = result.data?.tour?.tour?.supplierId || result.data?.tour?.tour?.id;
  const { counted: viewCounted, geo: viewerGeo } = await shouldCountTourView({
    req,
    tourSupplierId: tourSupId,
    tourId: result.data?.tour?.tour?.id,
    prefix: `${BRAND.cachePrefix}view`,
  });
  if (viewCounted) {
    prisma.tour
      .update({
        where: { slug },
        data: { viewCount: { increment: 1 } },
      })
      .catch(() => {});

    const tourData = result.data?.tour?.tour;
    eventEmitter.emit({
      name: `${BRAND.eventNamespace}.tour_viewed`,
      userId: req.user?.id,
      req,
      resource: 'Tour',
      resourceId: tourData?.id,
      properties: {
        slug,
        source: BRAND.eventNamespace,
        category: tourData?.category || null,
        city: tourData?.city || null,
        country: tourData?.country || null,
        price: tourData?.startingPrice ? parseFloat(tourData.startingPrice) : null,
        rating: tourData?.averageRating ? parseFloat(tourData.averageRating) : null,
        tags: tourData?.tags || [],
        viewerCountry: viewerGeo?.country || null,
        viewerCity: viewerGeo?.city || null,
        viewerRegion: viewerGeo?.region || null,
      },
    });
  }

  res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
  res.status(200).json(result);
});

controller.getSitemap = catchAsync(async (req, res) => {
  const result = await cache.getOrSet(SITEMAP_CACHE_KEY, async () => {
    const records = await prisma[BRAND.listingModel].findMany({
      where: { isActive: true, tour: { status: 'ACTIVE', supplier: { supplierProfile: { status: 'ACTIVE' } } } },
      orderBy: { displayOrder: 'asc' },
      select: {
        // The listing row only changes when the curated placement does; a
        // supplier editing the tour leaves it untouched. Sitemap lastmod must
        // follow the tour too, otherwise Google is told a rewritten
        // description is still the old one and never recrawls it.
        tour: { select: { id: true, slug: true, updatedAt: true } },
        updatedAt: true,
      },
    });

    return {
      status: 'success',
      data: {
        urls: records.map((r) => {
          const stamps = [r.updatedAt, r.tour.updatedAt]
            .filter(Boolean)
            .map((d) => new Date(d).getTime());
          const latest = stamps.length ? new Date(Math.max(...stamps)) : null;
          return {
            id: r.tour.id,
            slug: r.tour.slug,
            updatedAt: latest ? latest.toISOString() : null,
          };
        }),
      },
    };
  }, 3600);

  res.status(200).json(result);
});

controller.submitContact = catchAsync(async (req, res, next) => {
  const { name, email, phone, message, tourSlug } = req.body;

  if (!name || !email || !message) {
    return next(new AppError('name, email, and message are required', 400));
  }

  if (typeof name !== 'string' || name.trim().length < 2) {
    return next(new AppError('Name must be at least 2 characters', 400));
  }

  if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return next(new AppError('Invalid email address', 400));
  }

  if (typeof message !== 'string' || message.trim().length < 10) {
    return next(new AppError('Message must be at least 10 characters', 400));
  }

  // Brand inbox first: the global SUPPORT_EMAIL env is a single shared value
  // and must not reroute other brands' contact forms to it.
  const supportEmail = BRAND.supportEmail || process.env.SUPPORT_EMAIL;

  const subject = `[${BRAND.brandName} Inquiry] ${name} - ${email}`;
  const messageBody = [
    `Name: ${name}`,
    `Email: ${email}`,
    phone ? `Phone: ${phone}` : null,
    tourSlug ? `Tour: ${BRAND.storefrontUrl}/tour/${tourSlug}` : null,
    '',
    'Message:',
    message,
  ]
    .filter(Boolean)
    .join('\n');

  await sendEmail({
    to: supportEmail,
    subject,
    template: 'contact-form',
    opts: { brandKey: BRAND.key },
    data: {
      subject,
      messageBody,
      name,
      email,
      phone: phone || 'Not provided',
      inquiryType: `${BRAND.brandName} Contact Form`,
    },
  });

  enqueueEvent({
    name: `${BRAND.eventNamespace}.contact_submitted`,
    userId: req.user?.id,
    req,
    properties: { email, tourSlug: tourSlug || null, source: BRAND.eventNamespace },
  });

  res.status(200).json({
    status: 'success',
    message: 'Your message has been sent. We will get back to you shortly.',
  });
});

controller.trackClick = catchAsync(async (req, res) => {
  const { tourId, tourSlug } = req.body;

  enqueueEvent({
    name: `${BRAND.eventNamespace}.outbound_click`,
    userId: req.user?.id,
    req,
    resource: 'Tour',
    resourceId: tourId || null,
    properties: {
      tourId: tourId || null,
      tourSlug: tourSlug || null,
      destination: BRAND.storefrontDomain,
      source: BRAND.eventNamespace,
    },
  });

  res.status(204).send();
});

// ================================
// ADMIN ENDPOINTS
// ================================

controller.searchTours = catchAsync(async (req, res) => {
  const {
    q,
    category,
    city,
    country,
    page = 1,
    limit = 20,
  } = req.query;

  const where = { status: 'ACTIVE' };

  // Exclude tours already curated
  const curatedIds = await prisma[BRAND.listingModel].findMany({
    select: { tourId: true },
  });
  const excludedIds = curatedIds.map((c) => c.tourId);
  if (excludedIds.length > 0) {
    where.id = { notIn: excludedIds };
  }

  const AND = [];
  if (q && q.trim()) {
    const search = q.trim();
    AND.push({
      OR: [
        { title: { contains: search, mode: 'insensitive' } },
        { city: { contains: search, mode: 'insensitive' } },
        { country: { contains: search, mode: 'insensitive' } },
        { slug: { contains: search, mode: 'insensitive' } },
        { supplier: { name: { contains: search, mode: 'insensitive' } } },
      ],
    });
  }
  if (category) AND.push({ category });
  if (city) AND.push({ city: { contains: city, mode: 'insensitive' } });
  if (country) AND.push({ country: { contains: country, mode: 'insensitive' } });

  if (AND.length > 0) where.AND = AND;

  const skip = (parseInt(page) - 1) * parseInt(limit);
  const take = Math.min(parseInt(limit), 100);

  const [tours, totalCount] = await Promise.all([
    prisma.tour.findMany({
      where,
      select: {
        id: true,
        title: true,
        slug: true,
        coverPhoto: true,
        category: true,
        city: true,
        country: true,
        schedulesAndPricing: true,
        status: true,
        createdAt: true,
        supplier: { select: { name: true } },
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take,
    }),
    prisma.tour.count({ where }),
  ]);

  const totalPages = Math.ceil(totalCount / take);

  res.status(200).json({
    status: 'success',
    data: {
      tours: tours.map((t) => ({
        id: t.id,
        title: t.title,
        slug: t.slug,
        coverPhoto: t.coverPhoto || null,
        category: t.category,
        city: t.city,
        country: t.country,
        startingPrice: extractStartingPrice(t.schedulesAndPricing),
        currency: extractCurrency(t.schedulesAndPricing),
        status: t.status,
        supplierName: t.supplier?.name || null,
        createdAt: t.createdAt,
      })),
      pagination: {
        currentPage: parseInt(page),
        totalPages,
        totalCount,
        limit: take,
      },
    },
  });
});

controller.getAdminTours = catchAsync(async (req, res) => {
  const records = await prisma[BRAND.listingModel].findMany({
    orderBy: { displayOrder: 'asc' },
    include: {
      addedBy: { select: { id: true, name: true, email: true } },
      tour: {
        select: {
          id: true, title: true, slug: true, status: true,
          coverPhoto: true, category: true, city: true, country: true,
          createdAt: true,
          supplier: { select: { name: true } },
        },
      },
    },
  });

  res.status(200).json({
    status: 'success',
    data: {
      tours: records.map((r) => ({
        id: r.id,
        tourId: r.tourId,
        displayOrder: r.displayOrder,
        isFeatured: r.isFeatured,
        isActive: r.isActive,
        addedBy: r.addedBy
          ? { id: r.addedBy.id, name: r.addedBy.name, email: r.addedBy.email }
          : null,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        tour: {
          id: r.tour.id,
          title: r.tour.title,
          slug: r.tour.slug,
          status: r.tour.status,
          coverPhoto: r.tour.coverPhoto
            ? r.tour.coverPhoto
            : null,
          category: r.tour.category,
          city: r.tour.city,
          country: r.tour.country,
          supplierName: r.tour.supplier?.name || null,
          createdAt: r.tour.createdAt,
        },
      })),
    },
  });
});

controller.addTour = catchAsync(async (req, res, next) => {
  const { tourId, displayOrder, isFeatured } = req.body;

  if (!tourId) {
    return next(new AppError('tourId is required', 400));
  }

  const tour = await prisma.tour.findUnique({
    where: { id: tourId },
    select: { id: true, status: true, title: true },
  });

  if (!tour) {
    return next(new AppError('Tour not found', 404));
  }

  const existing = await prisma[BRAND.listingModel].findUnique({
    where: { tourId },
  });

  if (existing) {
    return next(new AppError(`Tour is already in the ${BRAND.brandName.toLowerCase()} list`, 409));
  }

  const maxOrder = await prisma[BRAND.listingModel].aggregate({
    _max: { displayOrder: true },
  });

  const record = await prisma[BRAND.listingModel].create({
    data: {
      tourId,
      displayOrder: displayOrder ?? (maxOrder._max.displayOrder ?? 0) + 1,
      isFeatured: isFeatured ?? false,
      isActive: true,
      addedById: req.user.id,
    },
  });

  await invalidateCaches();

  res.status(201).json({ status: 'success', data: { tour: record } });
});

controller.updateTour = catchAsync(async (req, res, next) => {
  const { id } = req.params;
  const { displayOrder, isFeatured, isActive } = req.body;

  const existing = await prisma[BRAND.listingModel].findUnique({ where: { id } });
  if (!existing) {
    return next(new AppError(`${BRAND.brandName} tour not found`, 404));
  }

  const record = await prisma[BRAND.listingModel].update({
    where: { id },
    data: {
      ...(displayOrder !== undefined && { displayOrder }),
      ...(isFeatured !== undefined && { isFeatured }),
      ...(isActive !== undefined && { isActive }),
    },
  });

  await invalidateCaches();

  res.status(200).json({ status: 'success', data: { tour: record } });
});

controller.removeTour = catchAsync(async (req, res, next) => {
  const { id } = req.params;

  const existing = await prisma[BRAND.listingModel].findUnique({ where: { id } });
  if (!existing) {
    return next(new AppError(`${BRAND.brandName} tour not found`, 404));
  }

  await prisma[BRAND.listingModel].delete({ where: { id } });

  await invalidateCaches();

  res.status(204).json({ status: 'success', data: null });
});

controller.refreshCache = catchAsync(async (req, res, next) => {
  const { tourId } = req.params;

  if (tourId && tourId !== 'all') {
    const record = await prisma[BRAND.listingModel].findUnique({
      where: { id: tourId },
      select: { id: true },
    });
    if (!record) {
      return next(new AppError(`${BRAND.brandName} tour not found`, 404));
    }
  }

  await invalidateCaches();

  res.status(200).json({
    status: 'success',
    message: tourId && tourId !== 'all'
      ? `Cache cleared for ${BRAND.brandName.toLowerCase()} tour ${tourId}`
      : `All ${BRAND.brandName.toLowerCase()} caches cleared`,
  });
});

// ================================
// NEWSLETTER & AVAILABILITY
// ================================

const { buildAvailabilityCalendar } = require('./services/availabilityCalendar');

controller.subscribe = catchAsync(async (req, res, next) => {
  const { email, name } = req.body;

  const existing = await prisma.newsletterSubscriber.findUnique({ where: { email } });
  if (existing) {
    if (!existing.subscribed) {
      await prisma.newsletterSubscriber.update({
        where: { email },
        data: { subscribed: true, name: name || existing.name },
      });
    }
    return res.status(200).json({
      status: 'success',
      message: 'You are already subscribed!',
    });
  }

  await prisma.newsletterSubscriber.create({
    data: { email, name: name || null, source: BRAND.source },
  });

  enqueueEvent({
    name: `${BRAND.eventNamespace}.newsletter_subscribed`,
    properties: { email, name: name || null, source: BRAND.eventNamespace },
  });

  res.status(200).json({
    status: 'success',
    message: 'Thank you for subscribing!',
  });
});

controller.getTourAvailability = catchAsync(async (req, res, next) => {
  const { slug } = req.params;
  const { startDate, endDate, option } = req.query;

  const expeditionTour = await prisma[BRAND.listingModel].findFirst({
    where: { tour: tourMatchWhere(slug), isActive: true },
    select: { tourId: true },
  });

  if (!expeditionTour) return next(new AppError('Tour not found', 404));

  const tour = await prisma.tour.findUnique({
    where: { id: expeditionTour.tourId },
    select: { id: true, title: true, schedulesAndPricing: true, bookingAndTickets: true, productContent: true },
  });

  if (!tour) return next(new AppError('Tour not found', 404));

  const start = new Date(startDate);
  const end = new Date(endDate);

  if (isNaN(start.getTime()) || isNaN(end.getTime())) {
    return next(new AppError('Invalid date format', 400));
  }

  if (end < start) return next(new AppError('endDate must be after startDate', 400));

  const maxPublicDays = parseInt(await getConfig('availability.public_max_days', '31'), 10) || 31;
  const daysInRange = Math.ceil((end - start) / (1000 * 60 * 60 * 24));
  if (daysInRange > maxPublicDays) {
    return next(new AppError(`Date range cannot exceed ${maxPublicDays} days`, 400));
  }

  // Optional per-option availability: project the requested option onto the
  // engine blob and scope seat counts to it (default option also counts legacy
  // NULL bookings). No option = today's whole-tour behavior.
  const applied = option ? require('./services/tourOptions').applyOption(tour, String(option)) : null;
  const sp = applied ? applied.tour.schedulesAndPricing : tour.schedulesAndPricing;
  // Always include the option id in the key — even for the default option the
  // response shape differs from the no-option payload, so it must never reuse
  // that cache entry.
  const cacheKeyExtra = applied ? `:opt:${applied.optionId}` : ':default';

  const calendar = await cache.getOrSet(
    `availability:cal:${tour.id}${cacheKeyExtra}:${toDateKey(start)}:${toDateKey(end)}`,
    () => buildAvailabilityCalendar(
      tour.id,
      sp,
      start,
      end,
      undefined,
      applied ? applied.tour.bookingAndTickets : undefined,
      applied ? applied.optionScope : null
    ),
    30
  );

  res.status(200).json({
    status: 'success',
    data: {
      tour: { id: tour.id, title: tour.title },
      ...(applied ? { option: { id: applied.optionId, title: applied.optionTitle } } : {}),
      startDate: startDate,
      endDate: endDate,
      calendar,
    },
  });
});

// ================================
// CHECKOUT ENDPOINTS
// ================================

controller.calculateCheckout = catchAsync(async (req, res, next) => {
  const { tourId, travelDate, selectedTime, travelers, promoCode, optionId } = req.body;

  if (!tourId || !travelDate || !travelers) {
    return next(new AppError('tourId, travelDate, and travelers are required', 400));
  }

  const cacheKey = `${CACHE_PREFIX}checkout:${crypto.createHash('md5').update(JSON.stringify({ tourId, travelDate, selectedTime: selectedTime || null, travelers, promoCode: promoCode || null, optionId: optionId || null })).digest('hex')}`;

  const computeCheckout = async () => {
    let tour = await prisma.tour.findFirst({
      where: { id: tourId, status: 'ACTIVE', supplier: { supplierProfile: { status: 'ACTIVE' } } },
      include: { supplier: { include: { supplierProfile: true } } },
    });

    if (!tour) {
      throw new AppError('Tour not found or not available for booking', 404);
    }

    const expTourCalc = await prisma[BRAND.listingModel].findUnique({
      where: { tourId },
      select: { isActive: true },
    });
    if (!expTourCalc?.isActive) {
      throw new AppError(`Tour is not available on ${BRAND.brandName}`, 400);
    }

    // Multi-option: quote against the chosen option's projection + scope.
    let optionScopeCalc = null;
    let optionKeyCalc = null;
    if (optionId) {
      const appliedCalc = require('./services/tourOptions').applyOption(tour, String(optionId));
      if (appliedCalc.optionScope) {
        tour = { ...appliedCalc.tour, supplier: tour.supplier };
        optionScopeCalc = appliedCalc.optionScope;
        optionKeyCalc = appliedCalc.optionId;
      }
    }

    // Enforce supplier passenger-mix rules (min/max, disallowed categories,
    // requires-adult supervision) before pricing.
    const mixResult = validatePassengerMix(parseBlob(tour.schedulesAndPricing), travelers);
    if (!mixResult.ok) {
      throw new AppError(mixResult.errors[0], 400);
    }

    const availabilityOptions = {
      ...(optionScopeCalc ? { optionScope: optionScopeCalc } : {}),
      // The price preview may ask about a date before a time slot is picked;
      // the actual checkout still requires and validates the chosen slot.
      ...(!selectedTime ? { skipTimeRequirement: true } : {}),
    };
    const availability = await checkTourAvailability(tourId, travelDate, { selectedTime, travelers }, availabilityOptions);
    if (!availability.available) {
      throw new AppError(availability.reason || 'Tour is not available on the selected date', 400);
    }

    const totalTravelers = travelerCount(travelers);
    if (totalTravelers > availability.availableSpots) {
      throw new AppError(`Only ${availability.availableSpots} spots available, but ${totalTravelers} travelers requested`, 400);
    }
    const summaryParts = travelerParts(travelers);
    const summaryCounts = Object.fromEntries(summaryParts.map((part) => [part.key, part.count]));

    const pricing = await calculateTourPrice(tour, travelers, travelDate, selectedTime || null, optionKeyCalc, req.user?.id, promoCode || null)
      .catch(() => ({ success: false, error: 'Unable to calculate pricing' }));

    if (!pricing.success) {
      throw new AppError(pricing.error, 400);
    }

    // TravioGhana Super Sale next-tour reward (3%) for a signed-in customer
    // whose account email matches the reward. Contact-email matching is
    // re-checked authoritatively at confirm; the quote previews the benefit.
    let priced = pricing;
    if (BRAND.key === 'ghana' && req.user?.email) {
      const { findRedeemableSuperSaleReward, applySuperSaleRewardToPricing } = require('../brands/ghana/superSaleReward');
      const reward = await findRedeemableSuperSaleReward({
        accountEmail: req.user.email,
        contactEmail: req.user.email,
        tourId,
        supplierName: tour.supplier?.name || null,
      });
      if (reward) priced = applySuperSaleRewardToPricing(pricing, reward);
    }

    return {
      status: 'success',
      data: {
        available: true,
        availableSpots: availability.availableSpots,
        pricing: {
          currency: priced.currency,
          subtotal: priced.subtotal,
          fees: priced.fees || 0,
          discounts: priced.discount || 0,
          total: priced.total,
          superSaleReward: priced.superSaleReward || null,
        },
        travelerSummary: {
          adults: summaryCounts.adults || 0,
          children: summaryCounts.children || 0,
          infants: summaryCounts.infants || 0,
          seniors: summaryCounts.seniors || 0,
          counts: summaryCounts,
          total: totalTravelers,
        },
      },
    };
  };

  // Signed-in quotes bypass the shared cache so a newly earned/spent Super
  // Sale reward (or customer-specific offer) is never served stale.
  const result = req.user
    ? await computeCheckout()
    : await cache.getOrSet(cacheKey, computeCheckout, CHECKOUT_CACHE_TTL);

  res.status(200).json(result);
});

controller.confirmBooking = catchAsync(async (req, res, next) => {
  const customerId = req.user.id;
  const {
    tourId,
    travelDate,
    selectedTime,
    travelers,
    specialRequests,
    pickup,
    paymentTiming = 'now',
    leadTraveler,
  } = req.body;

  if (!tourId || !travelDate || !travelers) {
    return next(new AppError('tourId, travelDate, and travelers are required', 400));
  }
  if (paymentTiming !== 'now' && paymentTiming !== 'later') {
    return next(new AppError("paymentTiming must be 'now' or 'later'", 400));
  }

  // Lead traveler is the person going on the trip (entered on the storefront's
  // "Lead Traveler Details" step); it is distinct from the customer account
  // that placed the booking. Stored so the supplier dashboard and emails can
  // surface it instead of the booking owner.
  if (leadTraveler != null && typeof leadTraveler !== 'object') {
    return next(new AppError('leadTraveler must be an object', 400));
  }
  const leadName = typeof leadTraveler?.name === 'string' ? leadTraveler.name.trim() : '';
  const leadEmail = typeof leadTraveler?.email === 'string' ? leadTraveler.email.trim() : '';
  const leadPhone = typeof leadTraveler?.phone === 'string' ? leadTraveler.phone.trim() : '';
  if (leadName && !isValidEmail(leadEmail)) {
    return next(new AppError('A valid leadTraveler.email is required when a lead traveler name is provided', 400));
  }
  if (leadEmail) {
    const deliverability = await validateEmailDomain(leadEmail);
    if (!deliverability.ok) {
      return next(new AppError(deliverability.message, 400, {
        code: 'EMAIL_UNDELIVERABLE',
        reasonCode: 'EMAIL_UNDELIVERABLE',
      }));
    }
  }

  const travelerValidation = validateTravelerInfo(travelers, pickup ? { requireLocation: false } : undefined);
  if (!travelerValidation.isValid) {
    return next(new AppError(`Traveler information: ${travelerValidation.errors.join(', ')}`, 400));
  }

  let tour = await prisma.tour.findFirst({
    where: { id: tourId, status: 'ACTIVE' },
    include: { supplier: { include: { supplierProfile: true } } },
  });

  if (!tour) {
    return next(new AppError('Tour not found or not available', 404));
  }

  const expTour = await prisma[BRAND.listingModel].findUnique({
    where: { tourId },
    select: { isActive: true },
  });
  if (!expTour?.isActive) {
    return next(new AppError(`Tour is not available on ${BRAND.brandName}`, 400));
  }

  if (tour.supplier.supplierProfile.status !== 'ACTIVE') {
    return next(new AppError('Supplier is not active', 400));
  }

  // Multi-option tours: resolve the requested option onto the engine blobs so
  // pricing/availability/capacity/cut-off all run against the selected option.
  // optionRef stays null on single-option tours (byte-for-byte legacy behavior).
  let optionRef = null;
  if (req.body.optionId) {
    const tourOptions = require('./services/tourOptions');
    const applied = tourOptions.applyOption(tour, String(req.body.optionId));
    if (applied.optionScope) {
      optionRef = {
        optionId: applied.optionId,
        optionTitle: applied.optionTitle,
        optionScope: applied.optionScope,
      };
      tour = { ...applied.tour, supplier: tour.supplier };
    }
  }

  // Validate pickup selection against the tour's current pickup config and
  // normalize it into the canonical snapshot (status: deferred/selected).
  let pickupSnapshot = null;
  if (pickup) {
    const pickupConfig = parseBlob(tour.bookingAndTickets) || {};
    const pickupResult = resolvePickupSelection(pickup, pickupConfig);
    if (!pickupResult.ok) {
      return next(new AppError(pickupResult.error, 400));
    }
    pickupSnapshot = normalizePickupSnapshot(pickup, pickupConfig);
  }

  // Enforce supplier passenger-mix rules (min/max, disallowed categories,
  // requires-adult supervision) before any charge.
  const mixResult = validatePassengerMix(parseBlob(tour.schedulesAndPricing), travelers);
  if (!mixResult.ok) {
    return next(new AppError(mixResult.errors[0], 400));
  }

  const pricing = await calculateTourPrice(tour, travelers, travelDate, selectedTime || null, null, customerId, req.body.promoCode || null)
    .catch(() => ({ success: false, error: 'Unable to calculate pricing' }));

  if (!pricing.success) {
    return next(new AppError(pricing.error, 400));
  }
  if (!Number.isFinite(pricing.total) || pricing.total <= 0) {
    return next(new AppError('Booking total must be greater than 0', 400));
  }

  const availability = await checkTourAvailability(tourId, travelDate, { selectedTime, travelers }, optionRef ? { optionScope: optionRef.optionScope } : {});
  if (!availability.available) {
    return next(new AppError(availability.reason || 'Tour is not available on the selected date', 400));
  }

  // Validate advance booking rules (per-tour cutoff wins; slot-aware when the
  // tour uses per-slot cutoffs).
  const [minAdvanceHours, maxAdvanceDays] = await Promise.all([
    getConfig('booking.min_advance_hours', '24').then((v) => parseInt(v)),
    getConfig('booking.max_advance_days', '365').then((v) => parseInt(v)),
  ]);

  const parsedBt = typeof tour.bookingAndTickets === 'string'
    ? (() => { try { return JSON.parse(tour.bookingAndTickets); } catch { return null; } })()
    : tour.bookingAndTickets;
  const parsedSchedule = parseBlob(tour.schedulesAndPricing);
  const perSlotCutoff = !!parsedBt?.perSlotCutoff;
  // Builder writes cutoffMinutes (minutes); resolveSlotCutoffHours handles
  // per-slot overrides (keyed by slot start time), legacy
  // minAdvanceBookingHours rows and the system default.
  let effectiveCutoff = resolveSlotCutoffHours(parsedBt, selectedTime, minAdvanceHours);
  // Last-minute mode: once this slot/date already has a booking, the cut-off is
  // removed so additional bookings keep flowing right up to the start time.
  if (parsedBt?.lastMinuteBookings === true) {
    const priorBookings = await prisma.booking.count({
      where: {
        tourId,
        travelDate: new Date(travelDate),
        ...(selectedTime ? { selectedTime } : {}),
        status: { in: ['PENDING', 'CONFIRMED'] },
      },
    });
    if (priorBookings > 0) effectiveCutoff = 0;
  }
  const tourTz = getTourTimezone(parsedBt);

  const dateAt = new Date(travelDate);
  let startAt;
  if (selectedTime && perSlotCutoff) {
    // Anchor the activity start to the slot's local wall clock in the tour's
    // timezone (default UTC keeps current behavior). This remains the clock
    // for the max-advance and pay-later rules.
    const localDate = zonedDateKey(toDateKey(dateAt), tourTz);
    startAt = zonedTimeToUtc(`${localDate} ${selectedTime}`, tourTz);
  } else {
    startAt = new Date(Date.UTC(dateAt.getUTCFullYear(), dateAt.getUTCMonth(), dateAt.getUTCDate()));
  }

  // The booking cut-off uses the supplier builder's clock: slot start for
  // fixed-time tours, end of the operating window for opening-hours tours.
  const cutoffAnchorAt = cutoffAnchorUtc(parsedSchedule, parsedBt, dateAt, selectedTime || null);
  const hoursUntilTour = (startAt - new Date()) / (1000 * 60 * 60);
  const hoursUntilCutoff = (cutoffAnchorAt - new Date()) / (1000 * 60 * 60);
  if (hoursUntilCutoff < effectiveCutoff) {
    return next(new AppError(`Bookings must be made at least ${cutoffLabel(effectiveCutoff)} before the tour`, 400));
  }
  if (hoursUntilTour / 24 > maxAdvanceDays) {
    return next(new AppError(`Bookings can only be made up to ${maxAdvanceDays} days in advance`, 400));
  }

  // Reserve-now-pay-later depends on the pay-later sweep charging the card before
  // the activity (default 24h) — a reservation closer than the pay-later minimum
  // lead time could never be auto-charged in time, so it is refused up front.
  // Pay-now bookings are unaffected.
  require('./services/payLaterLeadTime').assertPayLaterLeadTime({ paymentTiming, startAt });

  const appliedOffer = pricing.appliedOffer || null;
  const totalTravelers = travelerCount(travelers);

  // Dedup across identities: a booking made under the same contact email is
  // the same person even if one side is a guest checkout.
  const contactEmails = [req.user?.email, leadEmail].filter(Boolean);
  const existingBooking = await findConflictingBooking({
    customerId,
    emails: contactEmails,
    tourId,
    travelDate,
    selectedTime,
  });
  if (existingBooking) {
    const conflict = await resolveCheckoutConflict({
      existing: existingBooking,
      user: req.user,
      emails: contactEmails,
    });
    return next(new AppError(conflict.message, 409, {
      code: 'BOOKING_ALREADY_EXISTS',
      reasonCode: 'BOOKING_ALREADY_EXISTS',
      details: {
        bookingId: existingBooking.id,
        bookingNumber: existingBooking.bookingNumber,
        claimed: Boolean(conflict.claimed),
      },
    }));
  }

  // Reserve-now-pay-later captures the card (uncharged) so the pay-later sweep
  // can auto-charge it near the activity date. Pay-now uses Stripe's hosted
  // Checkout page instead — no PaymentIntent is created here.
  let paymentIntent = null;
  // Brand + last4 of the card saved for a pay-later booking. Stays null for
  // pay-now (Stripe Checkout owns the card there) so the columns stay NULL.
  let cardSummary = { brand: null, last4: null };
  if (paymentTiming === 'later') {
    if (!req.body.paymentMethodId) {
      return next(new AppError('A payment method is required to reserve now and pay later.', 400));
    }
    try {
      // Attach a Stripe customer if one exists or can be created lazily; `null`
      // means "charge without a customer" (PaymentIntents don't require one).
      // The idempotency key is derived inside createPaymentIntent from the final
      // request body, so a retry whose customer attachment changed (async
      // creation completing in between) can never collide with the earlier
      // customer-less request.
      const stripeCustomerId = await ensureStripeCustomer(req.user);
      const piMetadata = {
        customerId,
        tourId,
        source: BRAND.eventNamespace,
        paymentTiming: 'later',
        // Selected date/time are part of the idempotency-relevant request so
        // rebooking the same tour on a different date creates a fresh PI
        // instead of colliding (via the derived idempotency key) with a
        // previously cancelled one.
        travelDate: typeof travelDate === 'string' ? travelDate.slice(0, 10) : String(travelDate).slice(0, 10),
        ...(selectedTime ? { selectedTime } : {}),
      };
      paymentIntent = await createPaymentIntent({
        amount: Math.round(pricing.total * 100),
        currency: pricing.currency,
        customerId: stripeCustomerId,
        paymentMethodId: req.body.paymentMethodId,
        confirm: false,
        metadata: piMetadata,
        user: req.user,
      });
      // Stripe idempotency replays return the ORIGINAL creation response (status
      // "requires_confirmation") even when the live PaymentIntent was since
      // charged or cancelled. Check the LIVE status so a stale replay of a
      // previously-settled intent is detected and replaced.
      const liveIntent = await getStripe().paymentIntents.retrieve(paymentIntent.id, { expand: ['payment_method'] });
      if (liveIntent.status !== 'requires_confirmation') {
        // Collision with a stale PI from a prior attempt on the same request
        // shape (same customer/tour/date/amount) — e.g. a previously charged or
        // cancelled intent whose idempotency key matched. Recreate with a
        // unique key so the booking is never stuck on a dead PaymentIntent.
        paymentIntent = await createPaymentIntent({
          amount: Math.round(pricing.total * 100),
          currency: pricing.currency,
          customerId: stripeCustomerId,
          paymentMethodId: req.body.paymentMethodId,
          confirm: false,
          metadata: piMetadata,
          idempotencyKey: `paylater:${crypto.randomUUID()}`,
          user: req.user,
        });
      }
      // Both branches share the same payment method (the recreated intent reuses
      // req.body.paymentMethodId), so the expanded live intent is authoritative
      // for the card on file either way.
      cardSummary = cardSummaryFromIntent(liveIntent);
    } catch (err) {
      return next(new AppError(`Payment failed: ${err.message}`, 400));
    }
  }

  // Create booking in transaction (pay-later only — pay-now uses a draft hold
  // that gets materialized into a Booking by the checkout.session.completed
  // webhook or the expire-checkout-holds sweep).
  let result = null;
  if (paymentTiming === 'later') {
    result = await prisma.$transaction(async (tx) => {
    // Lock tour row FOR UPDATE — the serialization point for this tour. Every
    // write path (both checkouts + override writes) takes this lock first.
    const [lockedTour] = await tx.$queryRawUnsafe(
      `SELECT id FROM "Tour" WHERE id = $1 FOR UPDATE`,
      tourId
    );
    if (!lockedTour) throw new Error('Tour not found');

    // Authoritative capacity check within the lock (shared availability core:
    // traveler sum incl. PENDING, TourDateOverride, closed days, per-slot
    // capacity and per-group cap).
    const evalResult = await evaluateBookingAvailability(
      tx,
      tour,
      String(travelDate).slice(0, 10),
      selectedTime || null,
      travelers,
      optionRef ? { optionScope: optionRef.optionScope } : {}
    );
    if (!evalResult.ok) {
      throw new Error(evalResult.reason);
    }

    const bookingNumber = await generateBookingNumber(BRAND.bookingPrefix);
    const commission = await calculateCommission(pricing.total);

    const booking = await tx.booking.create({
      data: {
        bookingNumber,
        customerId,
        tourId,
        source: BRAND.source,
        ...(optionRef ? { optionId: optionRef.optionId, optionTitle: optionRef.optionTitle } : {}),
        clientOrigin: resolveAllowedClientUrl(req),
        travelDate: new Date(travelDate),
        selectedTime: selectedTime || null,
        travelers,
        subtotal: pricing.subtotal,
        grossAmount: pricing.total,
        discounts: pricing.discount || 0,
        currency: pricing.currency,
        commissionRate: commission.rate,
        platformCommission: commission.amount,
        supplierPayout: commission.supplierPayout,
         specialRequests,
         ...(pickupSnapshot && { pickup: pickupSnapshot }),
         ...(paymentIntent && { stripePaymentIntentId: paymentIntent.id }),
         paymentMethodBrand: cardSummary.brand,
         paymentMethodLast4: cardSummary.last4,
         appliedOfferId: appliedOffer?.id || null,
         offerName: appliedOffer?.name || null,
         offerPromoCode: appliedOffer?.promoCode || null,
         offerDiscountType: appliedOffer?.discountType || null,
         offerDiscountPct: appliedOffer?.discountPercentage || null,
         offerDiscountFix: appliedOffer?.fixedDiscountValue || null,
         paymentTiming,
         paymentStatus: 'PENDING',
         // Lead traveler (the person going on the trip), distinct from the
         // customer account that placed the booking.
         leadTravelerName: leadName || null,
         leadTravelerEmail: leadEmail || null,
         leadTravelerPhone: leadPhone || null,
         // Reserve-now-pay-later: the spot is secured immediately but the
        // booking stays PENDING until the deferred charge settles it.
        // Pay-now also starts PENDING until the webhook confirms payment.
        status: 'PENDING',
      },
      include: {
        tour: { select: { id: true, title: true, slug: true, coverPhoto: true } },
        customer: { select: { id: true, name: true, email: true } },
      },
    });

    return booking;
  });
  }

  // Reserve-now-pay-later: the card is validated (PaymentIntent attached) but
  // never charged here — payment is collected before the activity. Skip the
  // confirm step entirely; the booking stays PENDING until the charge lands.
  if (paymentTiming === 'later') {
    // Attach booking ID to PI metadata so a later settlement can find it
    try {
      await getStripe().paymentIntents.update(paymentIntent.id, {
        metadata: { bookingIds: result.id, source: BRAND.eventNamespace, paymentTiming: 'later' },
      });
    } catch (err) {
      console.error('[Expedition] Failed to update PI metadata:', err.message);
    }

    // Clean up any cart items for this tour+date+customer
    prisma.cartItem
      .deleteMany({
        where: { customerId, tourId, selectedDate: new Date(travelDate) },
      })
      .catch(() => {});

    enqueueNotification({
      userId: tour.supplierId,
      type: 'BOOKING_CONFIRMED',
      title: `New ${BRAND.brandName} Booking`,
      message: `A new reserve-now-pay-later booking (${result.bookingNumber}) was made through Expedition Go Tours for "${tour.title}"`,
      data: { bookingId: result.id, source: BRAND.eventNamespace },
    });

    notifyAdmin({
      type: 'BOOKING_CREATED',
      title: `New ${BRAND.brandName} Booking (Reserve now, pay later)`,
      message: `Booking #${result.bookingNumber} — $${parseFloat(pricing.total).toFixed(2)} for "${tour.title}" — reserved, payment pending (charges on ${travelDate})`,
      data: { bookingId: result.id, tourTitle: tour.title, total: pricing.total, travelDate, source: BRAND.eventNamespace },
    }).catch(() => {});

    enqueueEmail({
      type: 'reserve-later-confirmed',
      bookingId: result.id,
      brandName: BRAND.brandName,
    }).catch((err) => console.error('[Expedition] Reserve-later confirmation email failed:', err.message));

    // Sanctioned exception to the "no transactional email until the card is
    // charged" rule (a3195e7): the supplier must be told a slot is being held
    // while the card is still uncharged, or they cannot hold inventory or plan
    // staffing. The email states plainly that the card has not been charged yet
    // and names the charge date. This is the ONLY pre-charge supplier email; the
    // charge itself is announced later by supplier-pay-later-charged.
    enqueueEmail({
      type: 'supplier-reserve-later',
      bookingId: result.id,
      brandName: BRAND.brandName,
    }).catch((err) => console.error('[Expedition] Supplier reserve-later email failed:', err.message));

    // Reserve-now-pay-later: still no supplier-pickup-updated email here. This
    // branch runs before any payment exists and the pickup details are usually
    // not known yet; the charge-time supplier-pay-later-charged email renders
    // pickupLocation/pickupRequiredLabel once a location exists.

    enqueueEvent({
      name: `${BRAND.eventNamespace}.booking_reserved`,
      userId: customerId,
      req,
      resource: 'Booking',
      resourceId: result.id,
      properties: {
        tourId,
        total: pricing.total,
        currency: pricing.currency,
        travelers: totalTravelers,
        paymentTiming: 'later',
      },
    });

    cache.invalidateKeys([`${CACHE_PREFIX}checkout:*`]).catch(() => {});

    return res.status(201).json({
      status: 'success',
      data: {
        booking: result,
        checkout: null,
        message: 'Your spot is reserved. Payment will be collected before the activity.',
      },
    });
  }

  // Pay now: acquire an atomic seat hold, then take the customer to OUR branded
  // checkout. NO Booking row exists until a webhook materializes it from the
  // hold (payment_intent.succeeded for the Payment-Element flow, or
  // checkout.session.completed for legacy hosted sessions). Abandoned holds are
  // released by the expire-checkout-holds sweep.
  const commission = await calculateCommission(pricing.total);
  let holdResult;
  try {
    holdResult = await acquireHold({
      customerId,
      contactEmail: req.user?.email || leadEmail,
      tourId,
      tour,
      travelDate: new Date(travelDate),
      selectedTime,
      travelers,
      payload: {
        travelers,
        selectedTime,
        pickup,
        specialRequests,
        leadTraveler: { name: leadName, email: leadEmail, phone: leadPhone },
        promoCode: req.body.promoCode || null,
      },
      pricing: {
        subtotal: pricing.subtotal,
        total: pricing.total,
        discount: pricing.discount || 0,
        currency: pricing.currency,
      },
        commission,
        // Brand identity must ride on the draft: the webhook that materializes
        // the booking has no request to derive it from, and it stamps both the
        // Booking.source and the funnel's analytics event from it.
        source: BRAND.source,
        bookingPrefix: BRAND.bookingPrefix,
        clientOrigin: resolveAllowedClientUrl(req),
        ...(optionRef ? { optionId: optionRef.optionId, optionScope: optionRef.optionScope } : {}),
      });
    } catch (err) {
      console.error('[Expedition] Failed to acquire hold:', err.message);
    return next(new AppError(err.message || 'Could not reserve your spot. Please try again.', 409));
  }
  if (!holdResult.ok) {
    return next(new AppError(holdResult.reason || 'No longer available', 409));
  }

  // ── PayPal (hosted approval page) ─────────────────────────────────
  // Same hold, same frozen price, different collector. The customer leaves for
  // PayPal and comes back to the confirmation route; the booking is only
  // materialized once PayPal has actually captured the money, from either the
  // return call or the webhook. No Booking row exists before that.
  const provider = payments.resolveProvider({
    requested: req.body.paymentProvider,
    brand: BRAND.key,
    currency: pricing.currency,
    paymentTiming: 'now',
  });

  if (provider === 'paypal') {
    let order;
    try {
      order = await payments.startPaypalCheckout({
        draftId: holdResult.draftId,
        amountMinor: Math.round(pricing.total * 100),
        currency: pricing.currency,
        description: tour.title,
        brand: BRAND,
        cancelPath: tour.slug ? `/${tour.id}/${tour.slug}/booking` : `/${tour.id}/booking`,
      });
    } catch (err) {
      console.error('[PayPal] Failed to create order:', err.message);
      await releaseHold(holdResult.draftId, 'expired').catch(() => {});
      return next(new AppError('Payment could not be started. Please try again.', 502));
    }

    // Persist both handles: the order id resolves the draft from a webhook, and
    // the provider tag makes sure a Stripe flow can never settle this draft.
    try {
      await prisma.checkoutDraft.updateMany({
        where: { id: holdResult.draftId, status: 'HOLDING' },
        data: { paymentProvider: 'PAYPAL', paypalOrderId: order.orderId },
      });
    } catch (err) {
      console.error('[PayPal] Failed to store order id on draft:', err.message);
    }

    cache.invalidateKeys([`${CACHE_PREFIX}checkout:*`]).catch(() => {});

    return res.status(201).json({
      status: 'success',
      data: {
        checkout: null,
        payment: {
          provider: 'paypal',
          draftId: holdResult.draftId,
          orderId: order.orderId,
          approvalUrl: order.approvalUrl,
          expiresAt: holdResult.expiresAt,
          amount: pricing.total,
          currency: pricing.currency,
        },
        message: 'Redirecting to PayPal…',
      },
    });
  }

  // ── Branded Payment Element checkout (new storefronts) ─────────────
  // The server mints an unconfirmed PaymentIntent from the frozen draft price;
  // the browser mounts the Stripe Payment Element + our own Pay button, then
  // confirmPayment() finishes it. Success is settled ONLY by the
  // payment_intent.succeeded webhook → materializeHold (same idempotent path as
  // checkout.session.completed). Stripe keys never reach the browser.
  if ((req.body.checkoutFlow || 'hosted') === 'payment-element') {
    let customerId;
    try {
      customerId = await ensureStripeCustomer(req.user).catch(() => null);
    } catch { customerId = null; }

    let paymentIntent;
    try {
      paymentIntent = await createCustomCheckoutPaymentIntent({
        amount: Math.round(pricing.total * 100),
        currency: pricing.currency,
        customerId,
        draftId: holdResult.draftId,
        source: BRAND.eventNamespace,
        user: req.user,
      });
    } catch (err) {
      console.error('[Expedition] Failed to create checkout PaymentIntent:', err.message);
      // Release the hold so the customer can retry.
      await releaseHold(holdResult.draftId, 'expired').catch(() => {});
      return next(new AppError('Payment could not be started. Please try again.', 500));
    }

    // Store the PI id as the draft's Stripe id so by-session polling on the
    // confirmation page and the expire sweep reconcile this flow unchanged.
    try {
      await prisma.checkoutDraft.updateMany({
        where: { id: holdResult.draftId, status: 'HOLDING' },
        data: { stripeSessionId: paymentIntent.id },
      });
    } catch (err) {
      console.error('[Expedition] Failed to store PaymentIntent id on draft:', err.message);
    }

    cache.invalidateKeys([`${CACHE_PREFIX}checkout:*`]).catch(() => {});

    return res.status(201).json({
      status: 'success',
      data: {
        checkout: null,
        payment: {
          draftId: holdResult.draftId,
          paymentIntentId: paymentIntent.id,
          clientSecret: paymentIntent.client_secret,
          expiresAt: holdResult.expiresAt,
          amount: pricing.total,
          currency: pricing.currency,
        },
        message: 'Redirecting to secure payment…',
      },
    });
  }

  // ── Legacy hosted Stripe Checkout (other storefronts, until migrated) ──
  let checkout;
  try {
    checkout = await createCheckoutSession({
      amount: Math.round(pricing.total * 100),
      currency: pricing.currency,
      bookingId: holdResult.draftId, // draft id goes into metadata + client_reference_id
      tourTitle: tour.title,
      tourDescription: tour.description || null,
      tourCoverPhoto: tour.coverPhoto || (Array.isArray(tour.photos) ? tour.photos[0] : null),
      // Attach the Stripe customer so hosted Checkout can offer previously
      // saved cards; email stays as the fallback when customer creation fails.
      customerId: await ensureStripeCustomer(req.user).catch(() => null),
      customerEmail: req.user?.email,
      expiresAt: holdResult.expiresAt,
      clientUrl: resolveAllowedClientUrl(req),
      // One hold = one session. A retried request (double click, slow
      // response) replays this session instead of minting a second one.
      idempotencyKey: `checkout-session:${holdResult.draftId}`,
      // Stripe replaces {CHECKOUT_SESSION_ID} with the real session id after creation.
      successPath: '/booking/confirmation?session_id={CHECKOUT_SESSION_ID}',
    });
  } catch (err) {
    console.error('[Expedition] Failed to create Checkout Session:', err.message);
    // Release the hold so the customer can retry.
    await releaseHold(holdResult.draftId, 'expired').catch(() => {});
    return next(new AppError('Payment could not be started. Please try again.', 500));
  }

  // Persist the session id on the draft so the sweep can reconcile
  // abandoned sessions (open -> skip, completed -> materialize, expired -> release).
  prisma.checkoutDraft
    .updateMany({
      where: { id: holdResult.draftId, status: 'HOLDING' },
      data: { stripeSessionId: checkout.id },
    })
    .catch((err) => console.error('[Expedition] Failed to store Checkout Session id:', err.message));

  // Invalidate checkout cache so availability is re-checked on next request
  cache.invalidateKeys([`${CACHE_PREFIX}checkout:*`]).catch(() => {});

  res.status(201).json({
    status: 'success',
    data: {
      checkout: { id: checkout.id, url: checkout.url },
      message: 'Redirecting to secure payment…',
    },
  });
});

/**
 * GET /expedition/checkout/draft/:id
 * Returns the customer's HOLDING checkout draft as a server-authoritative order
 * summary for the branded Payment Element page, plus a fresh PaymentIntent
 * client secret (retrieved from Stripe) so a hard refresh mid-checkout can
 * still mount Elements. Amounts always come from the frozen draft pricing.
 */
controller.getCheckoutDraft = catchAsync(async (req, res, next) => {
  const { id } = req.params;
  const draft = await prisma.checkoutDraft.findFirst({
    where: { id, customerId: req.user.id, status: 'HOLDING' },
    include: {
      tour: {
        select: {
          id: true,
          title: true,
          slug: true,
          coverPhoto: true,
          photos: true,
          city: true,
          country: true,
          durationMinutes: true,
          description: true,
          productContent: true,
        },
      },
    },
  });

  if (!draft) {
    return next(new AppError('Checkout session not found or already completed', 404));
  }

  const travelers = draft.payload?.travelers || {};
  const parts = travelerParts(travelers);
  const partyCounts = Object.fromEntries(parts.map((part) => [part.key, part.count]));
  const adults = partyCounts.adults || 0;
  const children = partyCounts.children || 0;
  const infants = partyCounts.infants || 0;
  const seniors = partyCounts.seniors || 0;
  const partyTotal = parts.reduce((sum, part) => sum + part.count, 0);

  let paymentIntentId = null;
  let clientSecret = null;
  let customerSessionClientSecret = null;
  if (draft.stripeSessionId && draft.stripeSessionId.startsWith('pi_')) {
    paymentIntentId = draft.stripeSessionId;
    try {
      const pi = await getStripe().paymentIntents.retrieve(draft.stripeSessionId);
      clientSecret = pi?.client_secret || null;
      // The Payment Element only shows the customer's saved cards when given a
      // Customer Session for the SAME customer the PaymentIntent belongs to.
      if (pi?.customer && typeof pi.customer === 'string') {
        customerSessionClientSecret = await createCustomerSession(pi.customer);
      }
    } catch { clientSecret = null; }
  }

  // Short tour copy for the order summary: prefer the supplier's concise
  // shortDescription, fall back to the main description (trimmed).
  let tourDescription = null;
  if (draft.tour) {
    const productContent = parseBlob(draft.tour.productContent) || {};
    const short = typeof productContent.shortDescription === 'string' ? productContent.shortDescription.trim() : '';
    tourDescription = short || (draft.tour.description || '').trim().slice(0, 400) || null;
  }

  res.status(200).json({
    status: 'success',
    data: {
      draft: {
        id: draft.id,
        expiresAt: draft.expiresAt,
        tour: {
          id: draft.tour?.id,
          title: draft.tour?.title,
          slug: draft.tour?.slug,
          coverPhoto: draft.tour?.coverPhoto || draft.tour?.photos?.[0] || null,
          location: [draft.tour?.city, draft.tour?.country].filter(Boolean).join(', '),
          durationMinutes: draft.tour?.durationMinutes ?? null,
          description: tourDescription,
        },
        travelDate: draft.travelDate,
        selectedTime: draft.selectedTime || null,
        party: { adults, children, infants, seniors, counts: partyCounts, total: partyTotal },
        leadTraveler: {
          name: draft.payload?.leadTraveler?.name || null,
          email: draft.payload?.leadTraveler?.email || null,
          phone: draft.payload?.leadTraveler?.phone || null,
        },
        promoCode: draft.payload?.promoCode || null,
        currency: draft.pricing?.currency || 'USD',
        pricing: {
          subtotal: draft.pricing?.subtotal || 0,
          total: draft.pricing?.total || 0,
          discount: draft.pricing?.discount || 0,
          fees: draft.pricing?.fees || 0,
          taxes: draft.pricing?.taxes || 0,
        },
        paymentIntentId,
        clientSecret,
        customerSessionClientSecret,
        // Which collector this draft is waiting on, plus that collector's own
        // handle. A PayPal draft has no PaymentIntent, so `paymentIntentId` and
        // `clientSecret` are null here and the client uses `provider` /
        // `paypalOrderId` to drive the PayPal flow instead of the Payment Element.
        payment: {
          provider: String(draft.paymentProvider || 'STRIPE').toLowerCase(),
          paypalOrderId: draft.paypalOrderId || null,
        },
      },
    },
  });
});

/**
 * POST /expedition/checkout/draft/:id/release
 * Customer abandons the branded checkout — free the seat hold immediately and
 * best-effort cancel the unconfirmed PaymentIntent (the sweep would otherwise
 * reconcile it on expiry anyway).
 */
controller.releaseCheckoutDraft = catchAsync(async (req, res, next) => {
  const { id } = req.params;
  const draft = await prisma.checkoutDraft.findFirst({
    where: { id, customerId: req.user.id, status: 'HOLDING' },
  });

  if (!draft) {
    return res.status(200).json({ status: 'success', data: { released: false } });
  }

  if (draft.stripeSessionId && draft.stripeSessionId.startsWith('pi_')) {
    try {
      await getStripe().paymentIntents.cancel(draft.stripeSessionId);
    } catch { /* unconfirmable/canceled already — fine */ }
  }

  await prisma.checkoutDraft.update({
    where: { id: draft.id },
    data: { status: 'EXPIRED' },
  });

  cache.invalidateKeys([`${CACHE_PREFIX}checkout:*`]).catch(() => {});

  res.status(200).json({ status: 'success', data: { released: true } });
});

// ================================
// WISHLIST ENDPOINTS
// ================================

// Fields transformForListing() reads when shaping a wishlist tour.
const WISHLIST_TOUR_SELECT = {
  id: true,
  title: true,
  slug: true,
  description: true,
  status: true,
  coverPhoto: true,
  photos: true,
  category: true,
  durationMinutes: true,
  schedulesAndPricing: true,
  averageRating: true,
  reviewCount: true,
  viewCount: true,
  city: true,
  country: true,
  supplier: { select: { name: true, photoURL: true } },
};

controller.getWishlist = catchAsync(async (req, res, next) => {
  const items = await prisma.wishlistItem.findMany({
    where: {
      userId: req.user.id,
      tour: {
        status: { not: 'DRAFT' },
        [BRAND.listingModel]: { isActive: true },
      },
    },
    orderBy: { addedAt: 'desc' },
    include: { tour: { select: WISHLIST_TOUR_SELECT } },
  });

  const tours = items
    .filter((i) => i.tour)
    .map((i) => ({ ...transformForListing(i.tour), addedAt: i.addedAt }));

  res.status(200).json({
    status: 'success',
    results: tours.length,
    data: { tours },
  });
});

controller.toggleWishlist = catchAsync(async (req, res, next) => {
  const { tourId } = req.params;

  const expeditionTour = await prisma[BRAND.listingModel].findFirst({
    where: { tourId, isActive: true },
    select: { id: true },
  });
  if (!expeditionTour) {
    return next(new AppError(`Tour not available on ${BRAND.brandName}`, 404));
  }

  // Price baseline for the price-drop alert: captured server-side from the
  // same cheapestRetailPrice() the listing cards quote, so a later alert is
  // measured against what the traveller actually saw. Never read from the
  // request body — a client-supplied baseline would make any drop look real.
  const priceSource = await prisma.tour.findUnique({
    where: { id: tourId },
    select: { schedulesAndPricing: true },
  });
  let priceAtSave = null;
  let currency = null;
  try {
    const parsed = priceSource?.schedulesAndPricing
      ? (typeof priceSource.schedulesAndPricing === 'string'
          ? JSON.parse(priceSource.schedulesAndPricing)
          : priceSource.schedulesAndPricing)
      : null;
    priceAtSave = parsed ? cheapestRetailPrice(parsed) : null;
    currency = parsed?.pricingSchedules?.currency || null;
  } catch {
    priceAtSave = null;
  }
  if (priceAtSave != null && !Number.isFinite(Number(priceAtSave))) priceAtSave = null;

  const existing = await prisma.wishlistItem.findUnique({
    where: { userId_tourId: { userId: req.user.id, tourId } },
    select: { id: true },
  });

  if (existing) {
    await prisma.wishlistItem.delete({ where: { id: existing.id } });

    await logActivity({
      userId: req.user.id,
      action: 'user.wishlist_removed',
      resource: 'User',
      resourceId: req.user.id,
      metadata: { tourId, source: BRAND.eventNamespace },
    });

    return res.status(200).json({
      status: 'success',
      data: { isWishlisted: false },
    });
  }

  await prisma.wishlistItem.create({
    data: {
      userId: req.user.id,
      tourId,
      ...(priceAtSave != null ? { priceAtSave, currency } : {}),
    },
  });

  await logActivity({
    userId: req.user.id,
    action: 'user.wishlist_added',
    resource: 'User',
    resourceId: req.user.id,
    metadata: { tourId, source: BRAND.eventNamespace },
  });

  res.status(200).json({
    status: 'success',
    data: { isWishlisted: true },
  });
});

// ────────────────────────────────────────────────────────────────────────────
// Sprint 1: shareable wishlists, sold-out waitlist, trust signals.
//
// All three live on the shared controller so every storefront gets them from
// one implementation. The wishlist itself is account-scoped and shared across
// storefronts; the share token is the only thing that exposes it publicly.
// ────────────────────────────────────────────────────────────────────────────

/**
 * Mint (or reuse) the owner's shareable wishlist link.
 *
 * Reusing the live token means a repeated click never accumulates dead links,
 * and revoking is a soft delete so an old URL stops working immediately.
 */
controller.createWishlistShare = catchAsync(async (req, res, next) => {
  if (!isEnabled('wishlistShare')) {
    return next(new AppError('Wishlist sharing is not available right now', 503));
  }

  const existing = await prisma.wishlistShare.findFirst({
    where: { userId: req.user.id, revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
    orderBy: { createdAt: 'desc' },
  });

  let token = existing?.token;
  if (!token) {
    token = crypto.randomBytes(24).toString('base64url');
    await prisma.wishlistShare.create({ data: { userId: req.user.id, token } });
  }

  const origin = resolveAllowedClientUrl(req);
  res.status(200).json({
    status: 'success',
    data: { token, url: `${origin}/wishlist/shared/${encodeURIComponent(token)}` },
  });
});

/** Kill the owner's live share link. Idempotent. */
controller.revokeWishlistShare = catchAsync(async (req, res, next) => {
  if (!isEnabled('wishlistShare')) {
    return next(new AppError('Wishlist sharing is not available right now', 503));
  }

  const revoked = await prisma.wishlistShare.updateMany({
    where: { userId: req.user.id, revokedAt: null },
    data: { revokedAt: new Date() },
  });

  res.status(200).json({ status: 'success', data: { revoked: revoked.count > 0 } });
});

/**
 * Public read of someone's shared wishlist.
 *
 * Opaque token, no PII, only tours that are still live on this storefront.
 * A revoked or expired token answers 404 — indistinguishable from a typo, so
 * a leaked link cannot be probed for existence.
 */
controller.getSharedWishlist = catchAsync(async (req, res, next) => {
  if (!isEnabled('wishlistShare')) {
    return next(new AppError('Wishlist sharing is not available right now', 503));
  }

  const token = String(req.params.token || '').trim();
  if (!token || token.length > 128) return next(new AppError('That wishlist link is not valid', 404));

  const share = await prisma.wishlistShare.findUnique({
    where: { token },
    select: { userId: true, revokedAt: true, expiresAt: true },
  });
  if (!share || share.revokedAt || (share.expiresAt && share.expiresAt < new Date())) {
    return next(new AppError('That wishlist link is no longer available', 404));
  }

  const owned = await prisma.wishlistItem.findMany({
    where: {
      userId: share.userId,
      tour: {
        status: { not: 'DRAFT' },
        [BRAND.listingModel]: { isActive: true },
      },
    },
    orderBy: { addedAt: 'desc' },
    include: { tour: { select: WISHLIST_TOUR_SELECT } },
  });

  const tours = owned
    .filter((i) => i.tour)
    .map((i) => ({ ...transformForListing(i.tour), addedAt: i.addedAt }));

  // The shared list carries the whole wishlist: tours above, restaurants
  // here. Same visibility rule as the owner's list — an ACTIVE venue behind
  // any active brand listing — shaped with the share link's brand so offers
  // match what that storefront would show.
  const brand = RESTAURANT_BRANDS.includes(brandKey) ? brandKey : 'ghana';
  const ownedRestaurants = await prisma.restaurantWishlistItem.findMany({
    where: {
      userId: share.userId,
      venue: { status: 'ACTIVE', listings: { some: { isActive: true } } },
    },
    orderBy: { addedAt: 'desc' },
    include: {
      venue: {
        include: {
          listings: {
            where: { brand },
            select: { isFeatured: true, displayOrder: true },
          },
          offers: offerInclude(brand),
        },
      },
    },
  });
  const restaurants = ownedRestaurants
    .filter((i) => i.venue)
    .map((i) => ({ ...toPublicVenue(i.venue, { brand }), addedAt: i.addedAt }));

  res.status(200).json({
    status: 'success',
    results: tours.length + restaurants.length,
    data: { tours, restaurants },
  });
});

/**
 * Join the waitlist for a date that is currently full.
 */
controller.joinWaitlist = catchAsync(async (req, res, next) => {
  if (!isEnabled('waitlist')) return next(new AppError('The waitlist is not available right now', 503));

  const { joinWaitlist } = require('./services/waitlistService');
  const tourId = String(req.body.tourId || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const travelDate = req.body.travelDate;

  const result = await joinWaitlist({
    tourId,
    travelDate,
    email,
    userId: req.user ? req.user.id : null,
  });

  if (!result.ok) return next(new AppError(result.reason, 400));

  res.status(result.alreadyJoined ? 200 : 201).json({
    status: 'success',
    data: { alreadyJoined: !!result.alreadyJoined, email },
  });
});

/** Leave the waitlist (email link, or the form on the tour page). */
controller.leaveWaitlist = catchAsync(async (req, res, next) => {
  if (!isEnabled('waitlist')) return next(new AppError('The waitlist is not available right now', 503));

  const { leaveWaitlist } = require('./services/waitlistService');
  const result = await leaveWaitlist({
    entryId: req.body.entryId || null,
    email: req.body.email || null,
  });

  if (!result.ok) return next(new AppError(result.reason, 400));

  res.status(200).json({ status: 'success', data: { left: !!result.left } });
});

/**
 * Trust facts shown next to the price.
 *
 * Everything here is derived from real rows: reviews that came from an actual
 * booking, and bookings placed in the last week. Nothing is estimated, and
 * anything below `MIN_SAMPLE` is reported as null so the storefront hides the
 * stat instead of showing a number that would embarrass the tour.
 */
controller.getTourTrust = catchAsync(async (req, res, next) => {
  if (!isEnabled('trustSignals')) return next(new AppError('Not available', 404));

  const param = String(req.params.id || '').trim();
  if (!param) return next(new AppError('A tour is required', 400));

  const where = isTourIdParam(param) ? { id: param } : { slug: param };
  const tour = await prisma.tour.findFirst({
    where: { ...where, status: { not: 'DRAFT' } },
    select: { id: true, averageRating: true, reviewCount: true },
  });
  if (!tour) return next(new AppError('Tour not found', 404));

  const cacheKey = `${CACHE_PREFIX}trust:${tour.id}`;
  const payload = await cache.getOrSet(cacheKey, async () => {
    const MIN_SAMPLE = 3;
    const weekAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000);

    const [verifiedReviews, totalReviews, recentBookings] = await Promise.all([
      prisma.review.count({
        where: { tourId: tour.id, status: 'APPROVED', bookingId: { not: null } },
      }),
      prisma.review.count({ where: { tourId: tour.id, status: 'APPROVED' } }),
      prisma.booking.count({
        where: {
          tourId: tour.id,
          isSimulated: false,
          status: { in: ['CONFIRMED', 'COMPLETED'] },
          createdAt: { gte: weekAgo },
        },
      }),
    ]);

    // Anything below the sample size is reported as null so the storefront
    // hides the stat rather than printing "1 traveller booked this week".
    return {
      status: 'success',
      data: {
        verifiedReviewCount: verifiedReviews >= MIN_SAMPLE ? verifiedReviews : null,
        totalReviewCount: totalReviews,
        bookingsLast7Days: recentBookings >= MIN_SAMPLE ? recentBookings : null,
        averageRating: tour.averageRating ?? null,
      },
    };
  }, 600);

  res.status(200).json(payload);
});

controller.getMyBookings = catchAsync(async (req, res, next) => {
  const customerId = req.user.id;
  const { status, page = 1, limit = 10 } = req.query;

  // Scoped to the customer alone, NOT to `source`.
  //
  // `source` records which storefront took the booking and it stays that way
  // for writes, payouts, revenue reporting and admin. Using it as an access
  // control too meant a booking made on travioghana.com was invisible from
  // expeditiongotours.com even though both are the same account on the same
  // backend — and with sessions now shared across the two, "see my bookings
  // wherever I am logged in" is the promise. See SHARED_BOOKING_READS below.
  const where = { customerId, isSimulated: false };
  // Accept a single status or a comma-separated list (e.g. status=CONFIRMED,PENDING)
  // so the navbar counter can include reserve-now-pay-later bookings, which are
  // PENDING until the deferred charge settles.
  if (status) {
    const list = String(status).split(',').map((s) => s.trim()).filter(Boolean);
    where.status = list.length === 1 ? list[0] : { in: list };
  }

  const skip = (parseInt(page) - 1) * parseInt(limit);
  const take = Math.min(parseInt(limit), 100);

  const [bookings, totalCount] = await Promise.all([
    prisma.booking.findMany({
      where,
      include: {
        tour: {
          select: {
            id: true,
            title: true,
            slug: true,
            coverPhoto: true,
            photos: true,
            category: true,
            durationMinutes: true,
            city: true,
            country: true,
            supplier: { select: { id: true, name: true, photoURL: true } },
          },
        },
        disputes: { select: { id: true, status: true } },
        refundClaims: { select: { id: true, status: true, type: true } },
        review: { select: { id: true } },
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take,
    }),
    prisma.booking.count({ where }),
  ]);

  const totalPages = Math.ceil(totalCount / take);

  const decorated = bookings.map((b) => {
    const { review, ...rest } = b;
    return withChoiceToken({ ...rest, refundState: bookingRefundState(b), reviewed: !!review });
  });

  res.status(200).json({
    status: 'success',
    data: { bookings: sanitizeBookingPaymentInternals(decorated) },
    pagination: {
      currentPage: parseInt(page),
      totalPages,
      totalCount,
      limit: take,
    },
  });
});

controller.getBooking = catchAsync(async (req, res, next) => {
  const { id } = req.params;
  const customerId = req.user.id;

  const booking = await prisma.booking.findFirst({
    where: { id, customerId },
    include: {
      tour: {
        include: {
          supplier: { select: { id: true, name: true, photoURL: true, phone: true, email: true } },
        },
      },
      review: true,
      disputes: { select: { id: true, status: true } },
      refundClaims: { select: { id: true, status: true, type: true, createdAt: true } },
    },
  });

  if (!booking) return next(new AppError('Booking not found', 404));

  const cleanBooking = sanitizeBookingPaymentInternals(withChoiceToken(booking));
  cleanBooking.refundState = bookingRefundState(booking);
  cleanBooking.modify = await customerModifyState(booking);
  res.status(200).json({ status: 'success', data: { booking: cleanBooking } });
});

/**
 * GET /expedition/bookings/by-session/:sessionId
 *
 * Returns the checkout status for a pay-now session. The frontend polls this
 * after Stripe redirects back until the webhook materializes a Booking.
 *
 * Response shapes:
 *  - { status: 'HOLDING' }                          — webhook hasn't landed yet
 *  - { status: 'PAID', booking: { … } }             — materialized
 *  - { status: 'EXPIRED' }                          — abandoned / swept
 *  - { status: 'REFUNDED' }                         — capacity lost, money returned
 */
controller.getBookingBySession = catchAsync(async (req, res, next) => {
  const { sessionId } = req.params;
  const customerId = req.user.id;

  if (!sessionId) return next(new AppError('sessionId is required', 400));

  const draft = await prisma.checkoutDraft.findFirst({
    where: { stripeSessionId: sessionId, customerId },
    select: {
      id: true,
      status: true,
      bookingId: true,
      expiresAt: true,
      createdAt: true,
    },
  });

  if (!draft) return next(new AppError('Checkout session not found', 404));

  // If materialized, load the booking for the frontend.
  let booking = null;
  if (draft.status === 'PAID' && draft.bookingId) {
    booking = await prisma.booking.findUnique({
      where: { id: draft.bookingId },
      include: {
        tour: {
          include: {
            supplier: { select: { id: true, name: true, photoURL: true } },
          },
        },
      },
    });
  }

  res.status(200).json({
    status: 'success',
    data: {
      status: draft.status,
      expiresAt: draft.expiresAt,
      createdAt: draft.createdAt,
      booking: booking ? sanitizeBookingPaymentInternals(booking) : null,
    },
  });
});

/**
 * POST /checkout/paypal/capture
 * Body: { orderId }
 *
 * Called by the return page after PayPal sends the customer back. Captures the
 * order and settles it through the same idempotent path as the webhook, so a
 * refresh, a lost response or an early webhook all produce one booking.
 */
controller.capturePaypalPayment = catchAsync(async (req, res, next) => {
  const orderId = req.body?.orderId || req.body?.token;
  if (!orderId) return next(new AppError('orderId is required', 400));

  // A PayPal/DB failure here must never look like "nothing happened": the
  // money may already have moved. The webhook is still the settler, so we tell
  // the customer the payment is being confirmed rather than 500-ing.
  let result;
  try {
    result = await payments.captureAndSettlePaypal(String(orderId), {
      customerId: req.user.id,
    });
  } catch (err) {
    console.error('[Expedition] PayPal capture failed:', orderId, err.message);
    return next(new AppError(
      'We could not confirm the PayPal payment just now. If money has left your account it is safe — we will either complete the booking or refund it in full. Quote this reference to support: ' + orderId,
      502,
      { code: 'PAYPAL_CAPTURE_UNCONFIRMED' },
    ));
  }

  switch (result.reason) {
    case 'missing_order':
      return next(new AppError('orderId is required', 400));
    case 'not_found':
    case 'not_owner':
      return next(new AppError('Payment not found', 404));
    case 'provider_mismatch':
      return next(new AppError('This payment cannot be confirmed here', 409));
    case 'declined':
      return next(new AppError('PayPal declined the payment. Please try again with a different method.', 402));
    case 'processing':
    case 'not_captured':
      return res.status(202).json({
        status: 'success',
        data: { status: 'PROCESSING', message: 'Payment is still being confirmed.' },
      });
    case 'refunded':
      return next(new AppError('This booking hold ended before payment completed. You have been refunded in full.', 409));
    case 'amount_mismatch':
      return next(new AppError('The amount paid did not match this booking. You have been refunded in full.', 409));
    case 'oversold':
      return next(new AppError('That date sold out while you were paying. You have been refunded in full.', 409));
    case 'unmapped':
      return next(new AppError('Payment received but it could not be matched to a booking. Our team has been notified.', 409));
    default:
      break;
  }

  if (!result.ok) {
    return res.status(202).json({
      status: 'success',
      data: { status: 'PROCESSING', message: 'Payment is still being confirmed.' },
    });
  }

  let booking = result.booking || null;
  if (!booking && result.bookingId) {
    booking = await prisma.booking.findUnique({
      where: { id: result.bookingId },
      include: {
        tour: {
          include: { supplier: { select: { id: true, name: true, photoURL: true } } },
        },
      },
    });
  }

  res.status(200).json({
    status: 'success',
    data: {
      status: 'PAID',
      booking: booking ? sanitizeBookingPaymentInternals(booking) : null,
    },
  });
});

/**
 * GET /bookings/by-paypal-order/:orderId
 *
 * Polling counterpart to by-session for PayPal checkouts. Returns the same
 * HOLDING / PAID / EXPIRED / REFUNDED shape the confirmation page already
 * understands.
 */
controller.getBookingByPaypalOrder = catchAsync(async (req, res, next) => {
  const { orderId } = req.params;
  if (!orderId) return next(new AppError('orderId is required', 400));

  const draft = await prisma.checkoutDraft.findFirst({
    where: { paypalOrderId: orderId, customerId: req.user.id },
    select: {
      id: true,
      status: true,
      bookingId: true,
      expiresAt: true,
      createdAt: true,
    },
  });

  if (!draft) return next(new AppError('Checkout session not found', 404));

  let booking = null;
  if (draft.status === 'PAID' && draft.bookingId) {
    booking = await prisma.booking.findUnique({
      where: { id: draft.bookingId },
      include: {
        tour: {
          include: { supplier: { select: { id: true, name: true, photoURL: true } } },
        },
      },
    });
  }

  res.status(200).json({
    status: 'success',
    data: {
      status: draft.status,
      expiresAt: draft.expiresAt,
      createdAt: draft.createdAt,
      booking: booking ? sanitizeBookingPaymentInternals(booking) : null,
    },
  });
});

/**
 * GET /expedition/payments/capabilities?currency=USD&timing=now
 *
 * Public: what this storefront may actually offer. Shares its predicate with
 * the confirm path, so the option can never be shown and then refused.
 */
controller.getPaymentCapabilities = catchAsync(async (req, res) => {
  const capabilities = payments.capabilities({
    brand: BRAND.key,
    currency: String(req.query?.currency || 'USD').toUpperCase(),
    paymentTiming: String(req.query?.timing || 'now'),
  });

  res.status(200).json({ status: 'success', data: capabilities });
});

/**
 * GET /expedition/checkout/paypal/approval/:orderId
 * Re-issue the approval link for an open PayPal hold (page refresh mid-flow),
 * to the customer that owns it.
 */
controller.getPaypalApproval = catchAsync(async (req, res, next) => {
  const orderId = String(req.params.orderId || '');
  if (!orderId) return next(new AppError('orderId is required', 400));

  const result = await payments.getPaypalApproval(orderId, { customerId: req.user.id });

  switch (result.reason) {
    case 'missing_order':
      return next(new AppError('orderId is required', 400));
    case 'not_found':
    case 'not_owner':
      return next(new AppError('Payment not found', 404));
    case 'provider_mismatch':
      return next(new AppError('This payment cannot be confirmed here', 409));
    default:
      break;
  }

  // Only CREATED / PAYER_ACTION_REQUIRED orders still carry an approval link.
  // An APPROVED order legitimately has none — the payer already approved and
  // the client must capture, so it must not be treated as a 502 anomaly.
  const approvable = ['CREATED', 'PAYER_ACTION_REQUIRED']
    .includes(String(result.orderStatus || '').toUpperCase());
  if (result.status === 'HOLDING' && !result.approvalUrl && approvable) {
    return next(new AppError('PayPal did not return an approval link', 502));
  }

  res.status(200).json({
    status: 'success',
    data: {
      status: result.status,
      orderStatus: result.orderStatus,
      approvalUrl: result.approvalUrl,
      bookingId: result.bookingId,
      // Tour + amount, so the return page shows the order it is confirming
      // instead of an empty panel.
      summary: result.summary || null,
    },
  });
});

controller.cancelBooking = catchAsync(async (req, res, next) => {
  const { id } = req.params;
  const { reason, note } = req.body;
  const customerId = req.user.id;

  const booking = await prisma.booking.findFirst({
    // Not filtered by `source`: the customer owns this booking wherever it was
    // taken. Everything downstream — policy, refund, payout, email — is derived
    // from the booking row itself, not from the storefront making the request.
    where: { id, customerId, status: { in: ['PENDING', 'CONFIRMED'] } },
    include: { tour: { include: { supplier: true } } },
  });

  if (!booking) {
    return next(new AppError('Booking not found or cannot be cancelled', 404));
  }

  const { allowed, refundAmount, reason: policyReason } = evaluateCancellationPolicy(booking, booking.tour);

  if (!allowed) {
    return next(new AppError(policyReason, 400));
  }

  const needsRefund = booking.paymentStatus === 'SUCCEEDED' && refundAmount > 0;

  const result = await prisma.$transaction(async (tx) => {
    const updated = await tx.booking.update({
      where: { id },
      data: {
        status: 'CANCELLED',
        cancellationReason: reason || null,
        cancellationNote: note || null,
        cancelledAt: new Date(),
        payoutStatus: 'CANCELLED',
        // Structured, for the same reason the other storefront writes them:
        // cancellationController.isSupplierCaused falls back to a legacy
        // keyword heuristic when these are NULL, and that heuristic reads a
        // customer's free-text reason as supplier-caused — charging the
        // supplier for the customer's own cancellation.
        cancellationOrigin: 'CUSTOMER',
        cancellationCategory: 'CUSTOMER_REQUESTED',
        cancellationCode: 'CUSTOMER_REQUESTED_CANCEL',
        countsTowardRate: false,
        refundStatus: needsRefund ? 'PENDING' : 'NOT_APPLICABLE',
      },
    });

    // A cancelled booking must never pay the supplier — close any payout
    // that was queued when the payment succeeded.
    if (needsRefund) {
      await tx.payout.updateMany({
        where: { bookingId: id, status: 'PENDING' },
        data: { status: 'CANCELLED', processedAt: new Date() },
      });
    }

    // Finance v2: detach from any active payout request so the supplier's
    // pending request total no longer includes this booking.
    await detachBookingFromActiveRequests(tx, id);

    // Finance v3: detach from any unpaid invoice and rebalance it — a
    // cancelled booking must never be paid out through an invoice.
    await detachBookingFromInvoices(tx, id);

    // Recompute the offer's sold seats now this booking is cancelled. A
    // decrement by headcount was wrong for a reservation that never paid: it
    // released a seat that was never taken, which is how the counters went
    // negative.
    await syncOfferSeats(booking.appliedOfferId, tx);

    return updated;
  });

  // Attempt Stripe refund OUTSIDE the transaction so a slow/failing Stripe
  // call doesn't hold the DB connection open. Only mark REFUNDED on success.
  let refundSucceeded = false;
  if (needsRefund) {
    try {
      const refundCents = Math.round(refundAmount * 100);
      // A booking upgraded with a top-up holds captured funds across multiple
      // PaymentIntents — spread the refund so the primary intent is never
      // over-refunded. Without any top-ups this behaves like the old single
      // full refund on the original intent.
      // Shared with the other storefront's cancel — see refundCancelledBooking.
      // A booking paid partly by a modification top-up has to be refunded
      // across every intent it was paid with, whichever site cancels it.
      await refundCancelledBooking(booking, refundCents);
      refundSucceeded = true;
      await prisma.booking.update({
        where: { id },
        data: { paymentStatus: 'REFUNDED', refundAmount, refundedAt: new Date(), refundStatus: 'SUCCEEDED' },
      });
    } catch (refundErr) {
      console.error(`[Expedition] Stripe refund failed for booking ${id}:`, refundErr.message);
      // Booking is already CANCELLED but paymentStatus stays SUCCEEDED so
      // the refund can be retried manually from the admin dashboard —
      // refundStatus FAILED records the attempt honestly + alerts admin.
      await prisma.booking.update({
        where: { id },
        data: { refundStatus: 'FAILED' },
      }).catch(() => {});
      const { notifyAdmin } = require('./services/adminNotificationService');
      notifyAdmin({
        type: 'REFUND_NEEDS_ATTENTION',
        title: 'Customer-cancel refund failed',
        message: `Refund for booking ${booking.bookingNumber} failed at Stripe and needs a manual retry.`,
        data: { bookingId: booking.id },
      }).catch(() => {});
    }
  }

  // Nothing was charged, so there is no refund — but the reservation left a
  // card hold open on Stripe. Release it now the booking is cancelled.
  if (!needsRefund) {
    await releaseUnsettledPayment(booking);
  }

  // One explicit cancellation context drives both emails, so the customer and
  // supplier copies can never disagree about lateness, refund or payout.
  const cancellationContext = {
    cancelledBy: 'CUSTOMER',
    cancelledAt: result.cancelledAt,
    refundAmount: needsRefund ? refundAmount : 0,
    refundSucceeded: needsRefund ? refundSucceeded : undefined,
    refundStatus: needsRefund ? (refundSucceeded ? 'SUCCEEDED' : 'PENDING') : 'NOT_APPLICABLE',
  };

  enqueueEmail({
    type: 'booking-cancellation',
    bookingId: booking.id,
    data: cancellationContext,
    brandName: BRAND.brandName,
  }).catch((err) => console.error('[Expedition] Cancellation email failed:', err.message));

  // Supplier notification — the booking was theirs, they need to know it's gone.
  enqueueNotification({
    userId: booking.tour.supplierId,
    type: 'BOOKING_CANCELLED',
    title: `Booking Cancelled: ${booking.tour.title}`,
    message: `Booking ${booking.bookingNumber} was cancelled by the customer. Reason: ${reason || 'Not specified'}${note ? '. Note: ' + note : ''}`,
    data: { bookingId: booking.id, source: BRAND.eventNamespace },
  }).catch((err) => console.error('[Expedition] Supplier cancellation notification failed:', err.message));

  // Ops bell — same reason a modification is recorded: support answers for the
  // money afterwards, and the booking is gone from every operational list.
  notifyAdminBookingCancelled(booking, {
    origin: 'CUSTOMER',
    code: 'CUSTOMER_REQUESTED_CANCEL',
    reason: reason || null,
    refundStatus: cancellationContext.refundStatus,
    refundAmount: cancellationContext.refundAmount,
  }).catch((err) => console.error('[Expedition] Admin cancellation notification failed:', err.message));

  // Supplier email — the outcome helper picks the right template from policy,
  // clock and refund state (never from refund success).
  sendSupplierCancellationEmail(booking, cancellationContext)
    .catch((err) => console.error('[Expedition] Supplier cancellation email failed:', err.message));

  logActivity({
    userId: customerId,
    action: 'booking.cancelled',
    resource: 'Booking',
    resourceId: booking.id,
    metadata: { reason, refundAmount: refundSucceeded ? refundAmount : 0, refundSucceeded, source: eventNamespaceForSource(booking.source) },
  }).catch(() => {});

  // Sales channel — the only Discord notification for a cancellation, so it
  // must carry everything the team needs to see at a glance.
  const cancelNotification = salesBookingCancelled({
    bookingNumber: booking.bookingNumber,
    tour: booking.tour.title,
    amount: booking.grossAmount,
    currency: booking.currency,
    reason,
    note: note || undefined,
    customer: req.user?.name || booking.leadTravelerName || '—',
    refundSucceeded,
  });
  notifyDiscord('sales', cancelNotification.content, cancelNotification.opts)
    .catch((err) => console.warn('[Expedition] Cancellation Discord notification failed:', err?.message));

  res.status(200).json({ status: 'success', data: { booking: result } });
});

// ================================
// CUSTOMER BOOKING MODIFICATION (party size / date / time)
// ================================

/**
 * POST /expedition/bookings/:id/modify/quote
 * Read-only re-quote for the modify page — never mutates the booking.
 */
controller.quoteModifyBooking = catchAsync(async (req, res, next) => {
  const { id } = req.params;
  const data = await quoteBookingModification({
    bookingId: id,
    customerId: req.user.id,
    body: req.body || {},
  });
  res.status(200).json({ status: 'success', data });
});

/**
 * PATCH /expedition/bookings/:id/modify
 * Apply a party/date/time change.
 *  - No extra payment needed → applied immediately (refunds the difference
 *    when the new total is lower / re-prices the reserved charge for pay-later).
 *  - Paid booking with a HIGHER new total → returns a parked PENDING_PAYMENT
 *    change + a server-minted PaymentIntent for the delta; the webhook applies
 *    the change after the payment succeeds.
 */
controller.modifyBooking = catchAsync(async (req, res, next) => {
  const { id } = req.params;
  const data = await applyBookingModification({
    bookingId: id,
    customerId: req.user.id,
    body: req.body || {},
    user: req.user,
    brand: BRAND,
  });
  res.status(200).json({ status: 'success', data });
});

/**
 * POST /expedition/bookings/:id/modify/paypal/capture
 * Browser return from a PayPal top-up. Captures the delta and applies the
 * parked change; idempotent so a refresh or a webhook race is harmless.
 */
controller.captureModifyPaypal = catchAsync(async (req, res, next) => {
  const { id } = req.params;
  const data = await capturePaypalTopUp({
    bookingId: id,
    customerId: req.user.id,
    orderId: String((req.body || {}).orderId || ''),
  });
  res.status(200).json({ status: 'success', data });
});

/**
 * POST /expedition/bookings/:id/modify/:changeId/discard
 * Cancel a parked top-up the customer no longer wants to pay.
 */
controller.discardModifyChange = catchAsync(async (req, res, next) => {
  const { changeId } = req.params;
  const data = await discardParkedChange({ changeId, customerId: req.user.id });
  res.status(200).json({ status: 'success', data });
});

// ================================
// SUPPLIER BOOKING MANAGEMENT
// ================================

controller.getSupplierBookings = catchAsync(async (req, res, next) => {
  // The supplier is whoever the caller acts FOR: their own account when they
  // are the owner, the owner of the team they belong to when they are a member
  // (`resolveSupplier`). A member's own account id owns no tours, so scoping by
  // it found nothing — the page was reachable and empty, with a 404 underneath.
  const supplierId = req.supplierId;
  const { status, page = 1, limit = 10 } = req.query;

  const supplierProfile = await prisma.supplierProfile.findUnique({ where: { userId: supplierId } });
  if (!supplierProfile) return next(new AppError('Supplier profile not found', 404));

  const where = {
    tour: { supplierId },
    // No source filter: a supplier owns their tours, so every booking on them
    // belongs in their list regardless of which storefront took it.
    isSimulated: false,
  };
  if (status) where.status = status;

  const skip = (parseInt(page) - 1) * parseInt(limit);
  const take = Math.min(parseInt(limit), 100);

  const [bookings, totalCount, revenueAgg] = await Promise.all([
    prisma.booking.findMany({
      where,
      include: {
        tour: {
          select: {
            id: true,
            title: true,
            slug: true,
            coverPhoto: true,
            photos: true,
            category: true,
            city: true,
            country: true,
            bookingAndTickets: true,
          },
        },
        customer: {
          select: { id: true, name: true, email: true, phone: true, photoURL: true },
        },
        appliedOffer: {
          select: {
            id: true,
            name: true,
            offerType: true,
            discountType: true,
            discountPercentage: true,
            fixedDiscountValue: true,
            promoCode: true,
          },
        },
        review: true,
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take,
    }),
    prisma.booking.count({ where }),
    prisma.booking.aggregate({
      where,
      _sum: { grossAmount: true, supplierPayout: true },
      _count: true,
    }),
  ]);

  // Admin-approval gate: open cancellation requests ride along as chips.
  const { pendingRequestsForBookingIds } = require('./services/cancellationRequestService');
  const pendingMap = await pendingRequestsForBookingIds(bookings.map((b) => b.id));

  // Both supplier dashboards read this response through the SAME client helper
  // (`response.data.data.{bookings,pagination,summary}`), so the shape has to
  // match Ghana's inline handler exactly. `pagination` used to sit at the top
  // level and there was no `summary`, which the client read as nulls: the page
  // counted one page worth of bookings however many existed, and the revenue
  // stat silently fell back to summing only the rows on screen.
  res.status(200).json({
    status: 'success',
    data: {
      bookings: sanitizeBookingPaymentInternals(
        bookings.map((b) => ({ ...b, pendingCancellation: pendingMap.get(b.id) || null })),
      ),
      pagination: {
        currentPage: parseInt(page),
        totalPages: Math.ceil(totalCount / take),
        totalCount,
        limit: take,
      },
      summary: {
        totalRevenue: parseFloat(revenueAgg._sum.grossAmount || 0),
        totalEarnings: parseFloat(revenueAgg._sum.supplierPayout || 0),
        totalBookings: revenueAgg._count,
      },
    },
  });
});

controller.updateBookingStatus = catchAsync(async (req, res, next) => {
  // The supplier is whoever the caller acts FOR: their own account when they
  // are the owner, the owner of the team they belong to when they are a member
  // (`resolveSupplier`). A member's own account id owns no tours, so scoping by
  // it found nothing — the page was reachable and empty, with a 404 underneath.
  const supplierId = req.supplierId;
  const { id } = req.params;
  const { status, supplierNotes } = req.body;

  const booking = await prisma.booking.findFirst({
    where: {
      id,
      // No source filter — see the supplier list above.
      tour: { supplierId },
    },
    include: { tour: { select: { id: true, title: true } } },
  });

  if (!booking) {
    return next(new AppError('Booking not found or not yours', 404));
  }

  if (status === 'COMPLETED' && new Date(booking.travelDate) >= new Date()) {
    return next(new AppError('Cannot mark a future booking as COMPLETED', 400));
  }

  const validTransitions = {
    PROCESSING: ['CONFIRMED', 'CANCELLED'],
    CONFIRMED: ['COMPLETED', 'CANCELLED', 'NO_SHOW'],
    PENDING: ['CONFIRMED', 'CANCELLED'],
  };

  const allowed = validTransitions[booking.status];
  if (!allowed || !allowed.includes(status)) {
    return next(new AppError(`Cannot transition from ${booking.status} to ${status}`, 400));
  }

  // ── Supplier cancellation → the shared GetYourGuide-style structured flow ──
  // Same money rules as core: mandatory taxonomy reason + T&C ack (zod rejects
  // anything else at the route), ALWAYS-full customer refund, 25% fee for
  // operational reasons, and the customer's 48h reschedule-or-refund window.
  if (status === 'CANCELLED') {
    // Admin-approval gate: park the request instead of executing.
    const { requiresApproval, createCancellationRequest } =
      require('./services/cancellationRequestService');
    if (requiresApproval()) {
      const created = await createCancellationRequest({ booking, payload: req.body, supplierId, req });
      return res.status(200).json({ status: 'success', data: created });
    }

    const { cancelBySupplier } = require('./services/supplierCancellation');
    const result = await cancelBySupplier({ booking, payload: req.body, supplierId, req });

    // Persist wizard notes alongside (cancelBySupplier owns the money fields),
    // then re-read with the includes this endpoint has always returned.
    const include = {
      tour: { select: { id: true, title: true, slug: true } },
      customer: { select: { id: true, name: true, email: true } },
    };
    const updated =
      supplierNotes !== undefined && supplierNotes !== null
        ? await prisma.booking.update({
            where: { id },
            data: { supplierNotes, updatedAt: new Date() },
            include,
          })
        : await prisma.booking.findUnique({ where: { id }, include });

    return res.status(200).json({
      status: 'success',
      data: {
        booking: updated,
        cancellation: {
          refundStatus: result.refundStatus,
          refundAmount: result.refundAmount,
          refundExecuted: result.refundExecuted,
          fee: result.fee,
          countsTowardRate: result.countsTowardRate,
          choiceDeadline: result.choiceDeadline ? result.choiceDeadline.toISOString() : null,
        },
      },
    });
  }

  const updated = await prisma.booking.update({
    where: { id },
    data: { status },
    include: {
      tour: { select: { id: true, title: true, slug: true } },
      customer: { select: { id: true, name: true, email: true } },
    },
  });

  // A pending cancellation request cannot survive a conflicting transition.
  if (!['PENDING', 'PROCESSING', 'CONFIRMED'].includes(status)) {
    const { supersedePendingRequests } = require('../../core/services/cancellationRequestService');
    await supersedePendingRequests(id, `Booking moved to ${status}`);
  }

  enqueueNotification({
    userId: booking.customerId,
    type: 'BOOKING_STATUS_UPDATED',
    title: 'Booking Status Updated',
    message: `Your booking "${booking.tour.title}" is now ${status}.`,
    data: { bookingId: id, status, source: BRAND.eventNamespace },
  });

  // Completed + paid → nudge the customer to write a review.
  if (status === 'COMPLETED') {
    const { notifyBookingCompleted } = require('./services/reviewRequestNotify');
    notifyBookingCompleted(updated, updated.tour);
  }

  enqueueEvent({
    name: `${BRAND.eventNamespace}.booking_status_updated`,
    userId: supplierId,
    req,
    resource: 'Booking',
    resourceId: id,
    properties: { from: booking.status, to: status, source: BRAND.eventNamespace },
  });

  res.status(200).json({
    status: 'success',
    data: { booking: updated },
  });
});

/**
 * PATCH /expedition/bookings/:id/pickup
 *
 * Customer self-service pickup management (the "Choose pickup location later"
 * completion flow). Lets the customer pick/set or defer their pickup on their
 * own booking — the same selection rules as checkout apply (resolvePickupSelection
 * re-validates against the tour's current zones/locations).
 *
 * Guards: own booking, EXPEDITION source, PENDING/CONFIRMED, future travel
 * date, and not inside the tour's advance-booking cutoff window (mirrors the
 * checkout rule so a pickup can't be changed at the last minute).
 *
 * Body: { pickup: { skipValidation: true } | { mode, areaName?, address? } }
 */
controller.updateMyPickup = catchAsync(async (req, res, next) => {
  const customerId = req.user.id;
  const { id } = req.params;
  const { pickup } = req.body;

  const booking = await prisma.booking.findFirst({
    where: { id, customerId },
    include: {
      tour: { select: { id: true, title: true, bookingAndTickets: true, schedulesAndPricing: true, supplierId: true } },
    },
  });

  if (!booking) return next(new AppError('Booking not found', 404));
  if (!['PENDING', 'CONFIRMED'].includes(booking.status)) {
    return next(new AppError('Pickup can no longer be updated for this booking', 400));
  }

  const dateAt = new Date(booking.travelDate);
  if (Number.isNaN(dateAt.getTime()) || dateAt.getTime() <= Date.now()) {
    return next(new AppError('Pickup can only be updated before the activity date', 400));
  }

  // Cutoff lock — mirror the checkout rule (per-tour advance cutoff wins;
  // slot-aware when the tour uses per-slot cutoffs).
  const parsedBt = parseBlob(booking.tour.bookingAndTickets) || {};
  const parsedSchedule = parseBlob(booking.tour.schedulesAndPricing);
  const minAdvanceHours = parseInt(await getConfig('booking.min_advance_hours', '24'), 10);
  const effectiveCutoff = resolveSlotCutoffHours(parsedBt, booking.selectedTime || null, minAdvanceHours);
  const cutoffAnchorAt = cutoffAnchorUtc(parsedSchedule, parsedBt, dateAt, booking.selectedTime || null);
  const hoursUntilCutoff = (cutoffAnchorAt - new Date()) / (1000 * 60 * 60);
  if (hoursUntilCutoff < effectiveCutoff) {
    return next(new AppError(`Pickup can be updated until ${cutoffLabel(effectiveCutoff)} before the activity`, 400));
  }

  const pickupConfig = parsedBt;
  // Exclusion ("no pickup here") zones are a hard rule, unlike an out-of-zone
  // address which the customer may save with skipValidation so the supplier
  // can still arrange a meeting point. normalizePickupSnapshot deliberately
  // degrades invalid picks to `deferred`, so reject explicit exclusions here
  // before they are silently stored.
  const resolvedPickup = resolvePickupSelection(pickup, pickupConfig);
  if (!resolvedPickup.ok && resolvedPickup.excluded) {
    return next(new AppError(resolvedPickup.error, 400));
  }
  const snapshot = normalizePickupSnapshot(pickup, pickupConfig);
  if (!snapshot) return next(new AppError('Invalid pickup selection', 400));

  // Compare against what is stored *before* writing, so a save that moves
  // nothing stays silent. Re-submitting the pickup already chosen at checkout
  // used to mail the supplier "Pickup information has changed" with the same
  // address in both the previous and the new row — the templates state the
  // change happened and ask them to redo their schedule for a location that
  // never moved.
  const { changed, previousPickupLocation } = pickupChange(booking.pickup, snapshot);

  await prisma.booking.update({
    where: { id },
    data: { pickup: snapshot },
  });

  // Notify the supplier (in-app + email) so they can plan the pickup.
  if (changed) {
    enqueueNotification({
      userId: booking.tour.supplierId,
      type: 'PICKUP_UPDATED',
      title: 'Customer updated pickup details',
      message: `Customer updated pickup for booking "${booking.tour.title}"`,
      data: { bookingId: booking.id, pickup: true, source: BRAND.eventNamespace },
    }).catch((err) => console.error('[Expedition] enqueueNotification (customer pickup update) failed:', err.message));

    // Reserve-now-pay-later bookings: suppress pickup-update emails until
    // payment succeeds. The supplier's charge-time confirmation email
    // (supplier-pay-later-charged) already renders the latest pickup, so no
    // information is lost — the update is simply folded into the single email.
    const unpaidReservation = booking.paymentTiming === 'later' && booking.paymentStatus !== 'SUCCEEDED';
    if (!unpaidReservation) {
      enqueueEmail({
        type: 'supplier-pickup-updated',
        bookingId: booking.id,
        data: { previousPickupLocation },
      })
      .catch((err) => console.error('[Expedition] supplier-pickup-updated email failed:', err.message));
    }
  }

  logActivity({
    userId: customerId,
    action: 'booking.pickup_updated',
    resource: 'Booking',
    resourceId: id,
    metadata: { by: 'customer', source: eventNamespaceForSource(booking.source) },
  }).catch((err) => console.warn('[Expedition] logActivity (customer pickup update) failed:', err?.message));

  res.status(200).json({ status: 'success', data: { pickup: snapshot } });
});


  return controller;
}

module.exports = makeStorefrontController;
