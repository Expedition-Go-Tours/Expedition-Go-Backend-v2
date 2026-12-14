/**
 * Resolve manually created Stripe Payment Links (https://buy.stripe.com/...)
 * into the facts a sale needs.
 *
 * The agent pastes a link; nothing from the URL is trusted. We find the Payment
 * Link in our own Stripe account, read its latest checkout session (paid
 * sessions win), and return the customer, amount, currency, status and
 * description. Only USD links are recordable.
 */

const AppError = require('./appError');
const { getStripe } = require('./stripeHelpers');

const LINK_HOST = 'buy.stripe.com';
const LINK_CACHE_MS = 60 * 1000;
const linkCache = new Map();

function normalizeStripeLinkUrl(input) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new AppError('Enter a Stripe payment link', 400);
  }
  let raw = input.trim();
  if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new AppError('That is not a valid Stripe payment link', 400);
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== LINK_HOST) {
    throw new AppError('Only buy.stripe.com payment links can be recorded', 400);
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  if (!/^\/[A-Za-z0-9]+$/.test(path)) {
    throw new AppError('That is not a valid Stripe payment link', 400);
  }
  return `https://${LINK_HOST}${path}`;
}

function normalizeUrl(url) {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    return `https://${parsed.hostname.toLowerCase()}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '';
  }
}

async function findPaymentLinkByUrl(stripe, url) {
  const cached = linkCache.get(url);
  if (cached && Date.now() - cached.at < LINK_CACHE_MS) return cached.link;

  let startingAfter;
  for (let page = 0; page < 50; page += 1) {
    const list = await stripe.paymentLinks.list({
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    const match = (list.data || []).find((link) => normalizeUrl(link.url) === url);
    if (match) {
      linkCache.set(url, { link: match, at: Date.now() });
      return match;
    }
    if (!list.has_more || !list.data?.length) break;
    startingAfter = list.data[list.data.length - 1].id;
  }
  return null;
}

function unixToDate(seconds) {
  return seconds ? new Date(seconds * 1000) : null;
}

function idOf(value) {
  if (!value) return null;
  return typeof value === 'string' ? value : value.id || null;
}

/**
 * Look up a payment link and return a normalized snapshot. Throws AppError for
 * invalid or foreign links. `status` is PAID | OPEN | EXPIRED.
 */
async function resolveStripeSaleLink(input) {
  const url = normalizeStripeLinkUrl(input);
  const stripe = getStripe();
  const link = await findPaymentLinkByUrl(stripe, url);
  if (!link) {
    throw new AppError('This Stripe payment link was not found in our Stripe account', 404);
  }

  const sessionsList = await stripe.checkout
    .sessions.list({ payment_link: link.id, limit: 20 })
    .catch(() => ({ data: [] }));
  const sessions = Array.isArray(sessionsList.data) ? sessionsList.data : [];
  const paidSessions = sessions
    .filter((session) => session.payment_status === 'paid')
    .sort((a, b) => (b.created || 0) - (a.created || 0));
  const latestSession = [...sessions].sort((a, b) => (b.created || 0) - (a.created || 0))[0] || null;
  const paidSession = paidSessions[0] || null;
  const session = paidSession || latestSession;

  let status = 'OPEN';
  if (paidSession) status = 'PAID';
  else if (!link.active) status = 'EXPIRED';

  let amountCents = session?.amount_total ?? null;
  let currency = (session?.currency || 'usd').toLowerCase();
  let description = session?.metadata?.description || null;
  let customerName = session?.customer_details?.name || null;
  let customerEmail = session?.customer_details?.email || session?.customer_email || null;

  if (session) {
    const items = await stripe.checkout
      .sessions.listLineItems(session.id, { limit: 5 })
      .catch(() => ({ data: [] }));
    if (!description) {
      description =
        (items.data || [])
          .map((item) => item.description)
          .filter(Boolean)
          .join(', ') || null;
    }
    const firstItemCurrency = items.data?.[0]?.currency;
    if (firstItemCurrency) currency = firstItemCurrency.toLowerCase();
  } else {
    const items = await stripe.paymentLinks
      .listLineItems(link.id, { limit: 5 })
      .catch(() => ({ data: [] }));
    description =
      (items.data || [])
        .map((item) => item.description)
        .filter(Boolean)
        .join(', ') || null;
    const firstItemCurrency = items.data?.[0]?.currency;
    if (firstItemCurrency) currency = firstItemCurrency.toLowerCase();
    if (amountCents == null) {
      const sum = (items.data || []).reduce((total, item) => total + (item.amount_total || 0), 0);
      amountCents = sum > 0 ? sum : null;
    }
  }

  if (currency !== 'usd') {
    throw new AppError('Only USD Stripe payment links can be recorded', 400);
  }
  if (amountCents == null || amountCents <= 0) {
    throw new AppError('This Stripe payment link has no payable amount', 400);
  }

  const createdSeconds = session?.created || link.created;
  const paidSeconds = paidSession?.created || null;

  return {
    url,
    linkId: link.id,
    paymentIntentId: idOf(session?.payment_intent),
    status,
    amountUsd: (amountCents / 100).toFixed(2),
    currency: 'USD',
    customerName: customerName || null,
    customerEmail: customerEmail || null,
    description: description || null,
    createdAt: unixToDate(createdSeconds)?.toISOString() || null,
    paidAt: paidSession ? unixToDate(paidSeconds)?.toISOString() || null : null,
    paidSessionCount: paidSessions.length,
  };
}

module.exports = {
  normalizeStripeLinkUrl,
  resolveStripeSaleLink,
};
