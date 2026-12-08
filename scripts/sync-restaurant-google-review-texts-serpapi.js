#!/usr/bin/env node
/**
 * Fetch actual Google Maps review texts via SerpApi (google_maps_reviews engine).
 * No Google Places API key. Uses SERPAPI_API_KEY / VITE_SERP_API_KEY.
 *
 * NOTE: SerpApi has quota limits. Free/low plans are throttled (e.g. 250/hr).
 *
 *   SERPAPI_API_KEY=... node scripts/sync-restaurant-google-review-texts-serpapi.js --limit 10 --out data/restaurantGoogleReviews.json
 *   node scripts/sync-restaurant-google-review-texts-serpapi.js --limit 10 --env-file ../TravioGhana-Store/.env --out data/restaurantGoogleReviews.json
 */
const fs = require('fs');
const path = require('path');
const prisma = require('../src/core/services/prismaClient');
const logger = require('../src/core/services/logger');

const ENDPOINT = 'https://serpapi.com/search.json';
function arg(name){const i=process.argv.indexOf(name); return i>=0?process.argv[i+1]:null;}
function has(name){return process.argv.includes(name);}

function readKeyFromEnvFile(file){
  if(!file) return '';
  const resolved=path.resolve(process.cwd(),file);
  if(!fs.existsSync(resolved)) return '';
  for(const line of fs.readFileSync(resolved,'utf8').split(/\r?\n/)){
    const m=line.match(/^\s*(?:VITE_)?SERPAPI_API_KEY\s*=\s*(.*)\s*$/) || line.match(/^\s*VITE_SERP_API_KEY\s*=\s*(.*)\s*$/);
    if(m) return m[1].trim().replace(/^['"]|['"]$/g,'');
  }
  return '';
}
function getApiKey(){
  return process.env.SERPAPI_API_KEY || process.env.VITE_SERP_API_KEY || readKeyFromEnvFile(arg('--env-file')) || readKeyFromEnvFile('../TravioGhana-Store/.env') || '';
}
function normalizeDate(input){
  if(!input) return null;
  const d=new Date(input); return isNaN(d.getTime()) ? String(input) : d.toISOString();
}

async function fetchReviews({placeId, apiKey, num=20}){
  const url=new URL(ENDPOINT);
  url.searchParams.set('engine','google_maps_reviews');
  url.searchParams.set('place_id', placeId);
  url.searchParams.set('hl','en');
  url.searchParams.set('sort_by','newestFirst');
  url.searchParams.set('api_key', apiKey);
  const res = await fetch(url,{signal:AbortSignal.timeout(30000)});
  if(!res.ok){ const text=await res.text().catch(()=> ''); throw new Error(`SerpApi ${res.status}: ${text.slice(0,180)}`); }
  const data=await res.json();
  if(data.error) throw new Error(`SerpApi error: ${data.error}`);
  return Array.isArray(data.reviews) ? data.reviews : [];
}

async function main(){
  const apiKey=getApiKey();
  if(!apiKey) throw new Error('Missing SERPAPI_API_KEY/VITE_SERP_API_KEY. Pass --env-file or set env var.');
  const limit = arg('--limit') ? Number(arg('--limit')) : 10;
  const outPath = arg('--out') || path.join(__dirname,'..','data','restaurantGoogleReviews.json');

  // Venues with google place_id from external stats
  const stats = await prisma.restaurantVenueExternalStat.findMany({
    where: { source: 'GOOGLE' },
    select: { productUrl:true, productId:true, venue:{select:{slug:true,name:true,city:true}} },
  });
  // Prefer productId as place_id, else extract from URL
  const targets = stats.map(s=>{
    const placeIdMatch = String(s.productUrl || '').match(/place_id:([^&]+)/);
    const placeId = s.productId || (placeIdMatch ? placeIdMatch[1] : null);
    return placeId ? { venueSlug:s.venue.slug, name:s.venue.name, city:s.venue.city, placeId, productUrl:s.productUrl } : null;
  }).filter(Boolean).slice(0, limit);

  logger.info(`[GoogleReviews] Fetching review texts for ${targets.length} venues`);
  const all=[]; const failures=[]; const products=[];
  for(let i=0;i<targets.length;i++){
    const t=targets[i];
    try{
      const rows = await fetchReviews({placeId:t.placeId, apiKey});
      for(const r of rows){
        const text = r.snippet || r.text || r.review || '';
        if(!text.trim()) continue;
        all.push({
          id: r.review_id ? `g_${r.review_id}` : `g_${require('crypto').createHash('md5').update(t.venueSlug+text.slice(0,80)+(r.iso_date||'')).digest('hex').slice(0,12)}`,
          source: 'GOOGLE',
          venueSlug: t.venueSlug,
          venueName: t.name,
          city: t.city,
          reviewerName: r.user?.name || r.author_title || 'Google user',
          reviewerAvatar: r.user?.thumbnail || null,
          rating: Number(r.rating) || 0,
          title: null,
          text,
          textTruncated: text.length>200 ? text.slice(0,197)+'...' : text,
          date: normalizeDate(r.iso_date || r.iso_date_of_last_edit),
          originalDate: r.date || r.iso_date || null,
          productId: t.placeId,
          productUrl: t.productUrl || `https://www.google.com/maps/place/?q=place_id:${t.placeId}`,
        });
      }
      products.push({source:'GOOGLE', venueSlug:t.venueSlug, productId:t.placeId, productUrl:t.productUrl, fetchedReviews:rows.length});
      logger.info(`[GoogleReviews] ${i+1}/${targets.length} ${t.venueSlug}: ${rows.length} reviews`);
    } catch(err){
      failures.push({venueSlug:t.venueSlug, placeId:t.placeId, reason:err.message});
      logger.warn(`[GoogleReviews] ${t.venueSlug}: ${err.message}`);
    }
    await new Promise(r=>setTimeout(r,300));
  }

  const payload={generatedAt:new Date().toISOString(), source:'google-maps-reviews-serpapi', stats:{venues:targets.length,reviews:all.length,failures:failures.length}, products, reviews:all, failures};
  fs.mkdirSync(path.dirname(outPath),{recursive:true});
  fs.writeFileSync(outPath, JSON.stringify(payload,null,2));
  console.log(`[GoogleReviews] done venues=${targets.length} reviews=${all.length} failures=${failures.length} -> ${outPath}`);
}

main().catch(e=>{console.error(e.message); process.exitCode=1;}).finally(async()=>{await prisma.$disconnect().catch(()=>{}); process.exit(process.exitCode||0);});
