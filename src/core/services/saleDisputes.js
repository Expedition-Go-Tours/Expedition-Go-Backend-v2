/**
 * Sale ownership disputes.
 *
 * An agent submits a claim when a booking/Stripe/cash sale was recorded under
 * the wrong person. Managers review the claim and may reassign the matched
 * sale to the claimant, dismiss it, or resolve it with a note.
 */

const DISPUTE_TYPES = ['BOOKING', 'STRIPE', 'CASH'];
const DISPUTE_STATUSES = ['OPEN', 'UNDER_REVIEW', 'RESOLVED', 'DISMISSED', 'WITHDRAWN'];
const OPEN_DISPUTE_STATUSES = ['OPEN', 'UNDER_REVIEW'];

const REASON_CODES = {
  STOLEN_SALE: 'Recorded by someone else',
  WRONG_AGENT: 'Wrong agent credited',
  DUPLICATE_RECORD: 'Duplicate record',
  OTHER: 'Other',
};

const RESOLUTION_TYPES = {
  DISMISSED: 'Dismissed',
  REASSIGNED_SALE: 'Sale reassigned',
  REPLACEMENT_SALE_CREATED: 'Replacement sale created',
  NO_SALE_CHANGE: 'No sale change',
};

function cleanText(value, max = 500) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function optionalText(value, max = 500) {
  const text = cleanText(value, max);
  return text || null;
}

function normalizeReasonCode(value) {
  const code = cleanText(value, 60).toUpperCase();
  return REASON_CODES[code] ? code : null;
}

function normalizeType(value) {
  const type = cleanText(value, 20).toUpperCase();
  return DISPUTE_TYPES.includes(type) ? type : null;
}

function parseDateOnly(value) {
  const text = cleanText(value, 20);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

function parseMoney(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(String(value).replace(/[$,\s]/g, ''));
  if (!Number.isFinite(number) || number <= 0 || number > 1000000) return null;
  return Math.round(number * 100) / 100;
}

function parseParticipants(value) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > 10000) return null;
  return number;
}

function validateDisputeInput(body) {
  const input = body && typeof body === 'object' ? body : {};
  const errors = [];
  const type = normalizeType(input.type);
  if (!type) errors.push('Choose a dispute type (booking, Stripe, or cash)');

  const reasonCode = normalizeReasonCode(input.reasonCode);
  if (!reasonCode) errors.push('Choose a reason');

  const reasonDetails = cleanText(input.reasonDetails, 1000);
  if (reasonDetails.length < 5) errors.push('Explain what happened (at least a few words)');

  const evidenceNote = optionalText(input.evidenceNote, 1000);

  const data = { type, reasonCode, reasonDetails, evidenceNote };

  if (type === 'BOOKING') {
    const bookingNumber = cleanText(input.bookingNumber, 120);
    if (!bookingNumber) errors.push('Enter the booking reference');
    data.bookingNumber = bookingNumber;
  }

  if (type === 'STRIPE') {
    const stripePaymentLink = cleanText(input.stripePaymentLink, 2000);
    if (!stripePaymentLink) errors.push('Enter the Stripe payment link');
    data.stripePaymentLink = stripePaymentLink;
  }

  if (type === 'CASH') {
    const cashCustomerName = cleanText(input.cashCustomerName, 120);
    const cashTourTitle = cleanText(input.cashTourTitle, 120);
    const cashAmountUsd = parseMoney(input.cashAmountUsd);
    const cashSaleDate = parseDateOnly(input.cashSaleDate);
    const cashParticipants = parseParticipants(input.cashParticipants);
    const cashNote = optionalText(input.cashNote, 500);
    if (cashCustomerName.length < 2) errors.push('Enter the customer name');
    if (cashTourTitle.length < 2) errors.push('Enter the tour name');
    if (cashAmountUsd === null) errors.push('Enter a valid cash amount in USD');
    if (!cashSaleDate) errors.push('Choose the sale date');
    if (cashParticipants === null) errors.push('Enter the number of participants');
    data.cashCustomerName = cashCustomerName;
    data.cashTourTitle = cashTourTitle;
    data.cashAmountUsd = cashAmountUsd;
    data.cashSaleDate = cashSaleDate;
    data.cashParticipants = cashParticipants;
    data.cashNote = cashNote;
  }

  return { data, errors };
}

