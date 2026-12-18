const GHANA_TOUR_SEO = require('./tourSeo');

/**
 * Lightweight prerender endpoint for SEO.
 *
 * When a bot hits a storefront, its Vercel Edge Middleware proxies the request
 * here as `/api/prerender?url=<path>&host=<storefront host>`. It fetches the
 * page data from the internal API, builds a full HTML page with meta tags,
 * Open Graph, Twitter Cards and JSON-LD structured data, and returns it. No
 * headless browser needed — just API calls + string concatenation.
 *
 * This gives bots (Googlebot, Bingbot, social scrapers) fully rendered HTML
 * with all SEO markup, while users get the fast SPA.
 *
 * Brand-aware: the brand is resolved per REQUEST from `host`, so
 * www.travioghana.com gets Travio Ghana titles, canonicals, social profiles
 * and Ghana catalogue data — never another brand's domain. `host` is optional:
 * requests that omit it (older middleware, direct calls) fall back to
 * Expedition-Go Tours, exactly the behaviour every deployment had before this
 * parameter existed, so shipping this endpoint is safe in any order with the
 * storefront deploys.
 *
 * Failure modes are crawler-safe: an unknown URL answers a real 404, and an
 * upstream hiccup answers a retryable 503 *HTML* page (never JSON), so a bad
 * minute is retried instead of being indexed as a broken page.
 */

const https = require('https');
const http = require('http');

// ── Brands ──────────────────────────────────────────────────────────
// One prerender service backs several storefronts; keys are hosts with the
// leading `www.` stripped, the lookup normalises `www.`/port/origin away.
const BRANDS = {
  travioghana: {
    url: 'https://www.travioghana.com',
    name: 'Travio Ghana',
    // Catalogue namespace for this brand's listing/detail endpoints.
    apiBrand: 'travioghana',
    // Travio Ghana has no X/Twitter profile — omit twitter:site rather than
    // point at another brand's account.
    twitterSite: '',
    logo: { url: 'https://www.travioghana.com/search-logo.png', width: 1254, height: 1254 },
    // Branded 1200x630 social card shipped by the storefront; the Cloudinary
    // hero it replaces was404, so every non-tour page shared a dead card.
    defaultImage: { url: 'https://www.travioghana.com/search-logo.png', width: 1254, height: 1254 },
    sameAs: [
      // No Facebook. This brand has no Facebook page of its own, and the URL
      // that was here was not a near-miss — it was another brand's page.
      //
      // Facebook's /p/ form is `name-slug-<numeric page id>`; the id is
      // authoritative and the name is cosmetic. Both slugs in circulation,
      // /p/Travio Ghana-Tours-LTD-61567042001418/ and
      // /p/Expedition-Go-Tours-LTD-61567042001418/, carry the same id and
      // both serve the page titled "Expedition Go Tours LTD | Accra".
      //
      // So `sameAs` was asserting that Travio Ghana and Expedition Go Tours
      // LTD are the same entity — the exact failure these lists were rebuilt
      // to fix, where the site named the Expedition-Go Instagram handle in
      // three places. Unlike the Instagram handle this one is settled rather
      // than taken on trust: Facebook server-renders the real page title, so
      // it was checked rather than assumed.
      //
      // A wrong sameAs is worse than a missing one. An absent profile is an
      // absence; this is a falsehood in the one field a knowledge panel acts
      // on, which risks merging the two brands. The storefront still links the
      // page in its footer, which is honest — a link to a page the business
      // controls is not a claim of ownership.
      //
      // To restore it, create a real Travio Ghana page and add it to both this
      // list and src/lib/brandSocial.ts. The two ends drift otherwise.
      //
      // The Expedition-Go brand below does keep a Facebook URL, and that one
      // verifies: facebook.com/expeditiongo resolves to its own page, titled
      // "Expedition Go", distinct from the Tours LTD page.
      'https://www.instagram.com/travioghana',
      'https://www.tiktok.com/@travio.ghana',
      'https://www.youtube.com/@TravioGhana',
    ],
  },
  expedition: {
    url: 'https://www.expeditiongotours.com',
    name: 'Expedition-Go Tours',
    apiBrand: 'expedition',
    twitterSite: '@ExpeditionGo',
    logo: { url: 'https://www.expeditiongotours.com/logo.png', width: 320, height: 320 },
    // Was a Cloudinary hero that now404s, which left every non-tour page
    // sharing a dead social card.
    defaultImage: { url: 'https://www.expeditiongotours.com/logo.png', width: 320, height: 320 },
    sameAs: ['https://www.facebook.com/expeditiongo', 'https://www.instagram.com/expeditiongo'],
  },
};

const HOST_BRANDS = {
  'travioghana.com': 'travioghana',
  'expeditiongotours.com': 'expedition',
};

/**
 * Default brand for requests that do not identify a storefront. Kept as
 * Expedition-Go Tours (the historical behaviour) and still overridable through
 * SITE_URL / SITE_NAME so existing deployments keep their config-driven host.
 */
const DEFAULT_BRAND = {
  ...BRANDS.expedition,
  url: (process.env.SITE_URL || BRANDS.expedition.url).replace(/\/+$/, ''),
  name: process.env.SITE_NAME || BRANDS.expedition.name,
};

/** Accepts `www.host`, `host:443` or a full origin and returns a bare host. */
function normalizeHost(value) {
  if (!value) return '';
  let v = String(value).trim().toLowerCase();
  const proto = v.indexOf('://');
  if (proto > -1) v = v.slice(proto + 3);
  v = v.split('/')[0].split('?')[0].split(':')[0];
  return v.startsWith('www.') ? v.slice(4) : v;
}

function resolveBrand(req) {
  const raw =
    (req.query && req.query.host) ||
    req.headers['x-forwarded-host'] ||
    req.headers['x-original-host'] ||
    req.headers.host ||
    '';
  const host = normalizeHost(Array.isArray(raw) ? raw[0] : raw);
  const key = host && HOST_BRANDS[host];
  return (key && BRANDS[key]) || DEFAULT_BRAND;
}

/** Every page copies may say `{brand}`; resolved per request. */
function brandify(text, site) {
  return String(text == null ? '' : text).replace(/\{brand\}/g, site.name);
}

class HttpError extends Error {
  constructor(statusCode, url) {
    super(`HTTP ${statusCode} for ${url}`);
    this.name = 'HttpError';
    this.statusCode = statusCode;
  }
}

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.get(url, { timeout: 8000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return fetchJson(res.headers.location).then(resolve, reject);
      }
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        // A non-2xx must NOT resolve to null: the old behaviour silently
        // turned an API 429/500 into a 404 or an "0 experiences" page, which
        // a crawler would happily index.
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new HttpError(res.statusCode, url));
        }
        try {
          resolve(JSON.parse(data));
        } catch {
          reject(new HttpError(res.statusCode, url));
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('timeout'));
    });
  });
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * JSON-LD for a <script> block.
 *
 * HTML-escaping is wrong here (it would corrupt the JSON) and JSON.stringify
 * alone is unsafe: it does not escape `/`, so a `</script>` anywhere in a
 * schema string — a tour title, a destination taken from `?place=` — closes
 * the script element early. Everything after it is then parsed as live markup,
 * which is both a parsing hazard and a way to smuggle content past the
 * structured-data block. Escaping `<` alone is enough: it cannot appear
 * unescaped inside valid JSON, and `\u003c` is the same character to a
 * consumer.
 */
function serializeJsonLd(schema) {
  return JSON.stringify(schema).replace(/</g, '\\u003c');
}

function metaTag(name, content) {
  if (!content) return '';
  return `<meta name="${name}" content="${escapeHtml(content)}">`;
}

function ogTag(property, content) {
  if (!content) return '';
  return `<meta property="${property}" content="${escapeHtml(content)}">`;
}

// Site-wide internal links. Rendered into every prerendered page so crawlers
// can discover pages by following links, not just by reading the sitemap.
//
// No `/stories`: those placeholder pages were retired and every story URL now
// 308s to a blog guide (middleware.ts and src/lib/storyRedirects.ts). Linking
// to a permanent redirect from every crawler-facing page kept Googlebot
// rediscovering it, which is why Search Console's "Page with redirect" report
// never settled. `/blog` is the real destination, so it carries that role.
const NAV_LINKS = [
  { href: '/', label: 'Home' },
  { href: '/tours', label: 'Tours' },
  { href: '/about-us', label: 'About Us' },
  { href: '/reviews', label: 'Reviews' },
  { href: '/blog', label: 'Blog' },
  { href: '/faq', label: 'FAQ' },
  { href: '/contact-us', label: 'Contact' },
];

const FOOTER_LINKS = [
  { href: '/tours', label: 'All Tours' },
  { href: '/about-us', label: 'About Us' },
  { href: '/careers', label: 'Careers' },
  { href: '/partnerships', label: 'Partnerships' },
  { href: '/content-creators', label: 'Content Creators' },
  { href: '/travel-agents', label: 'Travel Agents' },
  { href: '/hotels', label: 'Hotels' },
  { href: '/transport', label: 'Transport' },
  { href: '/transport-providers', label: 'Transport Providers' },
  { href: '/foundation', label: 'Foundation' },
  { href: '/faq', label: 'FAQ' },
  { href: '/help-centre', label: 'Help Centre' },
  { href: '/contact-us', label: 'Contact Us' },
  { href: '/terms-and-conditions', label: 'Terms & Conditions' },
  { href: '/privacy-policy', label: 'Privacy Policy' },
  { href: '/cookies-policy', label: 'Cookie Policy' },
  { href: '/refund-policy', label: 'Refund Policy' },
  { href: '/supplier-terms', label: 'Supplier Terms' },
];

function linkList(links, site) {
  return links
    .map((l) => `<a href="${site.url}${l.href}">${escapeHtml(l.label)}</a>`)
    .join('\n        ');
}

