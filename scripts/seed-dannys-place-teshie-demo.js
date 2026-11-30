#!/usr/bin/env node
/**
 * Seed clearly marked demo business details + a structured menu for
 * `dannys-place-teshie` so the owner dashboard can be reviewed.
 *
 * This script deliberately does NOT create reviews, replies, photos, ratings,
 * view counts, offers or competitor data. It also leaves the listing status,
 * `menuUrl` and all external-stat columns alone.
 *
 * Usage (on the production host, from the app directory):
 *   NODE_ENV=production ALLOW_PRODUCTION_SEED=1 \
 *     node -r dotenv/config scripts/seed-dannys-place-teshie-demo.js
 *
 * Add `--dry-run` to print the target without writing.
 *
 * Idempotent: the business fields are overwritten with the same values, and a
 * single menu named `Demo preview menu` is replaced atomically on each run.
 */
const assert = require('assert');
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();
const cache = require('../src/core/services/cacheHelper');
const redis = require('../src/core/services/redisClient');
const { logActivity } = require('../src/core/services/auditLogger');

const VENUE_SLUG = 'dannys-place-teshie';
const OWNER_EMAILS = [
  'expdeveloper2@gmail.com',
  'expeditiongotravelandtoursltd@gmail.com',
];
const MENU_NAME = 'Demo preview menu';

const BUSINESS = {
  description:
    "Danny's Place Teshie is a neighbourhood restaurant listing on Travio. " +
    'The details and menu below are clearly marked demo content for reviewing ' +
    "the owner dashboard. Replace them with Danny's Place's current information " +
    'before treating this listing as a guide for diners.',
  phone: '+233 30 000 0000',
  website: 'https://example.com/dannys-place-teshie',
  hours: {
    mon: [['10:00', '22:00']],
    tue: [['10:00', '22:00']],
    wed: [['10:00', '22:00']],
    thu: [['10:00', '22:00']],
    fri: [['10:00', '11:30']],
    sat: [['10:00', '11:30']],
    sun: [['12:00', '21:00']],
  },
  cuisines: ['Ghanaian', 'Seafood', 'Grills'],
  dietary: ['vegetarian', 'pescatarian'],
  amenities: ['Outdoor seating', 'Takeaway', 'Wheelchair accessible'],
  mealTypes: ['lunch', 'dinner'],
};

const MENU = {
  name: MENU_NAME,
  description:
    'Sample dishes and prices for dashboard review. Replace with the restaurant’s ' +
    'current menu before relying on it.',
  currency: 'GHS',
  status: 'PUBLISHED',
  sections: [
    {
      title: 'Small plates',
      description: 'Demo dishes for the dashboard preview.',
      items: [
        {
          name: 'Vegetable spring rolls',
          description: 'Demo item — crisp rolls with a pepper dip.',
          priceMinor: 1500,
          dietary: ['vegetarian'],
        },
        {
          name: 'Samosa',
          description: 'Demo item — spiced potato pastry.',
          priceMinor: 1200,
          dietary: ['vegetarian'],
        },
        {
          name: 'Plantain and pepper sauce',
          description: 'Demo item — fried plantain with a pepper dip.',
          priceMinor: 1800,
          dietary: ['vegetarian'],
        },
      ],
    },
    {
      title: 'Mains',
      description: 'Demo dishes for the dashboard preview.',
      items: [
        {
          name: 'Jollof rice with grilled chicken',
          description: 'Demo item — smoky jollof with a grilled chicken portion.',
          priceMinor: 4500,
          dietary: [],
        },
        {
          name: 'Banku with grilled tilapia',
          description: 'Demo item — banku and pepper sauce with grilled tilapia.',
          priceMinor: 6500,
          dietary: ['pescatarian'],
        },
        {
          name: 'Red red',
          description: 'Demo item — black-eyed beans in palm oil sauce.',
          priceMinor: 3800,
          dietary: ['vegetarian'],
        },
        {
          name: 'Fried rice with shrimp',
          description: 'Demo item — fried rice with a shrimp portion.',
          priceMinor: 4200,
          dietary: ['pescatarian'],
        },
      ],
    },
    {
      title: 'Sides and drinks',
      description: 'Demo dishes for the dashboard preview.',
      items: [
        {
          name: 'Extra jollof rice',
          description: 'Demo item — a side portion of jollof.',
          priceMinor: 1500,
          dietary: ['vegetarian'],
        },
        {
          name: 'Fried plantain',
          description: 'Demo item — a side portion of ripe plantain.',
          priceMinor: 1200,
          dietary: ['vegetarian'],
        },
        {
          name: 'Soft drink',
          description: 'Demo item — one bottled soft drink.',
          priceMinor: 800,
          dietary: [],
        },
        {
          name: 'Bottled water',
          description: 'Demo item — one bottle of water.',
          priceMinor: 500,
          dietary: [],
        },
      ],
    },
  ],
};

