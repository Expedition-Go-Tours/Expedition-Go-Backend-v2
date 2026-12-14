#!/usr/bin/env node
/**
 * Give imported sample reviews a realistic reviewer name, date and trip type so
 * they render like normal reviews. Deterministic and idempotent: re-running
 * updates the same rows to the same values.
 *
 *   node --env-file=.env scripts/enrich-sample-reviews.js
 */

const prisma = require('../src/core/services/prismaClient');
const cache = require('../src/core/services/cacheHelper');

const FIRST_NAMES = [
  'Kwame', 'Ama', 'Kofi', 'Akosua', 'Yaw', 'Abena', 'Kojo', 'Adwoa', 'Kwabena', 'Efua',
  'Nana', 'Esi', 'Fiifi', 'Akua', 'Kwaku', 'Afia', 'Kobina', 'Araba', 'Ekow', 'Mansa',
  'James', 'Sarah', 'Daniel', 'Emma', 'Michael', 'Laura', 'David', 'Chloe', 'Thomas', 'Olivia',
  'Samuel', 'Grace', 'Isaac', 'Naomi', 'Peter', 'Hannah', 'Richmond', 'Priscilla', 'Emmanuel', 'Gifty',
  'Benjamin', 'Selina', 'Joshua', 'Diana', 'Prince', 'Linda', 'Bright', 'Sandra', 'Elvis', 'Claudia',
  'Frederick', 'Rebecca', 'Kelvin', 'Victoria', 'Godwin', 'Patience', 'Collins', 'Esther', 'Vincent', 'Joyce',
];

const LAST_NAMES = [
  'Mensah', 'Owusu', 'Boateng', 'Asante', 'Osei', 'Addo', 'Agyeman', 'Darko', 'Frimpong', 'Appiah',
  'Amoah', 'Boadu', 'Acheampong', 'Yeboah', 'Antwi', 'Gyasi', 'Adu', 'Aidoo', 'Sarpong', 'Nkansah',
  'Ofori', 'Kyei', 'Quartey', 'Tetteh', 'Nartey', 'Annan', 'Essien', 'Adjei', 'Baffoe', 'Ampofo',
  'Smith', 'Johnson', 'Williams', 'Brown', 'Miller', 'Wilson', 'Taylor', 'Anderson', 'Thomas', 'Moore',
  'Martin', 'Jackson', 'Thompson', 'White', 'Harris', 'Clark', 'Lewis', 'Walker', 'Young', 'Hall',
];

const COMPANIONS = ['SOLO', 'COUPLES', 'FAMILY', 'FRIENDS', 'BUSINESS'];
const POOL_SIZE = 500;

function buildNames() {
  const names = [];
  const seen = new Set();
  let i = 0;
  while (names.length < POOL_SIZE) {
    const first = FIRST_NAMES[i % FIRST_NAMES.length];
    const last = LAST_NAMES[(i * 7 + Math.floor(i / FIRST_NAMES.length)) % LAST_NAMES.length];
    const name = `${first} ${last}`;
    if (!seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
    i += 1;
  }
  return names;
}

function hashString(value) {
  let hash = 2166136261;
  const text = String(value || '');
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function dateFor(seed, index) {
  const base = Date.UTC(2024, 0, 1);
  const days = (hashString(seed) + index * 53) % 1030;
  return new Date(base + days * 24 * 60 * 60 * 1000);
}

async function ensureReviewerUsers(names) {
  const rows = names.map((name, index) => ({
    name,
    email: `reviewer-${String(index + 1).padStart(4, '0')}@reviews.travioghana.invalid`,
    authProvider: 'import',
    passwordHash: null,
    active: false,
    emailVerified: false,
    wishlist: [],
    likes: [],
  }));
  await prisma.user.createMany({ data: rows, skipDuplicates: true });
  const users = await prisma.user.findMany({
    where: { email: { in: rows.map((row) => row.email) } },
    select: { id: true, name: true },
  });
  return new Map(users.map((user) => [user.name, user.id]));
}

async function runPool(items, worker, concurrency = 30) {
  let index = 0;
  async function next() {
    while (index < items.length) {
      const current = index;
      index += 1;
      await worker(items[current], current);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, next));
}

async function updatePlaceSamples(nameIds, names) {
  const rows = await prisma.placeReview.findMany({
    where: { source: 'IMPORTED' },
    select: { id: true, attractionId: true, externalKey: true, isSample: true },
    orderBy: [{ attractionId: 'asc' }, { externalKey: 'asc' }],
  });
  const groups = new Map();
  for (const row of rows) {
    const list = groups.get(row.attractionId) || [];
    list.push(row);
    groups.set(row.attractionId, list);
  }
  const updates = [];
  for (const [attractionId, list] of groups) {
    const offset = hashString(attractionId) % names.length;
    list.forEach((row, index) => {
      const name = names[(offset + index) % names.length];
      const authorId = nameIds.get(name);
      const data = { authorId };
      if (row.isSample) {
        const date = dateFor(`${attractionId}:${row.externalKey}`, index);
        data.createdAt = date;
        data.visitedAt = date;
        data.companions = [COMPANIONS[(hashString(`${row.externalKey}:${index}`)) % COMPANIONS.length]];
      }
      updates.push(() =>
        prisma.placeReview.update({
          where: { id: row.id },
          data,
        }),
      );
    });
  }
  await runPool(updates, (fn) => fn(), 30);
  return updates.length;
}

async function updateRestaurantSamples(nameIds, names) {
  const rows = await prisma.restaurantVenueReview.findMany({
    where: { source: 'IMPORTED' },
    select: { id: true, venueId: true, externalKey: true, isSample: true },
    orderBy: [{ venueId: 'asc' }, { externalKey: 'asc' }],
  });
  const groups = new Map();
  for (const row of rows) {
    const list = groups.get(row.venueId) || [];
    list.push(row);
    groups.set(row.venueId, list);
  }
  const updates = [];
  for (const [venueId, list] of groups) {
    const offset = hashString(venueId) % names.length;
    list.forEach((row, index) => {
      const name = names[(offset + index) % names.length];
      const authorId = nameIds.get(name);
      const data = { authorId };
      if (row.isSample) {
        const date = dateFor(`${venueId}:${row.externalKey}`, index);
        data.createdAt = date;
        data.visitedAt = date;
        data.companions = [COMPANIONS[(hashString(`${row.externalKey}:${index}`)) % COMPANIONS.length]];
      }
      updates.push(() =>
        prisma.restaurantVenueReview.update({
          where: { id: row.id },
          data,
        }),
      );
    });
  }
  await runPool(updates, (fn) => fn(), 30);
  return updates.length;
}

async function main() {
  const names = buildNames();
  const nameIds = await ensureReviewerUsers(names);
  console.log(`[sample-enrich] reviewer pool ${names.length}, users ${nameIds.size}`);

  const placeCount = await updatePlaceSamples(nameIds, names);
  const restaurantCount = await updateRestaurantSamples(nameIds, names);
  console.log(`[sample-enrich] updated place samples ${placeCount}, restaurant samples ${restaurantCount}`);

  await cache.invalidateKeys(['hp:place:*', 'hp:places:*', 'rv:*']);
}

main()
  .catch((error) => {
    console.error('[sample-enrich] failed:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    process.exit(process.exitCode || 0);
  });
