#!/usr/bin/env node
/**
 * Scrape actual TripAdvisor review texts for restaurants (tours method).
 *   NODE_PATH=../Expedition-Go-Lite/node_modules node scripts/scrape-restaurant-ta-reviews.js --limit 10 --pages 1
 */
const fs = require('fs');
const path = require('path');

const SOURCES = process.env.RESTAURANT_REVIEW_SOURCES_FILE || path.join(__dirname, '..', 'data', 'restaurantReviewSources.json');
const OUT = process.env.REVIEWS_OUTPUT || path.join(__dirname, '..', 'data', 'restaurantExternalReviews-reviews.json');
const HEADLESS = process.env.REVIEWS_HEADLESS !== '0';
const PROXY_SERVER = process.env.REVIEWS_PROXY_SERVER || '';
const PROXY_USERNAME = process.env.REVIEWS_PROXY_USERNAME || '';
const PROXY_PASSWORD = process.env.REVIEWS_PROXY_PASSWORD || '';

function sleep(ms){return new Promise(r=>setTimeout(r,ms));}
function arg(name){const i=process.argv.indexOf(name); return i>=0?process.argv[i+1]:null;}
function has(name){return process.argv.includes(name);}
function hashString(str){return require('crypto').createHash('md5').update(String(str)).digest('hex').slice(0,12);}
function clampRating(r){const n=parseInt(r); if(isNaN(n)) return 5; return Math.max(1,Math.min(5,n));}
function normalizeDate(dateStr){ if(!dateStr) return null; const cleaned = String(dateStr).replace(/^Written\s+/i,'').trim(); const d=new Date(cleaned); return isNaN(d.getTime()) ? cleaned : d.toISOString(); }

function buildTaPageUrl(url, pageNum){
  if(!url || pageNum<=1) return url;
  const offset=(pageNum-1)*10;
  if(/-or\d+-/.test(url)) return url.replace(/-or\d+-/, `-or${offset}-`);
  const replaced = url.replace(/(-d\d+)(-)/, `$1-or${offset}$2`);
  return replaced===url?url:replaced;
}

async function readHeader(page){
  return page.evaluate(()=>{
    const text=document.body.innerText||'';
    const badge=text.match(/([\d.]+)\s*\(([\d,]+)\s+reviews?\)/i);
    let rating=null, reviewCount=null;
    if(badge){ rating=Number(badge[1]); reviewCount=parseInt(badge[2].replace(/,/g,''),10); }
    if(reviewCount==null){ const m=text.match(/of 5 bubbles\s*\(([\d,]+)\s+reviews?\)/i); if(m) reviewCount=parseInt(m[1].replace(/,/g,''),10); }
    if(rating==null){ const m=text.match(/([\d.]+)\s+of 5 bubbles/i); if(m) rating=Number(m[1]); }
    return {rating: (rating!=null && Number.isFinite(rating))?rating:null, reviewCount: Number.isFinite(reviewCount)?reviewCount:null};
  });
}

