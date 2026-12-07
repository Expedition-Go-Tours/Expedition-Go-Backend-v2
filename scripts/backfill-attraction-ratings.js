#!/usr/bin/env node
/**
 * Backfill Attraction.avgRating from the Tripadvisor business listings.
 *
 * The archive import wrote name/about/images/lat-lng but not the editorial
 * rating, so every rebuilt place has avgRating = null and the rating-driven
 * home sections ("Top Attractions", "Most Loved", "Hidden Gems") are empty.
 * This joins the attractions directory to the Tripadvisor listings by listing
 * id and writes Rating out of 5 into Attraction.avgRating.
 *
 * Usage:
 *   node scripts/backfill-attraction-ratings.js            # dry run
 *   node scripts/backfill-attraction-ratings.js --apply
 */

const path = require('path');
const fs = require('fs');
const dotenv = require('dotenv');
dotenv.config({ path: './.env' });

const prisma = require('../src/core/services/prismaClient');

const ARCHIVE_DIR = process.env.ARCHIVE_DIR
  || '/Users/expediton-gotours/Documents/Default Project/ghana-travel-master';

function parseCsv(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1; } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.length > 1 || row[0] !== '') rows.push(row);
  if (rows.length === 0) return [];
  const header = rows[0];
  return rows.slice(1).map((r) => {
    const obj = {};
    header.forEach((h, i) => { obj[h.trim()] = (r[i] || '').trim(); });
    return obj;
  });
}

async function main() {
  const apply = process.argv.includes('--apply');
  const read = (p) => fs.readFileSync(path.join(ARCHIVE_DIR, p), 'utf8');
  const attractions = parseCsv(read('Directories/Ghana-Attractions-Directory.csv'));
  const funPlaces = parseCsv(read('Directories/Ghana-Fun-Places-Directory.csv'));
  const ta = parseCsv(read('Tripadvisor/Tripadvisor-Business-Listings.csv'));

  const ratingByListingId = new Map();
  for (const t of ta) {
    const id = t['Tripadvisor listing ID'];
    const rating = parseFloat(t['Rating out of 5']);
    if (id && Number.isFinite(rating)) ratingByListingId.set(id, rating);
  }

  // name → { rating } for the 194 researched places.
  const ratingByName = new Map();
  for (const row of [...attractions, ...funPlaces]) {
    const name = row['Attraction'] || row['Place'];
    const listingId = row['Tripadvisor listing ID'];
    if (!name || !listingId || !ratingByListingId.has(listingId)) continue;
    ratingByName.set(name.trim(), ratingByListingId.get(listingId));
  }

  const rows = await prisma.attraction.findMany({ select: { id: true, name: true, avgRating: true } });
  const updates = [];
  for (const r of rows) {
    const rating = ratingByName.get(r.name.trim());
    if (rating == null || (r.avgRating != null && Math.abs(r.avgRating - rating) < 0.001)) continue;
    updates.push({ id: r.id, name: r.name, from: r.avgRating, to: rating });
  }

  console.log(`matched ${ratingByName.size} researched places → ratings`);
  console.log(`${updates.length} of ${rows.length} attractions would update avgRating`);
  for (const u of updates.slice(0, 15)) console.log(`  ${u.name}: ${u.from ?? 'null'} → ${u.to}`);

  if (!apply) { console.log('\n(dry run — pass --apply)'); return; }

  for (const u of updates) {
    await prisma.attraction.update({ where: { id: u.id }, data: { avgRating: u.to } });
  }
  console.log(`\napplied ${updates.length} rating updates`);
}

main()
  .catch((err) => { console.error(`[backfill-attraction-ratings] failed: ${err.message}`); process.exitCode = 1; })
  .finally(async () => { await prisma.$disconnect().catch(() => {}); process.exit(process.exitCode || 0); });
