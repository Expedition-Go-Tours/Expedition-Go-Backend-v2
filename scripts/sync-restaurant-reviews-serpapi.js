#!/usr/bin/env node
/**
 * Fetch restaurant Google ratings/review counts via SerpApi (google_maps engine)
 * and optionally sync them using the restaurant external review pipeline.
 *
 * Uses SERPAPI_API_KEY (or VITE_SERP_API_KEY). No Google Places billing key needed.
 * Note: SerpApi plans have monthly credit limits; 1 search per venue.
 *
 *   SERPAPI_API_KEY=... node scripts/sync-restaurant-reviews-serpapi.js --limit 20 --out data/restaurantExternalReviews.json
 *   SERPAPI_API_KEY=... node scripts/sync-restaurant-reviews-serpapi.js --sync
 *   node scripts/sync-restaurant-reviews-serpapi.js --dry-run --limit 5 --env-file ../TravioGhana-Store/.env
 */

const fs = require('fs');
const path = require('path');
const prisma = require('../src/core/services/prismaClient');
const logger = require('../src/core/services/logger');
const { syncRestaurantExternalReviewStats } = require('../src/core/services/restaurantExternalReviewStats');

const ENDPOINT = 'https://serpapi.com/search.json';

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
}
function has(name) {
  return process.argv.includes(name);
}

function readKeyFromEnvFile(file) {
  if (!file) return '';
  const resolved = path.resolve(process.cwd(), file);
  if (!fs.existsSync(resolved)) return '';
  const content = fs.readFileSync(resolved, 'utf8');
  for (const line of content.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:VITE_)?SERPAPI_API_KEY\s*=\s*(.*)\s*$/) ||
              line.match(/^\s*VITE_SERP_API_KEY\s*=\s*(.*)\s*$/);
    if (m) return m[1].trim().replace(/^['"]|['"]$/g, '');
  }
  return '';
}

function getApiKey() {
  return (
    process.env.SERPAPI_API_KEY ||
    process.env.VITE_SERP_API_KEY ||
    readKeyFromEnvFile(arg('--env-file')) ||
    readKeyFromEnvFile('../TravioGhana-Store/.env') ||
    ''
  );
}

function normalizeName(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function nameScore(venueName, candidateName) {
  const a = normalizeName(venueName);
  const b = normalizeName(candidateName);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (b.includes(a) || a.includes(b)) return 0.92;
  const aTokens = new Set(a.split(' ').filter((t) => t.length > 2));
  const bTokens = new Set(b.split(' ').filter((t) => t.length > 2));
  if (aTokens.size === 0 || bTokens.size === 0) return 0;
  let overlap = 0;
  for (const t of aTokens) if (bTokens.has(t)) overlap++;
  return overlap / Math.max(aTokens.size, bTokens.size);
}

async function searchGoogleMaps({ venue, apiKey }) {
  const q = `${venue.name}, ${venue.city || ''}, Ghana`;
  const url = new URL(ENDPOINT);
  url.searchParams.set('engine', 'google_maps');
  url.searchParams.set('q', q);
  url.searchParams.set('type', 'search');
  url.searchParams.set('hl', 'en');
  url.searchParams.set('gl', 'gh');
  url.searchParams.set('api_key', apiKey);

  const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`SerpApi ${res.status}: ${text.slice(0, 180)}`);
  }
  const data = await res.json();
  if (data.error) throw new Error(`SerpApi error: ${data.error}`);

  const candidates = [];
  if (Array.isArray(data.local_results)) {
    for (const c of data.local_results) candidates.push(c);
  }
  if (data.place_results && typeof data.place_results === 'object' && data.place_results.title) {
    candidates.push(data.place_results);
  }

  let best = null;
  let bestScore = 0;
  for (const c of candidates) {
    const score = nameScore(venue.name, c.title);
    if (score > bestScore) {
      best = c;
      bestScore = score;
    }
  }
  // If SerpApi resolved directly to a single place_result, trust it when names are reasonably close.
  if (!best && data.place_results && data.place_results.title) {
    best = data.place_results;
    bestScore = nameScore(venue.name, best.title);
  }
  if (!best || bestScore < 0.5) return null;
  const rating = Number(best.rating);
  const reviewCount = Number(best.reviews ?? best.reviews_count ?? best.user_ratings_total);
  if (!(rating > 0) || !(reviewCount > 0)) return null;
  const placeId = best.place_id || best.place_id_search || null;
  return {
    source: 'GOOGLE',
    venueSlug: venue.slug,
    venueId: venue.id,
    productId: placeId || best.data_id || null,
    productUrl: best.link || (placeId ? `https://www.google.com/maps/place/?q=place_id:${placeId}` : null),
    rating,
    reviewCount,
    matchScore: Number(bestScore.toFixed(3)),
    matchedTitle: best.title || null,
  };
}

