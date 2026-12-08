const jwt = require('jsonwebtoken');

if (process.env.NODE_ENV === 'production') {
  if (!process.env.JWT_SECRET) throw new Error('JWT_SECRET is required in production');
  if (!process.env.JWT_REFRESH_SECRET) throw new Error('JWT_REFRESH_SECRET is required in production');
}

const ACCESS_TOKEN_SECRET = process.env.JWT_SECRET || 'fallback-dev-secret';
const REFRESH_TOKEN_SECRET = (process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET || 'fallback-refresh-secret') + '_refresh';
const PASSWORD_RESET_SECRET = process.env.JWT_PASSWORD_RESET_SECRET || (process.env.JWT_SECRET || 'fallback-reset-secret') + '_password_reset';
// Cross-storefront handoff tickets. Derived from JWT_SECRET like the others, so
// api.expeditiongotours.com and apiv1.travioafrica.com — which resolve to the
// same deployment — sign and verify the same ticket.
const SSO_TICKET_SECRET = process.env.JWT_SSO_SECRET || (process.env.JWT_SECRET || 'fallback-sso-secret') + '_sso';
// Guest booking access links. A guest has no account, so the confirmation
// email carries a signed, booking-scoped credential that the storefront
// exchanges for a normal GuestAccess token. Derived from JWT_SECRET like the
// other secrets so every API instance verifies the same link.
const BOOKING_ACCESS_SECRET = process.env.JWT_BOOKING_ACCESS_SECRET || (process.env.JWT_SECRET || 'fallback-booking-access-secret') + '_booking_access';
// Email verification. Derived from JWT_SECRET like the reset/SSO/booking
// secrets so every API instance agrees, but with its own suffix so a token
// minted for one purpose cannot be replayed as another.
const EMAIL_VERIFY_SECRET = process.env.JWT_EMAIL_VERIFY_SECRET || (process.env.JWT_SECRET || 'fallback-email-verify-secret') + '_email_verify';

const ACCESS_TOKEN_EXPIRY = '1h';
// "Remember me" for a consumer booking site is a long-lived session: the
// customer expects to come back weeks later already signed in. Every refresh
// mints a new 30-day token, so an active customer never expires; only one who
// goes a full month without visiting signs in again. Override with
// REFRESH_TOKEN_EXPIRY (e.g. "14d") if the policy ever tightens.
const REFRESH_TOKEN_EXPIRY = process.env.REFRESH_TOKEN_EXPIRY || '30d';
const PASSWORD_RESET_EXPIRY = '15m';
// Short by design: the ticket exists only to cross an origin boundary, so it
// should be dead before anyone can find it in a browser history entry.
// Exported as seconds so the exchange can expire its single-use marker over
// exactly the same window.
const SSO_TICKET_EXPIRY_SECONDS = 120;
// A guest confirmation email is opened days or weeks after booking, often on
// another device, so this link must outlive the sessionStorage token. It is
// scoped to one booking and refuses once an account owns that booking.
const BOOKING_ACCESS_EXPIRY = process.env.BOOKING_ACCESS_EXPIRY || '30d';
// Short by design: verification is a one-off action, and a long-lived link in
// an old inbox is just another credential to leak.
const EMAIL_VERIFY_EXPIRY = process.env.EMAIL_VERIFY_EXPIRY || '24h';
const EMAIL_VERIFY_ISSUER = 'travio-api';
const EMAIL_VERIFY_AUDIENCE = 'email-verify';

function signAccessToken(payload) {
  return jwt.sign(payload, ACCESS_TOKEN_SECRET, { expiresIn: ACCESS_TOKEN_EXPIRY });
}

function signRefreshToken(payload) {
  return jwt.sign(payload, REFRESH_TOKEN_SECRET, { expiresIn: REFRESH_TOKEN_EXPIRY });
}

function verifyAccessToken(token) {
  return jwt.verify(token, ACCESS_TOKEN_SECRET);
}

function verifyRefreshToken(token) {
  return jwt.verify(token, REFRESH_TOKEN_SECRET);
}

/** "30d" / "12h" / "45m" / "90s" → milliseconds. */
function durationToMs(value, fallbackMs) {
  const match = /^(\d+)\s*([smhd])$/i.exec(String(value || '').trim());
  if (!match) return fallbackMs;
  const amount = Number(match[1]);
  const unit = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2].toLowerCase()];
  return amount * unit;
}

const isProduction = process.env.NODE_ENV === 'production';

// Auth cookie scope. Auth is Bearer-first (frontends store the token in
// localStorage and send the Authorization header), so cookies are secondary.
// Cookies are host-only by default: a token minted by api.travioghana.com is
// then sent back only to that API host, never to admin/supplier storefronts
// (which may run on Vercel) or to a different brand's API. A parent domain
// such as `.travioafrica.com` is rejected by the browser when the response
// comes from api.travioghana.com, which silently breaks cookie-based sign-in.
// Set AUTH_COOKIE_DOMAIN only when a deployment genuinely needs to share the
// cookie across subdomains.
const COOKIE_DOMAIN = process.env.AUTH_COOKIE_DOMAIN?.trim() || undefined;

// Before host-only scoping, Africa auth cookies were issued for this parent
// domain. Clear it on Africa API responses so a stale cookie of the same name
// cannot shadow the new host-only token. Ghana/Expedition hosts never had a
// valid parent-domain cookie, so this cleanup is scoped to *.travioafrica.com.
const LEGACY_COOKIE_DOMAIN = '.travioafrica.com';

