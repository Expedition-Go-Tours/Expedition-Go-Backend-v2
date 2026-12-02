/**
 * Booking contact-email canonicalisation and deliverability.
 *
 * Guest checkout is the only way a paid booking can be created with no
 * `customerId`, so a mistyped address has two consequences: the confirmation
 * cannot be delivered, and later account-side duplicate checks cannot see the
 * booking. This module gives every booking path one canonical comparison form
 * and a DNS check that rejects domains that cannot receive mail.
 *
 * DNS failures are treated carefully:
 *  - NXDOMAIN / no MX / no A or AAAA  → reject (the domain cannot receive mail)
 *  - resolver timeout / SERVFAIL      → allow (a transient DNS problem must not
 *    block every checkout)
 */
const dns = require('dns').promises;
const { domainToASCII, domainToUnicode } = require('url');

const CACHE_TTL_MS = 10 * 60 * 1000;
const FAILURE_TTL_MS = 60 * 1000;
const DNS_TIMEOUT_MS = 1500;

const cache = new Map();

function clearEmailDomainCache() {
  cache.clear();
}

function splitEmail(value) {
  const raw = String(value || '').trim();
  const at = raw.lastIndexOf('@');
  if (at <= 0 || at === raw.length - 1) return null;
  return {
    local: raw.slice(0, at).trim(),
    domain: raw.slice(at + 1).trim().replace(/\.$/, ''),
  };
}

/** Lower-case local part + ASCII (punycode) domain. Empty for malformed input. */
function canonicalEmail(value) {
  const parts = splitEmail(value);
  if (!parts) return '';
  const asciiDomain = domainToASCII(parts.domain);
  if (!asciiDomain) return '';
  return `${parts.local.toLowerCase()}@${asciiDomain.toLowerCase()}`;
}

/**
 * Both the ASCII and Unicode spellings of the same domain, so a stored
 * IDN address matches whichever form the client submitted.
 */
function emailVariants(value) {
  const canonical = canonicalEmail(value);
  if (!canonical) return [];
  const parts = splitEmail(canonical);
  const variants = new Set([canonical]);
  const unicodeDomain = domainToUnicode(parts.domain);
  if (unicodeDomain) {
    const unicode = `${parts.local}@${unicodeDomain.toLowerCase()}`;
    variants.add(unicode);
    const asciiAgain = domainToASCII(unicodeDomain);
    if (asciiAgain) variants.add(`${parts.local}@${asciiAgain.toLowerCase()}`);
  }
  return [...variants];
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error('DNS lookup timed out');
        error.code = 'ETIMEOUT';
        reject(error);
      }, ms);
    }),
  ]);
}

async function resolveDomain(domain, resolvers) {
  // MX first. ENOTFOUND / ENODATA means there is no MX; fall through to A/AAAA.
  try {
    const mx = await withTimeout(resolvers.resolveMx(domain), DNS_TIMEOUT_MS);
    if (Array.isArray(mx) && mx.some((row) => row && row.exchange)) {
      return { ok: true };
    }
  } catch (error) {
    if (['ETIMEOUT', 'ESERVFAIL', 'EAI_AGAIN', 'ECONNREFUSED'].includes(error.code)) {
      return { ok: true, failOpen: true };
    }
    // ENOTFOUND / ENODATA (and anything else) falls through to the A/AAAA
    // fallback below, because some small domains accept mail on their A record.
  }

  for (const lookup of ['resolve4', 'resolve6']) {
    try {
      const rows = await withTimeout(resolvers[lookup](domain), DNS_TIMEOUT_MS);
      if (Array.isArray(rows) && rows.length > 0) return { ok: true };
    } catch (error) {
      if (['ETIMEOUT', 'ESERVFAIL', 'EAI_AGAIN', 'ECONNREFUSED'].includes(error.code)) {
        return { ok: true, failOpen: true };
      }
    }
  }

  return {
    ok: false,
    message: 'This email domain cannot receive mail. Please check the address.',
  };
}

/**
 * Validate that an address's domain can receive mail. Returns `{ ok, message }`.
 * Results are cached for ten minutes (one minute for failures) so a checkout
 * retry does not depend on a fresh DNS round-trip.
 */
async function validateEmailDomain(value, resolvers = dns) {
  const parts = splitEmail(value);
  if (!parts) {
    return { ok: false, message: 'A valid email address is required.' };
  }
  const domain = domainToASCII(parts.domain);
  if (!domain) {
    return { ok: false, message: 'A valid email domain is required.' };
  }

  const key = domain.toLowerCase();
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.result;

  const result = await resolveDomain(key, resolvers);
  cache.set(key, {
    result,
    expiresAt: Date.now() + (result.ok ? CACHE_TTL_MS : FAILURE_TTL_MS),
  });
  return result;
}

module.exports = {
  canonicalEmail,
  emailVariants,
  validateEmailDomain,
  clearEmailDomainCache,
};
