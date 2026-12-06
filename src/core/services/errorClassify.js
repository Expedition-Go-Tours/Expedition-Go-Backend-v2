/**
 * System-error classification for the admin "System errors" incident feed.
 *
 * Turns a 5xx failure into a stable, dedupable, human-readable incident so an
 * admin can see "Checkout is failing for customers" instead of a raw stack.
 * The shape mirrors what `middleware/errorMiddleware.js` already audits, but
 * only `real` (5xx) errors become incidents — 4xx and auth noise stay in the
 * audit trail only.
 */

const crypto = require('crypto');

/** Route prefix → domain, matched most-specific-first. */
const DOMAIN_RULES = [
  ['/webhooks/stripe', 'stripe'],
  ['/webhooks/paypal', 'paypal'],
  ['/checkout', 'payment'],
  ['/payments', 'payment'],
  ['/payment', 'payment'],
  ['/bookings', 'booking'],
  ['/booking', 'booking'],
  ['/suppliers', 'supplier'],
  ['/supplier', 'supplier'],
  ['/auth', 'auth'],
  ['/login', 'auth'],
  ['/tours', 'tours'],
  ['/places', 'places'],
  ['/admin', 'admin'],
];

/** Domains where a backend failure directly costs money or blocks a customer. */
const MONEY_DOMAINS = new Set(['payment', 'booking', 'stripe', 'paypal']);

/** Human, customer-facing label for each domain. */
const DOMAIN_LABEL = {
  payment: 'a checkout / payment',
  booking: 'a booking',
  stripe: 'a Stripe payment confirmation',
  paypal: 'a PayPal payment',
  supplier: 'the supplier area',
  auth: 'a login or account action',
  tours: 'the tours catalogue',
  places: 'the places guide',
  admin: 'the admin area',
  system: 'the system',
};

/** Plain-English hint for the likely cause, from the error shape. */
function causeHint(err) {
  const name = err?.name || '';
  const msg = String(err?.message || '');
  const code = err?.code;

  if (name === 'PrismaClientValidationError' || /Unknown argument/.test(msg)) {
    return 'a data-shape bug in the server (a field no longer matches the database)';
  }
  if (name === 'PrismaClientKnownRequestError') {
    if (code === 'P2002') return 'a duplicate record was written';
    if (code === 'P2025') return 'a record it expected was missing';
    return 'a database query failed';
  }
  if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed|network error/i.test(`${name} ${msg}`)) {
    return 'a connection to an external service failed';
  }
  if (/Stripe/i.test(name) || /stripe/i.test(msg)) {
    return 'the payment provider rejected the request';
  }
  if (name === 'TypeError' || /Cannot read propert/.test(msg) || /undefined is not/.test(msg)) {
    return 'a bug in the server code';
  }
  return 'an unexpected server error';
}

/** Normalize the message for a stable, human-visible key fragment. */
function normalizeForKey(message) {
  return String(message || '')
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, '<id>') // cuids
    .replace(/pi_[A-Za-z0-9]+/g, '<pi>')
    .replace(/\b\d{4,}\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}

function classifyErrorDomain(path) {
  // Normalize away the API base so the rules match the resource, not the
  // mount point: /api/v1/tours, /api/travioghana/checkout and
  // /api/v1/travioghana/supplier/… all resolve to the same resource path.
  const p = String(path || '')
    .split('?')[0]
    .replace(/^\/api(?:\/v\d+)?(?:\/(?:travioghana|travioafrica|expedition))?/, '');
  for (const [prefix, domain] of DOMAIN_RULES) {
    if (p.startsWith(prefix)) return domain;
  }
  return 'system';
}

/**
 * Build the incident shape for a 5xx error. Returns null when the error is
 * noise that must not become an incident (probes, route misses, auth).
 */
function buildIncident(err, req, statusCode) {
  const path = String((req && (req.originalUrl || req.url)) || '').split('?')[0];
  const code = statusCode || err?.statusCode || 500;
  if (code < 500) return null; // 4xx is a client/business outcome, not a bug

  const domain = classifyErrorDomain(path);
  const name = err?.name || 'Error';
  const message = err?.message || 'Unknown error';
  const route = `${(req && req.method) || 'GET'} ${path}`;
  const severity = MONEY_DOMAINS.has(domain) ? 'critical' : 'error';
  const key = [
    domain,
    path,
    name,
    crypto.createHash('sha1').update(normalizeForKey(message)).digest('hex').slice(0, 12),
  ].join(':');

  const hint = causeHint(err);
  const title = severity === 'critical'
    ? `Customer-facing failure in ${DOMAIN_LABEL[domain]}`
    : `System error in ${DOMAIN_LABEL[domain]}`;

  const messagePlain = `${hint.charAt(0).toUpperCase()}${hint.slice(1)} (${route}). ` +
    `This happened automatically — no further customer action was taken. Review it under Admin → System errors.`;

  const storefront = /travioghana/i.test(path) ? 'ghana' : null;

  return { domain, severity, key, name, message, route, statusCode: code, title, messagePlain, storefront };
}

module.exports = { buildIncident, classifyErrorDomain, DOMAIN_LABEL, MONEY_DOMAINS, causeHint };
