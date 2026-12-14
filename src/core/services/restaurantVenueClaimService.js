/**
 * Restaurant claims and the small owner surface they unlock.
 *
 * A claim is a request, not a role. Only an admin can cross the boundary from
 * claim to membership, and every write to a claimed venue checks that
 * membership on the server. Owners may correct presentation fields; they never
 * touch ratings, ranking inputs or external aggregates.
 */

const prisma = require('./prismaClient');
const AppError = require('./appError');
const cache = require('./cacheHelper');
const logger = require('./logger');
const { enqueueEvent, enqueueNotification } = require('./queue');
const { logActivity } = require('./auditLogger');
const { notifyAdmin } = require('./adminNotificationService');
const { isValidCloudinaryUrl } = require('./cloudinaryHelper');
const { BRANDS, decodeReviewCursor, encodeCursor, toPublicVenue } = require('./restaurantVenueService');
const { resolveManagedVenue } = require('./restaurantVenueAccess');

async function resolveVenue(slugOrId, brand) {
  if (!BRANDS.includes(brand)) {
    throw new AppError('Unknown brand', 400, { code: 'INVALID_BRAND' });
  }
  const needle = String(slugOrId || '').trim();
  if (!needle) return null;

  return prisma.restaurantVenue.findFirst({
    where: {
      status: 'ACTIVE',
      listings: { some: { brand, isActive: true } },
      OR: [{ slug: needle }, { id: needle }],
    },
    select: { id: true, slug: true, name: true, city: true, status: true },
  });
}

function invalidate(venue) {
  cache
    .invalidateRestaurantVenueCaches(venue.id, venue.slug)
    .catch((err) => logger.warn('[cache] restaurant venue invalidation failed:', err?.message));
}

function toClaim(row) {
  return {
    id: row.id,
    venueId: row.venueId,
    userId: row.userId,
    brand: row.brand,
    businessName: row.businessName ?? null,
    role: row.role ?? null,
    contactEmail: row.contactEmail,
    phone: row.phone ?? null,
    message: row.message ?? null,
    evidenceUrl: row.evidenceUrl ?? null,
    status: row.status,
    reviewNote: row.reviewNote ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function cleanList(value, { lowercase = false, maxLength = 60 } = {}) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new AppError('Expected a list of values', 400, { code: 'INVALID_LIST' });
  }
  return [...new Set(
    value
      .map((item) => String(item).trim())
      .filter(Boolean)
      .map((item) => (lowercase ? item.toLowerCase() : item))
      .filter((item) => item.length <= maxLength),
  )];
}

function cleanPhotoUrls(value, field) {
  if (value === undefined) return undefined;
  const urls = Array.isArray(value) ? value : [value];
  const cleaned = [...new Set(urls.filter(Boolean).map((item) => String(item).trim()))];
  if (cleaned.some((url) => !isValidCloudinaryUrl(url))) {
    throw new AppError(`${field} must be a Travio image URL`, 400, { code: 'INVALID_IMAGE_URL' });
  }
  return field === 'coverPhoto' ? (cleaned[0] ?? null) : cleaned;
}

