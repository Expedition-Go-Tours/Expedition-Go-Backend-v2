const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const prisma = require('./prismaClient');

// Tokens leave this list by EXPIRY, never by count. The previous 20-entry cap
// was the reason customers were "always logged out": both storefronts and
// every open tab refresh independently (roughly hourly), so an idle device's
// hash fell out of the top 20 within hours and its next refresh was rejected
// as revoked. The cap below is only a runaway safety valve.
const MAX_REFRESH_TOKENS = 100;

// Tokens are pruned a minute past their exp so clock skew between this process
// and the signer cannot revoke a token that is still valid.
const EXPIRY_SKEW_MS = 60 * 1000;

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/** Epoch milliseconds from the JWT's own exp, or null for opaque values. */
function expiryOf(token) {
  try {
    const decoded = jwt.decode(token);
    return decoded && typeof decoded.exp === 'number' ? decoded.exp * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * Read the stored family.
 *
 * Two shapes exist in the column:
 *   - legacy: a bare hash (pre-family) or an array of bare hashes
 *   - current: an array of `{ h, exp }` entries
 * Both are read here; writes always use the current shape.
 */
function parseEntries(raw) {
  if (!raw) return [];
  if (!raw.startsWith('[')) return [{ h: raw, exp: null }];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [{ h: raw, exp: null }];
    return parsed
      .map((entry) => {
        if (typeof entry === 'string') return { h: entry, exp: null };
        if (entry && typeof entry.h === 'string') {
          return { h: entry.h, exp: typeof entry.exp === 'number' ? entry.exp : null };
        }
        return null;
      })
      .filter(Boolean);
  } catch {
    return [{ h: raw, exp: null }];
  }
}

/** Drop expired entries, dedupe, and keep the newest MAX_REFRESH_TOKENS. */
function tidy(entries, now = Date.now()) {
  const seen = new Set();
  const live = [];
  for (const entry of entries) {
    if (entry.exp != null && entry.exp + EXPIRY_SKEW_MS <= now) continue;
    if (seen.has(entry.h)) continue;
    seen.add(entry.h);
    live.push(entry);
    if (live.length >= MAX_REFRESH_TOKENS) break;
  }
  return live;
}

async function getStoredEntries(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { refreshToken: true },
  });
  return parseEntries(user?.refreshToken);
}

async function writeStoredEntries(userId, entries) {
  const next = tidy(entries);
  await prisma.user.update({
    where: { id: userId },
    data: { refreshToken: next.length ? JSON.stringify(next) : null },
  });
}

async function storeRefreshToken(userId, refreshToken) {
  const entry = { h: hashToken(refreshToken), exp: expiryOf(refreshToken) };
  const current = await getStoredEntries(userId);
  await writeStoredEntries(userId, [entry, ...current.filter((t) => t.h !== entry.h)]);
}

async function validateRefreshToken(userId, refreshToken) {
  const entries = await getStoredEntries(userId);
  const hashed = hashToken(refreshToken);
  return entries.some((entry) => entry.h === hashed);
}

async function rotateRefreshToken(userId, oldRefreshToken, newRefreshToken) {
  const entries = await getStoredEntries(userId);
  const hashedOld = hashToken(oldRefreshToken);
  if (!entries.some((entry) => entry.h === hashedOld)) return false;

  const entry = { h: hashToken(newRefreshToken), exp: expiryOf(newRefreshToken) };
  // Keep the used token in the family so an overlapping refresh from another
  // tab or device still validates. It leaves by exp, not by count.
  await writeStoredEntries(userId, [entry, ...entries.filter((t) => t.h !== entry.h)]);
  return true;
}

async function clearRefreshToken(userId) {
  await writeStoredEntries(userId, []);
}

module.exports = {
  storeRefreshToken,
  validateRefreshToken,
  rotateRefreshToken,
  clearRefreshToken,
  // Exported for tests: these are the rules that keep customers signed in.
  __internals: { parseEntries, tidy, expiryOf, MAX_REFRESH_TOKENS },
};
