/**
 * Centralized rich embed builders for the ops Discord channels
 * (sales / verification / approvals).
 *
 * Keeps embed structure consistent and testable — the same pattern as
 * scripts/deployNotify.js. Controllers call these helpers instead of
 * hand-building inline embeds.
 *
 * All builders return the same shape discordNotifier.notifyDiscord accepts:
 *   { content, opts }  where opts = { title, color, url, fields, cooldownKey, components }
 *
 * @version 1.0.0
 */

const { notifyDiscord } = require('./discordNotifier');

const COLORS = {
  green: 0x00c853,
  amber: 0xffaa00,
  red: 0xff4444,
  blue: 0x3498db,
  orange: 0xffa500,
};

function dashboardUrl(path) {
  const base = process.env.ADMIN_DASHBOARD_URL;
  if (!base) return null;
  return `${base.replace(/\/+$/, '')}/${path}`;
}

function money(value, currency = 'USD') {
  return `${currency || 'USD'} ${Number(value || 0).toFixed(2)}`;
}

function bookingLink(bookingNumber) {
  return bookingNumber ? `\`${bookingNumber}\`` : '—';
}

/** Travel dates are date-only values; format them in UTC so a server in any
 *  timezone cannot shift the day the customer booked. */
function formatTripDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString('en-GB', {
    timeZone: 'UTC',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

/** A hold deadline is only useful with the clock time, so show both. */
function formatHoldTime(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return `${date.toLocaleTimeString('en-GB', {
    timeZone: 'UTC',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })} UTC`;
}

// ── Sales channel ─────────────────────────────────────────────────

function salesBookingConfirmed(booking) {
  const fields = [
    { name: 'Tour', value: booking?.tour?.title || 'Unknown tour', inline: true },
    { name: 'Amount', value: money(booking?.grossAmount, booking?.currency), inline: true },
    { name: 'Commission', value: money(booking?.platformCommission, booking?.currency), inline: true },
    { name: 'Customer', value: booking?.customer?.name || booking?.leadTravelerName || '—', inline: true },
    { name: 'Booking #', value: bookingLink(booking?.bookingNumber), inline: true },
    { name: 'Source', value: booking?.source || 'N/A', inline: true },
  ];
  return {
    content: `Booking ${bookingLink(booking?.bookingNumber)} confirmed`,
    opts: {
      title: 'New Booking Confirmed',
      color: COLORS.green,
      fields,
      cooldownKey: booking?.id,
      timestamp: booking?.paidAt || new Date().toISOString(),
    },
  };
}

/**
 * A booking a supplier recorded themselves (walk-in, phone, WhatsApp). The
 * money was taken offline, so this is deliberately NOT the "confirmed sale"
 * embed: platform commission on these rows is always 0 until money is
 * collected, and posting it as a confirmed sale would report money the
 * platform never received. Tell ops what it is and what was collected.
 */
function salesBookingRecorded(booking, { collected, collectedLabel, commissionRateLabel } = {}) {
  const currency = booking?.currency;
  const rate = commissionRateLabel
    || (booking?.commissionRate != null ? `${Math.round(Number(booking.commissionRate) * 100)}%` : '—');
  const fields = [
    { name: 'Tour', value: booking?.tour?.title || 'Unknown tour', inline: true },
    { name: 'Booking value', value: money(booking?.grossAmount, currency), inline: true },
    { name: 'Recorded as collected', value: collectedLabel || money(collected || 0, currency), inline: true },
    { name: 'Commission on collected', value: `${rate} of money collected`, inline: true },
    { name: 'Supplier', value: booking?.tour?.supplier?.name || '—', inline: true },
    {
      name: 'Customer',
      value: booking?.guest?.name || booking?.customer?.name || booking?.leadTravelerName || '—',
      inline: true,
    },
    { name: 'Booking #', value: bookingLink(booking?.bookingNumber), inline: true },
    { name: 'Payment', value: 'Offline — paid to the supplier, not the platform', inline: false },
  ];
  return {
    content: `Booking ${bookingLink(booking?.bookingNumber)} recorded by ${booking?.tour?.supplier?.name || 'a supplier'} (offline)`,
    opts: {
      title: 'Booking Recorded by Supplier',
      color: COLORS.blue,
      fields,
      cooldownKey: booking?.id,
      timestamp: booking?.createdAt ? new Date(booking.createdAt).toISOString() : new Date().toISOString(),
    },
  };
}

function salesBookingCancelled({ bookingNumber, tour, amount, currency, reason, note, customer, refundSucceeded }) {
  const fields = [
    { name: 'Tour', value: tour || '—', inline: true },
    { name: 'Amount', value: money(amount, currency), inline: true },
    { name: 'Customer', value: customer || '—', inline: true },
    { name: 'Reason', value: reason || '—', inline: false },
  ];
  if (note) {
    fields.push({ name: 'Customer note', value: note, inline: false });
  }
  fields.push({ name: 'Refund', value: refundSucceeded ? 'Issued' : 'Pending / Failed', inline: true });
  return {
    content: `Booking ${bookingLink(bookingNumber)} cancelled`,
    opts: {
      title: 'Booking Cancelled',
      color: COLORS.red,
      fields,
      cooldownKey: bookingNumber || `${tour}-${amount}`,
    },
  };
}

/**
 * Human-readable decline reason for a failed payment.
 *
 * `payment_intent.last_payment_error` usually only carries the generic code
 * ("payment_intent_payment_attempt_failed"), which tells nobody anything — the
 * merchant-facing detail (issuer_declined / generic_decline plus the bank's own
 * message) lives on the Charge's `outcome`. Callers pass whichever they have;
 * a charge outcome always wins because it is strictly more specific.
 */
function formatDeclineReason(error = {}, outcome = {}) {
  const label = [outcome.type, outcome.reason].filter(Boolean).join(' / ');
  if (label) return outcome.seller_message ? `${label} — ${outcome.seller_message}` : label;
  return error.decline_code || error.code || error.message || null;
}

function salesPaymentFailed({
  amount,
  currency,
  paymentIntentId,
  bookingNumber,
  email,
  reason,
  recoverable,
  tourTitle,
  tripDate,
  travelers,
  holdExpiresAt,
}) {
  const fields = [
    { name: 'Amount', value: money(amount, currency), inline: true },
    { name: 'Booking #', value: bookingNumber ? bookingLink(bookingNumber) : '—', inline: true },
    { name: 'PaymentIntent', value: `\`${paymentIntentId || 'unknown'}\``, inline: true },
  ];
  if (email) fields.push({ name: 'Customer', value: email, inline: true });
  // What was being bought. Without this a failed checkout is just an amount
  // and an email, and support has to guess which tour the customer wanted.
  if (tourTitle) fields.push({ name: 'Tour', value: tourTitle, inline: true });
  const trip = [formatTripDate(tripDate), travelers].filter(Boolean).join(' · ');
  if (trip) fields.push({ name: 'Trip', value: trip, inline: true });
  if (holdExpiresAt) {
    fields.push({ name: 'Seats held until', value: formatHoldTime(holdExpiresAt), inline: true });
  }
  fields.push({ name: 'Reason', value: reason || '—', inline: false });
  // A decline the customer can retry (issuer decline, 3-D Secure) is NOT final —
  // say so, otherwise a retry that succeeds minutes later makes this look wrong.
  if (recoverable) {
    fields.push({
      name: 'Status',
      value: 'Declined on this attempt — the customer can retry. A recovery notice is posted if the retry succeeds.',
      inline: false,
    });
  }
  return {
    content: `Payment failed for PaymentIntent \`${paymentIntentId || 'unknown'}\``,
    opts: {
      title: recoverable ? 'Payment Declined (retryable)' : 'Payment Failed',
      color: COLORS.red,
      fields,
      cooldownKey: paymentIntentId,
    },
  };
}

/**
 * Posted when a PaymentIntent that previously failed is later paid — e.g. the
 * customer completed a 3-D Secure challenge and retried. Balances the earlier
 * "declined" alert so the channel reflects the final state.
 */
function salesPaymentRecovered({ amount, currency, paymentIntentId, email }) {
  return {
    content: `✅ Payment recovered for PaymentIntent \`${paymentIntentId || 'unknown'}\``,
    opts: {
      title: 'Payment Recovered',
      color: COLORS.green,
      fields: [
        { name: 'Amount', value: money(amount, currency), inline: true },
        { name: 'PaymentIntent', value: `\`${paymentIntentId || 'unknown'}\``, inline: true },
        ...(email ? [{ name: 'Customer', value: email, inline: true }] : []),
        { name: 'Note', value: 'Earlier decline was followed by a successful retry.', inline: false },
      ],
      cooldownKey: `recovered:${paymentIntentId}`,
    },
  };
}

/**
 * A refund left the platform. The sales channel uses this to reconcile money,
 * so it carries the people and the booking behind the charge: an amount and a
 * charge id alone cannot tell support who was refunded, by whom, or for what.
 */
function salesRefundIssued({
  amount,
  currency,
  chargeId,
  bookingNumber,
  provider = 'Stripe',
  customerName,
  customerEmail,
  supplierName,
  tourTitle,
  productName,
  paymentLink,
  unmapped = false,
  issuedBy,
  reason,
}) {
  const isPaypal = String(provider).toLowerCase() === 'paypal';
  const referenceLabel = isPaypal ? 'Capture' : 'Charge';
  const customer = [customerName, customerEmail].filter(Boolean).join(' · ');
  return {
    content: `Refund issued for ${referenceLabel} \`${chargeId || 'unknown'}\``,
    opts: {
      title: isPaypal ? 'PayPal Refund Issued' : 'Refund Issued',
      color: COLORS.amber,
      fields: [
        { name: 'Amount Refunded', value: money(amount, currency), inline: true },
        { name: 'Booking #', value: bookingNumber ? bookingLink(bookingNumber) : '—', inline: true },
        { name: referenceLabel, value: `\`${chargeId || 'unknown'}\``, inline: true },
        ...(customer ? [{ name: 'Customer', value: customer, inline: true }] : []),
        ...(supplierName ? [{ name: 'Supplier', value: supplierName, inline: true }] : []),
        ...(tourTitle ? [{ name: 'Tour', value: tourTitle, inline: true }] : []),
        // A standalone payment link sale has no booking and no tour, so name
        // what the customer actually bought — otherwise the alert is unmatchable.
        ...(productName ? [{ name: 'Product', value: clipValue(productName, 250), inline: true }] : []),
        ...(paymentLink ? [{ name: 'Payment link', value: paymentLink, inline: false }] : []),
        ...(issuedBy ? [{ name: 'Issued by', value: issuedBy, inline: true }] : []),
        ...(reason ? [{ name: 'Reason', value: reason, inline: true }] : []),
        ...(unmapped && !bookingNumber
          ? [{
            name: 'Note',
            value: 'No booking matched this payment — the refund was issued outside the booking flow.',
            inline: false,
          }]
          : []),
      ],
      cooldownKey: chargeId,
    },
  };
}


/**
 * Posted when a PayPal capture settles a booking. Stripe's equivalent lives in
 * the webhook controller because it has richer decline context; PayPal has no
 * retryable-decline lifecycle here, so a single "paid" notice is enough.
 */
function salesPaymentReceived({ provider = 'PayPal', amount, currency, reference, email, bookingNumber, channel }) {
  return {
    content: `✅ Payment received via ${provider} for \`${reference || 'unknown'}\``,
    opts: {
      title: `${provider} Payment Received`,
      color: COLORS.green,
      fields: [
        { name: 'Amount', value: money(amount, currency), inline: true },
        { name: 'Booking #', value: bookingNumber ? bookingLink(bookingNumber) : '—', inline: true },
        ...(channel ? [{ name: 'Funding', value: String(channel).replace('_', ' '), inline: true }] : []),
        ...(email ? [{ name: 'Customer', value: email, inline: true }] : []),
        { name: 'Reference', value: `\`${reference || 'unknown'}\``, inline: false },
      ],
      cooldownKey: `paid:${reference}`,
    },
  };
}

/**
 * A live capture that no booking owns. This is the alert that was missing when
 * a manually created Stripe Payment Link collected $900 with no database row:
 * money must never sit outside the booking system without someone being told.
 * Deliberately NOT auto-refunded — a human decides.
 */
function salesUnmappedPayment({ provider = 'PayPal', amount, currency, reference, email, orderId }) {
  return {
    content: `⚠️ ${provider} payment received with no matching booking: \`${reference || 'unknown'}\``,
    opts: {
      title: 'Unmapped Live Payment',
      color: COLORS.red,
      fields: [
        { name: 'Provider', value: provider, inline: true },
        { name: 'Amount', value: money(amount, currency), inline: true },
        ...(email ? [{ name: 'Customer', value: email, inline: true }] : []),
        { name: 'Reference', value: `\`${reference || 'unknown'}\``, inline: false },
        ...(orderId ? [{ name: 'Order', value: `\`${orderId}\``, inline: false }] : []),
        {
          name: 'Action',
          value: 'Find the customer and either record the sale manually or refund it. No booking was created.',
          inline: false,
        },
      ],
      cooldownKey: `unmapped:${reference}`,
    },
  };
}

// ── Verification channel ───────────────────────────────────────────

function verificationSupplierApplication({ user, supplierId, supplierType, autoApproved }) {
  const url = dashboardUrl(`suppliers/${supplierId}`);
  return {
    content: autoApproved
      ? 'New supplier joined — auto-approved on submission (ID document to verify).'
      : 'New supplier application submitted.',
    opts: {
      title: autoApproved ? 'New Supplier Joined (auto-approved)' : 'New Supplier Application',
      color: autoApproved ? COLORS.green : COLORS.blue,
      url: url || undefined,
      fields: [
        { name: 'Applicant', value: `${user?.name || 'Unknown'} (${user?.email || supplierId})`, inline: true },
        { name: 'Type', value: supplierType || 'Not specified', inline: true },
        ...(autoApproved
          ? [{ name: 'Status', value: 'ACTIVE — ID document awaiting verification', inline: false }]
          : []),
        ...(url ? [{ name: 'Review', value: `[Open Dashboard](${url})`, inline: false }] : []),
      ],
      cooldownKey: supplierId,
    },
  };
}

function verificationStatusChange({ supplierName, from, to, supplierId }) {
  const url = dashboardUrl(`suppliers/${supplierId}`);
  return {
    content: `${supplierName || 'Supplier'} status changed: \`${from}\` → \`${to}\``,
    opts: {
      title: 'Supplier Status Change',
      color: COLORS.blue,
      url: url || undefined,
      fields: [
        { name: 'Supplier', value: supplierName || '—', inline: true },
        { name: 'From', value: from || '—', inline: true },
        { name: 'To', value: to || '—', inline: true },
      ],
      cooldownKey: supplierId || `${supplierName}-${to}`,
    },
  };
}

function verificationTourSubmitted({ tourTitle, tourId, supplierName }) {
  const url = dashboardUrl(`tours/${tourId}`);
  return {
    content: `${tourTitle || 'A tour'} submitted for review.`,
    opts: {
      title: 'Tour Submitted for Review',
      color: COLORS.blue,
      url: url || undefined,
      fields: [
        { name: 'Tour', value: tourTitle || '—', inline: true },
        { name: 'Supplier', value: supplierName || '—', inline: true },
        ...(url ? [{ name: 'Review', value: `[Open Dashboard](${url})`, inline: false }] : []),
      ],
      cooldownKey: tourId,
      components: [
        {
          type: 1,
          components: [
            { type: 2, style: 3, label: 'Approve', custom_id: `tour:approve:${tourId}` },
            { type: 2, style: 4, label: 'Reject', custom_id: `tour:reject:${tourId}` },
          ],
        },
      ],
    },
  };
}

// Friendly section names for diff paths (first path segment → label).
const SECTION_LABELS = {
  productContent: 'Content',
  bookingAndTickets: 'Booking & tickets',
  schedulesAndPricing: 'Pricing & availability',
  categorization: 'Categorization',
  photos: 'Photos',
  title: 'Title',
  description: 'Description',
  tags: 'Tags',
  metaTitle: 'Meta title',
  metaDescription: 'Meta description',
  coverPhoto: 'Cover photo',
};

function prettyChangePath(path) {
  const raw = String(path || '');
  const [head, ...rest] = raw.split('.');
  const label = SECTION_LABELS[head] || (head ? head.charAt(0).toUpperCase() + head.slice(1) : 'Field');
  return rest.length ? `${label} › ${rest.join('.')}` : label;
}

function clipValue(value, max = 80) {
  const s = value === undefined || value === null || value === '' ? '—' : String(value);
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

// Render the raw diff as readable "field: old → new" lines, within Discord's
// 1024-char field limit.
function formatChangeLines(changes, { maxLines = 12, maxChars = 1000 } = {}) {
  if (!Array.isArray(changes) || changes.length === 0) return null;
  const lines = [];
  for (const c of changes) {
    const label = prettyChangePath(c.path);
    if (c.kind === 'added') lines.push(`• ${label}: added “${clipValue(c.after)}”`);
    else if (c.kind === 'removed') lines.push(`• ${label}: removed “${clipValue(c.before)}”`);
    else lines.push(`• ${label}: “${clipValue(c.before)}” → “${clipValue(c.after)}”`);
    if (lines.length >= maxLines) break;
  }
  const remaining = changes.length - Math.min(changes.length, maxLines);
  if (remaining > 0) lines.push(`…and ${remaining} more`);
  let text = lines.join('\n');
  if (text.length > maxChars) text = `${text.slice(0, maxChars - 1)}…`;
  return text;
}

function verificationTourUpdateSubmitted({ tourTitle, tourId, supplierName, changesSummary, isResubmission, changes }) {
  const url = dashboardUrl(`tours/${tourId}`);
  const resubmit = isResubmission ? ' (resubmission)' : '';
  // Prefer the concrete diff; fall back to the section summary.
  let changesText = formatChangeLines(changes);
  if (!changesText) {
    changesText = '—';
    if (changesSummary && typeof changesSummary === 'object' && changesSummary.count != null) {
      const sectionNames = (changesSummary.sections || []).map(s => s.section).join(', ');
      changesText = `${changesSummary.count} change${changesSummary.count === 1 ? '' : 's'} across ${sectionNames || 'multiple fields'}`;
    }
  }
  return {
    content: `${tourTitle || 'A tour'} has a pending update submitted for review${resubmit}.`,
    opts: {
      title: isResubmission ? 'Tour Update (Resubmission)' : 'Tour Update Pending Approval',
      color: COLORS.blue,
      url: url || undefined,
      fields: [
        { name: 'Tour', value: tourTitle || '—', inline: true },
        { name: 'Supplier', value: supplierName || '—', inline: true },
        { name: 'Changes', value: changesText, inline: false },
        ...(url ? [{ name: 'Review', value: `[Open Dashboard](${url})`, inline: false }] : []),
      ],
      cooldownKey: tourId,
      components: [
        {
          type: 1,
          components: [
            { type: 2, style: 3, label: 'Approve', custom_id: `tour:approve:${tourId}` },
            { type: 2, style: 4, label: 'Reject', custom_id: `tour:reject:${tourId}` },
          ],
        },
      ],
    },
  };
}

function verificationTourResult({ tourTitle, tourId, action }) {
  const approved = action === 'approve';
  return {
    content: `Tour update for "${tourTitle || 'unknown'}" ${approved ? 'approved' : 'rejected'}.`,
    opts: {
      title: approved ? 'Tour Update Approved' : 'Tour Update Rejected',
      color: approved ? COLORS.green : COLORS.red,
      fields: [
        { name: 'Tour', value: tourTitle || '—', inline: true },
      ],
      cooldownKey: tourId,
    },
  };
}

// ── Approvals channel ──────────────────────────────────────────────

function approvalPayoutRequest({ requestNumber, amount, currency, bookingCount, requestId }) {
  return {
    content: `Payout request ${requestNumber} awaiting approval.`,
    opts: {
      title: 'Payout Approval Needed',
      color: COLORS.amber,
      fields: [
        { name: 'Request #', value: requestNumber, inline: true },
        { name: 'Amount', value: money(amount, currency), inline: true },
        { name: 'Bookings', value: String(bookingCount || 0), inline: true },
      ],
      cooldownKey: requestId,
      components: [
        {
          type: 1,
          components: [
            { type: 2, style: 3, label: 'Approve', custom_id: `pv:approve:${requestId}` },
            { type: 2, style: 4, label: 'Reject', custom_id: `pv:reject:${requestId}` },
          ],
        },
      ],
    },
  };
}

function approvalPayoutResult({ requestNumber, amount, currency, action }) {
  const approved = action === 'approved';
  return {
    content: `Payout request ${requestNumber} ${approved ? 'approved' : 'rejected'}.`,
    opts: {
      title: approved ? 'Payout Approved' : 'Payout Rejected',
      color: approved ? COLORS.green : COLORS.red,
      fields: [
        { name: 'Request #', value: requestNumber, inline: true },
        { name: 'Amount', value: money(amount, currency), inline: true },
      ],
      cooldownKey: requestNumber,
    },
  };
}

function approvalRefundRequest({ disputeNumber, tour, amount, currency, reason, bookingNumber, disputeId, description }) {
  const url = dashboardUrl(`disputes/${disputeId}`);
  const reasonLabel = (reason || '').replace(/_/g, ' ');
  return {
    content: `Refund request ${disputeNumber} for "${tour}"`,
    opts: {
      title: 'Refund Request Opened',
      color: COLORS.amber,
      url: url || undefined,
      fields: [
        { name: 'Request #', value: disputeNumber, inline: true },
        { name: 'Amount', value: money(amount, currency), inline: true },
        { name: 'Reason', value: reasonLabel, inline: true },
        { name: 'Booking #', value: bookingLink(bookingNumber), inline: true },
        { name: 'Tour', value: tour, inline: true },
        ...(description ? [{ name: 'Details', value: description.slice(0, 1024), inline: false }] : []),
      ],
      cooldownKey: disputeId,
      components: [
        {
          type: 1,
          components: [
            { type: 2, style: 3, label: 'Approve Refund', custom_id: `dsp:approve:${disputeId}` },
            { type: 2, style: 4, label: 'Deny', custom_id: `dsp:deny:${disputeId}` },
          ],
        },
      ],
    },
  };
}

function approvalRefundResult({ disputeNumber, outcome, amount, currency }) {
  const approved = outcome === 'CUSTOMER';
  return {
    content: `Refund request ${disputeNumber} ${approved ? 'approved' : 'denied'}.`,
    opts: {
      title: approved ? 'Refund Approved' : 'Refund Denied',
      color: approved ? COLORS.green : COLORS.red,
      fields: [
        { name: 'Request #', value: disputeNumber, inline: true },
        { name: 'Amount', value: money(amount, currency), inline: true },
      ],
      cooldownKey: disputeNumber,
    },
  };
}

/**
 * Send a builder's payload to a Discord channel (fire-and-forget).
 */
function send(builder, channelOverride) {
  const { content, opts } = builder;
  return notifyDiscord(channelOverride || opts._channel || 'default', content, opts);
}

module.exports = {
  COLORS,
  formatDeclineReason,
  money,
  dashboardUrl,
  send,
  // sales
  salesBookingConfirmed,
  salesBookingRecorded,
  salesBookingCancelled,
  salesPaymentFailed,
  salesPaymentRecovered,
  salesPaymentReceived,
  salesUnmappedPayment,
  salesRefundIssued,
  // verification
  verificationSupplierApplication,
  verificationStatusChange,
  verificationTourSubmitted,
  verificationTourUpdateSubmitted,
  verificationTourResult,
  // approvals
  approvalPayoutRequest,
  approvalPayoutResult,
  approvalRefundRequest,
  approvalRefundResult,
};
