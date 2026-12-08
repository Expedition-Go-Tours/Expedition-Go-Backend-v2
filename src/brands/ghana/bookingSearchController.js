/**
 * Server-side Booking.com search proxy.
 *
 * The storefront's Vercel middleware normally calls SerpApi directly, but its
 * runtime environment may not carry the SerpApi key. The platform API already
 * has `SERPAPI_API_KEY`, so this route gives the middleware a key-safe fallback
 * instead of publishing unconfigured Booking.com sections.
 */
const catchAsync = require('../../core/services/catchAsync');
const AppError = require('../../core/services/appError');

const SERPAPI_ENDPOINT = 'https://serpapi.com/search.json';
const TIMEOUT_MS = 10_000;
const RESULT_LIMIT = 100;

function parseIsoDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || '').trim());
  if (!match) return null;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return Number.isNaN(date.getTime()) ? null : date;
}

function text(value, max) {
  return String(value || '').trim().slice(0, max);
}

exports.search = catchAsync(async (req, res, next) => {
  const query = text(req.query.q, 120);
  const city = text(req.query.city, 80);
  const checkIn = parseIsoDate(req.query.checkIn);
  const checkOut = parseIsoDate(req.query.checkOut);
  const adults = Number(req.query.adults || 2);
  const children = Number(req.query.children || 0);
  const rooms = Number(req.query.rooms || 1);
  const childAges = String(req.query.childAges || '')
    .split(',')
    .map((age) => Number(age.trim()))
    .filter((age) => Number.isInteger(age) && age >= 0 && age <= 17);

  if (query.length < 3) return next(new AppError('Search query is required', 400));
  if (!checkIn || !checkOut) return next(new AppError('Valid dates are required', 400));
  const nights = Math.round((checkOut.getTime() - checkIn.getTime()) / 86_400_000);
  if (nights < 1 || nights > 90) return next(new AppError('Invalid stay dates', 400));
  if (
    !Number.isInteger(adults) || adults < 1 || adults > 30
    || !Number.isInteger(children) || children < 0 || children > 10
    || !Number.isInteger(rooms) || rooms < 1 || rooms > 30
    || rooms > adults
    || (children > 0 && childAges.length !== children)
  ) {
    return next(new AppError('Invalid traveller selection', 400));
  }

  const apiKey = String(process.env.SERPAPI_API_KEY || process.env.VITE_SERP_API_KEY || '').trim();
  if (!apiKey) return next(new AppError('Booking.com search is not configured', 503));

  const base = city || query;
  const term = /ghana/i.test(base) ? base : `${base}, Ghana`;
  const params = new URLSearchParams({
    engine: 'booking',
    q: term,
    check_in_date: String(req.query.checkIn),
    check_out_date: String(req.query.checkOut),
    adults: String(adults),
    children: String(children),
    rooms: String(rooms),
    currency: 'USD',
    hl: 'en-us',
    device: 'desktop',
    limit: String(RESULT_LIMIT),
    api_key: apiKey,
  });
  if (children > 0) params.set('children_ages', childAges.join(','));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let upstream;
  try {
    upstream = await fetch(`${SERPAPI_ENDPOINT}?${params.toString()}`, {
      signal: controller.signal,
    });
  } catch {
    return next(new AppError('Booking.com search is unavailable', 502));
  } finally {
    clearTimeout(timer);
  }

  if (!upstream.ok) {
    if (upstream.status === 429) {
      return res.status(429).json({ status: 'fail', reason: 'quota' });
    }
    if (upstream.status === 401 || upstream.status === 403) {
      return next(new AppError('Booking.com search is not configured', 503));
    }
    return next(new AppError('Booking.com search is unavailable', 502));
  }

  const body = await upstream.json().catch(() => null);
  if (!body || body.search_metadata?.status === 'Error') {
    return next(new AppError('Booking.com search is unavailable', 502));
  }

  res.status(200).json({
    status: 'success',
    data: { properties: Array.isArray(body.properties) ? body.properties : [] },
  });
});