function buildHtml(site, { title, description, keywords, image, url, canonical, type, jsonLd, price, rating, robots, bodyHtml, appendSiteName = true }) {
  const SITE_URL = site.url;
  const SITE_NAME = site.name;
  const fullTitle = appendSiteName ? `${title} | ${SITE_NAME}` : title;
  const ogImage = image && String(image).startsWith('http') ? image : `${SITE_URL}${image || ''}`;
  // Declare dimensions only when they are ours to vouch for: the branded card
  // ships at a fixed 1200x630, tour photos and logo fallbacks are left alone.
  const isBrandCard = ogImage === site.defaultImage.url;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  ${metaTag('description', description)}
  ${keywords ? metaTag('keywords', keywords) : ''}
  <link rel="canonical" href="${canonical || url}">
  <meta name="robots" content="${robots || 'index, follow'}">
  ${ogTag('og:type', type || 'website')}
  ${ogTag('og:title', title)}
  ${ogTag('og:description', description)}
  ${ogTag('og:image', ogImage)}
  ${isBrandCard ? ogTag('og:image:width', String(site.defaultImage.width)) : ''}
  ${isBrandCard ? ogTag('og:image:height', String(site.defaultImage.height)) : ''}
  ${ogTag('og:url', url)}
  ${ogTag('og:site_name', SITE_NAME)}
  ${ogTag('og:locale', 'en_US')}
  ${price ? ogTag('og:price:amount', price.amount) : ''}
  ${price ? ogTag('og:price:currency', price.currency) : ''}
  <meta name="twitter:card" content="summary_large_image">
  ${site.twitterSite ? `<meta name="twitter:site" content="${escapeHtml(site.twitterSite)}">\n  ` : ''}
  <meta name="twitter:title" content="${escapeHtml(title)}">
  <meta name="twitter:description" content="${escapeHtml(description)}">
  <meta name="twitter:image" content="${escapeHtml(ogImage)}">
  <title>${escapeHtml(fullTitle)}</title>
  ${jsonLd ? jsonLd.map((s) => `<script type="application/ld+json">${serializeJsonLd(s)}</script>`).join('\n  ') : ''}
</head>
<body>
  <header>
    <nav aria-label="Main">
        ${linkList(NAV_LINKS, site)}
    </nav>
  </header>
  <main>
    <div id="root">
      <h1>${escapeHtml(title)}</h1>
      <p>${escapeHtml(description)}</p>
      ${rating ? `<p>Rating: ${rating.value}/5 (${rating.count} reviews)</p>` : ''}
      <nav aria-label="Breadcrumb">
        <a href="${SITE_URL}">Home</a> &gt;
        <a href="${SITE_URL}/tours">Tours</a> &gt;
        <span>${escapeHtml(title)}</span>
      </nav>
      ${bodyHtml || ''}
    </div>
  </main>
  <footer>
    <nav aria-label="Footer">
        ${linkList(FOOTER_LINKS, site)}
    </nav>
    <p>&copy; ${new Date().getFullYear()} ${SITE_NAME}. All rights reserved.</p>
  </footer>
  <script>window.__PRERENDERED__ = true;</script>
</body>
</html>`;
}

function buildOrganizationSchema(site) {
  return {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    name: site.name,
    url: site.url,
    // Must be a real, crawlable asset: a source path (`/src/...`) is never
    // served by the build and404s for Google. ImageObject (not a bare URL) so
    // the knowledge panel gets an explicit intrinsic size.
    logo: {
      '@type': 'ImageObject',
      url: site.logo.url,
      width: site.logo.width,
      height: site.logo.height,
    },
    sameAs: site.sameAs,
    contactPoint: { '@type': 'ContactPoint', contactType: 'customer service', availableLanguage: ['English', 'French'] },
  };
}

function buildWebSiteSchema(site) {
  return {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    name: site.name,
    url: site.url,
    potentialAction: {
      '@type': 'SearchAction',
      // /tours?place= is the site's real, prerendered search surface (the SPA
      // route /search never reaches a crawler), so this is the working target.
      target: `${site.url}/tours?place={search_term_string}`,
      'query-input': 'required name=search_term_string',
    },
  };
}

function buildBreadcrumbSchema(items) {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      name: item.name,
      item: item.url,
    })),
  };
}

/**
 * Canonical tour URL: /tour/<id>/<slug>.
 *
 * The storefront links, canonicalises to and sitemaps this form (the id keeps
 * the URL alive across slug edits), so the prerendered copy must agree with it.
 * Older payloads without an id fall back to the slug-only form, which the SPA
 * still resolves and canonicalises upwards.
 */
function tourUrl(site, tour) {
  const id = tour && tour.id ? encodeURIComponent(tour.id) : '';
  const slug = tour && tour.slug ? encodeURIComponent(tour.slug) : '';
  if (id && slug) return `${site.url}/tour/${id}/${slug}`;
  return `${site.url}/tour/${id || slug}`;
}

/** Money as the listing API reports it, tolerating both field spellings. */
function priceLabel(tour) {
  const amount = tour.startingPrice ?? (tour.price && tour.price.amount);
  if (amount === undefined || amount === null || amount === '') return '';
  const currency = tour.currency || (tour.price && tour.price.currency) || 'USD';
  return ` &mdash; from ${escapeHtml(String(currency))} ${escapeHtml(String(amount))}`;
}

/** Traveller rating for a listing, when the catalogue carries one. */
function ratingLabel(tour) {
  if (!tour.averageRating) return '';
  const score = Number(Number(tour.averageRating).toFixed(1));
  if (!Number.isFinite(score)) return '';
  return ` &middot; rated ${score}/5${tour.reviewCount ? ` (${escapeHtml(String(tour.reviewCount))} reviews)` : ''}`;
}

/**
 * Crawler body for the tour listings — `/tours` and every `/tours?place=`.
 *
 * This handler already fetched the catalogue to build its ItemList structured
 * data, but emitted no body at all, so a crawler saw a page whose entire
 * content was a heading, a restated meta description and a breadcrumb: about
 * 30 words, and 27 on /tours. The fifty tours were in hand and simply never
 * rendered, so the structured data advertised listings the page did not show.
 * Listing them here closes that gap from the same fetched rows, which is why
 * the visible text and the JSON-LD cannot disagree.
 */
function buildListingsBody(site, tours, place, opts = {}) {
  const placeLabel = opts.label || place;
  const fallbackRegion = opts.fallbackRegion || '';
  const sections = [];

  sections.push(`<section aria-label="${place ? `Tours in ${escapeHtml(placeLabel)}` : 'All Ghana tours'}">
        <h2>${place ? `Tours and experiences in ${escapeHtml(placeLabel)}` : 'All Ghana tours and experiences'}</h2>
        <p>${
          place
            // The catalogue groups a town with its surrounding area (a 50 km
            // radius for a city), so a destination page legitimately lists
            // tours that start in the next town along. The old copy claimed
            // "every experience below is available in Aburi" while 16 of its
            // 17 rows ran from Accra, Boti and Dedenya — a claim a guest can
            // disprove in one tap. Say what is true and show the town.
            ? fallbackRegion
              ? `Experiences near ${escapeHtml(place)} in the ${escapeHtml(fallbackRegion)}, listed because they are within reach of it. Each listing shows the town it runs from. Book with free cancellation and instant confirmation.`
              : `Experiences in and around ${escapeHtml(placeLabel)}. Each listing shows the town it runs from, so you know how far you would travel. Book with free cancellation and instant confirmation.`
            : `Browse every experience currently bookable on ${escapeHtml(site.name)}. Each listing shows its price, rating and destination.`
        }</p>
      </section>`);

  if (tours.length) {
    const items = tours
      .map((t) => {
        const meta = [t.city, t.region, t.category]
          .filter(Boolean)
          .map(escapeHtml)
          .join(' &middot; ');
        return `          <li><a href="${tourUrl(site, t)}">${escapeHtml(t.title)}</a>${priceLabel(t)}${ratingLabel(t)}${meta ? ` &mdash; ${meta}` : ''}</li>`;
      })
      .join('\n');
    sections.push(`<section aria-label="Tour listings">
        <h2>${tours.length} ${tours.length === 1 ? 'experience' : 'experiences'} available</h2>
        <ul>
${items}
        </ul>
      </section>`);
  } else {
    sections.push(`<section aria-label="No tours found">
        <h2>No experiences listed for ${escapeHtml(place || 'this destination')} yet</h2>
        <p>Nothing is currently bookable here. <a href="${site.url}/tours">Browse all Ghana tours</a>, or <a href="${site.url}/contact-us">contact us</a> and we will help you find the right trip.</p>
      </section>`);
  }

  if (!place) {
    // Destination links. Without these the /tours?place= pages are reachable
    // only from the sitemap — the one place a crawler is told to stop.
    const places = [];
    for (const t of tours) {
      for (const p of [t.city, t.region]) {
        if (p && !places.includes(p)) places.push(p);
      }
    }
    if (places.length) {
      const links = places
        .slice(0, 24)
        .map((p) => `          <li><a href="${site.url}/tours?place=${encodeURIComponent(p)}">Tours in ${escapeHtml(p)}</a></li>`)
        .join('\n');
      sections.push(`<section aria-label="Destinations">
        <h2>Explore Ghana by destination</h2>
        <ul>
${links}
        </ul>
      </section>`);
    }
  }

  sections.push(`<section aria-label="Why book with us">
        <h2>Why book with ${escapeHtml(site.name)}</h2>
        <ul>
          <li>Vetted local operators and licensed guides</li>
          <li>Instant confirmation, and free cancellation on eligible experiences</li>
          <li>Secure online payment with clear pricing</li>
        </ul>
        <p><a href="${site.url}/about-us">About ${escapeHtml(site.name)}</a> &middot; <a href="${site.url}/faq">Frequently asked questions</a> &middot; <a href="${site.url}/contact-us">Contact us</a></p>
      </section>`);

  return sections.join('\n      ');
}

/**
 * The brand entity, with the social profiles that tie a page to the brand.
 *
 * Tour, listing and destination pages carry no top-level Organization — only
 * Product and BreadcrumbList — so this nested node is the only place a crawler
 * can learn who sells the thing. Without `sameAs` it was a bare name, and the
 * 32 tour pages (the most numerous on the site) declared no social identity at
 * all. Fresh object per call so `brand` and `seller` can't alias each other.
 */
function brandOrganization(site) {
  const org = { '@type': 'Organization', name: site.name };
  if (Array.isArray(site.sameAs) && site.sameAs.length) org.sameAs = [...site.sameAs];
  return org;
}

/**
 * `Product.brand` is typed `Brand | Organization` in schema.org, but Google's
 * merchant-listing report validates the field against `Brand` and answers
 * "Invalid object type for field 'brand'" for an Organization — which is what
 * all 32 tour pages were sending. The offer's `seller` and a CreativeWork's
 * `publisher` really are Organization slots, so only this node changes type.
 * `sameAs` stays: `Brand` inherits it from `Thing`, and dropping it would cost
 * the tour pages their only link back to the brand's profiles.
 */
function brandNode(site) {
  const brand = { '@type': 'Brand', name: site.name };
  if (Array.isArray(site.sameAs) && site.sameAs.length) brand.sameAs = [...site.sameAs];
  return brand;
}

/**
 * The countries Travio Ghana's cancellation policy is offered in, as ISO
 * 3166-1 alpha-2 — `applicableCountry` means "where the product is sold and
 * will be returned from", which for an experience is the customer's own
 * consumer-protection jurisdiction.
 *
 * Derived from where bookings and reviews actually come from rather than
 * guessed: DailyTourStats.topCountry (GH, GB, US, BE, NG, IE, NL, AU) plus the
 * stated origin on 295 of the 310 external reviews that carry one — 95% of
 * them, across 24 of the 38 distinct origins. The cutoff is >= 2 reviews, which
 * drops one-off travelogues while keeping every market with real volume.
 * Google allows up to 50 entries; this is 24.
 *
 * Listed on every offer rather than only on Organization because Search
 * Console's merchant-listing report validates the field against `offers` and
 * reports "Missing field 'hasMerchantReturnPolicy' (in 'offers')".
 */
const RETURN_POLICY_COUNTRIES = [
  'AE', 'AU', 'BE', 'CA', 'CH', 'DE', 'DK', 'FR', 'GB', 'GH', 'GR', 'IE',
  'IT', 'KE', 'NG', 'NL', 'NO', 'PT', 'SE', 'TG', 'TN', 'UG', 'US', 'ZA',
];

/**
 * The offer-level return policy, stated as the refund policy page actually
 * words it: cancel at least 24 hours before the scheduled start and receive a
 * full refund of the booking price.
 *
 * `MerchantReturnFiniteReturnWindow` + `merchantReturnDays: 1` is that 24-hour
 * window. `merchantReturnLink` is deliberately NOT used — it is offered as
 * "Option B" for Organization-level markup but appears nowhere in Google's
 * merchant-listing documentation, so it cannot satisfy a field validated
 * against `offers`.
 *
 * Omitted deliberately: `itemCondition` and `returnMethod`, both recommended
 * rather than required, and both describing physical goods (New/Used,
 * ReturnByMail/ReturnInStore) that do not apply to a booked tour.
 */
function returnPolicyNode() {
  return {
    '@type': 'MerchantReturnPolicy',
    applicableCountry: [...RETURN_POLICY_COUNTRIES],
    returnPolicyCategory: 'https://schema.org/MerchantReturnFiniteReturnWindow',
    merchantReturnDays: 1,
    returnFees: 'https://schema.org/FreeReturn',
    refundType: 'https://schema.org/FullRefund',
  };
}

/**
 * `shippingDetails`, which Search Console's merchant-listing report requires on
 * every `Offer` and reports as "Missing field 'shippingDetails' (in 'offers')"
 * when absent.
 *
 * A tour has no shipping, so this is stated in the only terms that are true of
 * one: what is "delivered" is the booking confirmation, at no charge, issued
 * essentially immediately. Hence a zero rate, no carrier transit, and a
 * handling window that is the only real delay in the chain.
 *
 * Deliberately NOT a two-day shipping chain, which is what generic "add
 * shippingDetails" guidance suggests. Asserting a delivery time for something
 * that is not delivered is inaccurate structured data, and inaccurate
 * structured data is a manual-action risk — worse than the warning it clears.
 *
 * `shippingDestination` is GH because that is where the experience runs from
 * and where a return would be made from — the same reading `applicableCountry`
 * above takes.
 */
function shippingDetailsNode() {
  return {
    '@type': 'OfferShippingDetails',
    shippingRate: {
      '@type': 'MonetaryAmount',
      value: '0',
      currency: 'USD', // the currency the offers themselves are priced in
    },
    shippingDestination: {
      '@type': 'DefinedRegion',
      addressCountry: 'GH',
    },
    deliveryTime: {
      '@type': 'ShippingDeliveryTime',
      handlingTime: {
        '@type': 'QuantitativeValue',
        minValue: 0,
        maxValue: 1,
        unitCode: 'DAY',
      },
      // Instant: the confirmation is in the app at booking time.
      transitTime: {
        '@type': 'QuantitativeValue',
        minValue: 0,
        maxValue: 0,
        unitCode: 'DAY',
      },
    },
  };
}

function buildProductSchema(site, tour) {
  const schema = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: tour.title,
    description: (tour.description || tour.title || '').slice(0, 500),
    image: tour.coverPhoto || (tour.photos && tour.photos[0]) || site.defaultImage.url,
    url: tourUrl(site, tour),
    brand: brandNode(site),
    offers: {
      '@type': 'Offer',
      price: tour.startingPrice || 0,
      priceCurrency: tour.currency || 'USD',
      availability: 'https://schema.org/InStock',
      seller: brandOrganization(site),
      hasMerchantReturnPolicy: returnPolicyNode(),
      shippingDetails: shippingDetailsNode(),
    },
  };
  // Report the combined (in-app + external) standing when the API provides it,
  // falling back to the internal stats.
  const ratingValue = tour.combinedRating != null ? tour.combinedRating : tour.averageRating;
  const reviewCountValue = tour.combinedReviewCount != null ? tour.combinedReviewCount : tour.reviewCount;
  if (ratingValue && reviewCountValue) {
    schema.aggregateRating = {
      '@type': 'AggregateRating',
      ratingValue,
      reviewCount: reviewCountValue,
      bestRating: 5,
      worstRating: 1,
    };
  }
  return schema;
}

// ── Page handlers ────────────────────────────────────────────────────

/** Internal API base. Brand lives in the path, not the host. */
function apiBase() {
  return (process.env.API_URL || 'http://localhost:5000').replace(/\/+$/, '');
}

// ── Cross-vertical "explore" blocks ──────────────────────────────────────
//
// The same modules the SPA renders on the detail pages (NearbyExploreRail):
// places ↔ tours ↔ restaurants, emitted here as crawlable HTML so crawlers
// receive the internal links too — the modules are what push authority
// between the three verticals. Every fetch is best-effort: a failed module
// must never take the page down, and an empty module renders nothing.

/** The venues API scopes by brand query: ghana | africa | expedition. */
function venueBrandFor(site) {
  return site.apiBrand === 'travioghana' ? 'ghana' : 'expedition';
}

/** ItemList in the same shape the SPA's SEO.tsx publishes. */
function buildItemListSchema(site, items) {
  return {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    numberOfItems: items.length,
    publisher: brandOrganization(site),
    itemListElement: items.map((item, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      name: item.name,
      url: item.url,
    })),
  };
}

/**
 * One cross-link block: keyword heading, crawlable links, optional
 * "See all" into the matching indexable catalogue hub.
 */
function linkListSection(ariaLabel, heading, items, seeAll) {
  if (!items.length && !seeAll) return '';
  return `<section aria-label="${escapeHtml(ariaLabel)}">
        <h2>${escapeHtml(heading)}</h2>
        ${items.length ? `<ul>
          ${items.map((it) => `<li><a href="${it.url}">${escapeHtml(it.name)}</a>${it.meta ? ` &middot; ${escapeHtml(it.meta)}` : ''}</li>`).join('\n          ')}
        </ul>` : ''}
        ${seeAll ? `<p><a href="${seeAll.url}">${escapeHtml(seeAll.label)}</a></p>` : ''}
      </section>`;
}

const normName = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Places rows for cross-linking. Prefers proximity when coordinates exist. */
async function fetchPlacesForLinks(site, { lat, lng, limit = 100 } = {}) {
  const params = new URLSearchParams({ limit: String(limit) });
  if (lat != null && lng != null) {
    params.set('lat', String(lat));
    params.set('lng', String(lng));
    params.set('sort', 'nearby');
  }
  const body = await fetchJson(`${apiBase()}/api/${site.apiBrand}/places/search?${params}`);
  return ((body && body.data && body.data.places) || [])
    .filter((p) => p && p.slug && p.name)
    .map((p) => ({
      name: String(p.name),
      url: `${site.url}/places/${encodeURIComponent(p.slug)}`,
      meta: p.town || p.city || p.region || '',
      slug: String(p.slug),
      norm: normName(p.name),
      distanceKm: p.distanceKm != null ? Number(p.distanceKm) : null,
    }));
}

/** Restaurants near a point (or in a city) for cross-linking. */
async function fetchRestaurantsForLinks(site, { lat, lng, city, limit = 6 } = {}) {
  const params = new URLSearchParams({ brand: venueBrandFor(site), limit: String(limit), sort: 'rating' });
  if (lat != null && lng != null) {
    params.set('lat', String(lat));
    params.set('lng', String(lng));
    params.set('radiusKm', '10');
  } else if (city) {
    params.set('city', city);
  } else {
    return [];
  }
  const body = await fetchJson(`${apiBase()}/api/restaurant-venues?${params}`);
  return ((body && body.data && body.data.venues) || [])
    .filter((v) => v && v.slug && v.name)
    .map((v) => ({
      name: String(v.name),
      url: `${site.url}/restaurants/${encodeURIComponent(v.slug)}`,
      meta: [v.city, v.neighbourhood].filter(Boolean).join(' · '),
    }));
}

/** Tours near a point (or a named city) for cross-linking. */
async function fetchToursForLinks(site, { lat, lng, city, limit = 6 } = {}) {
  const params = new URLSearchParams({ limit: String(limit) });
  if (lat != null && lng != null) {
    params.set('lat', String(lat));
    params.set('lng', String(lng));
    params.set('radius', '25');
    params.set('sortBy', 'nearest');
    params.set('sortOrder', 'asc');
  } else if (city) {
    params.set('near', city);
  } else {
    return [];
  }
  const body = await fetchJson(`${apiBase()}/api/${site.apiBrand}/tours?${params}`);
  return ((body && body.data && body.data.tours) || [])
    .map((l) => (l && l.tour) || l)
    .filter((t) => t && (t.slug || t.id) && t.title)
    .map((t) => ({
      name: String(t.title),
      url: tourUrl(site, t),
    }));
}

/** The names a tour visits: backend `attractions`, then productContent stops. */
function tourStopNames(tour) {
  const names = [];
  if (Array.isArray(tour.attractions)) {
    for (const a of tour.attractions) if (a) names.push(String(a));
  }
  let pc = tour.productContent;
  if (typeof pc === 'string') {
    try { pc = JSON.parse(pc); } catch { pc = null; }
  }
  if (pc && Array.isArray(pc.locations)) {
    for (const loc of pc.locations) {
      const name = loc && (loc.name || loc.title);
      if (name) names.push(String(name));
    }
  }
  return [...new Set(names)].slice(0, 8);
}

async function handleTourPage(site, slugOrId) {
  const api = `${apiBase()}/api/${site.apiBrand}/tours/${encodeURIComponent(slugOrId)}`;
  let body;
  try {
    body = await fetchJson(api);
  } catch (err) {
    // Genuinely missing tour → let the caller answer a real 404.
    if (err instanceof HttpError && err.statusCode === 404) return null;
    throw err;
  }
  // API response is nested: data.tour.tour (brand listing -> tour)
  const listing = (body && body.data && body.data.tour) || (body && body.data);
  const tour = (listing && listing.tour) || listing;
  if (!tour || !tour.title) return null;

  const tourSeo = site.apiBrand === 'travioghana' ? GHANA_TOUR_SEO[tour.id] : undefined;

  const tourCity = tour.city || (tour.location && tour.location.split(',')[0].trim()) || '';
  const city = tourCity || 'Ghana';
  const region = tour.region || (tour.location ? tour.location.split(',')[1].trim() : '');
  const image = tour.coverPhoto || (tour.photos && tour.photos[0]) || site.defaultImage.url;
  const durationLabel = tour.durationMinutes
    ? `${Math.floor(tour.durationMinutes / 60)}h${tour.durationMinutes % 60 ? ` ${tour.durationMinutes % 60}m` : ''}`
    : 'Experience';

  // Related tours — internal links so crawlers discover the rest of the
  // catalogue from any tour page. Best-effort: a failure never blocks the page.
  let relatedHtml = '';
  try {
    const listData = await fetchJson(`${apiBase()}/api/${site.apiBrand}/tours?limit=8`);
    const others = ((listData && listData.data && listData.data.tours) || [])
      .map((l) => l.tour || l)
      .filter((t) => t && t.slug && t.slug !== slugOrId)
      .slice(0, 6);
    if (others.length) {
      relatedHtml = `<section aria-label="Related tours">
        <h2>More tours in Ghana</h2>
        <ul>
          ${others.map((t) => `<li><a href="${tourUrl(site, t)}">${escapeHtml(t.title)}</a></li>`).join('\n          ')}
        </ul>
      </section>`;
    }
  } catch { /* related tours are non-critical */ }

  const highlights = Array.isArray(tour.highlights) ? tour.highlights.filter(Boolean).slice(0, 8) : [];

  // Cross-vertical modules — mirrors the SPA's "Places visited on this tour"
  // and "Restaurants near {city}" rails. Best-effort: both never block.
  const stopNames = tourStopNames(tour);
  let placesVisitedHtml = '';
  let placesVisitedItems = [];
  let restaurantsNearHtml = '';
  let restaurantsNearItems = [];
  try {
    const places = await fetchPlacesForLinks(site, {
      lat: tour.latitude != null ? Number(tour.latitude) : undefined,
      lng: tour.longitude != null ? Number(tour.longitude) : undefined,
    });
    // Semantic first: the places the tour names as its stops. Geo fill next.
    const matched = [];
    for (const name of stopNames) {
      const n = normName(name);
      if (!n) continue;
      const hit = places.find((p) => p.norm === n || (p.norm.length > 3 && (p.norm.includes(n) || n.includes(p.norm))));
      if (hit && !matched.some((m) => m.slug === hit.slug)) matched.push(hit);
    }
    const fill = places
      .filter((p) => !matched.some((m) => m.slug === p.slug))
      .sort((a, b) => (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity));
    placesVisitedItems = [...matched, ...fill].slice(0, 6).map(({ name, url, meta }) => ({ name, url, meta }));
    if (placesVisitedItems.length) {
      placesVisitedHtml = linkListSection(
        'Places to visit nearby',
        matched.length ? 'Places visited on this tour' : `Places near ${city}`,
        placesVisitedItems,
        tourCity
          ? { url: `${site.url}/places?q=${encodeURIComponent(tourCity)}`, label: `See all places in ${tourCity}` }
          : region
            ? { url: `${site.url}/places?region=${encodeURIComponent(region)}`, label: `See all places in ${region}` }
            : { url: `${site.url}/places`, label: 'See all places in Ghana' },
      );
    }
  } catch { /* places module is non-critical */ }
  try {
    const venues = await fetchRestaurantsForLinks(site, {
      lat: tour.meetingPointLat != null ? Number(tour.meetingPointLat) : undefined,
      lng: tour.meetingPointLng != null ? Number(tour.meetingPointLng) : undefined,
      city,
      limit: 6,
    });
    restaurantsNearItems = venues.map(({ name, url, meta }) => ({ name, url, meta }));
    restaurantsNearHtml = linkListSection(
      'Restaurants nearby',
      `Restaurants near ${city}`,
      restaurantsNearItems,
      { url: `${site.url}/restaurants?city=${encodeURIComponent(city)}`, label: `See all restaurants in ${city}` },
    );
  } catch { /* restaurants module is non-critical */ }

  // The tour API already carries the material a buyer needs before booking —
  // inclusions, what to bring, the cancellation policy, the pickup areas, the
  // priced options and the photo gallery. None of it reached the crawler:
  // every tour page rendered as ~270 words of description and no <img> at all,
  // so image search had nothing to index and the page answered none of the
  // questions ("what's included?", "can I cancel?") that AI assistants quote.
  const included = Array.isArray(tour.included) ? tour.included.filter(Boolean).slice(0, 12) : [];
  const notIncluded = Array.isArray(tour.notIncluded) ? tour.notIncluded.filter(Boolean).slice(0, 8) : [];
  const whatToBring = Array.isArray(tour.whatToBring) ? tour.whatToBring.filter(Boolean).slice(0, 8) : [];
  const cancellationLabel = tour.cancellationPolicy && tour.cancellationPolicy.label
    ? String(tour.cancellationPolicy.label)
    : '';
  const pickupAreas = (tour.pickup && Array.isArray(tour.pickup.pickupAreas) ? tour.pickup.pickupAreas : [])
    .map((area) => (area && (area.name || area.address)) || '')
    .filter(Boolean)
    .slice(0, 5);
  const options = Array.isArray(tour.options) ? tour.options.filter((o) => o && o.title).slice(0, 6) : [];

  // Hero first, then the gallery. `image` is already the cover photo (or the
  // brand default), so the hero and the Product schema cannot disagree.
  const gallery = [];
  for (const src of Array.isArray(tour.photos) ? tour.photos : []) {
    if (src && src !== image && !gallery.includes(src)) gallery.push(src);
  }
  const galleryHtml = gallery.length
    ? `<section aria-label="Photos"><h2>Photos</h2><ul>${gallery.slice(0, 4).map((src, i) => `<li><img src="${escapeHtml(src)}" alt="${escapeHtml(`${tour.title} in ${city}${region ? `, ${region}` : ''} — photo ${i + 2}`)}" loading="lazy"></li>`).join('')}</ul></section>`
    : '';

  const bodyHtml = `
      <figure>
        <img src="${escapeHtml(image)}" alt="${escapeHtml(`${tour.title} in ${city}${region ? `, ${region}` : ''}`)}" fetchpriority="high">
      </figure>
      <p><strong>Duration:</strong> ${escapeHtml(durationLabel)}</p>
      ${tour.category ? `<p><strong>Category:</strong> ${escapeHtml(tour.category)}</p>` : ''}
      ${tour.startingPrice ? `<p><strong>From:</strong> $${escapeHtml(String(tour.startingPrice))} ${escapeHtml(tour.currency || 'USD')} per person</p>` : ''}
      ${tour.description ? `<section aria-label="Description"><h2>About this tour</h2><p>${escapeHtml(tour.description)}</p></section>` : ''}
      ${highlights.length ? `<section aria-label="Highlights"><h2>Highlights</h2><ul>${highlights.map((h) => `<li>${escapeHtml(h)}</li>`).join('')}</ul></section>` : ''}
      ${included.length ? `<section aria-label="What is included"><h2>What's included</h2><ul>${included.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul></section>` : ''}
      ${notIncluded.length ? `<section aria-label="What is not included"><h2>What's not included</h2><ul>${notIncluded.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul></section>` : ''}
      ${whatToBring.length ? `<section aria-label="What to bring"><h2>What to bring</h2><ul>${whatToBring.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul></section>` : ''}
      ${options.length ? `<section aria-label="Options and prices"><h2>Options and prices</h2><ul>${options.map((option) => {
        const currency = option.currency || tour.currency || 'USD';
        const from = option.fromPrice ?? tour.startingPrice;
        const price = from === undefined || from === null || from === ''
          ? 'price on request'
          : `from ${escapeHtml(String(currency))} ${escapeHtml(String(from))} per person`;
        const group = option.maxGroupSize ? ` (up to ${escapeHtml(String(option.maxGroupSize))} travellers)` : '';
        return `<li>${escapeHtml(String(option.title))} — ${price}${group}</li>`;
      }).join('')}</ul></section>` : ''}
      ${cancellationLabel ? `<section aria-label="Cancellation policy"><h2>Cancellation policy</h2><p>${escapeHtml(cancellationLabel)}. Read the <a href="${site.url}/refund-policy">full refund policy</a>.</p></section>` : ''}
      ${pickupAreas.length ? `<section aria-label="Pickup"><h2>Pickup</h2><ul>${pickupAreas.map((area) => `<li>${escapeHtml(area)}</li>`).join('')}</ul></section>` : ''}
      ${galleryHtml}
      <p><a href="${tourUrl(site, tour)}">Book this tour on ${escapeHtml(site.name)}</a></p>
      ${placesVisitedHtml}
      ${restaurantsNearHtml}
      ${relatedHtml}`;

  return buildHtml(site, {
    title: tourSeo ? tourSeo.title : `${tour.title} in ${city}`,
    appendSiteName: !tourSeo,
    description: tourSeo ? tourSeo.description : `${tour.title} - ${durationLabel} in ${city}${region ? ', ' + region : ''}, Ghana. Book from $${tour.startingPrice || 0}. ${tour.averageRating ? `Rated ${tour.averageRating}/5` : ''} Free cancellation, instant confirmation.`,
    keywords: `${tour.title}, ${city} tours, ${tour.category || 'tours'} in ${city}, Ghana tours, book ${tour.title}, things to do in ${city}`,
    image,
    url: tourUrl(site, tour),
    canonical: tourUrl(site, tour),
    type: 'product',
    price: { amount: String(tour.startingPrice || 0), currency: tour.currency || 'USD' },
    rating: tour.averageRating && tour.reviewCount ? { value: tour.averageRating, count: tour.reviewCount } : undefined,
    bodyHtml,
    jsonLd: [
      buildProductSchema(site, tour),
      buildBreadcrumbSchema([
        { name: 'Home', url: `${site.url}/` },
        { name: region || 'Ghana', url: `${site.url}/tours` },
        { name: city, url: `${site.url}/tours?place=${encodeURIComponent(city)}` },
        { name: tour.title, url: tourUrl(site, tour) },
      ]),
      // Structured data for the cross-link modules above: the same items the
      // visitor can click, stated twice (HTML + JSON-LD) as the SPA does.
      ...(placesVisitedItems.length ? [buildItemListSchema(site, placesVisitedItems)] : []),
      ...(restaurantsNearItems.length ? [buildItemListSchema(site, restaurantsNearItems)] : []),
    ],
  });
}

async function handleListingsPage(site, place) {
  const api = apiBase();
  const url = place
    ? `${api}/api/${site.apiBrand}/tours?limit=50&place=${encodeURIComponent(place)}`
    : `${api}/api/${site.apiBrand}/tours?limit=50`;
  // A failed catalogue fetch must not masquerade as an empty destination page.
  const data = await fetchJson(url);
  const listings = (data && data.data && data.data.tours) || [];
  const tours = listings.map((l) => l.tour || l).filter(Boolean);
  const count = tours.length;

  // The catalogue API answers `placeScope`: whether the string resolved to a
  // real place, and which region it fell back to when it did not. `?place=`
  // accepts any string, so without this an invented town minted a crawlable
  // page — `?place=Atlantis` rendered "Tours in Atlantis | 21 experiences"
  // and listed the whole Greater Accra catalogue under a place that does not
  // exist. That is a doorway page, and Google treats the whole pattern as
  // low value along with the fifteen real destination pages.
  const scope = data && data.data && data.data.placeScope;
  const resolvedPlace = scope ? scope.mode === 'place' : count > 0;
  const fallbackRegion = (scope && scope.mode !== 'place' && scope.region) || '';
  // Keep the requested spelling in the URL; the API's display name is only
  // used when it adds information (e.g. "Kumasi, Ashanti Region").
  const placeLabel = (scope && scope.displayName) || place;

  const useGhanaListingTitle = site.apiBrand === 'travioghana' && !place;
  const title = place
    ? `Tours in ${place} | ${count} experiences`
    : useGhanaListingTitle
    ? 'The BEST Ghana Tours and Things to Do in 2026'
    : 'Ghana Tours & Experiences';
  const description = place
    ? fallbackRegion
      ? `Discover ${count} tours and experiences near ${place}, in the ${fallbackRegion}, Ghana. Book cultural tours, food tours, wildlife safaris, and adventure activities.`
      : `Discover ${count} tours and experiences in ${place}, Ghana. Book cultural tours, food tours, wildlife safaris, and adventure activities. Free cancellation, best prices guaranteed.`
    : useGhanaListingTitle
    ? 'Book popular Ghana tours and experiences. Discover recommended things to do, with free cancellation and reserve now, pay later options.'
    : `Explore ${count} authentic Ghana tours and experiences. Book cultural tours, wildlife safaris, food tours, and adventure activities. Free cancellation.`;

  const keywords = place
    ? `${place} tours, things to do in ${place}, ${place} Ghana, ${place} activities, Ghana tours`
    : 'Ghana tours, things to do in Ghana, Ghana experiences, Accra tours, Cape Coast tours, Ghana safari';

  // ?place= accepts any string, so a typo or an invented town would otherwise
  // mint a crawlable near-duplicate of /tours. Two things keep them out of the
  // index: no tours at all, or a query the resolver could not match to a place
  // and answered with a regional fallback. Keep both served (shareable URLs
  // must keep working) but take them out of the index.
  const robots = place && (count === 0 || !resolvedPlace) ? 'noindex, follow' : undefined;

  return buildHtml(site, {
    title,
    appendSiteName: !useGhanaListingTitle,
    description,
    keywords,
    robots,
    image: (tours[0] && tours[0].coverPhoto) || site.defaultImage.url,
    url: place ? `${site.url}/tours?place=${encodeURIComponent(place)}` : `${site.url}/tours`,
    canonical: place ? `${site.url}/tours?place=${encodeURIComponent(place)}` : `${site.url}/tours`,
    bodyHtml: buildListingsBody(site, tours, place, { label: placeLabel, fallbackRegion }),
    jsonLd: [
      buildBreadcrumbSchema([
        { name: 'Home', url: `${site.url}/` },
        ...(place ? [{ name: place, url: `${site.url}/tours?place=${encodeURIComponent(place)}` }] : []),
        { name: 'Tours', url: `${site.url}/tours` },
      ]),
      {
        '@context': 'https://schema.org',
        '@type': 'ItemList',
        // numberOfItems has to equal the number of ListItems that follow —
        // declaring 50 and listing 20 is a structured-data error, and the whole
        // point of listing them is that the markup now matches the page.
        numberOfItems: tours.length,
        // `sameAs` only exists on Organization/Person/WebSite, so the brand's
        // profiles have nowhere to live on a list. Without this, /tours and
        // every /tours?place= page — 17 of the 76 sitemapped URLs, and the only
        // page type left that named no brand — asserted who was selling nothing
        // and had no link to the entity the other 53 pages describe.
        //
        // ItemList inherits from CreativeWork, whose `publisher` is the correct
        // slot for it. The homepage's ItemList is deliberately left without
        // this: it ships as a sibling of a top-level Organization, so the brand
        // is already in the same array and a second copy adds nothing.
        publisher: brandOrganization(site),
        itemListElement: tours.map((t, i) => ({
          '@type': 'ListItem',
          position: i + 1,
          name: t.title,
          url: tourUrl(site, t),
        })),
      },
    ],
  });
}

/**
 * Plain text out of an article body, which arrives in one of three shapes
 * from the same `Article.body Json` column:
 *   - TipTap JSON ({ type: 'doc', content: [...] }) — the admin's editor
 *   - Portable Text ([{ _type: 'block', children: [...] }]) — Sanity import + seeds
 *   - a plain string (legacy rows)
 * Returns block-level strings so the crawler copy keeps paragraph shape.
 */
function articleBodyBlocks(body) {
  const nodeText = (node) => {
    if (node == null) return '';
    if (typeof node === 'string') return node;
    if (Array.isArray(node)) return node.map(nodeText).join(' ');
    if (typeof node !== 'object') return '';
    let out = typeof node.text === 'string' ? node.text : '';
    if (Array.isArray(node.content)) out += ` ${node.content.map(nodeText).join(' ')}`;
    if (Array.isArray(node.children)) out += ` ${node.children.map(nodeText).join(' ')}`;
    return out;
  };
  const blocks = [];
  const push = (text, heading) => {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (clean) blocks.push({ text: clean, heading: Boolean(heading) });
  };

  if (typeof body === 'string') {
    for (const paragraph of body.split(/\n{2,}/)) push(paragraph);
    return blocks;
  }
  if (Array.isArray(body)) {
    for (const block of body) {
      if (block && typeof block === 'object') {
        push(nodeText(block.children || block), /^h[1-6]$/.test(block.style || ''));
      }
    }
    return blocks;
  }
  if (body && typeof body === 'object' && Array.isArray(body.content)) {
    for (const node of body.content) {
      if (node && typeof node === 'object') push(nodeText(node), node.type === 'heading');
    }
  }
  return blocks;
}

/**
 * Crawler copy of a published article (/blog/<slug>).
 *
 * The storefront renders this route client-side and handleStaticPage only
 * knows the exact /blog hub — without this branch every article a crawler
 * followed (sitemap or hub links) came back 404 and could never be indexed.
 * A genuine API 404 stays a real 404; transient failures bubble up to the
 * handler's 503 + Retry-After rather than being indexed as missing.
 */
async function handleBlogArticlePage(site, slug) {
  let body;
  try {
    body = await fetchJson(`${apiBase()}/api/blog/articles/${encodeURIComponent(slug)}`);
  } catch (err) {
    if (err instanceof HttpError && err.statusCode === 404) return null;
    throw err;
  }
  const article = body && body.data && body.data.article;
  if (!article || !article.title) return null;

  const canonical = article.canonicalUrl || `${site.url}/blog/${article.slug}`;
  const description = String(article.metaDescription || article.excerpt || article.title).slice(0, 500);
  const image = article.featuredImage || site.defaultImage.url;
  const publishedAt = article.publishedAt || article.createdAt;
  const authorName = (article.author && article.author.name) || site.name;
  const tags = Array.isArray(article.tags) ? article.tags.filter((t) => t && t.name) : [];
  const keywordList = tags.map((t) => t.name);

  // Related articles — internal links so a crawler discovers the rest of the
  // feed from any one article. Best-effort: a failure never blocks the page.
  let relatedHtml = '';
  try {
    const listData = await fetchJson(`${apiBase()}/api/blog/articles?limit=6`);
    const others = ((listData && listData.data && listData.data.articles) || [])
      .filter((a) => a && a.slug && a.slug !== article.slug)
      .slice(0, 5);
    if (others.length) {
      relatedHtml = `<section aria-label="More articles">
        <h2>More from the blog</h2>
        <ul>
          ${others.map((a) => `<li><a href="${site.url}/blog/${escapeHtml(a.slug)}">${escapeHtml(a.title)}</a></li>`).join('\n          ')}
        </ul>
      </section>`;
    }
  } catch { /* related articles are non-critical */ }

  // Body copy for crawlers: the excerpt plus as much prose as fits, block by
  // block so it keeps paragraph shape. The full render is the SPA's job —
  // this copy exists for indexing, not reading.
  const MAX_BODY_CHARS = 4000;
  let budget = MAX_BODY_CHARS;
  const bodyParts = [];
  for (const block of articleBodyBlocks(article.body)) {
    if (budget <= 0) break;
    const text = block.text.length > budget
      ? `${block.text.slice(0, budget).replace(/\s+\S*$/, '')}…`
      : block.text;
    budget -= text.length + 1;
    bodyParts.push(block.heading ? `<h2>${escapeHtml(text)}</h2>` : `<p>${escapeHtml(text)}</p>`);
  }

  const metaBits = [`By ${authorName}`];
  if (publishedAt) {
    metaBits.push(new Date(publishedAt).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }));
  }
  if (article.readTime) metaBits.push(`${article.readTime} min read`);

  // The article API returns `relatedTours`, and the SPA renders them as
  // "Related experiences" cards. The crawler copy dropped them, so all six
  // published guides had zero links to any bookable tour: the only pages
  // ranking for informational queries pointed at other articles and a generic
  // /tours hub. That is the conversion path this site depends on.
  const relatedTours = Array.isArray(article.relatedTours) ? article.relatedTours.filter((t) => t && t.title).slice(0, 3) : [];
  const relatedToursHtml = relatedTours.length
    ? `<section aria-label="Related experiences">
        <h2>Book the experiences in this guide</h2>
        <ul>
          ${relatedTours.map((t) => {
            const meta = [t.city, t.country].filter(Boolean).map(escapeHtml).join(', ');
            return `<li><a href="${tourUrl(site, t)}">${escapeHtml(String(t.title))}</a>${priceLabel(t)}${meta ? ` &middot; ${meta}` : ''}</li>`;
          }).join('\n          ')}
        </ul>
      </section>`
    : '';

  const bodyHtml = `
      ${article.excerpt ? `<p><strong>${escapeHtml(article.excerpt)}</strong></p>` : ''}
      <p>${escapeHtml(metaBits.join(' · '))}</p>
      ${bodyParts.join('\n      ')}
      ${relatedToursHtml}
      ${relatedHtml}`;

  return buildHtml(site, {
    title: article.metaTitle || article.title,
    // A metaTitle is written complete (brand suffix included); a raw headline
    // still gets the site name appended like every other static page.
    appendSiteName: !article.metaTitle,
    description,
    keywords: keywordList.join(', ') || undefined,
    image,
    url: canonical,
    canonical,
    type: 'article',
    bodyHtml,
    jsonLd: [
      {
        '@context': 'https://schema.org',
        '@type': 'Article',
        headline: article.title,
        description,
        image,
        url: canonical,
        datePublished: publishedAt,
        dateModified: publishedAt,
        author: { '@type': 'Person', name: authorName },
        publisher: { '@type': 'Organization', name: site.name },
        ...(article.category && article.category.name ? { articleSection: article.category.name } : {}),
        ...(keywordList.length ? { keywords: keywordList.join(', ') } : {}),
      },
      buildBreadcrumbSchema([
        { name: 'Home', url: `${site.url}/` },
        { name: 'Blog', url: `${site.url}/blog` },
        { name: article.title, url: canonical },
      ]),
    ],
  });
}

/**
 * Customer-facing FAQs shown on the crawler homepage (and emitted as FAQPage
 * structured data). Copy is deliberately brand-neutral and policy-free beyond
 * what every brand guarantees, so one table serves all storefronts.
 */
const HOME_FAQS = [
  {
    q: 'How do I book a tour in Ghana?',
    a: 'Choose an experience, pick your date and group size, and pay online. You receive instant confirmation plus a booking voucher by email.',
  },
  {
    q: 'Who operates the tours listed here?',
    a: 'Vetted local tour operators, licensed guides and transport partners across Ghana. Every listing is reviewed by our team before it goes live.',
  },
  {
    q: 'Can I change or cancel my booking?',
    a: 'Each tour page shows its own change and cancellation policy before you pay, so you always know the terms that apply to your date.',
  },
  {
    q: 'Do tours include hotel or airport pickup?',
    a: 'Many experiences in Accra and the coastal towns offer pickup. The tour page and your confirmation email state the meeting or pickup details.',
  },
  {
    q: 'How do I get help with a booking?',
    a: 'Contact our support team and quote your booking reference — the contact link is in the footer of every page.',
  },
];

function buildFaqSchema(faqs) {
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: faqs.map((f) => ({
      '@type': 'Question',
      name: f.q,
      acceptedAnswer: { '@type': 'Answer', text: f.a },
    })),
  };
}

/**
 * Crawler homepage.
 *
 * Used to be a title + one paragraph, which gave Google a thin page to rank
 * for the brand's own name ("Ghana tours" is impossible without content and
 * internal links). It now carries the real catalogue: popular tours, the
 * destination listings, trust points and FAQs (with FAQPage markup).
 *
 * A failing catalogue fetch must never take the homepage down or serve a
 * half-built page — it degrades to the previous static version.
 */
async function handleHomePage(site) {
  let tours = [];
  try {
    const api = apiBase();
    const data = await fetchJson(`${api}/api/${site.apiBrand}/tours?limit=50`);
    tours = ((data && data.data && data.data.tours) || [])
      .map((l) => l.tour || l)
      .filter((t) => t && t.title);
  } catch (err) {
    console.error(`[prerender] homepage catalogue fetch failed for ${site.host}: ${err.message}`);
  }

  const featured = tours.slice(0, 6);
  const destinations = [];
  for (const t of tours) {
    for (const place of [t.city, t.region]) {
      if (place && !destinations.includes(place)) destinations.push(place);
    }
  }
  const topDestinations = destinations.slice(0, 10);

  const sections = [];

  if (featured.length > 0) {
    const items = featured
      .map((t) => {
        const price = t.price ? ` &mdash; from ${escapeHtml(String(t.price.currency || 'USD'))} ${escapeHtml(String(t.price.amount))}` : '';
        const rating = t.averageRating
          ? ` &middot; rated ${escapeHtml(String(Number(t.averageRating).toFixed(1)))}/5${t.reviewCount ? ` (${escapeHtml(String(t.reviewCount))} reviews)` : ''}`
          : '';
        return `          <li><a href="${escapeHtml(tourUrl(site, t))}">${escapeHtml(t.title)}</a>${price}${rating}</li>`;
      })
      .join('\n');
    sections.push(`<section aria-label="Popular tours">
        <h2>Popular Ghana tours &amp; experiences</h2>
        <ul>
${items}
        </ul>
        <p><a href="${site.url}/tours">Browse all ${tours.length} tours</a></p>
      </section>`);
  }

  if (topDestinations.length > 0) {
    const items = topDestinations
      .map((p) => `          <li><a href="${site.url}/tours?place=${encodeURIComponent(p)}">Tours in ${escapeHtml(p)}</a></li>`)
      .join('\n');
    sections.push(`<section aria-label="Destinations">
        <h2>Explore Ghana by destination</h2>
        <ul>
${items}
        </ul>
      </section>`);
  }

  sections.push(`<section aria-label="Why book with us">
        <h2>Why book with ${escapeHtml(site.name)}</h2>
        <ul>
          <li>Book authentic Ghana tours, activities and transport in one place</li>
          <li>Instant confirmation and free cancellation on eligible experiences</li>
          <li>Vetted local operators and licensed guides</li>
          <li>Secure online payment and clear pricing in USD or GHS</li>
        </ul>
      </section>`);

  sections.push(`<section aria-label="Frequently asked questions">
        <h2>Frequently asked questions</h2>
        <dl>
${HOME_FAQS.map((f) => `          <dt>${escapeHtml(f.q)}</dt>\n          <dd>${escapeHtml(f.a)}</dd>`).join('\n')}
        </dl>
      </section>`);

  const jsonLd = [buildOrganizationSchema(site), buildWebSiteSchema(site), buildFaqSchema(HOME_FAQS)];
  if (featured.length > 0) {
    jsonLd.push({
      '@context': 'https://schema.org',
      '@type': 'ItemList',
      name: `Popular tours on ${site.name}`,
      itemListElement: featured.map((t, i) => ({
        '@type': 'ListItem',
        position: i + 1,
        url: tourUrl(site, t),
        name: t.title,
      })),
    });
  }

  return buildHtml(site, {
    title: site.apiBrand === 'expedition'
      ? 'Ghana Tours & Activities | Book with Expedition-Go Tours'
      : site.apiBrand === 'travioghana'
      ? 'Ghana Tours & Activities | Discover Experiences | Book & Explore'
      : 'Ghana Tours & Experiences | Book Authentic African Adventures',
    appendSiteName: !['expedition', 'travioghana'].includes(site.apiBrand),
    description: site.apiBrand === 'expedition'
      ? 'Discover, compare and book Ghana tours, activities and experiences from trusted local providers. Find your next adventure with Expedition-Go Tours.'
      : 'Discover authentic Ghana tours and experiences. Book cultural tours, wildlife safaris, food tours, and adventure activities across Accra, Cape Coast, Volta Region, and more. Free cancellation, best prices guaranteed.',
    keywords: 'Ghana tours, things to do in Ghana, Ghana experiences, Accra tours, Cape Coast tours, Ghana safari, Ghana food tour, Ghana cultural tour, West Africa tours, African vacation, Ghana travel',
    image: site.defaultImage.url,
    url: `${site.url}/`,
    canonical: `${site.url}/`,
    jsonLd,
    bodyHtml: sections.join('\n      '),
  });
}

/**
 * Crawler render for /places/<slug> — the storefront's Places detail page.
 *
 * The SPA owns the interactive page; this branch exists so a crawler following
 * a place link gets real copy, internal links to the tours that visit it and
 * TouristAttraction structured data instead of the catch-all 404.
 */
async function handlePlacePage(site, slug) {
  let body;
  try {
    body = await fetchJson(`${apiBase()}/api/${site.apiBrand}/places/${encodeURIComponent(slug)}`);
  } catch (err) {
    if (err instanceof HttpError && err.statusCode === 404) return null;
    throw err;
  }

  const place = body && body.data && body.data.place;
  if (!place || !place.name) return null;
  const nearby = Array.isArray(body.data.nearby) ? body.data.nearby.filter((p) => p && p.slug).slice(0, 8) : [];
  const canonical = `${site.url}/places/${place.slug || slug}`;
  const region = place.region ? `${place.region} Region` : null;
  const location = [place.town, region].filter(Boolean).join(', ');
  const category = place.category || 'place';
  const about = place.about || `${place.name} is a ${category.toLowerCase()}${location ? ` in ${location}` : ''} and one of the places travellers build a Ghana itinerary around.`;

  // "Tours that include this place" — the same association the SPA renders.
  let tours = [];
  try {
    const endpoint = place.placeType === 'Major City' || place.category === 'City / Town'
      ? `${apiBase()}/api/${site.apiBrand}/tours?place=${encodeURIComponent(place.name)}&limit=6`
      : `${apiBase()}/api/${site.apiBrand}/places/${encodeURIComponent(place.slug || slug)}/tours?limit=6`;
    const toursBody = await fetchJson(endpoint);
    tours = (toursBody && toursBody.data && toursBody.data.tours) || [];
  } catch {
    /* a tours failure must not hide the place page */
  }
  const bookable = tours.filter((t) => t && (t.slug || t.id)).slice(0, 6);

  const toursHtml = bookable.length
    ? `<section aria-label="Tours and experiences">
        <h2>Tours and experiences in ${escapeHtml(place.name)}</h2>
        <ul>
          ${bookable.map((t) => `<li><a href="${tourUrl(site, t)}">${escapeHtml(String(t.title || 'Experience'))}</a>${priceLabel(t)}</li>`).join('\n          ')}
        </ul>
      </section>`
    : `<p><a href="${site.url}/tours?place=${encodeURIComponent(place.name)}">Browse tours in ${escapeHtml(place.name)}</a></p>`;

  // Cross-vertical modules — "Places near {name}" (the same nearby list the
  // SPA renders) and "Restaurants near {name}". Both best-effort.
  const nearbyItems = nearby.map((p) => ({
    name: String(p.name),
    url: `${site.url}/places/${encodeURIComponent(p.slug)}`,
    meta: p.town || '',
    slug: String(p.slug),
  }));
  const nearbyHtml = linkListSection(
    'Places nearby',
    `More Places near ${place.name}`,
    nearbyItems,
    region
      ? { url: `${site.url}/places?region=${encodeURIComponent(region)}`, label: `See all places in ${region}` }
      : { url: `${site.url}/places`, label: 'See all places in Ghana' },
  );

  let restaurantsHtml = '';
  let restaurantsItems = [];
  try {
    const venues = await fetchRestaurantsForLinks(site, {
      lat: place.latitude != null ? Number(place.latitude) : undefined,
      lng: place.longitude != null ? Number(place.longitude) : undefined,
      city: place.town || undefined,
      limit: 6,
    });
    restaurantsItems = venues.map(({ name, url, meta }) => ({ name, url, meta }));
    restaurantsHtml = linkListSection(
      'Restaurants nearby',
      `Restaurants near ${place.name}`,
      restaurantsItems,
      place.town
        ? { url: `${site.url}/restaurants?city=${encodeURIComponent(place.town)}`, label: `See all restaurants in ${place.town}` }
        : { url: `${site.url}/restaurants`, label: 'See all restaurants in Ghana' },
    );
  } catch { /* restaurants module is non-critical */ }

  const bodyHtml = `
      <p><strong>${escapeHtml(about)}</strong></p>
      <p>${escapeHtml(place.name)}${location ? ` sits in ${escapeHtml(location)}` : ''}${place.category ? ` and is listed as ${escapeHtml(place.category)}` : ''}. ${place.tourCount ? `${place.tourCount} bookable ${place.tourCount === 1 ? 'experience visits' : 'experiences visit'} this place.` : 'New experiences are added to this place as guides join the platform.'}</p>
      ${toursHtml}
      ${nearbyHtml}
      ${restaurantsHtml}
      <p><a href="${site.url}/places">See all places in Ghana</a></p>`;

  const description = about.slice(0, 155);
  const jsonLd = [
    {
      '@context': 'https://schema.org',
      '@type': 'TouristAttraction',
      name: place.name,
      description,
      url: canonical,
      ...(place.heroImage ? { image: place.heroImage } : {}),
      ...(place.latitude != null && place.longitude != null
        ? { geo: { '@type': 'GeoCoordinates', latitude: place.latitude, longitude: place.longitude } }
        : {}),
      address: {
        '@type': 'PostalAddress',
        addressLocality: place.town || undefined,
        addressRegion: region || undefined,
        addressCountry: 'GH',
      },
    },
    buildBreadcrumbSchema([
      { name: 'Home', url: `${site.url}/` },
      { name: 'Places', url: `${site.url}/places` },
      ...(region ? [{ name: region, url: `${site.url}/places?region=${encodeURIComponent(place.region)}` }] : []),
      { name: place.name, url: canonical },
    ]),
    // Structured data for the cross-link modules: the same items the visitor
    // can click, mirrored as ItemLists (same contract as the SPA's SEO.tsx).
    ...(nearbyItems.length ? [buildItemListSchema(site, nearbyItems)] : []),
    ...(restaurantsItems.length ? [buildItemListSchema(site, restaurantsItems)] : []),
  ];

  return buildHtml(site, {
    title: `${place.name} | Places to Visit in Ghana`,
    description,
    keywords: [place.name, place.category, place.town, region, 'Ghana places', 'Ghana attractions']
      .filter(Boolean)
      .join(', '),
    image: place.heroImage || site.defaultImage.url,
    url: canonical,
    canonical,
    bodyHtml,
    jsonLd,
  });
}

/**
 * Restaurant detail — /restaurants/<slug>.
 *
 * This route used to fall through to a noindex 404: the whole restaurant
 * vertical was invisible to crawlers while the SPA served real pages to
 * visitors. It now renders the same facts the SPA shows (name, score, cuisine,
 * where it is) plus the cross-vertical modules — "Things to do near …",
 * "Places near …" and "More restaurants nearby" — so restaurants join the
 * same internal-link graph as tours and places.
 */
async function handleRestaurantPage(site, slug) {
  let body;
  try {
    body = await fetchJson(`${apiBase()}/api/restaurant-venues/${encodeURIComponent(slug)}?brand=${venueBrandFor(site)}`);
  } catch (err) {
    if (err instanceof HttpError && err.statusCode === 404) return null;
    throw err;
  }
  const venue = body && body.data && body.data.venue;
  if (!venue || !venue.name) return null;

  const canonical = `${site.url}/restaurants/${venue.slug || slug}`;
  const city = venue.city || venue.neighbourhood || venue.region || 'Ghana';
  const where = [venue.neighbourhood, venue.city, venue.region].filter(Boolean).join(', ');
  const cuisine = (Array.isArray(venue.cuisines) && venue.cuisines.length ? venue.cuisines : [])
    .map((c) => String(c))
    .join(', ');
  const rating = venue.rating != null ? Number(venue.rating) : null;
  const reviewCount = Number(venue.reviewCount) || 0;
  const about = venue.description
    || `${venue.name} is a ${cuisine ? `${cuisine.toLowerCase()} ` : ''}restaurant${where ? ` in ${where}` : ''} listed on ${site.name}.`;

  const lat = venue.latitude != null ? Number(venue.latitude) : undefined;
  const lng = venue.longitude != null ? Number(venue.longitude) : undefined;

  // Cross-vertical modules — mirrors the SPA's NearbyExploreRail rails.
  let thingsToDoItems = [];
  let thingsToDoHtml = '';
  let placesItems = [];
  let placesHtml = '';
  let moreRestaurantsItems = [];
  let moreRestaurantsHtml = '';
  try {
    thingsToDoItems = await fetchToursForLinks(site, { lat, lng, city, limit: 6 });
    thingsToDoHtml = linkListSection(
      'Things to do nearby',
      `Things to do near ${venue.name}`,
      thingsToDoItems,
      { url: `${site.url}/tours?place=${encodeURIComponent(city)}`, label: `See all things to do in ${city}` },
    );
  } catch { /* non-critical */ }
  try {
    const places = await fetchPlacesForLinks(site, { lat, lng });
    placesItems = places
      .sort((a, b) => (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity))
      .slice(0, 6)
      .map(({ name, url, meta }) => ({ name, url, meta }));
    placesHtml = linkListSection(
      'Places nearby',
      `Places near ${venue.name}`,
      placesItems,
      venue.region
        ? { url: `${site.url}/places?region=${encodeURIComponent(venue.region)}`, label: `See all places in ${venue.region}` }
        : { url: `${site.url}/places`, label: 'See all places in Ghana' },
    );
  } catch { /* non-critical */ }
  try {
    const venues = await fetchRestaurantsForLinks(site, {
      lat,
      lng,
      city: lat != null ? undefined : city,
      limit: 6,
    });
    moreRestaurantsItems = venues
      .filter((v) => v.url !== canonical)
      .slice(0, 6)
      .map(({ name, url, meta }) => ({ name, url, meta }));
    moreRestaurantsHtml = linkListSection(
      'More restaurants nearby',
      `More restaurants near ${venue.name}`,
      moreRestaurantsItems,
      venue.city
        ? { url: `${site.url}/restaurants?city=${encodeURIComponent(venue.city)}`, label: `See all restaurants in ${venue.city}` }
        : { url: `${site.url}/restaurants`, label: 'See all restaurants in Ghana' },
    );
  } catch { /* non-critical */ }

  const bodyHtml = `
      ${venue.coverPhoto ? `<figure><img src="${escapeHtml(venue.coverPhoto)}" alt="${escapeHtml(`${venue.name} in ${city}`)}" fetchpriority="high"></figure>` : ''}
      <p><strong>${escapeHtml(about)}</strong></p>
      <p>${cuisine ? `<strong>Cuisine:</strong> ${escapeHtml(cuisine)}<br>` : ''}${where ? `<strong>Location:</strong> ${escapeHtml(where)}<br>` : ''}${rating != null ? `<strong>Rating:</strong> ${rating.toFixed(1)}${reviewCount ? ` from ${reviewCount} ${reviewCount === 1 ? 'review' : 'reviews'}` : ''}` : ''}</p>
      ${thingsToDoHtml}
      ${placesHtml}
      ${moreRestaurantsHtml}`;

  const schema = {
    '@context': 'https://schema.org',
    '@type': 'Restaurant',
    name: venue.name,
    description: about.slice(0, 155),
    url: canonical,
    ...(venue.coverPhoto ? { image: venue.coverPhoto } : {}),
    ...(lat != null && lng != null
      ? { geo: { '@type': 'GeoCoordinates', latitude: lat, longitude: lng } }
      : {}),
    address: {
      '@type': 'PostalAddress',
      streetAddress: venue.addressLine || undefined,
      addressLocality: venue.city || undefined,
      addressRegion: venue.region || undefined,
      addressCountry: 'GH',
    },
    ...(rating != null && reviewCount
      ? {
          aggregateRating: {
            '@type': 'AggregateRating',
            ratingValue: rating,
            reviewCount,
            bestRating: 5,
            worstRating: 1,
          },
        }
      : {}),
    ...(cuisine ? { servesCuisine: (venue.cuisines || []).map(String) } : {}),
  };

  return buildHtml(site, {
    title: `${venue.name}${where ? ` — ${where}` : ''} | Restaurant`,
    description: `${venue.name}${cuisine ? `, ${cuisine}` : ''}${where ? ` in ${where}` : ''}.${rating != null ? ` Rated ${rating.toFixed(1)}/5${reviewCount ? ` from ${reviewCount} reviews` : ''}.` : ''} See the menu, nearby places and things to do around ${venue.name} on ${site.name}.`,
    keywords: [venue.name, cuisine, `restaurants in ${city}`, `places to eat in ${city}`, 'Ghana restaurants'].filter(Boolean).join(', '),
    image: venue.coverPhoto || site.defaultImage.url,
    url: canonical,
    canonical,
    rating: rating != null && reviewCount ? { value: rating, count: reviewCount } : undefined,
    bodyHtml,
    jsonLd: [
      schema,
      buildBreadcrumbSchema([
        { name: 'Home', url: `${site.url}/` },
        { name: 'Restaurants', url: `${site.url}/restaurants` },
        ...(venue.city ? [{ name: venue.city, url: `${site.url}/restaurants?city=${encodeURIComponent(venue.city)}` }] : []),
        { name: venue.name, url: canonical },
      ]),
      ...(thingsToDoItems.length ? [buildItemListSchema(site, thingsToDoItems)] : []),
      ...(placesItems.length ? [buildItemListSchema(site, placesItems)] : []),
      ...(moreRestaurantsItems.length ? [buildItemListSchema(site, moreRestaurantsItems)] : []),
    ],
  });
}

/**
 * Indexable catalogue hubs: /places?region=… and /restaurants?city=….
 *
 * These self-canonicalise (the SPA's SEO.tsx keeps the same parameter), so
 * the "See all …" links from the cross-vertical modules land on real,
 * indexable pages instead of views that canonicalise away. Only these two
 * parameter shapes are indexable — every deeper facet still collapses.
 */
async function handlePlacesListingPage(site, region) {
  let places = [];
  try {
    const params = new URLSearchParams({ limit: '24' });
    if (region) params.set('region', region);
    const body = await fetchJson(`${apiBase()}/api/${site.apiBrand}/places/search?${params}`);
    places = ((body && body.data && body.data.places) || []).filter((p) => p && p.slug && p.name);
  } catch { /* fall through to an empty-but-honest page */ }

  const heading = region ? `Places in ${region}` : 'Places to visit in Ghana';
  const canonical = region
    ? `${site.url}/places?region=${encodeURIComponent(region)}`
    : `${site.url}/places`;
  const items = places.slice(0, 24).map((p) => ({
    name: String(p.name),
    url: `${site.url}/places/${encodeURIComponent(p.slug)}`,
    meta: p.town || p.city || '',
  }));
  const bodyHtml = `
      <p>${region ? `Places, towns and attractions to visit in ${escapeHtml(region)}, Ghana.` : 'Places, towns and attractions to visit across Ghana.'}</p>
      ${linkListSection('Places', heading, items)}`;

  return buildHtml(site, {
    title: heading,
    description: region
      ? `The best places to visit in ${region}, Ghana — heritage sites, nature and things to see, with the tours that take you there.`
      : 'The best places to visit in Ghana — heritage sites, nature, cities and hidden gems, with the tours that take you there.',
    keywords: [region ? `places in ${region}` : 'places to visit in Ghana', 'Ghana attractions', 'things to see in Ghana'].join(', '),
    url: canonical,
    canonical,
    bodyHtml,
    jsonLd: [
      buildBreadcrumbSchema([
        { name: 'Home', url: `${site.url}/` },
        { name: 'Places', url: `${site.url}/places` },
        ...(region ? [{ name: region, url: canonical }] : []),
      ]),
      ...(items.length ? [buildItemListSchema(site, items)] : []),
    ],
  });
}

async function handleRestaurantsListingPage(site, city) {
  let venues = [];
  try {
    const params = new URLSearchParams({ brand: venueBrandFor(site), limit: '24', sort: 'rating' });
    if (city) params.set('city', city);
    const body = await fetchJson(`${apiBase()}/api/restaurant-venues?${params}`);
    venues = ((body && body.data && body.data.venues) || []).filter((v) => v && v.slug && v.name);
  } catch { /* fall through to an empty-but-honest page */ }

  const heading = city ? `Restaurants in ${city}` : 'Restaurants in Ghana';
  const canonical = city
    ? `${site.url}/restaurants?city=${encodeURIComponent(city)}`
    : `${site.url}/restaurants`;
  const items = venues.slice(0, 24).map((v) => ({
    name: String(v.name),
    url: `${site.url}/restaurants/${encodeURIComponent(v.slug)}`,
    meta: [v.cuisines && v.cuisines[0], v.neighbourhood || v.city].filter(Boolean).join(' · '),
  }));
  const bodyHtml = `
      <p>${city ? `Where to eat in ${escapeHtml(city)}, Ghana — restaurants with Travio reviews, cuisines and locations.` : 'Where to eat in Ghana — restaurants with Travio reviews, cuisines and locations.'}</p>
      ${linkListSection('Restaurants', heading, items)}`;

  return buildHtml(site, {
    title: heading,
    description: city
      ? `The best restaurants in ${city}, Ghana — filter by cuisine, price and dietary needs, with ratings from real diners.`
      : 'The best restaurants in Ghana — filter by cuisine, price and dietary needs, with ratings from real diners.',
    keywords: [city ? `restaurants in ${city}` : 'Ghana restaurants', `places to eat${city ? ` in ${city}` : ''}`, 'Ghana food'].join(', '),
    url: canonical,
    canonical,
    bodyHtml,
    jsonLd: [
      buildBreadcrumbSchema([
        { name: 'Home', url: `${site.url}/` },
        { name: 'Restaurants', url: `${site.url}/restaurants` },
        ...(city ? [{ name: city, url: canonical }] : []),
      ]),
      ...(items.length ? [buildItemListSchema(site, items)] : []),
    ],
  });
}

function handleStaticPage(site, path) {
  // Copy is brand-neutral on purpose: `{brand}` resolves to the requesting
  // brand, so one table serves every storefront.
  const pages = {
    '/about-us': {
      title: 'About Us',
      description: 'Learn about {brand} — Ghana\'s premier tour platform. We connect travelers with authentic local experiences across Ghana.',
      keywords: '{brand}, about us, Ghana tour company, Ghana travel platform',
    },
    '/faq': {
      title: 'Frequently Asked Questions',
      description: 'Find answers to common questions about booking Ghana tours, cancellation policies, pickup details, and more.',
      keywords: 'Ghana tours FAQ, booking questions, cancellation policy, Ghana travel help',
    },
    '/help-centre': {
      title: 'Help Centre',
      description: 'Get help with your Ghana tour booking. Find answers about payments, cancellations, pickup, and more.',
      keywords: 'Ghana tours help, booking support, customer service',
    },
    '/contact-us': {
      title: 'Contact Us',
      description: 'Get in touch with {brand}. Contact us for booking inquiries, partnerships, and support.',
      keywords: 'contact {brand}, Ghana tours support',
    },
    '/stories': {
      title: 'Travel Stories from Ghana',
      description: 'Read inspiring travel stories from Ghana. Discover hidden gems, local culture, food, and adventure experiences.',
      keywords: 'Ghana travel stories, Ghana blog, travel experiences Ghana',
    },
    '/reviews': {
      title: 'Reviews & Testimonials',
      description: 'Read reviews from travelers who booked Ghana tours through {brand}.',
      keywords: 'Ghana tours reviews, {brand} reviews',
    },
    '/places': {
      title: 'Places to Visit in Ghana',
      description: 'Explore Ghana by place — heritage sites, national parks, beaches and cities — then book the tours that take you there with {brand}.',
      keywords: 'places to visit in Ghana, Ghana attractions, Ghana landmarks, things to see in Ghana',
    },
    '/careers': {
      title: 'Careers',
      description: 'Join the {brand} team. Explore career opportunities in Ghana\'s growing tourism industry.',
      keywords: '{brand} careers, Ghana tourism jobs',
    },
    '/blog': {
      title: 'Travel Stories & Blog',
      description: 'Read inspiring travel stories from Ghana. Discover hidden gems, local culture, food experiences, wildlife adventures, and travel tips for your Ghana vacation.',
      keywords: 'Ghana travel blog, Ghana travel stories, Ghana travel guide, things to do in Ghana',
    },
    '/partnerships': {
      title: 'Partnerships',
      description: 'Partner with {brand}. We work with hotels, transport providers, travel agents, and content creators to grow Ghana tourism.',
      keywords: 'Ghana tourism partnership, travel partnership Ghana, {brand} partners',
    },
    '/content-creators': {
      title: 'Content Creators Programme',
      description: 'Join the {brand} content creators programme. Collaborate with us on Ghana travel content and experiences.',
      keywords: 'Ghana travel content creators, influencer programme Ghana, travel collaboration',
    },
    '/travel-agents': {
      title: 'For Travel Agents',
      description: '{brand} works with travel agents worldwide to book authentic Ghana tours and experiences for their clients.',
      keywords: 'Ghana travel agents, book Ghana tours for clients, Ghana tour operator B2B',
    },
    '/hotels': {
      title: 'For Hotels & Accommodation Providers',
      description: 'Partner with {brand} to offer your guests curated Ghana tours and experiences. Add value to every stay.',
      keywords: 'Ghana hotels tours, hotel partnership Ghana, guest experiences Ghana',
    },
    '/transport': {
      title: 'Transport & Airport Transfers',
      description: 'Book reliable airport transfers and transport across Ghana with {brand}. Private drivers, comfortable vehicles, punctual pickup.',
      keywords: 'Ghana airport transfer, Accra airport pickup, Ghana transport service, private driver Ghana',
    },
    '/transport-providers': {
      title: 'For Transport Providers',
      description: 'Partner with {brand} as a transport provider. Grow your Ghana transfer and transport business with qualified bookings.',
      keywords: 'Ghana transport providers, partner transport Ghana, Ghana driver partnership',
    },
    '/terms-and-conditions': {
      title: 'Terms & Conditions',
      description: 'Read the terms and conditions governing bookings and use of the {brand} platform.',
      keywords: '{brand} terms, booking terms Ghana tours',
    },
    '/privacy-policy': {
      title: 'Privacy Policy',
      description: 'Learn how {brand} collects, uses, and protects your personal data.',
      keywords: '{brand} privacy policy, data protection Ghana',
    },
    '/cookies-policy': {
      title: 'Cookie Policy',
      description: 'How {brand} uses cookies and similar technologies, and how you can control them.',
      keywords: '{brand} cookie policy, cookies Ghana tours',
    },
    '/refund-policy': {
      title: 'Refund Policy',
      description: 'Understand the cancellation and refund policy for tours booked through {brand}.',
      keywords: 'Ghana tours refund policy, cancellation policy Ghana tours',
    },
    '/foundation': {
      // Was hardcoded to 'Expedition-Go Foundation', which is a different brand
      // and contradicted the live page's own <h1> ('Every journey can make a
      // difference.'). The frontend's SEO component is the source of truth for
      // this page; this fallback now matches it.
      title: 'Every Journey Makes a Difference',
      description:
        'The {brand} Foundation supports community, conservation and education projects across Ghana, so every booking helps fund grassroots work.',
      keywords: '{brand} Foundation, Ghana community tourism, responsible travel Ghana',
    },
    '/supplier-terms': {
      title: 'Supplier Terms',
      description: 'Terms and conditions for suppliers listing tours and experiences on {brand}.',
      keywords: '{brand} supplier terms, list tours Ghana',
    },
    '/december-deals': {
      title: 'TravioGhana Massive December Deals | Save on Ghana\'s Signature Tours',
      description:
        'Massive December Deals from {brand}: save on Cape Coast & Kakum, Accra City, Shai Hills and Boti Falls tours — plus combo deals with extra savings when you book 3 or all 4 hero tours.',
      keywords:
        '{brand} December deals, Ghana tour deals, Cape Coast tour discount, Accra city tour offer, Shai Hills tour, Boti Falls tour, Ghana combo tour deals',
    },
  };

  const page = pages[path];
  if (!page) return null;

  return buildHtml(site, {
    title: page.title,
    description: brandify(page.description, site),
    keywords: brandify(page.keywords, site),
    image: site.defaultImage.url,
    url: `${site.url}${path}`,
    canonical: `${site.url}${path}`,
    jsonLd: [buildBreadcrumbSchema([
      { name: 'Home', url: `${site.url}/` },
      { name: page.title, url: `${site.url}${path}` },
    ])],
  });
}

/**
 * Real 404 page. Returned with HTTP 404 (never a 200 homepage duplicate) so
 * Google stops treating unknown URLs as soft duplicates of the homepage.
 */
function handleNotFoundPage(site) {
  return buildHtml(site, {
    title: 'Page not found',
    description: `The page you are looking for could not be found. Browse Ghana tours and experiences on ${site.name} instead.`,
    image: site.defaultImage.url,
    url: `${site.url}/404`,
    canonical: `${site.url}/404`,
    robots: 'noindex, follow',
    bodyHtml: '<p><a href="' + site.url + '/tours">Browse all Ghana tours</a></p>',
  });
}

/**
 * Branded holding page for an upstream failure. Sent with 503 + Retry-After so
 * crawlers come back instead of indexing an empty or wrong page, and never as
 * JSON (a crawler cannot read it).
 */
function handleUnavailablePage(site) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="robots" content="noindex, follow">
  <title>${escapeHtml(site.name)} — please try again</title>
</head>
<body>
  <h1>${escapeHtml(site.name)}</h1>
  <p>This page is temporarily unavailable. Please try again in a moment.</p>
  <p><a href="${site.url}/tours">Browse all Ghana tours</a></p>
</body>
</html>`;
}