async function submitClaim({ slugOrId, brand, claimant, input, req }) {
  const venue = await resolveVenue(slugOrId, brand);
  if (!venue) throw new AppError('Venue not found', 404, { code: 'VENUE_NOT_FOUND' });

  const existing = await prisma.restaurantVenueClaim.findFirst({
    where: {
      venueId: venue.id,
      userId: claimant.id,
      status: { in: ['PENDING', 'APPROVED'] },
    },
    select: { id: true, status: true },
  });
  if (existing) {
    throw new AppError(
      existing.status === 'APPROVED'
        ? 'You already manage this restaurant'
        : 'You already have a pending claim for this restaurant',
      409,
      { code: existing.status === 'APPROVED' ? 'ALREADY_A_MEMBER' : 'CLAIM_ALREADY_PENDING' },
    );
  }

  const claim = await prisma.restaurantVenueClaim.create({
    data: {
      venueId: venue.id,
      userId: claimant.id,
      brand,
      businessName: input.businessName ? String(input.businessName).trim() : null,
      role: input.role ? String(input.role).trim() : null,
      contactEmail: String(input.contactEmail || claimant.email || '').trim().toLowerCase(),
      phone: input.phone ? String(input.phone).trim() : null,
      message: input.message ? String(input.message).trim() : null,
      evidenceUrl: input.evidenceUrl ? String(input.evidenceUrl).trim() : null,
      status: 'PENDING',
    },
  });

  await logActivity({
    userId: claimant.id,
    action: 'restaurantVenueClaim.submitted',
    resource: 'RestaurantVenueClaim',
    resourceId: claim.id,
    metadata: { venueId: venue.id, brand },
  });
  enqueueEvent({
    name: 'restaurant_venue_claim.submitted',
    userId: claimant.id,
    req,
    resource: 'RestaurantVenueClaim',
    resourceId: claim.id,
    properties: { venueId: venue.id, venueName: venue.name, brand },
  });
  notifyAdmin({
    type: 'RESTAURANT_VENUE_CLAIM_PENDING',
    title: 'Restaurant claim needs review',
    message: `Someone asked to manage ${venue.name}. Check their evidence before approving.`,
    data: { claimId: claim.id, venueId: venue.id },
  }).catch((err) => logger.warn('[admin] claim notification failed:', err?.message));

  return toClaim(claim);
}

