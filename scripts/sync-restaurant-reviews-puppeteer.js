#!/usr/bin/env node
/**
 * Scrape restaurant review totals (TripAdvisor / Google Maps) with Puppeteer.
 * Same method as Expedition-Go-Lite/scripts/sync-reviews.cjs, but for restaurants.
 *
 * Input: data/restaurantReviewSources.json (or --file)
 *   { "venues": [ { "venueSlug": "...", "tripadvisorUrl": "...", "googleMapsUrl": "..." } ] }
 *
 * Output: data/restaurantExternalReviews.json (same format the backfill ingests)
 *
 *   node scripts/sync-restaurant-reviews-puppeteer.js --dry-run
 *   node scripts/sync-restaurant-reviews-puppeteer.js --sync
 *   REVIEWS_HEADLESS=0 node scripts/sync-restaurant-reviews-puppeteer.js --only=ta
 */

const fs = require('fs');
const path = require('path');

const ONLY = (process.env.REVIEWS_ONLY || (process.argv.includes('--only=ta') ? 'ta' : process.argv.includes('--only=google') ? 'google' : '')).toLowerCase();
const HEADLESS = process.env.REVIEWS_HEADLESS !== '0';
const OUT = process.env.REVIEWS_OUTPUT || (process.argv.includes('--discover-missing-google')
  ? path.join(__dirname, '..', 'data', 'restaurantExternalReviews-puppeteer-discovered.json')
  : path.join(__dirname, '..', 'data', 'restaurantExternalReviews.json'));
const SOURCES = process.env.RESTAURANT_REVIEW_SOURCES_FILE || path.join(__dirname, '..', 'data', 'restaurantReviewSources.json');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function toInt(v) { const n = parseInt(String(v ?? '').replace(/[^0-9]/g, ''), 10); return Number.isFinite(n) ? n : null; }

function parseTripAdvisorHeader(text) {
  if (!text) return { rating: null, reviewCount: null };
  let reviewCount = null;
  let rating = null;
  const badge = text.match(/([\d.]+)\s*\(([\d,]+)\s+reviews?\)/i);
  if (badge) { rating = Number(badge[1]); reviewCount = toInt(badge[2]); }
  if (reviewCount == null) {
    const m = text.match(/of 5 bubbles\s*\(([\d,]+)\s+reviews?\)/i);
    if (m) reviewCount = toInt(m[1]);
  }
  if (rating == null) {
    const m = text.match(/([\d.]+)\s+of 5 bubbles/i);
    if (m) rating = Number(m[1]);
  }
  return { rating: rating != null && Number.isFinite(rating) ? rating : null, reviewCount };
}

function parseGoogleMapsHeader(text) {
  if (!text) return { rating: null, reviewCount: null };
  // Common patterns: "4.4 (2,843 reviews)", "4.4 stars 2,843 Reviews", or "4.7(352)"
  let m = text.match(/([\d.]+)\s*\(?([\d,]+)\s+reviews?\)?/i);
  if (!m) m = text.match(/([\d.]+)\s*stars?\s*([\d,]+)\s*reviews?/i);
  if (!m) {
    // Compact Google Maps format: 4.7(352) or 4.7(1.2K)
    const m2 = text.match(/([1-5]\.\d)\s*\(\s*([\d,.]+)\s*([KkMm])?\s*\)/);
    if (m2) {
      let count = parseFloat(String(m2[2]).replace(/,/g, ''));
      const suffix = (m2[3] || '').toUpperCase();
      if (suffix === 'K') count = Math.round(count * 1000);
      if (suffix === 'M') count = Math.round(count * 1000000);
      return { rating: Number(m2[1]), reviewCount: Number.isFinite(count) ? Math.round(count) : null };
    }
  }
  if (!m) return { rating: null, reviewCount: null };
  return { rating: Number(m[1]), reviewCount: toInt(m[2]) };
}

async function acceptCookies(page) {
  const selectors = ['#onetrust-accept-btn-handler', 'button[id*="accept"]', 'button[aria-label*="Accept"]'];
  for (const sel of selectors) {
    try {
      const el = await page.$(sel);
      if (el) { await el.click(); await sleep(500); return; }
    } catch {}
  }
}

async function scrapeTripAdvisor(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(2500);
  await acceptCookies(page);
  await sleep(1000);
  const text = await page.evaluate(() => document.body.innerText || '');
  const header = parseTripAdvisorHeader(text);
  const productId = (url.match(/-d(\d+)-/) || [])[1] || null;
  return { ...header, productId, productUrl: url };
}

