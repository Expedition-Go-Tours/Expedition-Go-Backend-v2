const crypto = require('crypto');
const prisma = require('../../core/services/prismaClient');
const catchAsync = require('../../core/services/catchAsync');
const AppError = require('../../core/services/appError');
const cache = require('../../core/services/cacheHelper');
const { haversineKm, resolveCityCentroid } = require('../../core/services/locationGeo');
const { placeTourIds } = require('../../core/services/placeListing');
const { placeRankFor, normalizeRegion } = require('../../core/services/placeResolver');
const { enqueueEvent, enqueueEmail, enqueueNotification } = require('../../core/services/queue');
const { sendSupplierCancellationEmail } = require('../../core/services/emailService');
const { validateTravelerInfo, generateBookingNumber, evaluateCancellationPolicy, customerModifyState, isValidEmail } = require('../../core/services/bookingHelpers');
const { releaseUnsettledPayment } = require('../../core/services/releaseUnsettledPayment');
const { syncOfferSeats } = require('../../core/services/offerSeats');
const { withChoiceToken, displayCancellationReason } = require('../../core/services/cancellationReasons');
const { notifyDiscord } = require('../../core/services/discordNotifier');
const { salesBookingCancelled } = require('../../core/services/channelEmbeds');
const { checkTourAvailability, calculateTourPrice, cheapestRetailPrice } = require('../../core/services/tourHelpers');
const { evaluateBookingAvailability, resolveSlotCutoffHours, cutoffLabel, getTourTimezone, zonedDateKey, zonedTimeToUtc, toDateKey, travelerCount, parseBlob, cutoffAnchorUtc } = require('../../core/services/availabilityCore');
const { travelerParts } = require('../../core/services/travelerBreakdown');
const { resolvePickupSelection } = require('../../core/services/geoUtils');
const { validatePassengerMix } = require('../../core/services/passengerMix');
const { createPaymentIntent, createCheckoutSession, createCustomCheckoutPaymentIntent, createCustomerSession, calculateCommission, getStripe, ensureStripeCustomer } = require('../../core/services/stripeHelpers');
const payments = require('../../core/services/payments');
const { cardSummaryFromIntent } = require('../../core/services/stripeCardSummary');
const { refundCancelledBooking, rescheduleBookingBySupplier } = require('../../core/services/bookingModify');
const supplierContact = require('../../core/services/supplierContact');
const { resolveAllowedClientUrl } = require('../../core/services/clientOrigin');
const { acquireHold, releaseHold } = require('../../core/services/checkoutHold');
const { findConflictingBooking, resolveCheckoutConflict } = require('../../core/services/bookingConflict');
const { validateEmailDomain } = require('../../core/services/bookingEmail');
const { guestCheckoutEnabled, issueGuestAccess, bindGuestAccessToBooking, ownsGuest } = require('../../core/services/guestAccess');
const { notifyAdmin } = require('../../core/services/adminNotificationService');
const { notifyAdminBookingCancelled } = require('../../core/services/bookingCancelledNotice');
const getConfig = require('../../core/services/getConfig');
const { detachBookingFromActiveRequests } = require('../../core/services/financeHelpers');
const { detachBookingFromInvoices } = require('../../core/services/invoiceService');
const { logActivity } = require('../../core/services/auditLogger');
const { shouldCountTourView } = require('../../core/services/viewTracking');
const eventEmitter = require('../../core/services/eventEmitter');
const { sanitizeBookingPaymentInternals } = require('../../core/services/sanitizeBookings');
const { scopeBooking, scopeBookings, can } = require('../../core/services/supplierFieldAccess');
const { bookingRefundState } = require('../../core/services/bookingRefundState');
const { attachBookingAttention } = require('../../core/services/bookingAttentionService');
const paymentLinkService = require('../../core/services/paymentLinkService');
const { exchangeBookingAccessToken } = require('../../core/services/bookingAccess');
const { hasTeamPermission, toRoleArray } = require('../../../config/teamPermissions');
const { tourMatchWhere, isTourIdParam } = require('../../core/services/tourLookup');
const {
  findRedeemableSuperSaleReward,
  applySuperSaleRewardToPricing,
  claimSuperSaleRewardForBooking,
  restoreSuperSaleRewardForBooking,
  revokeSuperSaleRewardIfGroupCancelled,
} = require('./superSaleReward');

const { getBrand, eventNamespaceForSource } = require('../../../config/brands');
const BRAND = getBrand('ghana');

/**
 * Ownership check for the draft/booking routes a guest also has to reach.
 *
 * A signed-in customer must own the resource outright — their session is the
 * credential, and a guest token can never open somebody else's draft. A guest
 * (no session) must present a GuestAccess token bound to that exact resource;
 * the middleware has already validated and attached it.
 *
 * Every route below used to be `where: { id, customerId: req.user.id }`, which
 * silently 404'd a guest. The lookup now finds the row and asks this instead,
 * so one function decides access for both kinds of caller.
 */
function requestOwnsDraft(req, draft) {
  if (!draft) return false;
  // The guest token is a bearer credential: checked first so a guest who then
  // signs in mid-flow (or a refresh that restored both) still resolves. It
  // only ever matches the one resource it was minted for.
  if (ownsGuest(req, { draftId: draft.id })) return true;
  if (req.user) return draft.customerId === req.user.id;
  return false;
}

function requestOwnsBooking(req, booking) {
  if (!booking) return false;
  if (ownsGuest(req, { bookingId: booking.id })) return true;
  if (req.user) return booking.customerId === req.user.id;
  return false;
}

/**
 * The error to send when the caller does not own the resource.
 *
 * These routes used to sit behind `protect`, which answers an EXPIRED session
 * with 401 — and `fetchWithAuth` only retries a 401 (refresh, then replay). A
 * blanket 404 here would turn a lapsed token on an open checkout page into a
 * dead end instead of a silent recovery, so: presented a token that resolved
 * to nobody → 401 (refresh and retry); presented nothing, or presented an
 * identity that simply is not the owner → 404, which leaks nothing.
 */
function accessDenied(req, message) {
  if (!req.user && !req.guestAccess && req.headers?.authorization) {
    return new AppError('Your session has expired. Please sign in again.', 401);
  }
  return new AppError(message, 404);
}

const CACHE_PREFIX = BRAND.cachePrefix;
const LIST_CACHE_KEY = `${CACHE_PREFIX}tours:list`;
const DETAIL_CACHE_KEY = (slug) => `${CACHE_PREFIX}detail:${slug}`;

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
    // Combined (in-app + external) stats — additive fields used for structured
    // data / SEO, exactly as `core/storefront.js` emits them for the Expedition
    // brand. The storefront still receives the internal numbers above and merges
    // external ones client-side, so these extra fields do not double-count on
    // the card; the prerenderer prefers them when publishing an AggregateRating.
    combinedRating: tour.combinedRating != null ? Number(tour.combinedRating) : null,
    combinedReviewCount: tour.combinedReviewCount || 0,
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
      url: `${BRAND.storefrontUrl}/tour/${tour.slug}`,
    },
    // Structured data must report the same standing customers see (in-app +
    // external), falling back to the internal stats when combined is absent —
    // byte-for-byte the rule `core/storefront.js` applies to the Expedition
    // brand, so the two brands publish identically.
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

// ================================
// PUBLIC ENDPOINTS
// ================================

