/**
 * Pure helpers for the sales ledger. No Prisma, no Express — unit-tested.
 */

const MANAGER_ROLES = ['ADMIN', 'MANAGER'];

function isManager(roles) {
  return Array.isArray(roles) && roles.some((role) => MANAGER_ROLES.includes(role));
}

/** "  #exp-123 " → "EXP-123". The desk often pastes the UI's "#" prefix. */
function normalizeReference(value) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/^#/, '').trim().toUpperCase();
}

/** Date-only string in UTC, e.g. "2026-12-01". */
function dateOnly(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

/** Prisma Decimal / number / string → "158.40", or null. */
function money(value) {
  if (value === null || value === undefined) return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return number.toFixed(2);
}

/**
 * Pull a human "tour type" out of the tour's categorization JSON.
 * Falls back to the option title, then a generic label.
 */
function tourTypeFrom(categorization, optionTitle) {
  const source = categorization && typeof categorization === 'object' ? categorization : {};
  for (const key of ['category', 'subcategory', 'activityType']) {
    const raw = source[key];
    const value = raw && typeof raw === 'object' ? raw.value : raw;
    if (typeof value === 'string' && value.trim()) {
      return value.trim().replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    }
  }
  if (typeof optionTitle === 'string' && optionTitle.trim()) return optionTitle.trim();
  return 'Tour';
}

/**
 * Validate a USD amount entered by the desk. Returns a number with at most two
 * decimals, or null when the value is not usable.
 */
function parseAmountUsd(value) {
  if (value === null || value === undefined || value === '') return null;
  const raw = typeof value === 'number' ? String(value) : String(value).trim();
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(raw)) return null;
  const number = Number(raw);
  if (!Number.isFinite(number) || number <= 0 || number > 1000000) return null;
  return number;
}