async function scrapeGoogleMaps(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(3000);
  await acceptCookies(page);
  await sleep(1500);
  const text = await page.evaluate(() => document.body.innerText || '');
  const header = parseGoogleMapsHeader(text);
  const placeUrl = await page.evaluate(() => location.href);
  const placeIdMatch = placeUrl.match(/place_id:([^&/]+)/) || placeUrl.match(/!1s([^!]+)/);
  return { ...header, productId: placeIdMatch ? placeIdMatch[1] : null, productUrl: placeUrl || url };
}

function normalizeName(s) {
  return String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
}
function nameScore(a, b) {
  const aa = normalizeName(a), bb = normalizeName(b);
  if (!aa || !bb) return 0;
  if (aa === bb) return 1;
  const aaFlat = aa.replace(/\s+/g, '');
  const bbFlat = bb.replace(/\s+/g, '');
  if (aaFlat && bbFlat && (aaFlat === bbFlat || aaFlat.includes(bbFlat) || bbFlat.includes(aaFlat))) return 0.94;
  if (bb.includes(aa) || aa.includes(bb)) return 0.92;
  const at = new Set(aa.split(' ').filter(t=>t.length>2));
  const bt = new Set(bb.split(' ').filter(t=>t.length>2));
  if (!at.size || !bt.size) return 0;
  let overlap = 0; for (const t of at) if (bt.has(t)) overlap++;
  return overlap / Math.max(at.size, bt.size);
}