const getTours = catchAsync(async (req, res) => {
  const { page = 1, limit = 12, search, category, city, country, minPrice, maxPrice, sortBy, mood, near, nearLat, nearLng, place, q } = req.query;

  const cacheKey = `${LIST_CACHE_KEY}:${crypto.createHash('md5').update(JSON.stringify(req.query)).digest('hex')}`;

  const result = await cache.getOrSet(cacheKey, async () => {
    const tourWhere = {
      status: 'ACTIVE',
      supplier: { supplierProfile: { status: 'ACTIVE' } },
    };
    if (category) tourWhere.category = category;
    if (city) tourWhere.city = city;
    if (country) tourWhere.country = country;
    // `near` = proximity metadata for the searched place. When it is the ONLY
    // scoping param it also scopes the listing (see placeQuery below): the
    // homepage's location filter and every "view all" link carry the searched
    // location as `near`, and a heading that says "near X" must not show the
    // whole country. `nearLat`/`nearLng` carry a device/IP coordinate origin so
    // distanceKm is measured from the traveller's real point rather than a city
    // centroid; place scope still comes from `near` when present.
    const parsedNearLat = nearLat != null && nearLat !== '' ? parseFloat(nearLat) : NaN;
    const parsedNearLng = nearLng != null && nearLng !== '' ? parseFloat(nearLng) : NaN;
    const coordCentroid = Number.isFinite(parsedNearLat) && Number.isFinite(parsedNearLng)
      ? { lat: parsedNearLat, lng: parsedNearLng }
      : null;
    const centroid = coordCentroid || (near ? await resolveCityCentroid(near) : null);
    // `place=<name>` = GYG-style place scope. `q=<raw>` = the unified form where
    // the SERVER decides: resolve the query, scope to the place when it is one
    // (with region fallback), otherwise fall back to a plain text search.
    let placeCentroid = null;
    let placeLocalIds = null;
    let placeNearIds = null;
    let placeName = null;
    // Scope metadata returned to the client so it can label a widened result.
    let placeScope = null;
    let effectiveSearch = search;
    const nearOnly = !place && !q && !!near;
    const placeQuery = place || q || (nearOnly ? near : null);
    if (placeQuery) {
      const { resolved, ids, localIds, nearIds, regionFallback } = await placeTourIds(placeQuery, { ghanaOnly: true });
      if (resolved && ids) {
        // Region fallback: the place itself has no tours, so widen to its
        // region. These tours are not "in" the place — skip place ranking.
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
      } else if (!nearOnly) {
        // `place`/`q` naming nothing → nothing matches. An unresolvable `near`
        // is different: it only ever hinted proximity, so it keeps the full
        // list (placeScope stays null → the client shows it unscoped) instead
        // of blanking the page.
        tourWhere.id = { in: [] };
      }
    }
    const distanceOrigin = coordCentroid || placeCentroid || centroid;
    // Mood keyword filtering: case-insensitive tag matching
    let moodTourIds = null;
    if (mood) {
      const KEYWORD_CATEGORIES = require('../../core/services/keywordCategories');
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
      const bm25 = require('../../core/services/bm25Index');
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
    // Prisma relation ordering uses simple 'asc'/'desc' — the { sort, nulls }
    // object form is only valid for top-level columns, not nested relations.
    // Nulls-last is the default for descending order.
    if (sortBy === 'rating') orderBy.unshift({ tour: { averageRating: 'desc' } });
    else if (sortBy === 'newest') orderBy.unshift({ createdAt: 'desc' });
    else if (sortBy === 'popular') orderBy.unshift({ tour: { reviewCount: 'desc' } });
    else if (sortBy === 'views') orderBy.unshift({ tour: { viewCount: 'desc' } });
    else if (sortBy === 'price_asc' || sortBy === 'price_desc') {
      orderBy.unshift({ createdAt: sortBy === 'price_asc' ? 'asc' : 'desc' });
    }

    const skip = (parseInt(page) - 1) * Math.min(parseInt(limit), 50);
    const take = Math.min(parseInt(limit), 50);

    const fetchLimit = sortBy === 'price_asc' || sortBy === 'price_desc'
      ? Math.min(500, Math.max(take, parseInt(page) * take))
      : take;

    let records = await prisma.travioGhanaTour.findMany({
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
            // Combined (in-app + scraped) standing. The prerenderer publishes
            // `combinedRating` in preference to `averageRating`, so leaving it
            // out of the select is what stopped all 32 tour pages from emitting
            // an AggregateRating at all. Additive: `averageRating` and
            // `reviewCount` are still returned for callers that want them.
            combinedRating: true, combinedReviewCount: true,
            city: true, region: true, country: true, attractions: true, tags: true,
            latitude: true, longitude: true, schedulesAndPricing: true,
            supplier: { select: { name: true, photoURL: true } },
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

    const totalCount = await prisma.travioGhanaTour.count({ where: { isActive: true, tour: tourWhere } });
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

const getTourBadges = catchAsync(async (req, res) => {
  const result = await cache.getOrSet('ghana:tour-badges', async () => {
    const tours = await prisma.tour.findMany({
      where: {
        status: 'ACTIVE',
        supplier: { supplierProfile: { status: 'ACTIVE' } },
        travioGhanaTour: { isActive: true },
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
        // cancellationPolicy is stored as a JSON object in bookingAndTickets
        // ({type, label, refundPercentage, ...}) — extract the label string
        // so the frontend never receives a non-string policy field.
        cancellationPolicy: typeof bt.cancellationPolicy === 'string'
          ? bt.cancellationPolicy
          : bt.cancellationPolicy?.label || null,
        // languages lives in productContent.writingLanguage (a string), not
        // categorization.languages (undefined). Accommodation is in
        // categorization.accommodationIncluded, not bookingAndTickets.
        languages: pc.writingLanguage ? [pc.writingLanguage] : (cat.languages || []),
        meetingMode: bt.meetingMode || null,
        accommodationIncluded: !!cat.accommodationIncluded,
      };
    });

    return { status: 'success', data: { tours: badges } };
  }, 300);

  res.status(200).json(result);
});

const getTourBySlug = catchAsync(async (req, res, next) => {
  const { slug } = req.params;

  const loadTour = async () => {
    const record = await prisma.travioGhanaTour.findFirst({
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
            // APPROVED only — same reasoning as storefront.js: this is the
            // customer-facing detail page, and the `Tour.reviewCount` column
            // the listing cards read is maintained approved-only.
            _count: { select: { reviews: { where: { status: 'APPROVED' } } } },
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
      // Combined (in-app + scraped) standing — additive, and the field the
      // prerenderer reads first when it builds an AggregateRating. The detail
      // query `include`s the whole Tour row, so both values are already here;
      // they simply were never passed on.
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
      options: require('../../core/services/tourOptions').optionSummaries(t),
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

  // Slug requests keep the cached fast path. Id-shaped params bypass it:
  // invalidateCaches() only removes slug-keyed detail entries, so an id-keyed
  // copy could outlive a tour edit until its TTL expires. Both storefronts
  // publish /tour/{id}/{slug} and fetch the detail with `cache: 'no-store'`
  // precisely so a supplier's just-saved pricing shows up immediately, so an
  // id-keyed cache entry would quietly undo that.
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
    prefix: `${CACHE_PREFIX}view`,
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
      name: 'ghana.tour_viewed',
      userId: req.user?.id,
      req,
      resource: 'Tour',
      resourceId: tourData?.id,
      properties: {
        slug,
        source: 'ghana',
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

const confirmBooking = catchAsync(async (req, res, next) => {
  // Guest checkout (Sprint 1): no account, no session. Everything downstream
  // keys off `customerId === null` plus the lead-traveller contact the
  // storefront already collects, and the caller gets an opaque GuestAccess
  // token so it can still reach the draft/booking it just created.
  const guestMode = !req.user;
  if (guestMode && !guestCheckoutEnabled()) {
    return next(new AppError('Please sign in to book this experience', 401));
  }
  const customerId = req.user ? req.user.id : null;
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

  // GA4 attribution captured by the storefront at checkout. `gaClientId` is the
  // visitor's `_ga` client_id (absent without analytics consent) and
  // `analyticsConsent` is the choice made at checkout. Both ride onto the
  // Booking (pay-later, directly; pay-now, through the checkout draft payload)
  // so the backend can report the settled purchase/refund server-side.
  const gaClientId = typeof req.body.gaClientId === 'string' ? req.body.gaClientId.slice(0, 128) : null;
  // GA4 session id: lets the server-side purchase join the session that
  // produced it, so the session-scoped purchase funnel can count it. Digits
  // only — anything else is dropped rather than forwarded.
  const gaSessionId = typeof req.body.gaSessionId === 'string' && /^[0-9]{1,32}$/.test(req.body.gaSessionId)
    ? req.body.gaSessionId
    : null;
  const analyticsConsent = typeof req.body.analyticsConsent === 'boolean' ? req.body.analyticsConsent : null;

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
  // A guest has no account to fall back on: the lead traveller IS the contact
  // record, so all three fields are mandatory rather than optional.
  if (guestMode && (!leadName || !isValidEmail(leadEmail) || !leadPhone)) {
    return next(new AppError('Your name, email and phone are required to book without an account', 400));
  }

  // A domain with no MX/A record cannot receive the confirmation and is almost
  // always a typo (for example "outlók.com" encoded as an IDN). Reject it
  // before any money moves; transient DNS failures fail open.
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

  const expTour = await prisma.travioGhanaTour.findUnique({
    where: { tourId },
    select: { isActive: true },
  });
  if (!expTour?.isActive) {
    return next(new AppError('Tour is not available on Travio Ghana', 400));
  }

  if (tour.supplier.supplierProfile.status !== 'ACTIVE') {
    return next(new AppError('Supplier is not active', 400));
  }

  // Multi-option tours: resolve the requested option onto the engine blobs so
  // pricing/availability/capacity/cut-off all run against the selected option.
  let optionRef = null;
  if (req.body.optionId) {
    const appliedG = require('../../core/services/tourOptions').applyOption(tour, String(req.body.optionId));
    if (appliedG.optionScope) {
      optionRef = {
        optionId: appliedG.optionId,
        optionTitle: appliedG.optionTitle,
        optionScope: appliedG.optionScope,
      };
      tour = { ...appliedG.tour, supplier: tour.supplier };
    }
  }

  // Validate pickup selection against the tour's current pickup config.
  let pickupSnapshot = null;
  if (pickup) {
    const pickupConfig = parseBlob(tour.bookingAndTickets) || {};
    const pickupResult = resolvePickupSelection(pickup, pickupConfig);
    if (!pickupResult.ok) {
      return next(new AppError(pickupResult.error, 400));
    }
    pickupSnapshot = pickupResult.pickup;
  }

  // Enforce supplier passenger-mix rules (min/max, disallowed categories,
  // requires-adult supervision) before any charge.
  const mixResult = validatePassengerMix(parseBlob(tour.schedulesAndPricing), travelers);
  if (!mixResult.ok) {
    return next(new AppError(mixResult.errors[0], 400));
  }

  let pricing = await calculateTourPrice(tour, travelers, travelDate, selectedTime || null, null, customerId, req.body.promoCode || null)
    .catch(() => ({ success: false, error: 'Unable to calculate pricing' }));

  if (!pricing.success) {
    return next(new AppError(pricing.error, 400));
  }

  // Super Sale next-tour reward: only signed-in customers whose account email
  // AND booking contact email match the email used for the paid Super Sale
  // group, and only for non-hero tours. Applied on top of any existing offer.
  if (!guestMode && req.user?.email) {
    const superSaleReward = await findRedeemableSuperSaleReward({
      accountEmail: req.user.email,
      contactEmail: leadEmail,
      tourId,
      supplierName: tour.supplier?.name || null,
    });
    if (superSaleReward) {
      pricing = applySuperSaleRewardToPricing(pricing, superSaleReward);
    }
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
  const effectiveCutoff = resolveSlotCutoffHours(parsedBt, selectedTime, minAdvanceHours);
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

  // Booking cut-off clock: slot start for fixed-time tours, operating-window
  // end for opening-hours tours (matches the supplier builder).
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
  require('../../core/services/payLaterLeadTime').assertPayLaterLeadTime({ paymentTiming, startAt });

  const appliedOffer = pricing.appliedOffer || null;
  const totalTravelers = travelerCount(travelers);

  // Dedup across identities: an account booking and a guest booking for the
  // same tour/date/slot are the same person when the contact email matches.
  // The account email also covers bookings created under a different account
  // that shares the same verified address.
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
        source: 'expedition',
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

    // Claim the Super Sale reward once atomically for this pay-later booking;
    // if another checkout already consumed it, refuse rather than discount twice.
    if (pricing.superSaleRewardId) {
      const claimed = await claimSuperSaleRewardForBooking(tx, pricing.superSaleRewardId);
      if (!claimed) {
        throw new AppError('This Super Sale reward has already been used. Please refresh and try again.', 409);
      }
    }

    const bookingNumber = await generateBookingNumber(BRAND.bookingPrefix);
    const commission = await calculateCommission(pricing.total);

    // Guest checkout: no account, so the contact record is a BookingGuest.
    // Create it first and pass its scalar `guestId` — a nested `guest` write
    // alongside `customerId` selects Prisma's unchecked create input, which
    // has no `guest` relation and rejects with "Unknown argument `guest`".
    // (Same bug checkoutHold.js already fixed for the pay-now path.)
    let guestId = null;
    if (!customerId) {
      const guest = await tx.bookingGuest.create({
        data: {
          name: leadName || 'Guest',
          email: leadEmail || null,
          phone: leadPhone || null,
        },
        select: { id: true },
      });
      guestId = guest.id;
    }

    const booking = await tx.booking.create({
      data: {
        bookingNumber,
        customerId,
        guestId,
        tourId,
        source: 'GHANA',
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
         // GA4 attribution captured at checkout (null when consent was absent).
         gaClientId,
         gaSessionId,
         analyticsConsent,
         appliedOfferId: appliedOffer?.id || null,
         offerName: appliedOffer?.name || null,
         offerPromoCode: appliedOffer?.promoCode || null,
         offerDiscountType: appliedOffer?.discountType || null,
         offerDiscountPct: appliedOffer?.discountPercentage || null,
         offerDiscountFix: appliedOffer?.fixedDiscountValue || null,
         superSaleRewardId: pricing.superSaleRewardId || null,
         superSaleRewardDiscount: pricing.superSaleRewardDiscount || 0,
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
        metadata: { bookingIds: result.id, source: 'ghana', paymentTiming: 'later' },
      });
    } catch (err) {
      console.error('[Travio Ghana] Failed to update PI metadata:', err.message);
    }

    // Clean up any cart items for this tour+date+customer
    if (customerId) {
      prisma.cartItem
        .deleteMany({
          where: { customerId, tourId, travelDate: new Date(travelDate) },
        })
        .catch(() => {});
    }

    enqueueNotification({
      userId: tour.supplierId,
      type: 'BOOKING_CONFIRMED',
      title: 'New Travio Ghana Booking',
      message: `A new reserve-now-pay-later booking (${result.bookingNumber}) was made through Travio Ghana Tours for "${tour.title}"`,
      data: { bookingId: result.id, source: 'ghana' },
    });

    notifyAdmin({
      type: 'BOOKING_CREATED',
      title: 'New Travio Ghana Booking (Reserve now, pay later)',
      message: `Booking #${result.bookingNumber} — $${parseFloat(pricing.total).toFixed(2)} for "${tour.title}" — reserved, payment pending (charges on ${travelDate})`,
      data: { bookingId: result.id, tourTitle: tour.title, total: pricing.total, travelDate, source: 'expedition' },
    }).catch(() => {});

    enqueueEmail({
      type: 'reserve-later-confirmed',
      bookingId: result.id,
      brandName: 'Travio Ghana',
    }).catch((err) => console.error('[Travio Ghana] Reserve-later confirmation email failed:', err.message));

    // Sanctioned exception to the "no transactional email until the card is
    // charged" rule (a3195e7): the supplier must be told a slot is being held
    // while the card is still uncharged, or they cannot hold inventory or plan
    // staffing. The email states plainly that the card has not been charged yet
    // and names the charge date. This is the ONLY pre-charge supplier email; the
    // charge itself is announced later by supplier-pay-later-charged.
    enqueueEmail({
      type: 'supplier-reserve-later',
      bookingId: result.id,
      brandName: 'Travio Ghana',
    }).catch((err) => console.error('[Travio Ghana] Supplier reserve-later email failed:', err.message));

    // Reserve-now-pay-later: still no supplier-pickup-updated email here. This
    // branch runs before any payment exists and the pickup details are usually
    // not known yet; the charge-time supplier-pay-later-charged email carries
    // pickupLocation/pickupRequiredLabel once a location exists.

    enqueueEvent({
      name: 'ghana.booking_reserved',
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
        // Guest checkout: the token the browser keeps so it can read this
        // booking from the confirmation page without an account.
        ...(customerId
          ? {}
          : { guestToken: (await issueGuestAccess({ bookingId: result.id })).token }),
        checkout: null,
        message: 'Your spot is reserved. Payment will be collected before the activity.',
      },
    });
  }

  // Pay now: acquire an atomic seat hold, then redirect the customer to
  // Stripe's hosted Checkout page. NO Booking row exists until the
  // checkout.session.completed webhook materializes one from the hold.
  // Abandoned sessions are released by the expired-session webhook or
  // the expire-checkout-holds sweep.
  const commission = await calculateCommission(pricing.total);
  let holdResult;
  try {
    holdResult = await acquireHold({
      customerId,
      contactEmail: req.user?.email || leadEmail,
      ...(customerId
        ? {}
        : { guest: { name: leadName, email: leadEmail, phone: leadPhone } }),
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
        // GA4 attribution for the materialized booking (pay-now).
        gaClientId,
        gaSessionId,
        analyticsConsent,
      },
      pricing: {
        subtotal: pricing.subtotal,
        total: pricing.total,
        discount: pricing.discount || 0,
        currency: pricing.currency,
        superSaleRewardId: pricing.superSaleRewardId || null,
        superSaleRewardDiscount: pricing.superSaleRewardDiscount || 0,
        superSaleReward: pricing.superSaleReward || null,
      },
      commission,
      source: 'GHANA',
      bookingPrefix: BRAND.bookingPrefix,
      clientOrigin: resolveAllowedClientUrl(req),
      ...(optionRef ? { optionId: optionRef.optionId, optionScope: optionRef.optionScope } : {}),
    });
  } catch (err) {
    console.error('[Travio Ghana] Failed to acquire hold:', err.message);
    return next(new AppError(err.message || 'Could not reserve your spot. Please try again.', 409));
  }
  if (!holdResult.ok) {
    return next(new AppError(holdResult.reason || 'No longer available', 409));
  }

  // Guest checkout: hand the browser an opaque token for this draft. It is
  // the only credential a guest has — the draft read, release and PayPal
  // capture routes all authorize against it instead of a session.
  const guestToken = customerId
    ? null
    : (await issueGuestAccess({ draftId: holdResult.draftId })).token;

  // PayPal: same hold and frozen price, collected by a different provider.
  // The booking is materialized only after PayPal captures the money.
  const provider = payments.resolveProvider({
    requested: req.body.paymentProvider,
    brand: 'ghana',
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
      console.error('[Travio Ghana] Failed to create PayPal order:', err.message);
      await releaseHold(holdResult.draftId, 'expired').catch(() => {});
      return next(new AppError('Payment could not be started. Please try again.', 502));
    }

    try {
      await prisma.checkoutDraft.updateMany({
        where: { id: holdResult.draftId, status: 'HOLDING' },
        data: { paymentProvider: 'PAYPAL', paypalOrderId: order.orderId },
      });
    } catch (err) {
      console.error('[Travio Ghana] Failed to store PayPal order id on draft:', err.message);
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
          ...(guestToken ? { guestToken } : {}),
        },
        message: 'Redirecting to PayPal…',
      },
    });
  }

  // ── Branded Payment Element checkout ──────────────────────────────
  // The storefront's own checkout page (Stripe Elements inside OUR layout),
  // which is what the card step has always been designed around. The server
  // mints an unconfirmed PaymentIntent from the frozen draft price; success is
  // settled ONLY by the payment_intent.succeeded webhook → materializeHold.
  // Stripe keys never reach the browser.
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
        source: 'ghana',
        user: req.user,
      });
    } catch (err) {
      console.error('[Travio Ghana] Failed to create checkout PaymentIntent:', err.message);
      // Release the hold so the customer can retry.
      await releaseHold(holdResult.draftId, 'expired').catch(() => {});
      return next(new AppError('Payment could not be started. Please try again.', 500));
    }

    // The PI id becomes the draft's Stripe id, so by-session polling on the
    // confirmation page and the expiry sweep reconcile this flow unchanged.
    try {
      await prisma.checkoutDraft.updateMany({
        where: { id: holdResult.draftId, status: 'HOLDING' },
        data: { stripeSessionId: paymentIntent.id },
      });
    } catch (err) {
      console.error('[Travio Ghana] Failed to store PaymentIntent id on draft:', err.message);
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
          ...(guestToken ? { guestToken } : {}),
        },
        message: 'Redirecting to secure payment…',
      },
    });
  }

  // ── Legacy hosted Stripe Checkout (kept for callers that ask for it) ──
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
      customerEmail: req.user?.email || leadEmail,
      expiresAt: holdResult.expiresAt,
      clientUrl: resolveAllowedClientUrl(req),
      // One hold = one session. A retried request replays this session instead
      // of minting a second one.
      idempotencyKey: `checkout-session:${holdResult.draftId}`,
      // Stripe replaces {CHECKOUT_SESSION_ID} with the real session id after creation.
      successPath: '/booking/confirmation?session_id={CHECKOUT_SESSION_ID}',
      source: 'ghana',
    });
  } catch (err) {
    console.error('[Travio Ghana] Failed to create Checkout Session:', err.message);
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
    .catch((err) => console.error('[Travio Ghana] Failed to store Checkout Session id:', err.message));

  // Invalidate checkout cache so availability is re-checked on next request
  cache.invalidateKeys([`${CACHE_PREFIX}checkout:*`]).catch(() => {});

  res.status(201).json({
    status: 'success',
    data: {
      checkout: { id: checkout.id, url: checkout.url },
      ...(guestToken ? { guestToken } : {}),
      message: 'Redirecting to secure payment…',
    },
  });
});