/** An https URL, nothing else. Keeps javascript:/data: out of the database. */
function isSafeHttpsUrl(value) {
  if (typeof value !== 'string' || value.length > 2000) return false;
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * The manager's commission decision on a sale: the sale never earns
 * (INELIGIBLE) or the earned commission is withdrawn (FORFEITED). Falls back
 * to the legacy forfeit columns for rows older than the decision model.
 */
function commissionDecisionFor(sale) {
  if (sale.commissionDecision === 'INELIGIBLE' || sale.commissionDecision === 'FORFEITED') {
    return sale.commissionDecision;
  }
  return sale.commissionForfeited ? 'FORFEITED' : null;
}

/**
 * Commission lifecycle, derived from the sale's own commission fields and the
 * booking's live state. Never stored, so it cannot drift.
 *
 *   NOT_ELIGIBLE — booking not paid yet (or awaiting manager approval)
 *   UNSET        — paid, manager has not set commission
 *   PAYABLE      — set, paid, tour still live
 *   AT_RISK      — set, but cancelled/refunded/no-show/open dispute
 *   INELIGIBLE   — a manager decided this sale earns no commission
 *   VOIDED       — the sale itself was voided
 */
function commissionState({ sale, booking }) {
  if (sale.status === 'VOIDED') return 'VOIDED';
  // A manager decision closes the commission question: the sale either never
  // earns (ineligible) or the earned commission was withdrawn (forfeited).
  if (commissionDecisionFor(sale)) return 'INELIGIBLE';
  // A refunded booking was paid first: paymentStatus flips to REFUNDED, but
  // the commission was already earned and is now at risk, not ineligible.
  // A paid manual Stripe link settles the sale too. For a link-only sale there
  // is no booking; for a booking sale the link must cover the sale amount.
  const stripePaid =
    sale.stripePaymentStatus === 'PAID' &&
    (sale.bookingId == null ||
      Number(sale.stripeAmountUsd || 0) >= Number(sale.amountUsd || 0));
  // A cash or Stripe sale counts as paid only once a manager approves it.
  const cashApproved = sale.approvalStatus === 'APPROVED';
  const paid =
    ['SUCCEEDED', 'REFUNDED'].includes(booking.paymentStatus) ||
    booking.refundStatus === 'SUCCEEDED' ||
    stripePaid ||
    cashApproved;
  const hasCommission = sale.commissionAmount !== null && sale.commissionAmount !== undefined;

  // Awaiting approval holds the commission back, whatever the source.
  if (sale.approvalStatus === 'PENDING') return 'NOT_ELIGIBLE';
  if (!paid) return 'NOT_ELIGIBLE';
  if (!hasCommission) return 'UNSET';

  const riskyBooking = ['CANCELLED', 'REFUNDED', 'NO_SHOW'].includes(booking.status);
  const riskyRefund = ['PENDING', 'SUCCEEDED'].includes(booking.refundStatus || '');
  const openDispute = Array.isArray(booking.disputes) && booking.disputes.length > 0;

  return riskyBooking || riskyRefund || openDispute ? 'AT_RISK' : 'PAYABLE';
}

/**
 * Commission clawed back by a refund. Derived live from the booking, never
 * stored: a partial refund prorates the commission by the refunded share, a
 * full refund takes it all, and a manager can waive the deduction on one sale.
 *
 * A pending refund (or an open dispute) does not deduct yet — the money has not
 * moved. Those sales stay AT_RISK until the refund settles.
 */
function commissionDeduction({ sale, booking }) {
  if (sale.commissionDeductionWaived || commissionDecisionFor(sale)) return 0;
  const earned = Number(sale.commissionAmount ?? 0);
  if (!Number.isFinite(earned) || earned <= 0) return 0;

  const refunded =
    booking.status === 'REFUNDED' ||
    booking.refundStatus === 'SUCCEEDED' ||
    booking.paymentStatus === 'REFUNDED';
  if (!refunded) return 0;

  const gross = Number(booking.grossAmount ?? 0);
  const refund = Number(booking.refundAmount ?? 0);
  if (gross > 0 && refund > 0 && refund < gross) {
    return roundMoney(Math.min(earned, (earned * refund) / gross));
  }
  return roundMoney(earned);
}

/** Earned minus clawback, floored at zero. */
function netCommission({ sale, booking }) {
  if (commissionDecisionFor(sale)) return 0;
  const earned = Number(sale.commissionAmount ?? 0);
  if (!Number.isFinite(earned) || earned <= 0) return 0;
  return roundMoney(Math.max(0, earned - commissionDeduction({ sale, booking })));
}

/** Booking statuses that must not receive a new sale. */
function isTerminalBookingStatus(status) {
  return ['CANCELLED', 'REFUNDED'].includes(status);
}

/** Round to cents without binary-float surprises. */
function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

/** Field-level diff of two plain objects. */
function diffSnapshots(before, after) {
  const changes = {};
  for (const key of Object.keys(after)) {
    const a = before[key] ?? null;
    const b = after[key] ?? null;
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      changes[key] = { before: a, after: b };
    }
  }
  return changes;
}

/**
 * Recompute commission from a new sale amount while preserving who set it.
 * A manager-set commission is flagged for review when the amount changes.
 */
function repricedCommission(sale, newAmount) {
  if (sale.commissionRate === null || sale.commissionRate === undefined) {
    return {
      commissionRate: null,
      commissionBaseUsd: null,
      commissionAmount: null,
      commissionNeedsReview: Boolean(sale.commissionNeedsReview),
    };
  }
  const rate = Number(sale.commissionRate);
  const recomputed = roundMoney(newAmount * rate);
  const managerSet =
    sale.commissionSetByUid && sale.commissionSetByUid !== 'default';
  const amountChanged = money(sale.amountUsd) !== roundMoney(newAmount).toFixed(2);
  return {
    commissionRate: rate,
    commissionBaseUsd: roundMoney(newAmount).toFixed(2),
    commissionAmount: recomputed.toFixed(2),
    commissionNeedsReview:
      Boolean(sale.commissionNeedsReview) || (managerSet && amountChanged),
  };
}

module.exports = {
  isManager,
  normalizeReference,
  dateOnly,
  money,
  tourTypeFrom,
  parseAmountUsd,
  isSafeHttpsUrl,
  commissionState,
  commissionDecisionFor,
  commissionDeduction,
  netCommission,
  isTerminalBookingStatus,
  roundMoney,
  diffSnapshots,
  repricedCommission,
};