async function main() {
  const apiKey = getApiKey();
  if (!apiKey) {
    throw new Error('Missing SERPAPI_API_KEY/VITE_SERP_API_KEY. Pass --env-file ../TravioGhana-Store/.env or set env var.');
  }

  const dryRun = has('--dry-run');
  const doSync = has('--sync');
  const pruneStale = has('--prune-stale');
  const outPath = arg('--out');
  const limit = arg('--limit') ? Number(arg('--limit')) : null;
  const minScore = arg('--min-score') ? Number(arg('--min-score')) : 0.55;

  const skipExisting = has('--skip-existing');
  let existingSlugs = new Set();
  if (skipExisting) {
    const existing = await prisma.restaurantVenueExternalStat.findMany({
      where: { source: 'GOOGLE' },
      select: { venue: { select: { slug: true } } },
    });
    existingSlugs = new Set(existing.map((r) => r.venue?.slug).filter(Boolean));
  }

  const where = { status: 'ACTIVE' };
  let venues = await prisma.restaurantVenue.findMany({
    where,
    select: { id: true, slug: true, name: true, city: true, region: true },
    orderBy: [{ city: 'asc' }, { name: 'asc' }],
  });
  if (skipExisting) venues = venues.filter((v) => !existingSlugs.has(v.slug));
  if (limit) venues = venues.slice(0, limit);

  logger.info(`[SerpApi] Fetching Google Maps ratings for ${venues.length} venues (minScore=${minScore})`);
  const products = [];
  const unmatched = [];
  const failures = [];

  for (let i = 0; i < venues.length; i++) {
    const venue = venues[i];
    try {
      const row = await searchGoogleMaps({ venue, apiKey });
      if (!row || row.matchScore < minScore) {
        unmatched.push({ venueSlug: venue.slug, name: venue.name, city: venue.city, reason: row ? `low-score:${row.matchScore}:${row.matchedTitle}` : 'no-match' });
        continue;
      }
      delete row.matchScore;
      delete row.matchedTitle;
      products.push(row);
      logger.info(`[SerpApi] ${i + 1}/${venues.length} ${venue.slug}: ${row.rating} (${row.reviewCount})`);
    } catch (err) {
      failures.push({ venueSlug: venue.slug, reason: err.message });
      logger.warn(`[SerpApi] ${venue.slug}: ${err.message}`);
    }
    // small delay to be polite
    await new Promise((r) => setTimeout(r, 250));
  }

  const payload = {
    generatedAt: new Date().toISOString(),
    source: 'GOOGLE',
    via: 'serpapi-google-maps',
    products,
    unmatched,
    failures,
  };

  if (outPath) {
    const resolved = path.resolve(process.cwd(), outPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, JSON.stringify(payload, null, 2));
    logger.info(`[SerpApi] Wrote ${products.length} rows to ${resolved}`);
  }

  if (doSync) {
    const summary = await syncRestaurantExternalReviewStats({ products, dryRun, pruneStale });
    logger.info(`[SerpApi] sync${dryRun ? ' (dry-run)' : ''} matched=${summary.matched} venues=${summary.venues} recomputed=${summary.recomputed || 0} staleDeleted=${summary.staleDeleted || 0} pruneStale=${pruneStale}`);
  }

  if (!outPath && !doSync) {
    console.log(JSON.stringify(payload, null, 2));
  }

  console.log(`[SerpApi] done products=${products.length} unmatched=${unmatched.length} failures=${failures.length}`);
}

main()
  .catch((err) => {
    logger.error(`[SerpApi] Failed: ${err.message}`);
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => {});
    process.exit(process.exitCode || 0);
  });