/**
 * GET /travioghana/checkout/draft/:id
 *
 * Server-authoritative order summary for the branded Payment Element page,
 * plus a fresh PaymentIntent client secret so a hard refresh mid-checkout can
 * still mount Elements. Amounts always come from the frozen draft pricing.
 *
 * (Expedition has had this since its branded checkout shipped; Ghana returned
 * only a hosted Stripe Checkout URL, which is why Travio Ghana fell back to
 * Stripe's own page instead of our checkout.)
 */
const getCheckoutDraft = catchAsync(async (req, res, next) => {
  const { id } = req.params;
  const draft = await prisma.checkoutDraft.findFirst({
    where: { id, status: 'HOLDING' },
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

  // Found by id alone so a guest's draft is reachable at all; ownership is
  // decided per caller (session owner, or the GuestAccess token for it).
  if (!requestOwnsDraft(req, draft)) {
    return next(accessDenied(req, 'Checkout session not found or already completed'));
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
        superSaleReward: draft.pricing?.superSaleRewardId
          ? {
              discountPercent: draft.pricing?.superSaleReward?.discountPercent || 3,
              discount: Number(draft.pricing?.superSaleRewardDiscount || 0),
            }
          : null,
        paymentIntentId,
        clientSecret,
        customerSessionClientSecret,
        // Which collector this draft is waiting on, plus that collector's own
        // handle (a PayPal draft has no PaymentIntent).
        payment: {
          provider: String(draft.paymentProvider || 'STRIPE').toLowerCase(),
          paypalOrderId: draft.paypalOrderId || null,
        },
      },
    },
  });
});