function serializeDispute(dispute) {
  return {
    id: dispute.id,
    type: dispute.type,
    status: dispute.status,
    reasonCode: dispute.reasonCode,
    reasonLabel: REASON_CODES[dispute.reasonCode] || dispute.reasonCode,
    reasonDetails: dispute.reasonDetails,
    evidenceNote: dispute.evidenceNote || null,
    submittedByUid: dispute.submittedByUid,
    submittedByName: dispute.submittedByName,
    submittedByEmail: dispute.submittedByEmail || null,
    bookingNumber: dispute.bookingNumber || null,
    bookingId: dispute.bookingId || null,
    bookingSource: dispute.bookingSource || null,
    bookingSnapshot: dispute.bookingSnapshot || null,
    stripePaymentLink: dispute.stripePaymentLink || null,
    stripeLinkId: dispute.stripeLinkId || null,
    stripePaymentIntentId: dispute.stripePaymentIntentId || null,
    stripeAmountUsd:
      dispute.stripeAmountUsd === null || dispute.stripeAmountUsd === undefined
        ? null
        : Number(dispute.stripeAmountUsd).toFixed(2),
    stripeCurrency: dispute.stripeCurrency || null,
    stripeCustomerName: dispute.stripeCustomerName || null,
    stripeCustomerEmail: dispute.stripeCustomerEmail || null,
    stripeStatus: dispute.stripeStatus || null,
    cashCustomerName: dispute.cashCustomerName || null,
    cashTourTitle: dispute.cashTourTitle || null,
    cashAmountUsd:
      dispute.cashAmountUsd === null || dispute.cashAmountUsd === undefined
        ? null
        : Number(dispute.cashAmountUsd).toFixed(2),
    cashSaleDate: dispute.cashSaleDate ? dispute.cashSaleDate.toISOString().slice(0, 10) : null,
    cashParticipants: dispute.cashParticipants ?? null,
    cashNote: dispute.cashNote || null,
    existingSaleId: dispute.existingSaleId || null,
    existingSaleAgentUid: dispute.existingSaleAgentUid || null,
    existingSaleAgentName: dispute.existingSaleAgentName || null,
    matchedAt: dispute.matchedAt || null,
    resolutionType: dispute.resolutionType || null,
    resolutionTypeLabel: dispute.resolutionType
      ? RESOLUTION_TYPES[dispute.resolutionType] || dispute.resolutionType
      : null,
    resolutionNote: dispute.resolutionNote || null,
    resolvedByUid: dispute.resolvedByUid || null,
    resolvedByName: dispute.resolvedByName || null,
    resolvedAt: dispute.resolvedAt || null,
    reassignedSaleId: dispute.reassignedSaleId || null,
    withdrawnAt: dispute.withdrawnAt || null,
    createdAt: dispute.createdAt,
    updatedAt: dispute.updatedAt,
  };
}

function canTransition(status, action) {
  const open = OPEN_DISPUTE_STATUSES.includes(status);
  if (action === 'withdraw') return status === 'OPEN';
  if (action === 'review') return status === 'OPEN';
  if (action === 'resolve' || action === 'dismiss') return open;
  return false;
}

module.exports = {
  DISPUTE_TYPES,
  DISPUTE_STATUSES,
  OPEN_DISPUTE_STATUSES,
  REASON_CODES,
  RESOLUTION_TYPES,
  cleanText,
  optionalText,
  validateDisputeInput,
  serializeDispute,
  canTransition,
  normalizeReasonCode,
  normalizeType,
};