async function getMyClaim({ slugOrId, brand, claimant }) {
  const venue = await resolveVenue(slugOrId, brand);
  if (!venue) throw new AppError('Venue not found', 404, { code: 'VENUE_NOT_FOUND' });

  const [claim, membership] = await Promise.all([
    prisma.restaurantVenueClaim.findFirst({
      where: { venueId: venue.id, userId: claimant.id },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.restaurantVenueMember.findFirst({
      where: { venueId: venue.id, userId: claimant.id, status: 'ACTIVE' },
      select: { id: true, role: true, status: true },
    }),
  ]);

  return {
    claim: claim ? toClaim(claim) : null,
    membership: membership || null,
    venue: { id: venue.id, slug: venue.slug, name: venue.name, city: venue.city },
  };
}

async function listPendingClaims({ limit = 20, cursor } = {}) {
  const decoded = cursor ? decodeReviewCursor(cursor) : null;
  const where = { status: 'PENDING' };
  if (decoded) {
    where.OR = [
      { createdAt: { lt: decoded.at } },
      { AND: [{ createdAt: decoded.at }, { id: { lt: decoded.id } }] },
    ];
  }

  const rows = await prisma.restaurantVenueClaim.findMany({
    where,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
    include: {
      venue: { select: { name: true, slug: true, city: true, status: true } },
      user: { select: { name: true, email: true } },
    },
  });

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  return {
    claims: page.map((row) => ({
      ...toClaim(row),
      venueName: row.venue ? row.venue.name : null,
      venueSlug: row.venue ? row.venue.slug : null,
      venueCity: row.venue ? row.venue.city : null,
      venueStatus: row.venue ? row.venue.status : null,
      claimantName: row.user ? row.user.name : null,
      claimantEmail: row.user ? row.user.email : null,
    })),
    pagination: {
      limit,
      hasMore,
      nextCursor:
        hasMore && last
          ? encodeCursor({ c: last.createdAt.toISOString(), id: last.id })
          : null,
    },
  };
}

async function resolveClaim({ claimId, adminId, action, note, req }) {
  const nextStatus = action === 'approve' ? 'APPROVED' : 'REJECTED';
  if (!['approve', 'reject'].includes(action)) {
    throw new AppError('Invalid claim action', 400, { code: 'INVALID_CLAIM_ACTION' });
  }

  const claim = await prisma.restaurantVenueClaim.findUnique({
    where: { id: claimId },
    include: { venue: { select: { id: true, slug: true, name: true, city: true, status: true } } },
  });
  if (!claim) throw new AppError('Claim not found', 404, { code: 'CLAIM_NOT_FOUND' });
  if (claim.status !== 'PENDING') {
    throw new AppError('This claim has already been reviewed', 409, {
      code: 'CLAIM_ALREADY_REVIEWED',
    });
  }

  let membership = null;
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.restaurantVenueClaim.update({
      where: { id: claim.id },
      data: {
        status: nextStatus,
        reviewedBy: adminId,
        reviewedAt: now,
        reviewNote: note ? String(note).trim() : null,
      },
    });

    if (action === 'approve') {
      membership = await tx.restaurantVenueMember.upsert({
        where: { venueId_userId: { venueId: claim.venueId, userId: claim.userId } },
        create: {
          venueId: claim.venueId,
          userId: claim.userId,
          role: 'OWNER',
          status: 'ACTIVE',
          createdById: adminId,
        },
        update: { role: 'OWNER', status: 'ACTIVE' },
      });

      // If the claim belongs to an owner-submitted draft, approving the claim
      // should also publish the listing. Otherwise the venue stays invisible.
      if (claim.venue?.status === 'DRAFT') {
        await tx.restaurantVenue.update({
          where: { id: claim.venueId },
          data: { status: 'ACTIVE' },
        });
        const listingBrand = claim.brand && BRANDS.includes(claim.brand) ? claim.brand : 'ghana';
        await tx.restaurantVenueListing.upsert({
          where: { brand_venueId: { brand: listingBrand, venueId: claim.venueId } },
          create: {
            venueId: claim.venueId,
            brand: listingBrand,
            isActive: true,
            isFeatured: false,
            displayOrder: 0,
            publishedById: adminId,
            publishedAt: now,
          },
          update: { isActive: true, publishedById: adminId, publishedAt: now },
        });
      }
    }
  });

  await logActivity({
    userId: adminId,
    action: `restaurantVenueClaim.${action}`,
    resource: 'RestaurantVenueClaim',
    resourceId: claim.id,
    metadata: { venueId: claim.venueId, previousStatus: claim.status, note: note || null },
  });
  enqueueEvent({
    name: `restaurant_venue_claim.${action}`,
    userId: adminId,
    req,
    resource: 'RestaurantVenueClaim',
    resourceId: claim.id,
    properties: { venueId: claim.venueId, brand: claim.brand },
  });
  if (action === 'approve' && claim.venue) {
    invalidate({ id: claim.venue.id, slug: claim.venue.slug });
  }

  enqueueNotification({
    userId: claim.userId,
    type: 'RESTAURANT_CLAIM_UPDATE',
    title: action === 'approve' ? 'You can now manage this restaurant' : 'Restaurant claim update',
    message: action === 'approve'
      ? `Your claim for ${claim.venue.name} was approved. You can update its details now.`
      : `We could not verify your claim for ${claim.venue.name}. You can submit more evidence.`,
    data: { claimId: claim.id, venueId: claim.venueId, venueSlug: claim.venue.slug },
  }).catch((err) => logger.warn('[notification] claim update failed:', err?.message));

  return {
    ...toClaim({ ...claim, status: nextStatus }),
    membership: membership
      ? { id: membership.id, role: membership.role, status: membership.status }
      : null,
  };
}

async function listMyVenues({ claimant }) {
  const memberships = await prisma.restaurantVenueMember.findMany({
    where: { userId: claimant.id, status: 'ACTIVE' },
    orderBy: { createdAt: 'desc' },
    include: {
      venue: {
        include: {
          listings: { where: { isActive: true }, take: 1 },
          externalStats: true,
        },
      },
    },
  });

  return {
    venues: memberships.map((membership) => ({
      membership: { id: membership.id, role: membership.role, status: membership.status },
      venue: toPublicVenue(membership.venue, { detail: true }),
    })),
  };
}