async function scrapeVenue(page, venue, pages){
  const reviews=[]; const seen=new Set(); let header={rating:null,reviewCount:null};
  const productId=(venue.tripadvisorUrl.match(/-d(\d+)/)||[])[1] || null;
  for(let pageNum=1; pageNum<=pages; pageNum++){
    const pageUrl=buildTaPageUrl(venue.tripadvisorUrl,pageNum);
    console.log(`  [TA] ${venue.venueSlug} page ${pageNum}/${pages}`);
    try{
      await page.goto(pageUrl,{waitUntil:'domcontentloaded',timeout:60000});
      await sleep(3000);
      try { const btn = await page.$('#onetrust-accept-btn-handler'); if(btn){ await btn.click(); await sleep(500);} } catch {}
      await page.waitForSelector('[data-test-target="HR_CC_CARD"]',{timeout:10000}).catch(()=>{});
      if(pageNum===1) header = await readHeader(page);
      const pageReviews = await page.evaluate(()=>{
        const cards=document.querySelectorAll('[data-test-target="HR_CC_CARD"]');
        return Array.from(cards).map(card=>{
          const ratingEl=card.querySelector('[data-automation="bubbleRatingImage"] title');
          const ratingText=ratingEl?.textContent||card.querySelector('[aria-label*="bubbles"]')?.getAttribute('aria-label')||'';
          const ratingMatch=ratingText.match(/(\d+)/);
          const rating=ratingMatch?parseInt(ratingMatch[1]):5;
          const nameEl=card.querySelector('a[href*="/Profile/"] span');
          const reviewerName=nameEl?.textContent?.trim()||'';
          const titleEl=card.querySelector('[data-test-target="review-title"]');
          const title=titleEl?.textContent?.trim()||'';
          const textEl=card.querySelector('.JguWG')||card.querySelector('.fIrGe');
          const text=textEl?.innerText?.trim()||'';
          const headerText=card.querySelector('.ZRBpD')?.innerText||'';
          const dateMatch=headerText.match(/wrote a review\s+([^\n]+)/i);
          const date=dateMatch?dateMatch[1].trim():'';
          const reviewLink=card.querySelector('a[href*="/ShowUserReviews"]')?.getAttribute('href')||'';
          const idMatch=reviewLink.match(/-r(\d+)-/);
          const reviewId=idMatch?`ta-${idMatch[1]}`:null;
          return {externalId:reviewId, reviewerName, rating, title, text, date};
        }).filter(r=>r.reviewerName || r.text);
      });
      const fresh = pageReviews.filter(r=>{
        const id=r.externalId || `ta_${hashString(r.reviewerName+r.title+(r.text||'').slice(0,100))}`;
        return !seen.has(id);
      });
      if(fresh.length===0 && pageNum>1) break;
      for(const r of fresh){
        const id=r.externalId || `ta_${hashString(r.reviewerName+r.title+(r.text||'').slice(0,100))}`;
        seen.add(id);
        if(clampRating(r.rating) <= 1) continue;
        if(!r.text || !r.text.trim()) continue;
        reviews.push({
          id, source:'TRIPADVISOR', venueSlug: venue.venueSlug, venueName: venue.name, city: venue.city,
          reviewerName:r.reviewerName, reviewerAvatar:null, rating:clampRating(r.rating),
          title:r.title||null, text:r.text, textTruncated:r.text.length>200?r.text.slice(0,197)+'...':r.text,
          date: normalizeDate(r.date), originalDate:r.date||null,
          productId, productUrl: venue.tripadvisorUrl,
        });
      }
      if(pageReviews.length === 0) break;
      await sleep(1500);
    } catch(e){
      console.log(`    ERROR ${e.message}`);
      break;
    }
  }
  return { reviews, header, productId };
}

async function main(){
  if(!fs.existsSync(SOURCES)) throw new Error(`Missing ${SOURCES}`);
  const raw=JSON.parse(fs.readFileSync(SOURCES,'utf8'));
  let venues=(Array.isArray(raw.venues)?raw.venues:[]).filter(v=>v.tripadvisorUrl);
  const limit = arg('--limit') ? Number(arg('--limit')) : 10;
  const pages = arg('--pages') ? Number(arg('--pages')) : 1;
  venues = venues.slice(0, limit);

  let puppeteer; try { puppeteer=require('puppeteer'); } catch { puppeteer=require(path.join(process.cwd(),'../Expedition-Go-Lite/node_modules/puppeteer')); }
  const launchArgs = ['--no-sandbox','--disable-setuid-sandbox','--disable-blink-features=AutomationControlled','--disable-dev-shm-usage'];
  if (PROXY_SERVER) launchArgs.push(`--proxy-server=${PROXY_SERVER}`);
  console.log(`Launching browser... (${HEADLESS ? 'headless' : 'headed'}${PROXY_SERVER ? ', via proxy' : ''})`);
  const browser = await puppeteer.launch({ headless: HEADLESS, args: launchArgs });
  const page = await browser.newPage();
  if (PROXY_SERVER && PROXY_USERNAME && PROXY_PASSWORD) {
    await page.authenticate({ username: PROXY_USERNAME, password: PROXY_PASSWORD });
  }
  await page.setViewport({width:1360,height:900});
  await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
  await page.evaluateOnNewDocument(() => { Object.defineProperty(navigator, 'webdriver', { get: () => false }); });

  const all=[]; const products=[];
  for(const v of venues){
    console.log(`[TA] ${v.venueSlug}`);
    const {reviews, header, productId} = await scrapeVenue(page, v, pages);
    all.push(...reviews);
    if(header.rating || header.reviewCount){
      products.push({source:'TRIPADVISOR', venueSlug:v.venueSlug, productId, productUrl:v.tripadvisorUrl, rating:header.rating, reviewCount:header.reviewCount});
    }
    console.log(`  -> ${reviews.length} reviews`);
    await sleep(2000);
  }
  await browser.close();

  const payload={generatedAt:new Date().toISOString(), source:'tripadvisor-puppeteer', stats:{venues:venues.length,reviews:all.length,products:products.length}, products, reviews:all};
  fs.mkdirSync(path.dirname(OUT),{recursive:true});
  fs.writeFileSync(OUT, JSON.stringify(payload,null,2));
  console.log(`[Done] venues=${venues.length} reviews=${all.length} products=${products.length} -> ${OUT}`);
}
main().catch(e=>{console.error(e); process.exit(1);});