/**
 * POST /travioghana/checkout/draft/:id/release
 * Customer abandons the branded checkout — free the seat hold immediately and
 * best-effort cancel the unconfirmed PaymentIntent (the sweep would otherwise
 * reconcile it on expiry anyway).
 */
const releaseCheckoutDraft = catchAsync(async (req, res) => {
  const { id } = req.params;
  const draft = await prisma.checkoutDraft.findFirst({
    where: { id, status: 'HOLDING' },
  });

  // Same answer for "not yours" and "does not exist": a release attempt must
  // never confirm that some other id is real.
  if (!requestOwnsDraft(req, draft)) {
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

const getMyBookings = catchAsync(async (req, res, next) => {
  const customerId = req.user.id;
  const { status, page = 1, limit = 10 } = req.query;

  // Scoped to the customer alone, NOT to `source` — see SHARED_BOOKING_READS
  // in core/storefront.js. A booking taken on expeditiongotours.com has to be
  // visible here, because the account is the same one on both sites.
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
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take,
    }),
    prisma.booking.count({ where }),
  ]);

  const totalPages = Math.ceil(totalCount / take);

  const decorated = bookings.map((b) =>
    withChoiceToken({ ...b, refundState: bookingRefundState(b) }),
  );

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

const getBooking = catchAsync(async (req, res, next) => {
  const { id } = req.params;

  const booking = await prisma.booking.findFirst({
    where: { id },
    include: {
      tour: {
        include: {
          supplier: { select: { id: true, name: true, photoURL: true, phone: true, email: true } },
        },
      },
      review: true,
      disputes: { select: { id: true, status: true } },
    },
  });

  // Looked up by id alone (a guest booking has no customerId to match on) and
  // then ownership-tested: a signed-in caller must own it, a guest must hold
  // the GuestAccess token issued for it. `customerId: null` in a where clause
  // would have matched EVERY guest booking — reading any id would have worked.
  if (!requestOwnsBooking(req, booking)) return next(accessDenied(req, 'Booking not found'));

  const cleaned = sanitizeBookingPaymentInternals(
    withChoiceToken({ ...booking, refundState: bookingRefundState(booking) })
  );
  // The storefront shows "Edit trip" only when this block says the booking may
  // be changed. It was missing here while the shared handler had it, so every
  // Travio Ghana customer saw a booking with no way to change it.
  cleaned.modify = await customerModifyState(booking);
  res.status(200).json({ status: 'success', data: { booking: cleaned } });
});

/**
 * POST /bookings/access/exchange
 *
 * A guest confirmation email carries a signed, booking-scoped token. The
 * storefront posts it here, gets a normal GuestAccess token back, and continues
 * to the confirmation page. The token itself is the credential, so this route
 * runs without auth — but it only ever authorises the one booking it was
 * minted for.
 *
 * Once an account owns the booking the exchange refuses: the account is the
 * right way in, and minting a guest credential for a claimed booking would
 * leave a second, weaker way to read it.
 */
const exchangeBookingAccess = catchAsync(async (req, res) => {
  const data = await exchangeBookingAccessToken(req.body?.token);
  res.status(200).json({ status: 'success', data });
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
const getBookingBySession = catchAsync(async (req, res, next) => {
  const { sessionId } = req.params;

  if (!sessionId) return next(new AppError('sessionId is required', 400));

  const draft = await prisma.checkoutDraft.findFirst({
    where: { stripeSessionId: sessionId },
    select: {
      id: true,
      status: true,
      bookingId: true,
      expiresAt: true,
      createdAt: true,
      customerId: true,
    },
  });

  // Session id alone is not a credential: the caller must own the draft it
  // resolves to (session owner, or the guest token minted for it).
  if (!requestOwnsDraft(req, draft)) return next(accessDenied(req, 'Checkout session not found'));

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
      booking,
    },
  });
});

/**
 * POST /checkout/paypal/capture
 * Body: { orderId }
 * Captures the approved PayPal order and settles it. Safe to call twice.
 */
const capturePaypalPayment = catchAsync(async (req, res, next) => {
  const orderId = req.body?.orderId || req.body?.token;
  if (!orderId) return next(new AppError('orderId is required', 400));

  // Ownership is decided HERE rather than inside the capture helper: the
  // helper's `customerId` check is skipped when it is null, and a guest has no
  // session to pass. The token (or the session) must match this draft first.
  const ownedDraft = await prisma.checkoutDraft.findUnique({
    where: { paypalOrderId: String(orderId) },
    select: { id: true, customerId: true },
  });
  if (!requestOwnsDraft(req, ownedDraft)) {
    return next(accessDenied(req, 'Payment not found'));
  }

  // A PayPal/Stripe/DB failure here must never look like "nothing happened":
  // the money may already have moved. The webhook is still the settler, so we
  // tell the customer the payment is being confirmed rather than 500-ing.
  let result;
  try {
    result = await payments.captureAndSettlePaypal(String(orderId), {
      customerId: ownedDraft.customerId || null,
    });
  } catch (err) {
    console.error('[Travio Ghana] PayPal capture failed:', orderId, err.message);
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
    data: { status: 'PAID', booking },
  });
});

/**
 * GET /bookings/by-paypal-order/:orderId
 * Polling counterpart to by-session for PayPal checkouts.
 */
const getBookingByPaypalOrder = catchAsync(async (req, res, next) => {
  const { orderId } = req.params;
  if (!orderId) return next(new AppError('orderId is required', 400));

  const draft = await prisma.checkoutDraft.findFirst({
    where: { paypalOrderId: orderId },
    select: {
      id: true,
      status: true,
      bookingId: true,
      expiresAt: true,
      createdAt: true,
      customerId: true,
    },
  });

  // Order id alone is not a credential — same rule as the Stripe session id.
  if (!requestOwnsDraft(req, draft)) return next(accessDenied(req, 'Checkout session not found'));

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
      booking,
    },
  });
});

/**
 * GET /payments/capabilities?currency=USD&timing=now
 *
 * What the customer may actually pay with, on this brand, right now. The
 * storefront renders the PayPal option ONLY when `paypal.available` is true,
 * so a disabled or un-enrolled provider is never advertised and then swapped
 * for Stripe at checkout — this shares the exact predicate with
 * `resolveProvider`.
 */