function parseArgs(argv) {
  const args = { dryRun: false, verifyOnly: false };
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === '--dry-run') args.dryRun = true;
    else if (argv[i] === '--verify-only') args.verifyOnly = true;
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  return args;
}

function assertProductionGuard({ dryRun, verifyOnly }) {
  if (!dryRun && !verifyOnly) {
    if (process.env.NODE_ENV !== 'production') {
      throw new Error('Refusing to seed: NODE_ENV must be production');
    }
    if (process.env.ALLOW_PRODUCTION_SEED !== '1') {
      throw new Error('Refusing to seed: set ALLOW_PRODUCTION_SEED=1');
    }
  }
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error('DATABASE_URL is required');
  try {
    const url = new URL(raw);
    console.log(
      `Target DB: ${url.hostname}:${url.port || '5432'}/${url.pathname.slice(1)} (credentials redacted)`,
    );
  } catch {
    throw new Error('DATABASE_URL is malformed');
  }
}

function menuShape(sections) {
  return sections.map((section, sectionIndex) => ({
    title: section.title,
    description: section.description,
    position: sectionIndex,
    items: section.items.map((item, itemIndex) => ({
      name: item.name,
      description: item.description,
      priceMinor: item.priceMinor,
      currency: MENU.currency,
      dietary: item.dietary,
      isAvailable: true,
      position: itemIndex,
      photoUrl: null,
    })),
  }));
}

async function snapshot(venueId) {
  const [venue, members, users, counts] = await Promise.all([
    prisma.restaurantVenue.findUnique({
      where: { id: venueId },
      select: {
        slug: true,
        status: true,
        description: true,
        phone: true,
        website: true,
        hours: true,
        cuisines: true,
        dietary: true,
        amenities: true,
        mealTypes: true,
        menuUrl: true,
        coverPhoto: true,
        photos: true,
        reviewCount: true,
        averageRating: true,
        verifiedReviewCount: true,
        externalRating: true,
        externalReviewCount: true,
      },
    }),
    prisma.restaurantVenueMember.findMany({
      where: { venueId, user: { email: { in: OWNER_EMAILS } } },
      select: {
        role: true,
        status: true,
        user: { select: { email: true } },
      },
      orderBy: { userId: 'asc' },
    }),
    prisma.user.findMany({
      where: { email: { in: OWNER_EMAILS } },
      select: { email: true, roles: true },
      orderBy: { email: 'asc' },
    }),
    Promise.all([
      prisma.restaurantVenueReview.count({ where: { venueId } }),
      prisma.restaurantVenuePhoto.count({ where: { venueId } }),
      prisma.restaurantVenueReviewResponse.count({ where: { venueId } }),
      prisma.restaurantVenueExternalStat.count({ where: { venueId } }),
    ]),
  ]);
  return {
    venue,
    members,
    users,
    counts: {
      reviews: counts[0],
      photos: counts[1],
      responses: counts[2],
      externalStats: counts[3],
    },
  };
}

async function writeMenu(venueId) {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.restaurantMenu.findFirst({
      where: { venueId, name: MENU.name },
      select: { id: true, publishedAt: true },
    });
    const last = await tx.restaurantMenu.findFirst({
      where: { venueId },
      orderBy: { position: 'desc' },
      select: { position: true },
    });

    const menu = existing
      ? await tx.restaurantMenu.update({
          where: { id: existing.id },
          data: {
            description: MENU.description,
            currency: MENU.currency,
            status: MENU.status,
            publishedAt: existing.publishedAt || new Date(),
          },
        })
      : await tx.restaurantMenu.create({
          data: {
            venueId,
            name: MENU.name,
            description: MENU.description,
            currency: MENU.currency,
            status: MENU.status,
            publishedAt: new Date(),
            position: (last ? last.position : 0) + 1,
          },
        });

    await tx.restaurantMenuSection.deleteMany({ where: { menuId: menu.id } });
    for (const section of menuShape(MENU.sections)) {
      await tx.restaurantMenuSection.create({
        data: {
          menuId: menu.id,
          title: section.title,
          description: section.description,
          position: section.position,
          items: { create: section.items },
        },
      });
    }
    return { menuId: menu.id, created: !existing };
  });
}