async function updateOwnVenue({ slugOrId, brand, editor, input, req }) {
  // The public resolver requires an ACTIVE listing. That is right for claims
  // and storefront reads, but an owner must still be able to pause a listing
  // and bring it back. Resolve by signed-in membership instead, exactly as the
  // dashboard does; brand is still validated on the way in.
  const context = await resolveManagedVenue({ slugOrId, userId: editor.id, brand });
  const venue = context.venue;
  const membership = context.membership;

  const data = {};
  if (input.description !== undefined) data.description = String(input.description).trim() || null;
  if (input.phone !== undefined) data.phone = String(input.phone).trim() || null;
  if (input.website !== undefined) data.website = String(input.website).trim() || null;
  if (input.menuUrl !== undefined) data.menuUrl = input.menuUrl ? String(input.menuUrl).trim() : null;
  if (input.hours !== undefined) data.hours = input.hours;

  if (input.status !== undefined) {
    // Reopening is only meaningful for a venue that was live. A DRAFT has never
    // been published and a CLOSED venue is an admin decision.
    if (!['ACTIVE', 'PAUSED'].includes(venue.status)) {
      throw new AppError('This listing’s status can only be changed by Travio', 409, {
        code: 'STATUS_NOT_EDITABLE',
      });
    }
    data.status = input.status;
  }

  const cuisines = cleanList(input.cuisines);
  const dietary = cleanList(input.dietary, { lowercase: true });
  const amenities = cleanList(input.amenities);
  const mealTypes = cleanList(input.mealTypes, { lowercase: true });
  if (cuisines !== undefined) data.cuisines = cuisines;
  if (dietary !== undefined) data.dietary = dietary;
  if (amenities !== undefined) data.amenities = amenities;
  if (mealTypes !== undefined) data.mealTypes = mealTypes;

  const photos = cleanPhotoUrls(input.photos, 'photos');
  const coverPhoto = cleanPhotoUrls(input.coverPhoto, 'coverPhoto');
  if (photos !== undefined) data.photos = photos;
  if (coverPhoto !== undefined) {
    data.coverPhoto = coverPhoto;
    if (coverPhoto && photos && !photos.includes(coverPhoto)) {
      throw new AppError('The cover photo must also be in the photo list', 400, {
        code: 'COVER_PHOTO_NOT_IN_PHOTOS',
      });
    }
  }

  if (Object.keys(data).length === 0) {
    throw new AppError('Nothing to update', 400, { code: 'EMPTY_UPDATE' });
  }

  const updated = await prisma.restaurantVenue.update({
    where: { id: venue.id },
    data,
    include: {
      listings: { where: { brand }, take: 1 },
      externalStats: true,
    },
  });

  invalidate(venue);

  await logActivity({
    userId: editor.id,
    action: 'restaurantVenue.updatedByOwner',
    resource: 'RestaurantVenue',
    resourceId: venue.id,
    metadata: { fields: Object.keys(data), membershipId: membership.id },
  });
  enqueueEvent({
    name: 'restaurant_venue.updated_by_owner',
    userId: editor.id,
    req,
    resource: 'RestaurantVenue',
    resourceId: venue.id,
    properties: { fields: Object.keys(data) },
  });

  return { venue: toPublicVenue(updated, { detail: true }) };
}

function slugify(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 72);
}

async function uniqueVenueSlug(name, city) {
  const base = slugify(`${name}-${city}`) || slugify(name) || 'restaurant';
  let candidate = base;
  for (let i = 0; i < 20; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const existing = await prisma.restaurantVenue.findUnique({
      where: { slug: candidate },
      select: { id: true },
    });
    if (!existing) return candidate;
    candidate = `${base}-${i + 2}`;
  }
  return `${base}-${Date.now().toString(36)}`;
}