const getPaymentCapabilities = catchAsync(async (req, res) => {
  const capabilities = payments.capabilities({
    brand: 'ghana',
    currency: String(req.query?.currency || 'USD').toUpperCase(),
    paymentTiming: String(req.query?.timing || 'now'),
  });

  // Server-driven feature flag: the storefront asks here whether it may show
  // checkout to a signed-out visitor, so one env var flips both sides. A
  // build-time flag would drift from the API the moment they deploy apart.
  res.status(200).json({
    status: 'success',
    data: { ...capabilities, guestCheckout: guestCheckoutEnabled() },
  });
});

/**
 * GET /checkout/paypal/approval/:orderId
 *
 * Re-issue the approval link for a PayPal hold that is still open, so a
 * refreshed (or re-opened) checkout page can send the customer back to PayPal
 * instead of dead-ending. Requires the same signed-in customer that owns the
 * draft.
 */
const getPaypalApproval = catchAsync(async (req, res, next) => {
  const orderId = String(req.params.orderId || '');
  if (!orderId) return next(new AppError('orderId is required', 400));

  // Same ownership rule as capture: a guest carries a token, not a session,
  // so the check runs here before the helper's customerId comparison.
  const ownedDraft = await prisma.checkoutDraft.findUnique({
    where: { paypalOrderId: orderId },
    select: { id: true, customerId: true },
  });
  if (!requestOwnsDraft(req, ownedDraft)) return next(accessDenied(req, 'Payment not found'));

  const result = await payments.getPaypalApproval(orderId, { customerId: ownedDraft.customerId || null });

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

  // No link is only an error when PayPal still considers the order
  // approvable — a VOIDED/COMPLETED order legitimately has none, and the client
  // needs `orderStatus` to explain that rather than a 502.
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

const cancelBooking = catchAsync(async (req, res, next) => {
  const { id } = req.params;
  const { reason, note } = req.body;
  const customerId = req.user.id;

  const booking = await prisma.booking.findFirst({
    // Not filtered by `source`: see SHARED_BOOKING_READS. Policy, refund,
    // payout and email are all derived from the booking row itself.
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
        // Customer-initiated (storefront self-cancel): structured so the
        // supplier's cancellation rate is never hit by the customer's own act.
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

    // Super Sale reward accounting: if this booking used the next-tour reward,
    // return it while still in date; if this booking was part of the Super Sale
    // group whose bookings are now all cancelled, revoke an unused reward.
    await restoreSuperSaleRewardForBooking(tx, id);
    await revokeSuperSaleRewardIfGroupCancelled(tx, booking);

    // Recompute the offer's sold seats now this booking is cancelled — see
    // offerSeats.js. Delta arithmetic here released seats for bookings that
    // were never paid for, driving the counter negative.
    await syncOfferSeats(booking.appliedOfferId, tx);

    return updated;
  });

  // Attempt Stripe refund OUTSIDE the transaction so a slow/failing Stripe
  // call doesn't hold the DB connection open. Only mark REFUNDED on success.
  let refundSucceeded = false;
  if (needsRefund) {
    try {
      const refundCents = Math.round(refundAmount * 100);
      // Shared with Expedition's cancel. A booking may have been paid by a
      // modification top-up as well as the primary charge, and cancellations
      // are no longer scoped to the storefront that took the booking — refunding
      // only the primary would strand that capture.
      await refundCancelledBooking(booking, refundCents);
      refundSucceeded = true;
      await prisma.booking.update({
        where: { id },
        data: { paymentStatus: 'REFUNDED', refundAmount, refundedAt: new Date(), refundStatus: 'SUCCEEDED' },
      });
    } catch (refundErr) {
      console.error(`[Travio Ghana] Stripe refund failed for booking ${id}:`, refundErr.message);
      // Booking is already CANCELLED but paymentStatus stays SUCCEEDED so
      // the refund can be retried manually from the admin dashboard.
      await prisma.booking.update({
        where: { id },
        data: { refundStatus: 'FAILED' },
      }).catch(() => {});
      const { notifyAdmin } = require('../../core/services/adminNotificationService');
      notifyAdmin({
        type: 'REFUND_NEEDS_ATTENTION',
        title: 'Customer-cancel refund failed',
        message: `Refund for booking ${booking.bookingNumber} failed at Stripe and needs a manual retry.`,
        data: { bookingId: booking.id },
      }).catch(() => {});
    }
  }

  // Nothing was charged, so there is no refund — but the reservation left a
  // card hold open on Stripe. Release it now that the booking is cancelled;
  // the sweep already refuses to charge a CANCELLED row, so this only stops an
  // authorisation sitting on the customer's card for ever.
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
    brandName: 'Travio Ghana',
  }).catch((err) => console.error('[Travio Ghana] Cancellation email failed:', err.message));

  // Supplier notification — in-app + email so the supplier knows immediately.
  enqueueNotification({
    userId: booking.tour.supplierId,
    type: 'BOOKING_CANCELLED',
    title: `Booking Cancelled: ${booking.tour.title}`,
    message: `Booking ${booking.bookingNumber} was cancelled by the customer. Reason: ${reason || 'Not specified'}${note ? '. Note: ' + note : ''}`,
    data: { bookingId: booking.id, source: 'ghana' },
  }).catch((err) => console.error('[Travio Ghana] Supplier cancellation notification failed:', err.message));

  // Ops bell — support answers for the money afterwards, and a cancelled
  // reservation otherwise leaves no trace in the admin feed.
  notifyAdminBookingCancelled(booking, {
    origin: 'CUSTOMER',
    code: 'CUSTOMER_REQUESTED_CANCEL',
    reason: reason || null,
    refundStatus: cancellationContext.refundStatus,
    refundAmount: cancellationContext.refundAmount,
  }).catch((err) => console.error('[Travio Ghana] Admin cancellation notification failed:', err.message));

  // Supplier email — the outcome helper picks the right template from policy,
  // clock and refund state (never from refund success).
  sendSupplierCancellationEmail(booking, cancellationContext)
    .catch((err) => console.error('[Travio Ghana] Supplier cancellation email failed:', err.message));

  logActivity({
    userId: customerId,
    action: 'booking.cancelled',
    resource: 'Booking',
    resourceId: booking.id,
    metadata: { reason, refundAmount: refundSucceeded ? refundAmount : 0, refundSucceeded, source: eventNamespaceForSource(booking.source) },
  }).catch(() => {});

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
    .catch((err) => console.warn('[Travio Ghana] Cancellation Discord notification failed:', err?.message));

  res.status(200).json({ status: 'success', data: { booking: result } });
});

// ================================
// REVIEWS
// ================================

/**
 * The `where`/`orderBy` behind GET /supplier/bookings and its CSV export.
 *
 * Both endpoints must filter identically, or the export quietly disagrees with
 * the screen the supplier just filtered — the single most common way a
 * spreadsheet export lies. Reversed date ranges throw (AppError) rather than
 * returning an empty file that looks like "no bookings".
 */
function buildSupplierBookingsFilter(supplierId, query = {}) {
  const {
    status,
    customerId,
    tourId,
    search,
    purchaseFrom,
    purchaseTo,
    activityFrom,
    activityTo,
    sort = 'newest',
  } = query;

  const where = {
    tour: { supplierId },
    isSimulated: false,
    // No source filter: a supplier owns their tours, so every booking on them
    // (Travio Ghana or Expedition storefront) is visible here. The frontend
    // shows which platform each booking came from via the source field.
  };
  // "Refunds" is a tab, not a BookingStatus: it spans bookings whose refund
  // has been issued, is pending, or failed, plus any row whose status is
  // already REFUNDED. Sending it through as a status would simply match
  // nothing.
  if (status === 'REFUNDS' || status === 'REFUNDED') {
    where.OR = [
      { status: 'REFUNDED' },
      { refundStatus: { in: ['PENDING', 'SUCCEEDED', 'FAILED'] } },
    ];
  } else if (status) {
    where.status = status;
  }
  if (customerId) where.customerId = customerId;
  if (tourId) where.tourId = tourId;

  // Free-text search has to run in the database. Filtering the current page in
  // the browser made a match on page 2 look like it did not exist.
  //
  // What a supplier types is usually a PERSON: the traveller on the card, or
  // the account that booked for them. Only matching the account name made
  // "Priscilla" miss TRG-86629225 (booked by Wayne Gibson) and every
  // accountless row — guest checkouts and supplier-created reservations —
  // findable by reference alone. A nullable relation simply never matches when
  // the relation is null, so one OR covers both kinds of row.
  //
  // Words are ANDed: "hankins priscilla" must find the same booking as
  // "priscilla hankins", and each word may land on a different field (a name
  // in one, a tour title in another). Phones are deliberately absent — they
  // are stored in mixed formats, and a substring match that silently misses
  // reads as a broken search.
  const term = typeof search === 'string' ? search.trim() : '';
  if (term) {
    const tokens = term.split(/\s+/).filter(Boolean).slice(0, 5);
    const matches = (token) => [
      { bookingNumber: { contains: token, mode: 'insensitive' } },
      { customer: { name: { contains: token, mode: 'insensitive' } } },
      { customer: { email: { contains: token, mode: 'insensitive' } } },
      { leadTravelerName: { contains: token, mode: 'insensitive' } },
      { leadTravelerEmail: { contains: token, mode: 'insensitive' } },
      { guest: { name: { contains: token, mode: 'insensitive' } } },
      { guest: { email: { contains: token, mode: 'insensitive' } } },
      { tour: { title: { contains: token, mode: 'insensitive' } } },
    ];
    where.AND = tokens.map((token) => ({ OR: matches(token) }));
  }

  const parseDay = (value, endOfDay = false) => {
    if (!value) return null;
    const date = new Date(`${value}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`);
    return Number.isNaN(date.getTime()) ? null : date;
  };

  if (purchaseFrom && purchaseTo && purchaseFrom > purchaseTo) {
    throw new AppError('The purchase start date must be before the end date', 400);
  }
  if (activityFrom && activityTo && activityFrom > activityTo) {
    throw new AppError('The activity start date must be before the end date', 400);
  }

  const createdFrom = parseDay(purchaseFrom);
  const createdTo = parseDay(purchaseTo, true);
  if (createdFrom || createdTo) {
    where.createdAt = {
      ...(createdFrom ? { gte: createdFrom } : {}),
      ...(createdTo ? { lte: createdTo } : {}),
    };
  }

  const travelFrom = parseDay(activityFrom);
  const travelTo = parseDay(activityTo, true);
  if (travelFrom || travelTo) {
    where.travelDate = {
      ...(travelFrom ? { gte: travelFrom } : {}),
      ...(travelTo ? { lte: travelTo } : {}),
    };
  }

  // The Refunds tab is ordered by the refund itself, not by when the booking
  // was made: a refund issued today belongs at the top even if the booking is
  // months old. Pending refunds have no date yet, so they follow the completed
  // ones in cancellation order.
  const orderBy = (status === 'REFUNDS' || status === 'REFUNDED')
    ? [
        { refundedAt: { sort: 'desc', nulls: 'last' } },
        { cancelledAt: 'desc' },
        { createdAt: 'desc' },
      ]
    : sort === 'oldest'
      ? { createdAt: 'asc' }
      : sort === 'travelDate'
        ? { travelDate: 'asc' }
        : { createdAt: 'desc' };

  return { where, orderBy };
}