async function main() {
  const args = parseArgs(process.argv);
  assertProductionGuard(args);

  const venue = await prisma.restaurantVenue.findUnique({
    where: { slug: VENUE_SLUG },
    select: { id: true, slug: true, name: true },
  });
  if (!venue) throw new Error(`Venue not found: ${VENUE_SLUG}`);
  console.log(`Venue: ${venue.name} (${venue.slug})`);

  const before = await snapshot(venue.id);
  const itemCount = MENU.sections.reduce((sum, section) => sum + section.items.length, 0);
  console.log(
    `Plan: ${MENU.sections.length} menu sections, ${itemCount} items; ` +
      `reviews=${before.counts.reviews}, photos=${before.counts.photos}, ` +
      `responses=${before.counts.responses}`,
  );

  if (args.dryRun) {
    console.log('Dry run: no writes performed.');
    return;
  }

  if (args.verifyOnly) {
    const menus = await prisma.restaurantMenu.findMany({
      where: { venueId: venue.id },
      orderBy: { position: 'asc' },
      include: { sections: { orderBy: { position: 'asc' }, include: { items: { orderBy: { position: 'asc' } } } } },
    });
    console.log(
      JSON.stringify(
        {
          venue: before.venue,
          protectedCounts: before.counts,
          memberships: before.members,
          platformRoles: before.users,
          menus: menus.map((menu) => ({
            id: menu.id,
            name: menu.name,
            status: menu.status,
            currency: menu.currency,
            description: menu.description,
            sections: menu.sections.map((section) => ({
              title: section.title,
              items: section.items.map((item) => ({
                name: item.name,
                priceMinor: item.priceMinor,
                currency: item.currency,
                dietary: item.dietary,
                isAvailable: item.isAvailable,
              })),
            })),
          })),
        },
        null,
        2,
      ),
    );
    return;
  }

  await prisma.restaurantVenue.update({
    where: { id: venue.id },
    data: {
      description: BUSINESS.description,
      phone: BUSINESS.phone,
      website: BUSINESS.website,
      hours: BUSINESS.hours,
      cuisines: BUSINESS.cuisines,
      dietary: BUSINESS.dietary,
      amenities: BUSINESS.amenities,
      mealTypes: BUSINESS.mealTypes,
    },
  });

  const savedMenu = await writeMenu(venue.id);
  const after = await snapshot(venue.id);

  assert.deepStrictEqual(after.counts, before.counts, 'Protected row counts changed');
  assert.strictEqual(after.venue.status, before.venue.status, 'Listing status changed');
  assert.strictEqual(after.venue.menuUrl, before.venue.menuUrl, 'menuUrl changed');
  assert.strictEqual(after.venue.coverPhoto, before.venue.coverPhoto, 'Cover photo changed');
  assert.deepStrictEqual(after.venue.photos, before.venue.photos, 'Published photos changed');
  assert.strictEqual(after.venue.reviewCount, before.venue.reviewCount, 'Review count changed');
  assert.strictEqual(after.venue.averageRating, before.venue.averageRating, 'Rating changed');
  assert.strictEqual(
    after.venue.verifiedReviewCount,
    before.venue.verifiedReviewCount,
    'Verified review count changed',
  );
  assert.strictEqual(after.venue.externalRating, before.venue.externalRating, 'External rating changed');
  assert.strictEqual(
    after.venue.externalReviewCount,
    before.venue.externalReviewCount,
    'External review count changed',
  );
  assert.deepStrictEqual(after.members, before.members, 'Team membership changed');
  assert.deepStrictEqual(after.users, before.users, 'Platform roles changed');

  const owner = await prisma.user.findFirst({
    where: { email: { in: OWNER_EMAILS } },
    select: { id: true, email: true },
    orderBy: { email: 'asc' },
  });
  await logActivity({
    userId: owner ? owner.id : null,
    userEmail: owner ? owner.email : null,
    action: 'restaurantVenue.updatedByOwner',
    resource: 'RestaurantVenue',
    resourceId: venue.id,
    metadata: {
      fields: [
        'description',
        'phone',
        'website',
        'hours',
        'cuisines',
        'dietary',
        'amenities',
        'mealTypes',
      ],
      source: 'demo-seed',
    },
  });
  await logActivity({
    userId: owner ? owner.id : null,
    userEmail: owner ? owner.email : null,
    action: savedMenu.created ? 'restaurantMenu.created' : 'restaurantMenu.updated',
    resource: 'RestaurantMenu',
    resourceId: savedMenu.menuId,
    metadata: {
      venueId: venue.id,
      menuId: savedMenu.menuId,
      sections: MENU.sections.length,
      items: itemCount,
      currency: MENU.currency,
      source: 'demo-seed',
    },
  });

  await cache
    .invalidateRestaurantVenueCaches(venue.id, venue.slug)
    .catch((error) => console.warn(`Cache invalidation skipped: ${error.message}`));

  console.log(
    `Seeded business details and ${savedMenu.created ? 'created' : 'replaced'} ` +
      `menu ${MENU.name} (${MENU.sections.length} sections, ${itemCount} items).`,
  );
  console.log(
    `Verified unchanged: listing status, menuUrl, cover/photo library, ` +
      `reviews, replies, ratings, external stats and ${before.members.length} owner membership(s).`,
  );
}

main()
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await redis.quit().catch(() => {});
    await prisma.$disconnect();
  });