function normalizeName(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

async function findPossibleDuplicate({ name, city }) {
  const nameNorm = normalizeName(name);
  const cityNorm = normalizeName(city);
  if (!nameNorm || !cityNorm) return null;
  const candidates = await prisma.restaurantVenue.findMany({
    where: {
      city: { equals: String(city).trim(), mode: 'insensitive' },
      status: { in: ['ACTIVE', 'DRAFT', 'PAUSED'] },
    },
    select: { id: true, slug: true, name: true, city: true, status: true },
    take: 80,
    orderBy: { createdAt: 'desc' },
  });
  return (
    candidates.find((c) => {
      const sameCity = normalizeName(c.city) === cityNorm;
      const cName = normalizeName(c.name);
      return sameCity && (cName === nameNorm || cName.includes(nameNorm) || nameNorm.includes(cName));
    }) || null
  );
}

async function submitDraftListing({ brand, claimant, input, req }) {
  if (!BRANDS.includes(brand)) {
    throw new AppError('Unknown brand', 400, { code: 'INVALID_BRAND' });
  }
  if (input.honeypot) {
    throw new AppError('We could not submit your listing.', 400, { code: 'INVALID_SUBMISSION' });
  }

  // One pending draft per user per day to limit spam.
  const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const recentDrafts = await prisma.restaurantVenue.count({
    where: {
      status: 'DRAFT',
      members: { some: { userId: claimant.id, role: 'OWNER', status: 'ACTIVE' } },
      createdAt: { gte: dayAgo },
    },
  });
  if (recentDrafts >= 3) {
    throw new AppError(
      'You have submitted a few listings recently. Please wait before adding another.',
      429,
      { code: 'DRAFT_RATE_LIMIT' },
    );
  }

  const duplicate = await findPossibleDuplicate({ name: input.name, city: input.city });
  if (duplicate) {
    if (duplicate.status === 'ACTIVE') {
      throw new AppError(
        'This restaurant may already be listed. Claim the existing listing instead.',
        409,
        { code: 'DUPLICATE_VENUE', details: { venue: duplicate } },
      );
    }
    throw new AppError(
      'A listing for this restaurant is already being reviewed.',
      409,
      { code: 'DUPLICATE_DRAFT', details: { venue: duplicate } },
    );
  }

  const slug = await uniqueVenueSlug(input.name, input.city);
  const cuisines = cleanList(input.cuisines) || [];
  const dietary = cleanList(input.dietary, { lowercase: true }) || [];
  const amenities = cleanList(input.amenities) || [];
  const mealTypes = cleanList(input.mealTypes, { lowercase: true }) || [];
  const contactEmail = String(input.contactEmail || claimant.email || '').trim().toLowerCase();
  const evidencePhone = input.contactPhone ? String(input.contactPhone).trim() : null;

  const result = await prisma.$transaction(async (tx) => {
    const venue = await tx.restaurantVenue.create({
      data: {
        slug,
        name: String(input.name).trim(),
        status: 'DRAFT',
        city: String(input.city).trim(),
        region: input.region ? String(input.region).trim() : null,
        addressLine: input.addressLine ? String(input.addressLine).trim() : null,
        neighbourhood: input.neighbourhood ? String(input.neighbourhood).trim() : null,
        cuisines,
        dietary,
        amenities,
        mealTypes,
        priceBand: input.priceBand ?? null,
        phone: input.phone ? String(input.phone).trim() : (evidencePhone || null),
        website: input.website ? String(input.website).trim() : null,
        description: input.description ? String(input.description).trim() : null,
        country: 'Ghana',
        listings: {
          create: {
            brand,
            isActive: true,
            isFeatured: false,
            displayOrder: 0,
          },
        },
      },
      include: { listings: { where: { brand }, take: 1 }, externalStats: true },
    });

    const membership = await tx.restaurantVenueMember.create({
      data: {
        venueId: venue.id,
        userId: claimant.id,
        role: 'OWNER',
        status: 'ACTIVE',
        createdById: claimant.id,
      },
    });

    const claim = await tx.restaurantVenueClaim.create({
      data: {
        venueId: venue.id,
        userId: claimant.id,
        brand,
        businessName: input.businessName ? String(input.businessName).trim() : String(input.name).trim(),
        role: input.role ? String(input.role).trim() : null,
        contactEmail,
        phone: evidencePhone,
        message: input.message ? String(input.message).trim() : null,
        evidenceUrl: input.evidenceUrl ? String(input.evidenceUrl).trim() : null,
        status: 'PENDING',
      },
    });

    return { venue, membership, claim };
  });

  await logActivity({
    userId: claimant.id,
    action: 'restaurantVenue.draft_submitted',
    resource: 'RestaurantVenue',
    resourceId: result.venue.id,
    metadata: { brand, claimId: result.claim.id },
  });
  enqueueEvent({
    name: 'restaurant_venue.draft_submitted',
    userId: claimant.id,
    req,
    resource: 'RestaurantVenue',
    resourceId: result.venue.id,
    properties: { venueName: result.venue.name, brand, claimId: result.claim.id },
  });
  notifyAdmin({
    type: 'RESTAURANT_VENUE_DRAFT_PENDING',
    title: 'New restaurant listing needs review',
    message: `${result.venue.name} was submitted by an owner and is waiting for verification before it goes live.`,
    data: { venueId: result.venue.id, claimId: result.claim.id, brand },
  }).catch((err) => logger.warn('[admin] draft notification failed:', err?.message));

  return {
    venue: toPublicVenue(result.venue, { detail: true }),
    membership: { id: result.membership.id, role: result.membership.role, status: result.membership.status },
    claim: toClaim(result.claim),
  };
}

async function listAdminVenues({ status, brand, q, limit = 20, cursor } = {}) {
  if (brand && !BRANDS.includes(brand)) {
    throw new AppError('Unknown brand', 400, { code: 'INVALID_BRAND' });
  }
  const decoded = cursor ? decodeReviewCursor(cursor) : null;
  const where = {};
  if (status) where.status = status;
  if (brand) where.listings = { some: { brand } };
  if (q) {
    where.OR = [
      { name: { contains: q, mode: 'insensitive' } },
      { city: { contains: q, mode: 'insensitive' } },
      { slug: { contains: q, mode: 'insensitive' } },
    ];
  }
  if (decoded) {
    where.AND = [
      ...(where.AND || []),
      {
        OR: [
          { createdAt: { lt: decoded.at } },
          { createdAt: decoded.at, id: { lt: decoded.id } },
        ],
      },
    ];
  }

  const rows = await prisma.restaurantVenue.findMany({
    where,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
    include: {
      listings: true,
      members: {
        where: { status: 'ACTIVE', role: 'OWNER' },
        include: { user: { select: { name: true, email: true } } },
        take: 3,
      },
      claims: {
        where: { status: 'PENDING' },
        orderBy: { createdAt: 'desc' },
        take: 1,
      },
    },
  });

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  return {
    venues: page.map((row) => ({
      id: row.id,
      slug: row.slug,
      name: row.name,
      status: row.status,
      city: row.city,
      region: row.region,
      addressLine: row.addressLine,
      phone: row.phone,
      website: row.website,
      cuisines: row.cuisines || [],
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      listings: (row.listings || []).map((l) => ({ brand: l.brand, isActive: l.isActive })),
      owners: (row.members || []).map((m) => ({
        id: m.userId,
        name: m.user?.name || null,
        email: m.user?.email || null,
      })),
      pendingClaim: row.claims?.[0] ? toClaim(row.claims[0]) : null,
    })),
    pagination: {
      limit,
      hasMore,
      nextCursor:
        hasMore && last ? encodeCursor({ c: last.createdAt.toISOString(), id: last.id }) : null,
    },
  };
}

async function adminPublishVenue({ venueId, adminId, action, note, brand, req }) {
  if (!['publish', 'reject', 'pause', 'close'].includes(action)) {
    throw new AppError('Invalid action', 400, { code: 'INVALID_VENUE_ACTION' });
  }

  const venue = await prisma.restaurantVenue.findUnique({
    where: { id: venueId },
    include: {
      listings: true,
      claims: { where: { status: 'PENDING' }, orderBy: { createdAt: 'desc' } },
    },
  });
  if (!venue) throw new AppError('Venue not found', 404, { code: 'VENUE_NOT_FOUND' });

  const nextStatus =
    action === 'publish' ? 'ACTIVE'
      : action === 'pause' ? 'PAUSED'
        : action === 'close' ? 'CLOSED'
          : venue.status; // reject keeps status (DRAFT stays DRAFT)

  const now = new Date();
  let approvedClaim = null;

  await prisma.$transaction(async (tx) => {
    if (action !== 'reject') {
      await tx.restaurantVenue.update({
        where: { id: venue.id },
        data: { status: nextStatus },
      });
      // Ensure listing exists and is active for the brand being published.
      const listingBrand = brand && BRANDS.includes(brand) ? brand : (venue.listings?.[0]?.brand || 'ghana');
      await tx.restaurantVenueListing.upsert({
        where: { brand_venueId: { brand: listingBrand, venueId: venue.id } },
        create: {
          venueId: venue.id,
          brand: listingBrand,
          isActive: action === 'publish' || action === 'pause',
          isFeatured: false,
          displayOrder: 0,
          publishedById: action === 'publish' ? adminId : null,
          publishedAt: action === 'publish' ? now : null,
        },
        update: {
          isActive: action === 'publish' || action === 'pause',
          ...(action === 'publish' ? { publishedById: adminId, publishedAt: now } : {}),
        },
      });
    }

    // When publishing a draft, approve the pending ownership claim and ensure membership.
    if (action === 'publish') {
      const pending = venue.claims?.[0] || null;
      if (pending) {
        approvedClaim = await tx.restaurantVenueClaim.update({
          where: { id: pending.id },
          data: {
            status: 'APPROVED',
            reviewedBy: adminId,
            reviewedAt: now,
            reviewNote: note ? String(note).trim() : 'Approved with listing publication.',
          },
        });
        await tx.restaurantVenueMember.upsert({
          where: { venueId_userId: { venueId: venue.id, userId: pending.userId } },
          create: {
            venueId: venue.id,
            userId: pending.userId,
            role: 'OWNER',
            status: 'ACTIVE',
            createdById: adminId,
          },
          update: { role: 'OWNER', status: 'ACTIVE' },
        });
      }
    }

    // Rejecting a draft: reject the pending claim but keep venue as DRAFT.
    if (action === 'reject' && venue.claims?.[0]) {
      approvedClaim = await tx.restaurantVenueClaim.update({
        where: { id: venue.claims[0].id },
        data: {
          status: 'REJECTED',
          reviewedBy: adminId,
          reviewedAt: now,
          reviewNote: note ? String(note).trim() : null,
        },
      });
    }
  });

  invalidate({ id: venue.id, slug: venue.slug });

  await logActivity({
    userId: adminId,
    action: `restaurantVenue.${action}`,
    resource: 'RestaurantVenue',
    resourceId: venue.id,
    metadata: { previousStatus: venue.status, nextStatus, note: note || null },
  });
  enqueueEvent({
    name: `restaurant_venue.${action}`,
    userId: adminId,
    req,
    resource: 'RestaurantVenue',
    resourceId: venue.id,
    properties: { previousStatus: venue.status, nextStatus },
  });

  // Notify the claimant/owner when we have one.
  const claim = approvedClaim || venue.claims?.[0] || null;
  if (claim?.userId) {
    const published = action === 'publish';
    const rejected = action === 'reject';
    enqueueNotification({
      userId: claim.userId,
      type: 'RESTAURANT_VENUE_PUBLISH_UPDATE',
      title: published
        ? 'Your restaurant listing is live'
        : rejected
          ? 'Your restaurant listing needs changes'
          : 'Your restaurant listing was updated',
      message: published
        ? `${venue.name} is now live on Travio. You can manage your listing and respond to diners.`
        : rejected
          ? `We couldn't publish ${venue.name} yet.${note ? ` ${String(note).trim()}` : ' Reply to this message or submit clearer evidence.'}`
          : `${venue.name} was updated by the Travio team.`,
      data: { venueId: venue.id, venueSlug: venue.slug, status: nextStatus },
    }).catch((err) => logger.warn('[notification] venue publish update failed:', err?.message));
  }

  return { venue: { id: venue.id, slug: venue.slug, name: venue.name, status: nextStatus } };
}

module.exports = {
  submitClaim,
  getMyClaim,
  listPendingClaims,
  resolveClaim,
  listMyVenues,
  updateOwnVenue,
  submitDraftListing,
  listAdminVenues,
  adminPublishVenue,
};