function canManageSupplierBookings(req) {
  if (!req?.user) return false;
  if (Array.isArray(req.user.roles) && req.user.roles.includes('admin')) return true;
  if (req.isOwner) return true;
  const roles = toRoleArray(req.teamRoles || req.teamRole);
  return roles.some((role) => hasTeamPermission(role, 'bookings.manage'));
}

async function supplierPaymentLinkFlags() {
  const [base, supplier, recovery, chat] = await Promise.all([
    paymentLinkService.flagEnabled(paymentLinkService.FLAGS.base),
    paymentLinkService.flagEnabled(paymentLinkService.FLAGS.supplier),
    paymentLinkService.flagEnabled(paymentLinkService.FLAGS.recovery),
    paymentLinkService.flagEnabled(paymentLinkService.FLAGS.chat),
  ]);
  return { base, supplier, recovery, chat };
}

const getSupplierBookings = catchAsync(async (req, res, next) => {
  // The supplier is whoever the caller acts FOR: their own account when they
  // are the owner, the owner of the team they belong to when they are a member
  // (`resolveSupplier`). A member's own account id owns no tours, so scoping by
  // it found nothing — the page was reachable and empty, with a 404 underneath.
  const supplierId = req.supplierId;
  const { page = 1, limit = 10 } = req.query;

  const supplierProfile = await prisma.supplierProfile.findUnique({ where: { userId: supplierId } });
  if (!supplierProfile) return next(new AppError('Supplier profile not found', 404));

  // Shared with the CSV export so the file can never disagree with the screen.
  const { where, orderBy } = buildSupplierBookingsFilter(supplierId, req.query);
  // Each tab's count describes that tab, so the selected tab must not filter
  // the counts. Search and date filters still apply.
  const { where: countWhere } = buildSupplierBookingsFilter(supplierId, {
    ...req.query,
    status: undefined,
  });
  const refundsWhere = {
    ...countWhere,
    OR: [
      { status: 'REFUNDED' },
      { refundStatus: { in: ['PENDING', 'SUCCEEDED', 'FAILED'] } },
    ],
  };

  const skip = (parseInt(page) - 1) * parseInt(limit);
  const take = Math.min(parseInt(limit), 100);

  const [bookings, totalCount, revenueAgg, statusGroups, refundsCount] = await Promise.all([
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
        // Guest checkout: the relay resolver reads the real inbox from here
        // when the lead snapshot is missing. Never rendered to the supplier.
        guest: { select: { id: true, name: true, email: true } },
        appliedOffer: { select: { id: true, name: true, offerType: true, discountType: true, discountPercentage: true, fixedDiscountValue: true, promoCode: true } },
        review: true,
      },
      orderBy,
      skip,
      take,
    }),
    prisma.booking.count({ where }),
    prisma.booking.aggregate({
      where,
      _sum: { grossAmount: true, supplierPayout: true },
      _count: true,
    }),
    // The stat cards must agree with the list beneath them. They used to be
    // counted from the current page, so "Total Bookings" showed 25 on any
    // supplier with more than one page.
    prisma.booking.groupBy({
      by: ['status'],
      where: countWhere,
      _count: { _all: true },
    }),
    prisma.booking.count({ where: refundsWhere }),
  ]);

  const counts = statusGroups.reduce((acc, group) => {
    acc[group.status] = group._count?._all ?? group._count ?? 0;
    return acc;
  }, {});
  // A booking can be CANCELLED with a refund, so this is its own tab rather
  // than another BookingStatus bucket.
  counts.REFUNDS = refundsCount;

  // Admin-approval gate: open cancellation requests ride along as chips.
  const { pendingRequestsForBookingIds } = require('../../core/services/cancellationRequestService');
  const pendingMap = await pendingRequestsForBookingIds(bookings.map((b) => b.id));

  // The supplier gets a RELAY address, never the customer's real one (see
  // services/supplierContact). Masking happens here at the API boundary, not
  // in the UI: the real address must not reach the supplier's browser at all.
  const contacts = await supplierContact.contactAddressesForBookings(bookings, supplierId);
  const flags = await supplierPaymentLinkFlags();
  const bookingsWithAttention = await attachBookingAttention(bookings, {
    canManage: canManageSupplierBookings(req),
    flags,
  });

  const summary = {
    totalRevenue: parseFloat(revenueAgg._sum.grossAmount || 0),
    totalEarnings: parseFloat(revenueAgg._sum.supplierPayout || 0),
    totalBookings: revenueAgg._count,
    counts,
  };
  if (!can(req, 'bookings.revenue.view') && !can(req, 'earnings.view')) {
    delete summary.totalRevenue;
    delete summary.totalEarnings;
  }

  res.status(200).json({
    status: 'success',
    data: {
      bookings: scopeBookings(req, sanitizeBookingPaymentInternals(
        bookingsWithAttention.map((b) =>
          supplierContact.withSupplierContact(
            {
              ...b,
              pendingCancellation: pendingMap.get(b.id) || null,
              // Readable reason for the list/drawer. Raw codes stay on the
              // row for support; nothing user-facing prints them.
              cancellationReasonLabel: displayCancellationReason(b),
            },
            contacts.get(b.id) || null,
          ),
        ),
      )),
      pagination: {
        currentPage: parseInt(page),
        totalPages: Math.ceil(totalCount / take),
        totalCount,
        limit: take,
      },
      summary,
    },
  });
});

/**
 * GET /api/travioghana/supplier/bookings/export
 *
 * CSV of the filtered booking list. Same `where` as the list (shared builder),
 * so the file cannot disagree with the screen the supplier just filtered. The
 * row cap is deliberate: an unbounded export is a memory and timeout hazard,
 * and when it bites, the file says so in its last line rather than being
 * silently shorter than the page.
 */