async function discoverAndScrapeGoogle(page, venue) {
  const q = `${venue.name} ${venue.city || ''} Ghana restaurant`;
  const url = `https://www.google.com/maps/search/${encodeURIComponent(q)}`;
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(3000);
  await acceptCookies(page);
  await sleep(2000);

  // If Maps resolved directly to a place page, parse it.
  const direct = await page.evaluate(() => {
    const text = document.body.innerText || '';
    const aria = document.querySelector('h1')?.textContent?.trim() || '';
    return { text, aria, href: location.href };
  });
  const directHeader = parseGoogleMapsHeader(direct.text);
  if (directHeader.rating && directHeader.reviewCount && direct.aria) {
    const score = nameScore(venue.name, direct.aria);
    if (score >= 0.65) {
      return { ...directHeader, productId: null, productUrl: direct.href, matchedTitle: direct.aria, matchScore: score };
    }
  }

  // Otherwise pick best matching result from the side panel.
  const candidates = await page.evaluate(() => {
    return Array.from(document.querySelectorAll('a[href*="/maps/place/"]')).map(a => {
      const card = a.closest('div[jsaction]') || a.parentElement;
      const text = (card?.innerText || a.getAttribute('aria-label') || '').trim();
      return { href: a.href, text: text.slice(0, 300), aria: a.getAttribute('aria-label') || '' };
    }).slice(0, 10);
  });

  let best = null; let bestScore = 0;
  for (const c of candidates) {
    const title = c.aria || c.text.split('\n')[0] || '';
    const score = nameScore(venue.name, title);
    if (score > bestScore) { best = { ...c, title }; bestScore = score; }
  }
  if (!best || bestScore < 0.65) return null;

  await page.goto(best.href, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(2500);
  const place = await page.evaluate(() => ({ text: document.body.innerText || '', href: location.href, aria: document.querySelector('h1')?.textContent?.trim() || '' }));
  const header = parseGoogleMapsHeader(place.text);
  if (!header.rating || !header.reviewCount) return null;
  return { ...header, productId: null, productUrl: place.href, matchedTitle: place.aria || best.title, matchScore: bestScore };
}

async function main() {
  const discoverMissingGoogle = process.argv.includes('--discover-missing-google');
  let venues = [];
  let prisma = null;

  if (discoverMissingGoogle) {
    prisma = require('../src/core/services/prismaClient');
    const limit = process.argv.includes('--limit') ? Number(process.argv[process.argv.indexOf('--limit') + 1]) : null;
    const existing = await prisma.restaurantVenueExternalStat.findMany({ where: { source: 'GOOGLE' }, select: { venue: { select: { slug: true } } } });
    const existingSlugs = new Set(existing.map((r) => r.venue?.slug).filter(Boolean));
    const all = await prisma.restaurantVenue.findMany({
      where: { status: 'ACTIVE' },
      select: { slug: true, name: true, city: true },
      orderBy: [{ city: 'asc' }, { name: 'asc' }],
    });
    venues = all.filter((v) => !existingSlugs.has(v.slug)).map((v) => ({ venueSlug: v.slug, name: v.name, city: v.city }));
    if (limit) venues = venues.slice(0, limit);
    console.log(`[Scrape] discover-missing-google: ${venues.length} venues to scrape`);
  } else {
    if (!fs.existsSync(SOURCES)) {
      throw new Error(`Sources file not found: ${SOURCES}. Create it with { "venues": [ { "venueSlug": "...", "tripadvisorUrl": "...", "googleMapsUrl": "..." } ] }`);
    }
    const raw = JSON.parse(fs.readFileSync(SOURCES, 'utf8'));
    venues = Array.isArray(raw.venues) ? raw.venues : Array.isArray(raw) ? raw : [];
    if (venues.length === 0) throw new Error('No venues in sources file');
  }

  let puppeteer;
  try { puppeteer = require('puppeteer'); }
  catch { throw new Error('puppeteer is required. Run: npm install puppeteer'); }

  const browser = await puppeteer.launch({
    headless: HEADLESS,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1360, height: 900 });
  await page.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');

  const products = [];
  const failures = [];

  for (const venue of venues) {
    const slug = venue.venueSlug || venue.slug;
    if (!slug) { failures.push({ reason: 'missing-venueSlug', venue }); continue; }

    if (venue.tripadvisorUrl && ONLY !== 'google') {
      try {
        const r = await scrapeTripAdvisor(page, venue.tripadvisorUrl);
        if (r.rating && r.reviewCount) {
          products.push({ source: 'TRIPADVISOR', venueSlug: slug, rating: r.rating, reviewCount: r.reviewCount, productId: r.productId, productUrl: r.productUrl });
          console.log(`[TA] ${slug}: ${r.rating} (${r.reviewCount})`);
        } else {
          failures.push({ venueSlug: slug, source: 'TRIPADVISOR', reason: 'no-header-totals', url: venue.tripadvisorUrl });
          console.log(`[TA] ${slug}: no totals found`);
        }
      } catch (e) {
        failures.push({ venueSlug: slug, source: 'TRIPADVISOR', reason: e.message, url: venue.tripadvisorUrl });
        console.log(`[TA] ${slug}: ERROR ${e.message}`);
      }
      await sleep(2000);
    }

    if (venue.googleMapsUrl && ONLY !== 'ta') {
      try {
        const r = await scrapeGoogleMaps(page, venue.googleMapsUrl);
        if (r.rating && r.reviewCount) {
          products.push({ source: 'GOOGLE', venueSlug: slug, rating: r.rating, reviewCount: r.reviewCount, productId: r.productId, productUrl: r.productUrl });
          console.log(`[GOOGLE] ${slug}: ${r.rating} (${r.reviewCount})`);
        } else {
          failures.push({ venueSlug: slug, source: 'GOOGLE', reason: 'no-header-totals', url: venue.googleMapsUrl });
          console.log(`[GOOGLE] ${slug}: no totals found`);
        }
      } catch (e) {
        failures.push({ venueSlug: slug, source: 'GOOGLE', reason: e.message, url: venue.googleMapsUrl });
        console.log(`[GOOGLE] ${slug}: ERROR ${e.message}`);
      }
      await sleep(2000);
    } else if (discoverMissingGoogle && ONLY !== 'ta') {
      try {
        const r = await discoverAndScrapeGoogle(page, venue);
        if (r && r.rating && r.reviewCount) {
          products.push({ source: 'GOOGLE', venueSlug: slug, rating: r.rating, reviewCount: r.reviewCount, productId: r.productId, productUrl: r.productUrl });
          console.log(`[GOOGLE] ${slug}: ${r.rating} (${r.reviewCount}) <- ${r.matchedTitle || ''}`);
        } else {
          failures.push({ venueSlug: slug, source: 'GOOGLE', reason: 'no-match-or-no-totals' });
          console.log(`[GOOGLE] ${slug}: no match`);
        }
      } catch (e) {
        failures.push({ venueSlug: slug, source: 'GOOGLE', reason: e.message });
        console.log(`[GOOGLE] ${slug}: ERROR ${e.message}`);
      }
      await sleep(1500);
    }
  }

  await browser.close();

  const payload = { generatedAt: new Date().toISOString(), source: 'puppeteer-scrape', products, failures };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(payload, null, 2));
  console.log(`[Scrape] wrote ${products.length} products, ${failures.length} failures -> ${OUT}`);

  if (process.argv.includes('--sync')) {
    const { syncRestaurantExternalReviewStats } = require('../src/core/services/restaurantExternalReviewStats');
    const summary = await syncRestaurantExternalReviewStats({ products, dryRun: process.argv.includes('--dry-run'), pruneStale: process.argv.includes('--prune-stale') });
    console.log(`[Scrape] sync matched=${summary.matched} venues=${summary.venues} recomputed=${summary.recomputed || 0} staleDeleted=${summary.staleDeleted || 0}`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
