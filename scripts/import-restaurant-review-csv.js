#!/usr/bin/env node
/**
 * Convert Ghana-Restaurant-Review-URLs.csv into the restaurant external review
 * dataset format, then optionally sync.
 *
 *   node scripts/import-restaurant-review-csv.js "/path/to/Ghana-Restaurant-Review-URLs.csv" --out data/restaurantExternalReviews-from-csv.json
 *   node scripts/import-restaurant-review-csv.js "/path/to/Ghana-Restaurant-Review-URLs.csv" --sync
 */

const fs = require('fs');
const path = require('path');
const prisma = require('../src/core/services/prismaClient');
const logger = require('../src/core/services/logger');
const { syncRestaurantExternalReviewStats } = require('../src/core/services/restaurantExternalReviewStats');

function arg(name) { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : null; }
function has(name) { return process.argv.includes(name); }

function parseCsv(text) {
  // Simple CSV parser handling quotes. Good enough for this file.
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  text = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1];
    if (inQuotes) {
      if (c === '"' && next === '"') { field += '"'; i++; }
      else if (c === '"') { inQuotes = false; }
      else { field += c; }
    } else {
      if (c === '"') inQuotes = true;
      else if (c === ',') { row.push(field); field = ''; }
      else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
      else if (c === '\r') { /* skip */ }
      else { field += c; }
    }
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  const [header, ...data] = rows;
  return data.filter(r => r.some(v => String(v).trim())).map(r => {
    const obj = {};
    header.forEach((h, i) => { obj[String(h || '').trim()] = String(r[i] || '').trim(); });
    return obj;
  });
}

function slugify(s) {
  return String(s || '')
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
}

function normalizeName(s) {
  return String(s || '')
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function extractPlaceId(url) {
  const m = String(url || '').match(/place_id:([^&\s]+)/);
  return m ? m[1] : null;
}

function toNum(v) {
  const n = Number(String(v || '').replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

async function main() {
  const file = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : arg('--file');
  if (!file) throw new Error('Usage: node scripts/import-restaurant-review-csv.js <file.csv> [--out out.json] [--sync] [--dry-run]');
  const outPath = arg('--out');
  const doSync = has('--sync');
  const dryRun = has('--dry-run');
  const pruneStale = has('--prune-stale'); // default false (safe)

  const csv = fs.readFileSync(path.resolve(file), 'utf8');
  const rows = parseCsv(csv);
  logger.info(`[CSV] rows=${rows.length}`);

  const venues = await prisma.restaurantVenue.findMany({
    select: { id: true, slug: true, name: true, city: true, googlePlaceId: true, region: true },
  });
  const bySlug = new Map();
  const byNameCity = new Map();
  const byPlaceId = new Map();
  for (const v of venues) {
    if (v.slug) bySlug.set(v.slug, v);
    const k = normalizeName(v.name) + '|' + normalizeName(v.city || '');
    if (!byNameCity.has(k)) byNameCity.set(k, v);
    if (v.googlePlaceId) byPlaceId.set(v.googlePlaceId, v);
  }

  const products = [];
  const unmatched = [];
  let matchedRows = 0;

  for (const row of rows) {
    const name = row['Restaurant'];
    const city = row['City'];
    const googleUrl = row['Google Maps direct place URL'];
    const googlePlaceId = extractPlaceId(googleUrl);
    const taUrl = row['Tripadvisor listing URL'];
    const taRating = toNum(row['Tripadvisor rating']);
    const taCount = toNum(row['Tripadvisor review count']);
    const gRating = toNum(row['Google rating']);
    const gCount = toNum(row['Google rating count']);
    const gReviewsUrl = row['Google reviews URL'];

    // Resolve venue
    let venue = null;
    if (googlePlaceId && byPlaceId.has(googlePlaceId)) venue = byPlaceId.get(googlePlaceId);
    if (!venue) {
      const slug = slugify(`${name} ${city}`);
      if (bySlug.has(slug)) venue = bySlug.get(slug);
    }
    if (!venue) {
      const k = normalizeName(name) + '|' + normalizeName(city || '');
      if (byNameCity.has(k)) venue = byNameCity.get(k);
    }
    if (!venue) {
      // Try without city suffix variations (some names already include location)
      const slug2 = slugify(name);
      if (bySlug.has(slug2)) venue = bySlug.get(slug2);
    }

    if (!venue) {
      unmatched.push({ name, city, reason: 'no-venue-match', googlePlaceId, taUrl });
      continue;
    }
    matchedRows++;

    if (googlePlaceId && gRating > 0 && gCount > 0) {
      products.push({
        source: 'GOOGLE',
        venueSlug: venue.slug,
        venueId: venue.id,
        googlePlaceId,
        rating: gRating,
        reviewCount: Math.round(gCount),
        productUrl: googleUrl,
      });
    }
    // Also capture googlePlaceId on the venue if missing? No, don't mutate DB here.

    if (taUrl && taRating > 0 && taCount > 0) {
      const taId = (taUrl.match(/-d(\d+)/) || [])[1] || null;
      products.push({
        source: 'TRIPADVISOR',
        venueSlug: venue.slug,
        venueId: venue.id,
        rating: taRating,
        reviewCount: Math.round(taCount),
        productUrl: taUrl,
        productId: taId,
      });
    }
  }

  // Dedupe products by venueSlug+source+productId (keep highest reviewCount)
  const deduped = [];
  const seen = new Map();
  for (const p of products) {
    const k = `${p.venueSlug}|${p.source}|${p.productId || p.googlePlaceId || ''}`;
    const prev = seen.get(k);
    if (!prev || p.reviewCount > prev.reviewCount) seen.set(k, p);
  }
  for (const p of seen.values()) deduped.push(p);

  const payload = {
    generatedAt: new Date().toISOString(),
    source: 'ghana-restaurant-review-urls-csv',
    products: deduped,
    stats: { csvRows: rows.length, matchedRows, unmatchedRows: unmatched.length, products: deduped.length },
    unmatched: unmatched.slice(0, 200),
  };

  if (outPath) {
    const resolved = path.resolve(outPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, JSON.stringify(payload, null, 2));
    logger.info(`[CSV] wrote ${resolved}`);
  }

  console.log(`[CSV] csvRows=${rows.length} matchedRows=${matchedRows} unmatched=${unmatched.length} products=${deduped.length} (google=${deduped.filter(p=>p.source==='GOOGLE').length} ta=${deduped.filter(p=>p.source==='TRIPADVISOR').length})`);

  if (doSync) {
    const summary = await syncRestaurantExternalReviewStats({ products: deduped, dryRun, pruneStale });
    console.log(`[CSV] sync ${dryRun ? '(dry-run) ' : ''}matched=${summary.matched} venues=${summary.venues} recomputed=${summary.recomputed || 0} staleDeleted=${summary.staleDeleted || 0} pruneStale=${pruneStale} unmatched=${(summary.unmatched||[]).length}`);
  } else if (!outPath) {
    console.log(JSON.stringify(payload).slice(0, 2000));
  }
}

main()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(async () => { await prisma.$disconnect().catch(() => {}); process.exit(process.exitCode || 0); });
