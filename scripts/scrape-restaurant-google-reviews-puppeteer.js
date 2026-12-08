#!/usr/bin/env node
/**
 * Scrape actual Google Maps review texts via Puppeteer (no API key, no SerpApi).
 * Best-effort: Google Maps DOM changes often; run headed if blocked.
 *
 *   NODE_PATH=../Expedition-Go-Lite/node_modules node scripts/scrape-restaurant-google-reviews-puppeteer.js --limit 10
 *   REVIEWS_HEADLESS=0 ... (headed)
 *   Supports REVIEWS_PROXY_SERVER/USERNAME/PASSWORD.
 */
const fs = require('fs');
const path = require('path');
const prisma = require('../src/core/services/prismaClient');
const logger = require('../src/core/services/logger');

const OUT = process.env.REVIEWS_OUTPUT || path.join(__dirname, '..', 'data', 'restaurantGoogleReviews.json');
const HEADLESS = process.env.REVIEWS_HEADLESS !== '0';
const PROXY_SERVER = process.env.REVIEWS_PROXY_SERVER || '';
const PROXY_USERNAME = process.env.REVIEWS_PROXY_USERNAME || '';
const PROXY_PASSWORD = process.env.REVIEWS_PROXY_PASSWORD || '';

function sleep(ms){ return new Promise(r=>setTimeout(r, ms)); }
function arg(name){ const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i+1] : null; }
function hashString(str){ return require('crypto').createHash('md5').update(String(str)).digest('hex').slice(0,12); }
function normalizeDate(input){ if(!input) return null; const d=new Date(input); return isNaN(d.getTime()) ? String(input) : d.toISOString(); }

async function scrapePlaceReviews(page, target, maxReviews) {
  const url = target.productUrl || `https://www.google.com/maps/place/?q=place_id:${target.placeId}`;
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(3500);

  // Accept consent if present
  try {
    const consentSelectors = ['button[aria-label*="Accept all"]','button[aria-label*="Accept"]','form[action*="consent"] button'];
    for (const sel of consentSelectors) {
      const btn = await page.$(sel);
      if (btn) { await btn.click().catch(()=>{}); await sleep(1500); break; }
    }
  } catch {}

  // Open Reviews tab
  try {
    const clicked = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button,[role="tab"]'));
      const r = btns.find(b => /reviews/i.test(b.textContent || '') || /reviews/i.test(b.getAttribute('aria-label') || ''));
      if (r) { r.click(); return true; }
      return false;
    });
    if (clicked) await sleep(2500);
  } catch {}

  // Scroll reviews panel
  for (let i = 0; i < 6; i++) {
    await page.evaluate(() => {
      const cands = Array.from(document.querySelectorAll('div'));
      const panel = cands.find(d => {
        const st = getComputedStyle(d);
        return (st.overflowY === 'auto' || st.overflowY === 'scroll') && d.scrollHeight > d.clientHeight + 200 && d.clientHeight > 200;
      });
      if (panel) panel.scrollTop = panel.scrollHeight;
      else window.scrollBy(0, 1200);
    }).catch(()=>{});
    await sleep(1200);
  }

  const reviews = await page.evaluate((max) => {
    const out = [];
    // Common Google Maps review card selectors (best-effort)
    const cards = Array.from(document.querySelectorAll('[data-review-id], .jftiEf, div[jslog*="review"]'));
    const seen = new Set();
    for (const card of cards) {
      if (out.length >= max) break;
      const textEl = card.querySelector('.wiI7pd, [data-expandable-section], span[lang]');
      const text = (textEl?.innerText || textEl?.textContent || '').trim();
      if (!text) continue;
      const authorEl = card.querySelector('.d4r55, .WNxzHc, button[aria-label]');
      const author = (authorEl?.innerText || authorEl?.getAttribute('aria-label') || '').trim().replace(/^Photo from /,'');
      const ratingEl = card.querySelector('[aria-label*="star"], [aria-label*="stars"]');
      const ratingLabel = ratingEl?.getAttribute('aria-label') || '';
      const rm = ratingLabel.match(/(\d(?:\.\d)?)/);
      const rating = rm ? Number(rm[1]) : null;
      const dateEl = card.querySelector('.rsqaWe, .DU9Pgb span');
      const date = (dateEl?.textContent || '').trim();
      const key = author + '|' + text.slice(0, 80);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ reviewerName: author || 'Google user', rating, text, date });
    }
    return out;
  }, maxReviews);

  return reviews.map((r) => ({
    id: `g_${hashString(target.venueSlug + (r.reviewerName||'') + (r.text||'').slice(0,100) + (r.date||''))}`,
    source: 'GOOGLE',
    venueSlug: target.venueSlug,
    venueName: target.name,
    city: target.city,
    reviewerName: r.reviewerName || 'Google user',
    reviewerAvatar: null,
    rating: r.rating,
    title: null,
    text: r.text,
    textTruncated: r.text.length > 200 ? r.text.slice(0,197) + '...' : r.text,
    date: normalizeDate(r.date),
    originalDate: r.date || null,
    productId: target.placeId,
    productUrl: url,
  }));
}