// ── Express handler ──────────────────────────────────────────────────

exports.prerender = async (req, res) => {
  const site = resolveBrand(req);
  try {
    const targetUrl = (req.query && req.query.url) || req.path;
    if (!targetUrl) {
      return res.status(400).json({ status: 'error', message: 'Missing url parameter' });
    }

    const parsed = new URL(targetUrl, site.url);
    const path = parsed.pathname;
    const place = parsed.searchParams.get('place');
    const region = parsed.searchParams.get('region');
    const city = parsed.searchParams.get('city');

    let html = null;

    // Route to the right handler
    if (path === '/') {
      html = await handleHomePage(site);
    } else if (path.startsWith('/tour/')) {
      // Both forms the storefront can address arrive here:
      // /tour/<id>/<slug> (canonical — what the SPA links and the sitemap lists)
      // and /tour/<slug> or /tour/<id> (legacy/short forms). The lookup key is
      // always the final segment; the canonical emitted is the tour's own
      // id+slug, so both forms agree on one URL.
      const segments = path.replace('/tour/', '').split('/').filter(Boolean).map(decodeURIComponent);
      const slug = segments[segments.length - 1] || '';
      const tourId = segments.length > 1 ? segments[0] : '';
      html = slug ? await handleTourPage(site, slug) : null;
      // Approving a title edit regenerates the slug, so a link that still
      // carries the old slug would 404 for crawlers even though the SPA route
      // (/tour/:tourId/:tourSlug) resolves it by id. Retry with the id segment
      // and let the canonical point at the new id+slug URL.
      if (!html && tourId && tourId !== slug) html = await handleTourPage(site, tourId);
    } else if (path === '/tours') {
      html = await handleListingsPage(site, place);
    } else if (path.startsWith('/supplier/')) {
      const name = decodeURIComponent(path.replace('/supplier/', ''));
      html = buildHtml(site, {
        title: `${name} - Ghana Tour Operator`,
        description: `Book tours with ${name} on ${site.name}. Authentic Ghana tours and experiences.`,
        keywords: `${name}, Ghana tour operator, Ghana tours`,
        image: site.defaultImage.url,
        url: `${site.url}${path}`,
        canonical: `${site.url}${path}`,
        jsonLd: [buildBreadcrumbSchema([
          { name: 'Home', url: `${site.url}/` },
          { name: name, url: `${site.url}${path}` },
        ])],
      });
    } else if (path.startsWith('/places/')) {
      // Curated place detail — /places/<slug> is the SPA's Places page.
      const slug = decodeURIComponent(path.replace(/^\/places\//, '').replace(/\/+$/, ''));
      html = slug ? await handlePlacePage(site, slug) : null;
    } else if (path === '/places' && region) {
      // The region hub is a real, self-canonical page (bare /places is the
      // build-time prerender's; only the ?region= variant reaches us).
      html = await handlePlacesListingPage(site, region);
    } else if (path === '/restaurants') {
      html = await handleRestaurantsListingPage(site, city);
    } else if (path.startsWith('/restaurants/')) {
      // Restaurant detail — the SPA route /restaurants/<slug>. ('own' is the
      // build-time supplier page and never reaches the backend.)
      const slug = decodeURIComponent(path.replace(/^\/restaurants\//, '').replace(/\/+$/, ''));
      html = slug && slug !== 'own' ? await handleRestaurantPage(site, slug) : null;
    } else if (path.startsWith('/blog/')) {
      // Admin-published article — the SPA route /blog/<slug>. The exact /blog
      // hub stays in handleStaticPage; anything beneath it is an article, and
      // without this branch it fell through to a 404 for every published post.
      const slug = decodeURIComponent(path.replace(/^\/blog\//, '').replace(/\/+$/, ''));
      html = slug ? await handleBlogArticlePage(site, slug) : null;
    } else {
      html = handleStaticPage(site, path);
    }

    if (!html) {
      // Unknown URL → real 404. Previously this fell back to the homepage with
      // HTTP 200, which made every unknown path a soft duplicate of "/" and
      // kept them stuck in Google's "Discovered – currently not indexed".
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.setHeader('X-Prerender', 'true');
      return res.status(404).send(handleNotFoundPage(site));
    }

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.setHeader('X-Prerender', 'true');
    return res.status(200).send(html);
  } catch (err) {
    console.error('[Prerender] Error:', err.message);
    // 503 + HTML + noindex: a transient API/rate-limit failure is a "try
    // again later", not a broken page. JSON here used to leave crawlers with
    // nothing to parse and an unretryable error.
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Retry-After', '120');
    res.setHeader('X-Prerender', 'error');
    return res.status(503).send(handleUnavailablePage(site));
  }
};

// Exposed for unit tests (the handlers are exercised through `prerender`).
exports._internal = {
  BRANDS,
  DEFAULT_BRAND,
  normalizeHost,
  resolveBrand,
  brandify,
  buildHtml,
  handleStaticPage,
  handleNotFoundPage,
  handleUnavailablePage,
};