const EXPORT_ROW_LIMIT = 5000;

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  // Quote anything that would break the row, and double any quote inside it.
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const exportSupplierBookings = catchAsync(async (req, res, next) => {
  const supplierId = req.supplierId;

  const supplierProfile = await prisma.supplierProfile.findUnique({ where: { userId: supplierId } });
  if (!supplierProfile) return next(new AppError('Supplier profile not found', 404));

  const { where, orderBy } = buildSupplierBookingsFilter(supplierId, req.query);

  const [rows, totalCount] = await Promise.all([
    prisma.booking.findMany({
      where,
      orderBy,
      take: EXPORT_ROW_LIMIT,
      select: {
        // The relay resolver keys on these. Without `id`/`customerId` it
        // skipped every row, so the contact columns were permanently blank.
        id: true,
        bookingNumber: true,
        customerId: true,
        guestId: true,
        origin: true,
        source: true,
        status: true,
        paymentStatus: true,
        paymentTiming: true,
        createdAt: true,
        travelDate: true,
        selectedTime: true,
        travelers: true,
        leadTravelerName: true,
        leadTravelerEmail: true,
        leadTravelerPhone: true,
        subtotal: true,
        discounts: true,
        grossAmount: true,
        currency: true,
        specialRequests: true,
        supplierNotes: true,
        customer: { select: { name: true, email: true, phone: true } },
        guest: { select: { email: true } },
        tour: { select: { title: true } },
      },
    }),
    prisma.booking.count({ where }),
  ]);

  const includeContact = can(req, 'bookings.contact.view');
  const includeMoney = can(req, 'bookings.revenue.view') || can(req, 'earnings.view');

  const header = [
    'Reference',
    'Storefront',
    'Status',
    'Payment status',
    'Payment timing',
    'Booked at',
    'Activity date',
    'Activity time',
    'Tour',
    'Booked by',
    ...(includeContact ? [
      // RELAY addresses, not the customer's real inbox: a spreadsheet is the
      // easiest place for a contact list to leak out of the platform.
      'Customer contact',
      'Customer phone',
      'Lead traveller',
      'Lead traveller contact',
      'Lead traveller phone',
    ] : []),
    'Travellers',
    ...(includeMoney ? ['Currency', 'Subtotal', 'Discount', 'Total charged'] : []),
    'Special requests',
    'Supplier notes',
  ];

  const isoDate = (value) => (value ? new Date(value).toISOString().slice(0, 10) : '');

  // Contact columns carry the relay address (see services/supplierContact).
  // Do not even load them when the role cannot see contact details.
  const contacts = includeContact
    ? await supplierContact.contactAddressesForBookings(rows, supplierId)
    : new Map();

  const lines = [header.join(',')];
  for (const row of rows) {
    const contact = contacts.get(row.id) || '';
    const travelers = row.travelers && typeof row.travelers === 'object' ? row.travelers : {};
    const headcount = travelerCount(travelers) || (travelers.name ? 1 : 0);

    lines.push([
      row.bookingNumber,
      row.source,
      row.status,
      row.paymentStatus,
      row.paymentTiming,
      isoDate(row.createdAt),
      isoDate(row.travelDate),
      row.selectedTime || '',
      row.tour?.title || '',
      row.customer?.name || '',
      ...(includeContact ? [
        contact,
        row.customer?.phone || '',
        row.leadTravelerName || row.customer?.name || '',
        contact,
        row.leadTravelerPhone || row.customer?.phone || '',
      ] : []),
      headcount,
      ...(includeMoney ? [
        row.currency,
        Number(row.subtotal || 0),
        Number(row.discounts || 0),
        Number(row.grossAmount || 0),
      ] : []),
      row.specialRequests || '',
      row.supplierNotes || '',
    ].map(csvCell).join(','));
  }

  if (includeContact) {
    lines.push('');
    lines.push(csvCell(
      'NOTE: the contact columns are reply addresses that reach the guest '
      + '(by email and in the app). The customer\'s real email address is never exported.',
    ));
  }

  // Honest truncation: a file that stops at the cap without saying so reads as
  // "these are all my bookings".
  if (totalCount > rows.length) {
    lines.push('');
    lines.push(csvCell(`NOTE: this export stopped at ${EXPORT_ROW_LIMIT} of ${totalCount} matching bookings. Narrow the filters (or the date range) to export the rest.`));
  }

  const stamp = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="travio-bookings-${stamp}.csv"`);
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).send(`\uFEFF${lines.join('\r\n')}`);
});

/**
 * GET /api/travioghana/supplier/bookings/:id
 *
 * One booking in full for the detail panel: the list endpoint deliberately
 * returns a narrow shape, and the panel needs the customer's contact details,
 * the applied offer, the review the customer left and any parked cancellation
 * request — all scoped to a tour the acting supplier owns, exactly like the
 * list.
 */
/**
 * POST /api/travioghana/supplier/bookings/:id/reschedule
 *
 * Move one booking to another date/time. The hard rules live in
 * bookingModify.rescheduleBookingBySupplier: same price or no move, capacity
 * re-checked without this booking's own travellers, payout still pending, and
 * the customer notified through the same channel as a self-service change.
 */
const rescheduleSupplierBooking = catchAsync(async (req, res, next) => {
  const supplierId = req.supplierId;
  const { id } = req.params;
  const { travelDate, selectedTime, reason } = req.body;

  let result;
  try {
    result = await rescheduleBookingBySupplier({ bookingId: id, supplierId, travelDate, selectedTime, reason });
  } catch (err) {
    return next(err);
  }

  logActivity({
    userId: req.user.id,
    action: 'booking.rescheduled',
    resource: 'Booking',
    resourceId: id,
    metadata: { travelDate, selectedTime: selectedTime || null, reason: reason || null },
  }).catch(() => {});

  res.status(200).json({
    status: 'success',
    data: { booking: result.booking, changes: result.changes },
  });
});

const getSupplierBookingDetail = catchAsync(async (req, res, next) => {
  const supplierId = req.supplierId;
  const { id } = req.params;

  const booking = await prisma.booking.findFirst({
    where: {
      id,
      tour: { supplierId },
    },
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
      guest: { select: { id: true, name: true, email: true } },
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
  });

  if (!booking) {
    return next(new AppError('Booking not found or not yours', 404));
  }

  const { pendingRequestsForBookingIds } = require('../../core/services/cancellationRequestService');
  const pendingMap = await pendingRequestsForBookingIds([booking.id]);

  // Relay address in place of the customer's real email — the panel's mailto
  // and "Message customer" both work through it, and a supplier who copies it
  // still reaches the guest (and the reply lands in the app thread).
  //
  // The acting supplier is passed explicitly: this query's `tour` select does
  // not carry `supplierId`, and contactAddressForBooking reads it from there.
  // Without it the helper bails out and returns null, which blanks the address
  // by design — so the detail panel showed an empty Contact while the list
  // (which passes req.supplierId) showed the relay.
  const contact = await supplierContact.contactAddressForBooking({
    ...booking,
    tour: { ...booking.tour, supplierId },
  });
  const flags = await supplierPaymentLinkFlags();
  const [bookingWithAttention] = await attachBookingAttention([booking], {
    canManage: canManageSupplierBookings(req),
    flags,
  });

  res.status(200).json({
    status: 'success',
    data: {
      booking: scopeBooking(req, sanitizeBookingPaymentInternals(
        supplierContact.withSupplierContact(
          {
            ...bookingWithAttention,
            pendingCancellation: pendingMap.get(booking.id) || null,
            cancellationReasonLabel: displayCancellationReason(bookingWithAttention),
          },
          contact,
        ),
      )),
    },
  });
});

function requireIdempotencyKey(req) {
  const raw = req.get ? req.get('Idempotency-Key') : req.headers?.['idempotency-key'];
  const key = typeof raw === 'string' ? raw.trim() : '';
  if (!key) {
    throw new AppError('An Idempotency-Key header is required for payment-link actions.', 400, {
      code: 'IDEMPOTENCY_KEY_REQUIRED',
      reasonCode: 'IDEMPOTENCY_KEY_REQUIRED',
    });
  }
  if (key.length > 200) {
    throw new AppError('The Idempotency-Key header is too long.', 400, {
      code: 'IDEMPOTENCY_KEY_INVALID',
      reasonCode: 'IDEMPOTENCY_KEY_TOO_LONG',
    });
  }
  return key;
}

async function loadOwnedBookingForAttention(supplierId, id) {
  return prisma.booking.findFirst({
    where: { id, tour: { supplierId } },
    include: {
      tour: {
        select: {
          id: true,
          title: true,
          coverPhoto: true,
          photos: true,
          bookingAndTickets: true,
        },
      },
      customer: { select: { id: true, name: true, email: true } },
      guest: { select: { id: true, name: true, email: true } },
    },
  });
}

async function runSupplierPaymentLinkAction(req, res, next, mode) {
  const supplierId = req.supplierId;
  const { id } = req.params;
  const idempotencyKey = requireIdempotencyKey(req);

  const owned = await loadOwnedBookingForAttention(supplierId, id);
  if (!owned) {
    return next(new AppError('Booking not found or not yours', 404, {
      code: 'BOOKING_NOT_FOUND',
      reasonCode: 'BOOKING_NOT_FOUND',
    }));
  }

  const result = await paymentLinkService.sendPaymentLink({
    bookingId: id,
    source: paymentLinkService.SOURCE.SUPPLIER_LINK,
    mode,
    actor: {
      id: req.user.id,
      role: req.isOwner ? 'supplier' : 'team_member',
    },
    sendInChat: Boolean(req.body?.sendInChat),
    idempotencyKey,
  });

  const refreshed = await loadOwnedBookingForAttention(supplierId, id);
  if (!refreshed) {
    logActivity({
      userId: req.user.id,
      action: `booking.payment_link_${mode}`,
      resource: 'Booking',
      resourceId: id,
      metadata: {
        source: 'supplier_dashboard',
        sourceAttempt: result.attempt?.source || null,
        emailState: result.emailStatus || null,
        outcome: 'BOOKING_DISAPPEARED_AFTER_SEND',
      },
    }).catch(() => {});
    return next(new AppError('The booking is no longer available for this supplier.', 409, {
      code: 'BOOKING_NOT_FOUND',
      reasonCode: 'BOOKING_NOT_FOUND',
    }));
  }
  const flags = await supplierPaymentLinkFlags();
  const [withAttention] = await attachBookingAttention([refreshed], {
    canManage: true,
    flags,
  });

  logActivity({
    userId: req.user.id,
    action: `booking.payment_link_${mode}`,
    resource: 'Booking',
    resourceId: id,
    metadata: {
      source: 'supplier_dashboard',
      sendInChat: Boolean(req.body?.sendInChat),
      sourceAttempt: result.attempt?.source || null,
      emailState: result.emailStatus || null,
      chatSent: Boolean(result.chatSend?.sent),
    },
  }).catch(() => {});

  const emailState = result.emailStatus || result.emailSend?.status || 'QUEUED';
  const safeMessage = emailState === 'SENT'
    ? 'Secure payment link accepted by the email provider.'
    : emailState === 'FAILED'
      ? 'The secure payment link could not be emailed. Please try again.'
      : 'Secure payment link queued for email.';

  res.status(mode === paymentLinkService.MODE.RESEND ? 200 : 201).json({
    status: 'success',
    data: {
      booking: {
        id: withAttention.id,
        bookingNumber: withAttention.bookingNumber,
        status: withAttention.status,
        paymentStatus: withAttention.paymentStatus,
        paymentTiming: withAttention.paymentTiming,
      },
      attention: withAttention.attention,
      paymentLink: {
        active: withAttention.attention.link.active,
        expiresAt: withAttention.attention.link.expiresAt,
        emailState: withAttention.attention.link.emailState,
        lastEmailedAt: withAttention.attention.link.lastEmailedAt,
        chatSent: Boolean(result.chatSend?.sent),
        chatUnavailableReason: result.chatSend && !result.chatSend.sent ? result.chatSend.code : null,
      },
    },
    message: safeMessage,
  });
}

const sendSupplierPaymentLink = catchAsync(async (req, res, next) =>
  runSupplierPaymentLinkAction(req, res, next, paymentLinkService.MODE.CREATE));

const resendSupplierPaymentLink = catchAsync(async (req, res, next) =>
  runSupplierPaymentLinkAction(req, res, next, paymentLinkService.MODE.RESEND));

const regenerateSupplierPaymentLink = catchAsync(async (req, res, next) =>
  runSupplierPaymentLinkAction(req, res, next, paymentLinkService.MODE.REGENERATE));

const updateBookingStatus = catchAsync(async (req, res, next) => {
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
      // No source filter — the supplier manages all bookings on their tours,
      // regardless of which storefront (Travio Ghana / Expedition) they came from.
      tour: { supplierId },
    },
    include: { tour: { select: { id: true, title: true } } },
  });

  if (!booking) {
    return next(new AppError('Booking not found or not yours', 404));
  }

  // Notes-only update: recording "customer arrives at 9am" must not require a
  // status transition. Nothing about the booking changes for the customer, so
  // nothing is notified.
  if (!status) {
    const notesOnly = await prisma.booking.update({
      where: { id },
      data: { supplierNotes, updatedAt: new Date() },
    });
    return res.status(200).json({ status: 'success', data: { booking: notesOnly } });
  }

  if (status === 'COMPLETED' && new Date(booking.travelDate) >= new Date()) {
    return next(new AppError(
      'Cannot mark a future booking as COMPLETED',
      400,
      { code: 'BOOKING_COMPLETION_NOT_ALLOWED', reasonCode: 'ACTIVITY_NOT_STARTED' },
    ));
  }

  const validTransitions = {
    PROCESSING: ['CONFIRMED', 'CANCELLED'],
    CONFIRMED: ['COMPLETED', 'CANCELLED', 'NO_SHOW'],
    PENDING: ['CONFIRMED', 'CANCELLED'],
  };

  const allowed = validTransitions[booking.status];
  if (!allowed || !allowed.includes(status)) {
    return next(new AppError(
      `Cannot transition from ${booking.status} to ${status}`,
      400,
      { code: 'INVALID_BOOKING_TRANSITION', details: { from: booking.status, to: status } },
    ));
  }

  // Payment is server-authoritative. The UI already hides "Accept" for an
  // unpaid pay-later reservation, but the API must enforce it too: accepting
  // is not a settlement event, and only the Stripe webhook may flip
  // paymentStatus. This closes the path where a direct API call could turn an
  // unpaid reservation into a "confirmed" booking with no money behind it.
  if (status === 'CONFIRMED' && booking.paymentTiming === 'later' && booking.paymentStatus !== 'SUCCEEDED') {
    return next(new AppError(
      'Payment has not been confirmed for this booking yet. The customer must complete payment before it can be confirmed.',
      409,
      { code: 'PAYMENT_CONFIRMATION_REQUIRED', reasonCode: 'PAYMENT_NOT_CONFIRMED' },
    ));
  }

  // ── Supplier cancellation → the shared GetYourGuide-style structured flow ──
  // Same money rules as core: mandatory taxonomy reason + T&C ack (zod rejects
  // anything else at the route), ALWAYS-full customer refund, 25% fee for
  // operational reasons, and the customer's 48h reschedule-or-refund window.
  if (status === 'CANCELLED') {
    // Admin-approval gate: park the request instead of executing.
    const { requiresApproval, createCancellationRequest } =
      require('../../core/services/cancellationRequestService');
    if (requiresApproval()) {
      const created = await createCancellationRequest({ booking, payload: req.body, supplierId, req });
      return res.status(200).json({ status: 'success', data: created });
    }

    const { cancelBySupplier } = require('../../core/services/supplierCancellation');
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
    data: { bookingId: id, status, source: 'ghana' },
  });

  // Completed + paid → nudge the customer to write a review.
  if (status === 'COMPLETED') {
    const { notifyBookingCompleted } = require('../../core/services/reviewRequestNotify');
    notifyBookingCompleted(updated, updated.tour);
  }

  enqueueEvent({
    name: 'ghana.booking_status_updated',
    userId: supplierId,
    req,
    resource: 'Booking',
    resourceId: id,
    properties: { from: booking.status, to: status, source: 'expedition' },
  });

  res.status(200).json({
    status: 'success',
    data: { booking: updated },
  });
});


const requestCustomerCancellation = catchAsync(async (req, res, next) => {
  const { id } = req.params;
  const { reason, note } = req.body;

  const booking = await prisma.booking.findFirst({
    where: { id, status: { in: ['PENDING', 'CONFIRMED'] } },
    include: {
      tour: { select: { id: true, title: true, supplierId: true, supplier: { select: { id: true, name: true, email: true, roles: true } } } },
      customer: { select: { id: true, name: true, email: true } },
    },
  });
  if (!requestOwnsBooking(req, booking)) {
    return next(accessDenied(req, 'Booking not found or cannot be cancelled'));
  }

  const { requestCustomerCancellation: request } = require('../../core/services/customerCancellationRequest');
  const updated = await request({
    booking,
    customerId: booking.customerId || null,
    reason,
    note,
  });

  res.status(200).json({
    status: 'success',
    data: { booking: sanitizeBookingPaymentInternals(updated) },
  });
});

const withdrawCustomerCancellation = catchAsync(async (req, res, next) => {
  const booking = await prisma.booking.findFirst({
    where: { id: req.params.id },
    include: {
      tour: { select: { id: true, title: true, supplierId: true } },
      customer: { select: { id: true, name: true, email: true } },
    },
  });
  if (!requestOwnsBooking(req, booking)) {
    return next(accessDenied(req, 'Booking not found'));
  }

  const { withdrawCustomerCancellation: withdraw } = require('../../core/services/customerCancellationRequest');
  const updated = await withdraw({ booking, customerId: booking.customerId || null });

  res.status(200).json({
    status: 'success',
    data: { booking: sanitizeBookingPaymentInternals(updated) },
  });
});

/**
 * POST /supplier/bookings/:id/customer-cancellation
 * Body: { decision: 'APPROVE' | 'DECLINE', note?: string }
 *
 * Same-day customer cancellation: the supplier decides. Approval cancels with
 * no refund and no fee; decline leaves the booking active.
 */
const decideCustomerCancellation = catchAsync(async (req, res, next) => {
  const supplierId = req.supplierId;
  const { id } = req.params;
  const { decision, note } = req.body;

  const booking = await prisma.booking.findFirst({
    where: { id, tour: { supplierId } },
    include: {
      tour: { select: { id: true, title: true, supplierId: true, supplier: { select: { id: true, name: true, email: true, roles: true } } } },
      customer: { select: { id: true, name: true, email: true } },
    },
  });
  if (!booking) return next(new AppError('Booking not found or not yours', 404));

  const { decideCustomerCancellation: decide } = require('../../core/services/customerCancellationRequest');
  const updated = await decide({
    booking,
    supplierId,
    approve: decision === 'APPROVE',
    note: note || null,
  });

  // The supplier never receives the real customer inbox from this endpoint.
  // The drawer reloads the masked detail after the decision, so blanking here
  // is enough and avoids minting a relay for a booking that is now cancelled.
  const masked = supplierContact.withSupplierContact(updated, null);

  res.status(200).json({
    status: 'success',
    data: { booking: sanitizeBookingPaymentInternals(masked) },
  });
});


const makeStorefrontController = require('../../core/storefront');

module.exports = {
  ...makeStorefrontController('ghana'),
  getTours,
  getTourBadges,
  getTourBySlug,
  confirmBooking,
  getMyBookings,
  getBooking,
  exchangeBookingAccess,
  getBookingBySession,
  getCheckoutDraft,
  releaseCheckoutDraft,
  getBookingByPaypalOrder,
  capturePaypalPayment,
  getPaypalApproval,
  getPaymentCapabilities,
  cancelBooking,
  requestCustomerCancellation,
  withdrawCustomerCancellation,
  decideCustomerCancellation,
  getSupplierBookings,
  exportSupplierBookings,
  getSupplierBookingDetail,
  rescheduleSupplierBooking,
  sendSupplierPaymentLink,
  resendSupplierPaymentLink,
  regenerateSupplierPaymentLink,
  updateBookingStatus,
};