async function main() {
  const limit = arg('--limit') ? Number(arg('--limit')) : 10;
  const maxReviews = arg('--max-reviews') ? Number(arg('--max-reviews')) : 20;

  const stats = await prisma.restaurantVenueExternalStat.findMany({
    where: { source: 'GOOGLE' },
    select: { productUrl:true, productId:true, venue:{select:{slug:true,name:true,city:true}} },
  });
  const targets = stats.map(s => {
    const m = String(s.productUrl || '').match(/place_id:([^&]+)/);
    const placeId = s.productId || (m ? m[1] : null);
    return placeId ? { venueSlug:s.venue.slug, name:s.venue.name, city:s.venue.city, placeId, productUrl:s.productUrl } : null;
  }).filter(Boolean).slice(0, limit);

  let puppeteer; try { puppeteer=require('puppeteer'); } catch { puppeteer=require(path.join(process.cwd(),'../Expedition-Go-Lite/node_modules/puppeteer')); }
  const launchArgs = ['--no-sandbox','--disable-setuid-sandbox','--disable-blink-features=AutomationControlled','--disable-dev-shm-usage','--lang=en-US,en'];
  if (PROXY_SERVER) launchArgs.push(`--proxy-server=${PROXY_SERVER}`);
  console.log(`Launching browser... (${HEADLESS ? 'headless' : 'headed'}${PROXY_SERVER ? ', via proxy' : ''})`);
  const browser = await puppeteer.launch({ headless: HEADLESS, args: launchArgs });

  const page = await browser.newPage();
  if (PROXY_SERVER && PROXY_USERNAME && PROXY_PASSWORD) {
    await page.authenticate({ username: PROXY_USERNAME, password: PROXY_PASSWORD });
  }
  await page.setViewport({ width: 1360, height: 900 });
  await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
  await page.evaluateOnNewDocument(() => { Object.defineProperty(navigator, 'webdriver', { get: () => false }); });

  const all = []; const failures = [];
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    console.log(`[Google] ${i+1}/${targets.length} ${t.venueSlug}`);
    try {
      const reviews = await scrapePlaceReviews(page, t, maxReviews);
      all.push(...reviews);
      console.log(`  -> ${reviews.length} reviews`);
    } catch (err) {
      failures.push({ venueSlug: t.venueSlug, reason: err.message });
      console.log(`  ERROR ${err.message}`);
    }
    await sleep(1500);
  }
  await browser.close();

  const payload = { generatedAt: new Date().toISOString(), source: 'google-maps-puppeteer', stats: { venues: targets.length, reviews: all.length, failures: failures.length }, reviews: all, failures };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(payload, null, 2));
  console.log(`[Done] venues=${targets.length} reviews=${all.length} failures=${failures.length} -> ${OUT}`);
}

main().catch(e => { console.error(e); process.exitCode = 1; }).finally(async () => { await prisma.$disconnect().catch(()=>{}); process.exit(process.exitCode || 0); });