const COOKIE_OPTIONS = Object.freeze({
  accessToken: {
    httpOnly: true,
    secure: isProduction,
    sameSite: isProduction ? 'none' : 'lax',
    domain: isProduction ? COOKIE_DOMAIN : undefined,
    path: '/',
    maxAge: 60 * 60 * 1000,
  },
  refreshToken: {
    httpOnly: true,
    secure: isProduction,
    sameSite: isProduction ? 'none' : 'lax',
    domain: isProduction ? COOKIE_DOMAIN : undefined,
    path: '/api/auth',
    // Matches REFRESH_TOKEN_EXPIRY so the cookie never outlives (or dies
    // before) the token it carries.
    maxAge: durationToMs(REFRESH_TOKEN_EXPIRY, 30 * 24 * 60 * 60 * 1000),
  },
});

function signPasswordResetToken(payload) {
  return jwt.sign(payload, PASSWORD_RESET_SECRET, { expiresIn: PASSWORD_RESET_EXPIRY });
}

function verifyPasswordResetToken(token) {
  return jwt.verify(token, PASSWORD_RESET_SECRET);
}

/**
 * A one-time credential that lets a signed-in user land on another storefront
 * of ours already authenticated.
 *
 * The payload is `{ userId, jti, dest }`. `dest` binds the ticket to the site
 * it was minted for, so a ticket captured on the way to travioghana.com cannot
 * be replayed against any other origin; `jti` makes it single-use.
 */
function signSsoTicket(payload) {
  return jwt.sign(payload, SSO_TICKET_SECRET, { expiresIn: SSO_TICKET_EXPIRY_SECONDS });
}

function verifySsoTicket(token) {
  return jwt.verify(token, SSO_TICKET_SECRET);
}

/**
 * Signed link from a guest confirmation email to that one booking.
 *
 * `purpose` is checked on verify so a token minted for another feature can
 * never be replayed here. The payload is `{ bookingId, email, purpose }`;
 * `email` is contextual (the address the mail went to), not a credential —
 * the booking id is what the token authorises.
 */
function signBookingAccessToken(payload) {
  return jwt.sign(
    { ...payload, purpose: 'booking-access' },
    BOOKING_ACCESS_SECRET,
    { expiresIn: BOOKING_ACCESS_EXPIRY },
  );
}

function verifyBookingAccessToken(token) {
  const payload = jwt.verify(token, BOOKING_ACCESS_SECRET);
  if (!payload || payload.purpose !== 'booking-access' || !payload.bookingId) {
    throw new Error('Invalid booking access token');
  }
  return payload;
}

/**
 * Email-verification link.
 *
 * Bound to `{ userId, email }` so a link sent to an old address stops working
 * after the account email changes. The `purpose` claim mirrors the booking
 * link and makes cross-feature replay impossible even if a secret were shared.
 */
function signEmailVerifyToken({ userId, email }) {
  return jwt.sign(
    { userId, email, purpose: 'email-verify' },
    EMAIL_VERIFY_SECRET,
    {
      expiresIn: EMAIL_VERIFY_EXPIRY,
      issuer: EMAIL_VERIFY_ISSUER,
      audience: EMAIL_VERIFY_AUDIENCE,
    },
  );
}

function verifyEmailVerifyToken(token) {
  const payload = jwt.verify(token, EMAIL_VERIFY_SECRET, {
    issuer: EMAIL_VERIFY_ISSUER,
    audience: EMAIL_VERIFY_AUDIENCE,
  });
  if (!payload || payload.purpose !== 'email-verify' || !payload.userId || !payload.email) {
    throw new Error('Invalid email verification token');
  }
  return payload;
}

function clearLegacyAuthCookies(res) {
  if (!isProduction || COOKIE_DOMAIN) return;
  if (typeof res.clearCookie !== 'function') return;
  const hostname = (res.req?.hostname || '').toLowerCase();
  if (hostname !== 'travioafrica.com' && !hostname.endsWith('.travioafrica.com')) return;
  const base = { domain: LEGACY_COOKIE_DOMAIN, secure: true, sameSite: 'none' };
  res.clearCookie('accessToken', { ...base, path: '/' });
  res.clearCookie('refreshToken', { ...base, path: '/api/auth' });
}

function setAuthCookies(res, accessToken, refreshToken) {
  res.cookie('accessToken', accessToken, COOKIE_OPTIONS.accessToken);
  res.cookie('refreshToken', refreshToken, COOKIE_OPTIONS.refreshToken);
  clearLegacyAuthCookies(res);
}

function clearAuthCookies(res) {
  const opts = { ...COOKIE_OPTIONS.accessToken, maxAge: 0 };
  const refreshOpts = { ...COOKIE_OPTIONS.refreshToken, maxAge: 0 };
  res.cookie('accessToken', '', opts);
  res.cookie('refreshToken', '', refreshOpts);
  clearLegacyAuthCookies(res);
}

module.exports = {
  signAccessToken,
  signRefreshToken,
  signPasswordResetToken,
  signSsoTicket,
  signBookingAccessToken,
  signEmailVerifyToken,
  verifyAccessToken,
  verifyRefreshToken,
  verifyPasswordResetToken,
  verifySsoTicket,
  verifyBookingAccessToken,
  verifyEmailVerifyToken,
  SSO_TICKET_EXPIRY_SECONDS,
  BOOKING_ACCESS_EXPIRY,
  EMAIL_VERIFY_EXPIRY,
  setAuthCookies,
  clearAuthCookies,
};
