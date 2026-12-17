const { Prisma } = require('@prisma/client');

const prisma = require('../services/prismaClient');
const catchAsync = require('../services/catchAsync');
const AppError = require('../services/appError');
const { logActivity } = require('../services/auditLogger');
const {
  commissionDeduction,
  commissionDecisionFor,
  commissionState,
  dateOnly,
  diffSnapshots,
  isManager,
  isTerminalBookingStatus,
  money,
  netCommission,
  normalizeReference,
  parseAmountUsd,
  repricedCommission,
  roundMoney,
  tourTypeFrom,
} = require('../services/salesHelpers');
const {
  DEFAULT_PLAN_KEY,
  PLANS,
  commissionForAmount,
  listPlans,
} = require('../services/commissionPlans');
const { resolveStripeSaleLink } = require('../services/stripeSaleLinks');
const {
  DEFAULT_TIMEZONE,
  evaluateWorkSchedule,
  serializeWorkSchedule,
  validateScheduleInput,
} = require('../services/workSchedule');

const OPEN_DISPUTE_STATUSES = ['OPEN', 'UNDER_REVIEW'];
const MAX_PAGE_SIZE = 100;

/**
 * Default commission for a sale amount under the agent's assigned plan. The
 * plan tiers are fixed business definitions; the GHS figure is informational
 * and stored with the tier, never derived from a live FX rate.
 */
async function planKeyForAgent(agentUid) {
  const assignment = await prisma.agentCommissionPlan.findUnique({ where: { agentUid } });
  return assignment?.planKey || DEFAULT_PLAN_KEY;
}

function planCommission(planKey, amount) {
  const priced = commissionForAmount(planKey, amount);
  if (!priced) return null;
  return {
    commissionRate: priced.rate,
    commissionBaseUsd: Number(amount).toFixed(2),
    commissionAmount: priced.amountUsd.toFixed(2),
    commissionSource: 'PLAN',
    commissionTierLabel: priced.tierLabel,
    commissionSetByUid: 'plan',
    commissionNeedsReview: false,
  };
}

/**
 * Re-price an existing sale when its booking amount changes. A manager's
 * manual override is preserved (with a review flag when its base moved); a
 * plan-priced sale takes the new tier.
 */
async function repricedForExisting(existing, newAmount) {
  if (existing.commissionSource === 'MANUAL') {
    const repriced = repricedCommission(existing, newAmount);
    return { ...repriced, commissionSource: 'MANUAL', commissionTierLabel: null };
  }
  const planKey = await planKeyForAgent(existing.agentUid);
  const priced = planCommission(planKey, newAmount);
  if (!priced) {
    return {
      commissionRate: null,
      commissionBaseUsd: null,
      commissionAmount: null,
      commissionSource: null,
      commissionTierLabel: null,
      commissionNeedsReview: Boolean(existing.commissionNeedsReview),
    };
  }
  return priced;
}

const BOOKING_SELECT = {
  id: true,
  bookingNumber: true,
  source: true,
  status: true,
  paymentStatus: true,
  currency: true,
  grossAmount: true,
  createdAt: true,
  travelDate: true,
  optionTitle: true,
  leadTravelerName: true,
  cancelledAt: true,
  refundStatus: true,
  refundAmount: true,
  customer: { select: { name: true } },
  guest: { select: { name: true } },
  tour: { select: { title: true, categorization: true } },
  paymentAttempts: {
    orderBy: { createdAt: 'desc' },
    take: 3,
    select: {
      checkoutUrl: true,
      status: true,
      amount: true,
      currency: true,
      expiresAt: true,
      settledAt: true,
    },
  },
  disputes: {
    where: { status: { in: OPEN_DISPUTE_STATUSES } },
    orderBy: { createdAt: 'desc' },
    take: 5,
    select: {
      disputeNumber: true,
      status: true,
      reason: true,
      refundAmount: true,
      createdAt: true,
    },
  },
  refundClaims: {
    orderBy: { createdAt: 'desc' },
    take: 5,
    select: {
      claimNumber: true,
      status: true,
      requestedAmount: true,
      releasedAmount: true,
      createdAt: true,
    },
  },
};

const SALE_INCLUDE = {
  booking: {
    select: {
      status: true,
      paymentStatus: true,
      refundStatus: true,
      refundAmount: true,
      grossAmount: true,
      paymentAttempts: {
        orderBy: { createdAt: 'desc' },
        take: 5,
        select: {
          checkoutUrl: true,
          status: true,
          amount: true,
          currency: true,
          expiresAt: true,
          settledAt: true,
          createdAt: true,
        },
      },
      refundClaims: {
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: {
          claimNumber: true,
          status: true,
          requestedAmount: true,
          createdAt: true,
        },
      },
      disputes: {
        where: { status: { in: OPEN_DISPUTE_STATUSES } },
        select: { id: true },
      },
    },
  },
};

function actor(req) {
  const person = req.salesActor;
  if (!person) throw new AppError('Unauthorized', 401);
  return person;
}

function customerName(booking) {
  return (
    (booking.leadTravelerName || '').trim() ||
    (booking.customer && booking.customer.name) ||
    (booking.guest && booking.guest.name) ||
    'Guest'
  );
}

function pickPaymentAttempt(attempts) {
  if (!Array.isArray(attempts)) return null;
  // The link the customer actually paid is the important one. Fall back to the
  // live attempt, then the newest attempt that has a URL.
  return (
    attempts.find((attempt) => attempt.status === 'COMPLETED' && attempt.checkoutUrl) ||
    attempts.find((attempt) => attempt.status === 'ACTIVE' && attempt.checkoutUrl) ||
    attempts.find((attempt) => attempt.checkoutUrl) ||
    null
  );
}

function serializeLink(attempt) {
  if (!attempt || !attempt.checkoutUrl) return null;
  return {
    url: attempt.checkoutUrl,
    state: attempt.status,
    amount: money(attempt.amount),
    currency: attempt.currency,
    expiresAt: attempt.expiresAt,
    paidAt: attempt.settledAt,
  };
}

function serializeBooking(booking) {
  return {
    id: booking.id,
    bookingNumber: booking.bookingNumber,
    source: booking.source,
    status: booking.status,
    paymentStatus: booking.paymentStatus,
    currency: booking.currency,
    grossAmount: money(booking.grossAmount),
    bookingDate: dateOnly(booking.createdAt),
    activityDate: dateOnly(booking.travelDate),
    customerName: customerName(booking),
    tourTitle: (booking.tour && booking.tour.title) || 'Tour',
    tourType: tourTypeFrom(booking.tour && booking.tour.categorization, booking.optionTitle),
    optionTitle: booking.optionTitle || null,
    cancellation: {
      cancelledAt: booking.cancelledAt,
      refundStatus: booking.refundStatus || null,
      refundAmount: money(booking.refundAmount),
    },
    disputes: (booking.disputes || []).map((dispute) => ({
      disputeNumber: dispute.disputeNumber,
      status: dispute.status,
      reason: dispute.reason,
      refundAmount: money(dispute.refundAmount),
      createdAt: dispute.createdAt,
    })),
    refundClaims: (booking.refundClaims || []).map((claim) => ({
      claimNumber: claim.claimNumber,
      status: claim.status,
      requestedAmount: money(claim.requestedAmount),
      releasedAmount: money(claim.releasedAmount),
      createdAt: claim.createdAt,
    })),
    paymentLink: serializeLink(pickPaymentAttempt(booking.paymentAttempts)),
  };
}

const OWNERSHIP_DISPUTE_SELECT = {
  id: true,
  status: true,
  resolutionType: true,
  resolutionNote: true,
  resolvedAt: true,
  resolvedByUid: true,
  resolvedByName: true,
  submittedByUid: true,
  submittedByName: true,
  existingSaleAgentUid: true,
  existingSaleAgentName: true,
  reassignedSaleId: true,
};

function serializeOwnershipDispute(row) {
  if (!row) return null;
  return {
    id: row.id,
    resolutionType: row.resolutionType,
    resolutionNote: row.resolutionNote || null,
    resolvedAt: row.resolvedAt || null,
    resolvedByUid: row.resolvedByUid || null,
    resolvedByName: row.resolvedByName || null,
    awardedToUid: row.submittedByUid,
    awardedToName: row.submittedByName,
    previousAgentUid: row.existingSaleAgentUid || null,
    previousAgentName: row.existingSaleAgentName || null,
  };
}

async function ownershipDisputeForSale(saleId, db = prisma) {
  if (!saleId) return null;
  return db.saleDispute.findFirst({
    where: {
      status: 'RESOLVED',
      resolutionType: 'REASSIGNED_SALE',
      reassignedSaleId: saleId,
    },
    orderBy: { resolvedAt: 'desc' },
    select: OWNERSHIP_DISPUTE_SELECT,
  });
}

async function ownershipDisputesBySaleId(saleIds, db = prisma) {
  if (!saleIds.length) return new Map();
  const rows = await db.saleDispute.findMany({
    where: {
      status: 'RESOLVED',
      resolutionType: 'REASSIGNED_SALE',
      reassignedSaleId: { in: saleIds },
    },
    orderBy: { resolvedAt: 'desc' },
    select: OWNERSHIP_DISPUTE_SELECT,
  });
  const map = new Map();
  for (const row of rows) {
    if (row.reassignedSaleId && !map.has(row.reassignedSaleId)) {
      map.set(row.reassignedSaleId, serializeOwnershipDispute(row));
    }
  }
  return map;
}

async function serializeSaleForResponse(sale, db = prisma) {
  const dispute = await ownershipDisputeForSale(sale.id, db);
  return serializeSale(sale, serializeOwnershipDispute(dispute));
}

function serializeSale(sale, ownershipDispute = null) {
  const booking = sale.booking || {};
  const amount = Number(sale.amountUsd);
  const bookingAmount = Number(sale.bookingAmountUsd);
  const state = commissionState({ sale, booking });
  const settles = state === 'PAYABLE' || state === 'AT_RISK';
  const paymentAttempt = serializeLink(pickPaymentAttempt(booking.paymentAttempts));
  const paidUsd = Number(sale.commissionPaidUsd || 0);
  const netUsd = settles ? netCommission({ sale, booking }) : null;
  return {
    id: sale.id,
    bookingId: sale.bookingId,
    bookingNumber: sale.bookingNumber,
    bookingSource: sale.bookingSource,
    agentUid: sale.agentUid,
    agentName: sale.agentName,
    ownershipDispute: ownershipDispute || null,
    customerName: sale.customerName,
    tourTitle: sale.tourTitle,
    tourType: sale.tourType,
    participants: sale.participants ?? null,
    bookingDate: dateOnly(sale.bookingDate),
    activityDate: dateOnly(sale.activityDate),
    amountUsd: money(sale.amountUsd),
    bookingAmountUsd: money(sale.bookingAmountUsd),
    bookingCurrency: sale.bookingCurrency,
    amountVariance: money(amount - bookingAmount),
    // A manual link wins over the booking's own attempt: it is the link the
    // desk actually sent. Otherwise prefer the booking's live attempt.
    paymentLink:
      sale.paymentLinkSource === 'MANUAL'
        ? sale.paymentLink || null
        : paymentAttempt?.url || sale.paymentLink || null,
    paymentLinkSource:
      sale.paymentLinkSource === 'MANUAL'
        ? 'MANUAL'
        : paymentAttempt
          ? 'BOOKING_SYSTEM'
          : sale.paymentLinkSource || null,
    paymentLinkSentAt: sale.paymentLinkSentAt || null,
    customerEmail: sale.customerEmail || null,
    approvalStatus: sale.approvalStatus || null,
    approvedAt: sale.approvedAt || null,
    approvedByUid: sale.approvedByUid || null,
    approvalNote: sale.approvalNote || null,
    approvalReason: sale.approvalReason || null,
    stripePayment:
      sale.stripePaymentLinkId || sale.stripePaymentStatus
        ? {
            linkId: sale.stripePaymentLinkId || null,
            paymentIntentId: sale.stripePaymentIntentId || null,
            status: sale.stripePaymentStatus || null,
            amountUsd: money(sale.stripeAmountUsd),
            paidAt: sale.stripePaidAt || null,
            description: sale.stripeDescription || null,
            checkedAt: sale.stripeCheckedAt || null,
          }
        : null,
    paymentAttempt,
    status: sale.status,
    voidedAt: sale.voidedAt || null,
    voidReason: sale.voidReason || null,
    commission: {
      state,
      rate: sale.commissionRate === null ? null : Number(sale.commissionRate),
      baseUsd: money(sale.commissionBaseUsd),
      amount: money(sale.commissionAmount),
      source: sale.commissionSource || null,
      tierLabel: sale.commissionTierLabel || null,
      deduction: settles ? money(commissionDeduction({ sale, booking })) : null,
      net: settles ? money(netUsd) : null,
      paidUsd: money(paidUsd),
      remainingUsd:
        settles && netUsd !== null ? money(Math.max(0, netUsd - paidUsd)) : null,
      waived: Boolean(sale.commissionDeductionWaived),
      waivedReason: sale.commissionDeductionWaivedReason || null,
      decision: commissionDecisionFor(sale),
      decisionReason: sale.commissionDecisionReason || sale.commissionForfeitedReason || null,
      decisionAt: sale.commissionDecisionAt || sale.commissionForfeitedAt || null,
      decisionByUid: sale.commissionDecisionByUid || sale.commissionForfeitedByUid || null,
      setAt: sale.commissionSetAt || null,
      needsReview: sale.commissionNeedsReview,
    },
    booking: sale.bookingId
      ? {
          status: booking.status || null,
          paymentStatus: booking.paymentStatus || null,
          refundStatus: booking.refundStatus || null,
          refundAmount: money(booking.refundAmount),
          refundClaim: Array.isArray(booking.refundClaims) && booking.refundClaims[0]
            ? {
                claimNumber: booking.refundClaims[0].claimNumber,
                status: booking.refundClaims[0].status,
                requestedAmount: money(booking.refundClaims[0].requestedAmount),
                createdAt: booking.refundClaims[0].createdAt,
              }
            : null,
          refundPending:
            booking.refundStatus === 'PENDING' ||
            (Array.isArray(booking.refundClaims) &&
              ['SUBMITTED', 'SUPPLIER_APPROVED', 'PROCESSING'].includes(
                booking.refundClaims[0]?.status,
              )),
          openDisputes: Array.isArray(booking.disputes) ? booking.disputes.length : 0,
        }
      : {
          // No booking: the badges follow the Stripe payment state, or the
          // manager's approval for a cash sale.
          status:
            sale.bookingSource === 'CASH'
              ? sale.approvalStatus === 'APPROVED'
                ? 'CONFIRMED'
                : 'PENDING'
              : sale.stripePaymentStatus === 'PAID'
                ? 'CONFIRMED'
                : sale.stripePaymentStatus === 'EXPIRED'
                  ? 'CANCELLED'
                  : 'PENDING',
          paymentStatus:
            sale.bookingSource === 'CASH'
              ? sale.approvalStatus === 'APPROVED'
                ? 'SUCCEEDED'
                : 'PENDING'
              : sale.stripePaymentStatus === 'PAID'
                ? 'SUCCEEDED'
                : sale.stripePaymentStatus === 'EXPIRED'
                  ? 'CANCELLED'
                  : 'PENDING',
          refundStatus: null,
          refundAmount: '0.00',
          refundClaim: null,
          refundPending: false,
          openDisputes: 0,
        },
    createdAt: sale.createdAt,
    updatedAt: sale.updatedAt,
  };
}

async function findBookingByReference(reference) {
  const normalized = normalizeReference(reference);
  if (!normalized) return null;
  return prisma.booking.findFirst({
    where: { bookingNumber: normalized, isSimulated: false },
    select: BOOKING_SELECT,
  });
}

/** GET /internal/sales/bookings/:reference */
exports.verifyBooking = catchAsync(async (req, res) => {
  actor(req);
  const booking = await findBookingByReference(req.params.reference);
  if (!booking) throw new AppError('No booking matches that reference', 404);

  res.status(200).json({
    status: 'success',
    data: {
      found: true,
      booking: serializeBooking(booking),
    },
  });
});

/** POST /internal/sales/sales */
function stripeSnapshotFields(snapshot) {
  return {
    stripePaymentLinkId: snapshot.linkId,
    stripePaymentIntentId: snapshot.paymentIntentId,
    stripePaymentStatus: snapshot.status,
    stripeAmountUsd: snapshot.amountUsd,
    stripePaidAt: snapshot.paidAt ? new Date(snapshot.paidAt) : null,
    stripeCheckedAt: new Date(),
    stripeDescription: snapshot.description,
    customerEmail: snapshot.customerEmail,
  };
}

async function findSaleForStripeLink(snapshot) {
  const OR = [{ stripePaymentLinkId: snapshot.linkId }];
  if (snapshot.paymentIntentId) OR.push({ stripePaymentIntentId: snapshot.paymentIntentId });
  return prisma.sale.findFirst({
    where: { OR },
    select: { id: true, agentName: true, createdAt: true },
  });
}

function duplicateSaleResponse(res, existing, fallbackMessage) {
  return res.status(409).json({
    status: 'error',
    message: existing ? `Already recorded by ${existing.agentName}` : fallbackMessage,
    data: existing ? { agentName: existing.agentName, createdAt: existing.createdAt } : null,
  });
}

/**
 * POST /internal/sales/stripe-links/verify
 * Resolve a buy.stripe.com payment link to its customer, amount and status so
 * the agent can preview it before recording. Nothing is saved.
 */
exports.verifyStripeLink = catchAsync(async (req, res) => {
  const person = actor(req);
  if (!person.roles.includes('AGENT') && !isManager(person.roles)) {
    throw new AppError('You do not have permission to check payment links', 403);
  }
  const url = req.query?.url || req.body?.url;
  const snapshot = await resolveStripeSaleLink(url);
  const existing = await findSaleForStripeLink(snapshot);
  res.status(200).json({
    status: 'success',
    data: {
      link: {
        ...snapshot,
        alreadyRecorded: Boolean(existing),
        recordedBy: existing?.agentName || null,
        recordedAt: existing?.createdAt || null,
      },
    },
  });
});

exports.createSale = catchAsync(async (req, res) => {
  const person = actor(req);
  // Recording is the agent's job. Managers and admins oversee the ledger; the
  // BFF hides the action, and this check makes the rule true at the API too.
  if (!person.roles.includes('AGENT')) {
    throw new AppError('Only a sales agent can record a sale', 403);
  }
  const body = req.body || {};
  const reference = typeof body.reference === 'string' ? body.reference.trim() : '';
  const linkInput = typeof body.paymentLink === 'string' ? body.paymentLink.trim() : '';
  const cashInput = body.cash && typeof body.cash === 'object' ? body.cash : null;
  const sources = [reference, linkInput, cashInput].filter(Boolean).length;
  if (sources === 0) {
    throw new AppError('Enter a booking reference, a Stripe payment link or cash sale details', 400);
  }
  if (sources > 1) {
    throw new AppError('Choose one source: booking reference, Stripe payment link or cash sale', 400);
  }

  // Working hours: inside the agent's schedule a sale records as usual. Outside
  // it (or on a day off) the sale is still accepted but waits for a manager to
  // approve it before commission becomes payable.
  const workScheduleRow = await prisma.agentWorkSchedule.findUnique({
    where: { agentUid: person.uid },
  });
  const workStatus = evaluateWorkSchedule(workScheduleRow);
  const outsideWorkingHours = workStatus.restricted && !workStatus.withinHours;
  const outsideHoursFields = outsideWorkingHours
    ? { approvalReason: workStatus.reason }
    : {};

  // A manual Stripe link can stand alone (the booking is not in the system) or
  // be attached to a booking sale. Stripe is the authority for its facts.
  const manualLink = linkInput ? await resolveStripeSaleLink(linkInput) : null;
  if (manualLink) {
    const existingLink = await findSaleForStripeLink(manualLink);
    if (existingLink) return duplicateSaleResponse(res, existingLink, 'This Stripe payment link already has a sale');
  }

  let createData;
  let bookingIdForDuplicate = null;

  if (cashInput) {
    // Cash sale taken by the agent. No booking exists; it stays pending until
    // a manager approves it, and only then does commission become payable.
    const customer = typeof cashInput.customerName === 'string' ? cashInput.customerName.trim() : '';
    const tour = typeof cashInput.tourTitle === 'string' ? cashInput.tourTitle.trim() : '';
    const date = parseDate(typeof cashInput.bookingDate === 'string' ? cashInput.bookingDate : '');
    const amountNumber = Number(cashInput.amountUsd);
    const participants = Number(cashInput.participants);
    if (customer.length < 2 || customer.length > 120) {
      throw new AppError('Enter the customer name', 400);
    }
    if (tour.length < 2 || tour.length > 120) {
      throw new AppError('Enter the tour name', 400);
    }
    if (!date) throw new AppError('Choose the booking date', 400);
    if (!Number.isFinite(amountNumber) || amountNumber <= 0 || amountNumber > 1000000) {
      throw new AppError('Enter a valid cash amount in USD', 400);
    }
    if (!Number.isInteger(participants) || participants < 1 || participants > 10000) {
      throw new AppError('Enter the number of participants', 400);
    }

    const amount = roundMoney(amountNumber);
    const priced = planCommission(await planKeyForAgent(person.uid), amount);
    const suffix = require('crypto').randomBytes(3).toString('hex').toUpperCase();
    const cashReference = `CASH-${date.replace(/-/g, '')}-${suffix}`;

    createData = {
      bookingId: null,
      agentUid: person.uid,
      agentName: person.name || person.email || 'Sales agent',
      recordedByUid: person.uid,
      bookingNumber: cashReference,
      bookingSource: 'CASH',
      customerName: customer,
      tourTitle: tour,
      tourType: 'CASH',
      bookingDate: new Date(`${date}T00:00:00.000Z`),
      activityDate: new Date(`${date}T00:00:00.000Z`),
      amountUsd: amount.toFixed(2),
      bookingAmountUsd: amount.toFixed(2),
      bookingCurrency: 'USD',
      participants,
      approvalStatus: 'PENDING',
      ...outsideHoursFields,
      commissionRate: priced ? priced.commissionRate : null,
      commissionBaseUsd: priced ? priced.commissionBaseUsd : null,
      commissionAmount: priced ? priced.commissionAmount : null,
      commissionSetByUid: priced ? 'plan' : null,
      commissionSetAt: priced ? new Date() : null,
      commissionSource: priced ? 'PLAN' : null,
      commissionTierLabel: priced ? priced.commissionTierLabel : null,
    };
  } else if (reference) {
    const booking = await findBookingByReference(reference);
    if (!booking) throw new AppError('No booking matches that reference', 404);

    if (booking.currency !== 'USD') {
      throw new AppError('Only USD bookings can be recorded', 400);
    }
    if (isTerminalBookingStatus(booking.status)) {
      throw new AppError(`This booking is ${booking.status.toLowerCase()} and cannot be sold again`, 409);
    }

    const bookingAmount = Number(booking.grossAmount);
    const amount = bookingAmount;
    if (
      (body.amountUsd !== undefined && body.amountUsd !== null && body.amountUsd !== '') ||
      (typeof body.customerName === 'string' && body.customerName.trim())
    ) {
      console.warn('[sales] Ignored amount/customerName override on create (booking is authoritative)', {
        bookingId: booking.id,
        actor: person.uid,
      });
    }

    const bookingLink = serializeLink(pickPaymentAttempt(booking.paymentAttempts));
    const paymentLink = manualLink ? manualLink.url : bookingLink?.url || null;
    const paymentLinkSource = manualLink ? 'MANUAL' : bookingLink ? 'BOOKING_SYSTEM' : null;
    const priced = planCommission(await planKeyForAgent(person.uid), amount);

    const bookingDate = dateOnly(booking.createdAt);
    const activityDate = dateOnly(booking.travelDate);
    if (!bookingDate || !activityDate) throw new AppError('Booking dates are incomplete', 422);

    bookingIdForDuplicate = booking.id;
    createData = {
      bookingId: booking.id,
      agentUid: person.uid,
      agentName: person.name || person.email || 'Sales agent',
      recordedByUid: person.uid,
      bookingNumber: booking.bookingNumber,
      bookingSource: booking.source,
      customerName: customerName(booking),
      tourTitle: (booking.tour && booking.tour.title) || 'Tour',
      tourType: tourTypeFrom(booking.tour && booking.tour.categorization, booking.optionTitle),
      bookingDate: new Date(`${bookingDate}T00:00:00.000Z`),
      activityDate: new Date(`${activityDate}T00:00:00.000Z`),
      amountUsd: amount.toFixed(2),
      bookingAmountUsd: bookingAmount.toFixed(2),
      bookingCurrency: booking.currency,
      paymentLink,
      paymentLinkSource,
      paymentLinkSentAt: paymentLink ? new Date() : null,
      ...(manualLink ? stripeSnapshotFields(manualLink) : {}),
      ...(outsideWorkingHours ? { approvalStatus: 'PENDING' } : {}),
      ...outsideHoursFields,
      commissionRate: priced ? priced.commissionRate : null,
      commissionBaseUsd: priced ? priced.commissionBaseUsd : null,
      commissionAmount: priced ? priced.commissionAmount : null,
      commissionSetByUid: priced ? 'plan' : null,
      commissionSetAt: priced ? new Date() : null,
      commissionSource: priced ? 'PLAN' : null,
      commissionTierLabel: priced ? priced.commissionTierLabel : null,
    };
  } else {
    // Sale recorded straight from a Stripe payment link: no booking exists in
    // this system, so every value is snapshotted from Stripe.
    const amount = Number(manualLink.amountUsd);
    const priced = planCommission(await planKeyForAgent(person.uid), amount);
    const saleDate = dateOnly(
      new Date(manualLink.paidAt || manualLink.createdAt || new Date().toISOString()),
    );
    if (!saleDate) throw new AppError('The Stripe payment has no usable date', 422);

    createData = {
      bookingId: null,
      agentUid: person.uid,
      agentName: person.name || person.email || 'Sales agent',
      recordedByUid: person.uid,
      // The Stripe link is the reference; the ledger makes it clickable.
      bookingNumber: manualLink.url,
      bookingSource: 'STRIPE',
      customerName: manualLink.customerName || 'Awaiting payment details',
      tourTitle: manualLink.description || 'Stripe payment',
      tourType: 'STRIPE',
      bookingDate: new Date(`${saleDate}T00:00:00.000Z`),
      activityDate: new Date(`${saleDate}T00:00:00.000Z`),
      amountUsd: amount.toFixed(2),
      bookingAmountUsd: amount.toFixed(2),
      bookingCurrency: 'USD',
      // A Stripe sale waits for manager approval, like a cash sale. The
      // commission becomes payable only once approved.
      approvalStatus: 'PENDING',
      ...outsideHoursFields,
      paymentLink: manualLink.url,
      paymentLinkSource: 'MANUAL',
      paymentLinkSentAt: manualLink.createdAt ? new Date(manualLink.createdAt) : new Date(),
      ...stripeSnapshotFields(manualLink),
      commissionRate: priced ? priced.commissionRate : null,
      commissionBaseUsd: priced ? priced.commissionBaseUsd : null,
      commissionAmount: priced ? priced.commissionAmount : null,
      commissionSetByUid: priced ? 'plan' : null,
      commissionSetAt: priced ? new Date() : null,
      commissionSource: priced ? 'PLAN' : null,
      commissionTierLabel: priced ? priced.commissionTierLabel : null,
    };
  }

  let sale;
  try {
    sale = await prisma.sale.create({ data: createData, include: SALE_INCLUDE });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      if (bookingIdForDuplicate) {
        const existing = await prisma.sale.findUnique({
          where: { bookingId: bookingIdForDuplicate },
          select: { agentName: true, createdAt: true },
        });
        return duplicateSaleResponse(res, existing, 'This booking already has a sale');
      }
      if (manualLink) {
        const existing = await findSaleForStripeLink(manualLink);
        return duplicateSaleResponse(res, existing, 'This Stripe payment link already has a sale');
      }
    }
    throw error;
  }

  await logActivity({
    userId: person.uid,
    userEmail: person.email || null,
    action: 'sale.created',
    resource: 'Sale',
    resourceId: sale.id,
    newValues: {
      bookingNumber: sale.bookingNumber,
      amountUsd: money(sale.amountUsd),
      agentUid: sale.agentUid,
      source: manualLink && !reference ? 'stripe_link' : 'booking',
      ...(sale.approvalStatus ? { approvalStatus: sale.approvalStatus } : {}),
      ...(sale.approvalReason ? { approvalReason: sale.approvalReason } : {}),
    },
    metadata: { source: 'expedition-sales' },
    brand: 'expedition',
  }).catch(() => {});

  res.status(201).json({ status: 'success', data: { sale: await serializeSaleForResponse(sale) } });
});

function parseDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

function buildWhere(query, person) {
  const where = {};
  if (!isManager(person.roles)) {
    where.agentUid = person.uid;
  } else if (typeof query.agentUid === 'string' && query.agentUid.trim()) {
    where.agentUid = query.agentUid.trim();
  }

  if (typeof query.q === 'string' && query.q.trim()) {
    const q = query.q.trim().slice(0, 100);
    where.OR = [
      { bookingNumber: { contains: q, mode: 'insensitive' } },
      { customerName: { contains: q, mode: 'insensitive' } },
      { agentName: { contains: q, mode: 'insensitive' } },
      { tourTitle: { contains: q, mode: 'insensitive' } },
    ];
  }

  // Queue filters (Stripe / cash pages): source, approval state and the
  // recorded-at window, distinct from the booking date.
  if (typeof query.source === 'string' && query.source.trim()) {
    const source = query.source.trim().toUpperCase();
    if (source === 'STRIPE') where.bookingSource = 'STRIPE';
    else if (source === 'CASH') where.bookingSource = 'CASH';
    else if (source === 'BOOKING' || source === 'BOOKINGS') {
      where.bookingSource = { notIn: ['STRIPE', 'CASH'] };
    }
  }
  if (typeof query.approval === 'string' && query.approval.trim()) {
    const approval = query.approval.trim().toUpperCase();
    if (['PENDING', 'APPROVED', 'REJECTED'].includes(approval)) where.approvalStatus = approval;
  }
  if (typeof query.stripeStatus === 'string' && query.stripeStatus.trim()) {
    const status = query.stripeStatus.trim().toUpperCase();
    if (['PAID', 'OPEN', 'EXPIRED'].includes(status)) where.stripePaymentStatus = status;
  }
  if (typeof query.createdFrom === 'string' && query.createdFrom.trim()) {
    const createdFrom = new Date(query.createdFrom);
    if (!Number.isNaN(createdFrom.getTime())) {
      where.createdAt = { ...(where.createdAt || {}), gte: createdFrom };
    }
  }
  if (typeof query.createdTo === 'string' && query.createdTo.trim()) {
    const createdTo = new Date(query.createdTo);
    if (!Number.isNaN(createdTo.getTime())) {
      where.createdAt = { ...(where.createdAt || {}), lte: createdTo };
    }
  }
  if (
    typeof query.excludeAgentUid === 'string' &&
    query.excludeAgentUid.trim() &&
    !where.agentUid
  ) {
    where.agentUid = { not: query.excludeAgentUid.trim() };
  }

  const date = parseDate(query.date);
  const from = parseDate(query.from);
  const to = parseDate(query.to);

  if (date) {
    where.bookingDate = new Date(`${date}T00:00:00.000Z`);
  } else if (from || to) {
    where.bookingDate = {};
    if (from) where.bookingDate.gte = new Date(`${from}T00:00:00.000Z`);
    if (to) where.bookingDate.lte = new Date(`${to}T00:00:00.000Z`);
  }

  const state = typeof query.state === 'string' ? query.state : null;
  const paidBooking = {
    OR: [
      { paymentStatus: { in: ['SUCCEEDED', 'REFUNDED'] } },
      { refundStatus: 'SUCCEEDED' },
    ],
  };
  const riskyBooking = {
    OR: [
      { status: { in: ['CANCELLED', 'REFUNDED', 'NO_SHOW'] } },
      { refundStatus: { in: ['PENDING', 'SUCCEEDED'] } },
      {
        refundClaims: {
          some: {
            status: {
              in: ['SUBMITTED', 'SUPPLIER_APPROVED', 'PROCESSING', 'RELEASED'],
            },
          },
        },
      },
      { disputes: { some: { status: { in: OPEN_DISPUTE_STATUSES } } } },
    ],
  };
  const refundPending = {
    OR: [
      { refundStatus: 'PENDING' },
      {
        refundClaims: {
          some: { status: { in: ['SUBMITTED', 'SUPPLIER_APPROVED', 'PROCESSING'] } },
        },
      },
    ],
  };
  const refunded = {
    OR: [
      { status: 'REFUNDED' },
      { refundStatus: 'SUCCEEDED' },
      { paymentStatus: 'REFUNDED' },
      { refundClaims: { some: { status: 'RELEASED' } } },
    ],
  };
  // `NOT paidBooking` is not enough: refundStatus is nullable, and SQL three-
  // valued logic would drop rows where it is NULL. Spell out both sides.
  // Cancelled/refunded bookings are terminal: they will never settle, so they
  // are not "unpaid" and do not belong in the attention filters.
  const unpaidBooking = {
    AND: [
      { paymentStatus: { notIn: ['SUCCEEDED', 'REFUNDED'] } },
      { OR: [{ refundStatus: null }, { refundStatus: { not: 'SUCCEEDED' } }] },
      { status: { notIn: ['CANCELLED', 'REFUNDED'] } },
    ],
  };
  const safeBooking = {
    AND: [
      paidBooking,
      { status: { notIn: ['CANCELLED', 'REFUNDED', 'NO_SHOW'] } },
      { OR: [{ refundStatus: null }, { refundStatus: { notIn: ['PENDING', 'SUCCEEDED'] } }] },
      {
        refundClaims: {
          none: {
            status: {
              in: ['SUBMITTED', 'SUPPLIER_APPROVED', 'PROCESSING', 'RELEASED'],
            },
          },
        },
      },
      { disputes: { none: { status: { in: OPEN_DISPUTE_STATUSES } } } },
    ],
  };

  if (state === 'voided') {
    where.status = 'VOIDED';
  } else if (!(isManager(person.roles) && query.includeVoided === 'true')) {
    where.status = 'ACTIVE';
  }

  const stateFilters = [];
  switch (state) {
    case 'refund_pending':
      stateFilters.push({ booking: { is: refundPending } });
      break;
    case 'refunded':
      stateFilters.push({ booking: { is: refunded } });
      break;
    case 'cancelled':
      stateFilters.push({ booking: { is: { status: 'CANCELLED' } } });
      break;
    case 'no_show':
      stateFilters.push({ booking: { is: { status: 'NO_SHOW' } } });
      break;
    case 'unpaid':
      stateFilters.push({ booking: { is: unpaidBooking } });
      break;
    case 'unset':
      stateFilters.push(
        { commissionAmount: null },
        {
          booking: {
            is: {
              AND: [
                paidBooking,
                { status: { notIn: ['CANCELLED', 'REFUNDED'] } },
              ],
            },
          },
        },
      );
      break;
    case 'commission_pending':
      stateFilters.push(
        { commissionAmount: { not: null } },
        { booking: { is: unpaidBooking } },
      );
      break;
    case 'at_risk':
      stateFilters.push(
        { commissionAmount: { not: null } },
        { booking: { is: { AND: [paidBooking, riskyBooking] } } },
      );
      break;
    case 'payable':
      stateFilters.push(
        { commissionAmount: { not: null } },
        { booking: { is: safeBooking } },
      );
      break;
    case 'commission_paid':
      stateFilters.push({ commissionPaidUsd: { gt: 0 } });
      break;
    case 'forfeited':
      stateFilters.push({
        OR: [{ commissionDecision: 'FORFEITED' }, { commissionForfeited: true }],
      });
      break;
    default:
      break;
  }
  if (stateFilters.length > 0) {
    where.AND = [...(Array.isArray(where.AND) ? where.AND : []), ...stateFilters];
  }

  return where;
}

function orderByFor(sort) {
  switch (sort) {
    case 'oldest':
      return [{ createdAt: 'asc' }];
    case 'amount-desc':
      return [{ amountUsd: 'desc' }];
    case 'amount-asc':
      return [{ amountUsd: 'asc' }];
    default:
      // Newest = most recently recorded, so a sale recorded today always sits
      // at the top regardless of the booking/payment date it carries.
      return [{ createdAt: 'desc' }];
  }
}

/**
 * Commission plans — fixed tier tables. Managers can read them and assign a
 * plan to an agent; the tiers themselves are not editable through the API.
 */

/** GET /internal/sales/commission-plans */
exports.listCommissionPlans = catchAsync(async (req, res) => {
  const person = actor(req);
  if (!isManager(person.roles)) {
    throw new AppError('Only a manager can view commission plans', 403);
  }
  res.status(200).json({ status: 'success', data: { plans: listPlans() } });
});

/** GET /internal/sales/agents/:agentUid/commission-plan */
exports.getAgentCommissionPlan = catchAsync(async (req, res) => {
  const person = actor(req);
  const agentUid = String(req.params.agentUid || '');
  // An agent may read their own plan (so their earnings page can name it);
  // only managers may read someone else's.
  if (!isManager(person.roles) && person.uid !== agentUid) {
    throw new AppError('Only a manager can view a commission plan', 403);
  }
  const assignment = agentUid
    ? await prisma.agentCommissionPlan.findUnique({ where: { agentUid } })
    : null;
  res.status(200).json({
    status: 'success',
    data: {
      agentUid,
      planKey: assignment?.planKey || DEFAULT_PLAN_KEY,
      assigned: Boolean(assignment),
      updatedByUid: assignment?.updatedByUid || null,
      updatedAt: assignment?.updatedAt || null,
    },
  });
});

/** PUT /internal/sales/agents/:agentUid/commission-plan */
exports.setAgentCommissionPlan = catchAsync(async (req, res) => {
  const person = actor(req);
  if (!isManager(person.roles)) {
    throw new AppError('Only a manager can change a commission plan', 403);
  }
  const planKey = typeof req.body?.planKey === 'string' ? req.body.planKey.trim().toUpperCase() : '';
  if (!PLANS[planKey]) throw new AppError('Choose a valid commission plan', 400);

  const agentUid = String(req.params.agentUid || '');
  if (!agentUid) throw new AppError('Agent is required', 400);

  const previous = await prisma.agentCommissionPlan.findUnique({ where: { agentUid } });
  const assignment = await prisma.agentCommissionPlan.upsert({
    where: { agentUid },
    update: { planKey, updatedByUid: person.uid },
    create: { agentUid, planKey, updatedByUid: person.uid },
  });

  await logActivity({
    userId: person.uid,
    userEmail: person.email || null,
    action: 'commission.plan_assigned',
    resource: 'AgentCommissionPlan',
    resourceId: agentUid,
    oldValues: { planKey: previous?.planKey || null },
    newValues: { planKey: assignment.planKey },
    metadata: { source: 'expedition-sales' },
    brand: 'expedition',
  }).catch(() => {});

  res.status(200).json({
    status: 'success',
    data: { agentUid, planKey: assignment.planKey },
  });
});

/**
 * Working hours — a weekly per-weekday schedule with one or more ranges per
 * day (split shifts). Managers set it; an agent may read their own so the sale
 * form can warn when they are outside hours.
 */

/** GET /internal/sales/agents/:agentUid/work-schedule */
exports.getAgentWorkSchedule = catchAsync(async (req, res) => {
  const person = actor(req);
  const agentUid = String(req.params.agentUid || '');
  if (!isManager(person.roles) && person.uid !== agentUid) {
    throw new AppError('Only a manager can view a work schedule', 403);
  }
  const row = agentUid
    ? await prisma.agentWorkSchedule.findUnique({ where: { agentUid } })
    : null;
  res.status(200).json({
    status: 'success',
    data: { schedule: serializeWorkSchedule(agentUid, row) },
  });
});

/** PUT /internal/sales/agents/:agentUid/work-schedule */
exports.setAgentWorkSchedule = catchAsync(async (req, res) => {
  const person = actor(req);
  if (!isManager(person.roles)) {
    throw new AppError('Only a manager can change a work schedule', 403);
  }
  const agentUid = String(req.params.agentUid || '');
  if (!agentUid) throw new AppError('Agent is required', 400);

  const { value, errors } = validateScheduleInput(req.body);
  if (errors.length > 0) throw new AppError(errors[0], 400);

  const previous = await prisma.agentWorkSchedule.findUnique({ where: { agentUid } });
  const schedule = await prisma.agentWorkSchedule.upsert({
    where: { agentUid },
    update: {
      enabled: value.enabled,
      timezone: value.timezone || DEFAULT_TIMEZONE,
      days: value.days,
      updatedByUid: person.uid,
    },
    create: {
      agentUid,
      enabled: value.enabled,
      timezone: value.timezone || DEFAULT_TIMEZONE,
      days: value.days,
      updatedByUid: person.uid,
    },
  });

  await logActivity({
    userId: person.uid,
    userEmail: person.email || null,
    action: 'work.schedule_updated',
    resource: 'AgentWorkSchedule',
    resourceId: agentUid,
    oldValues: previous
      ? { enabled: previous.enabled, timezone: previous.timezone, days: previous.days }
      : null,
    newValues: { enabled: schedule.enabled, timezone: schedule.timezone, days: schedule.days },
    metadata: { source: 'expedition-sales' },
    brand: 'expedition',
  }).catch(() => {});

  res.status(200).json({
    status: 'success',
    data: { schedule: serializeWorkSchedule(agentUid, schedule) },
  });
});

/** POST /internal/sales/sales/:id/approve — manager approves a pending sale. */
exports.approveSale = catchAsync(async (req, res) => {
  const person = actor(req);
  if (!isManager(person.roles)) throw new AppError('Only a manager can approve a cash sale', 403);

  const existing = await prisma.sale.findUnique({ where: { id: req.params.id } });
  if (!existing) throw new AppError('Sale not found', 404);
  if (!existing.approvalStatus) {
    throw new AppError('This sale does not need approval', 409);
  }
  if (existing.status === 'VOIDED') throw new AppError('This sale is voided', 409);
  if (existing.approvalStatus !== 'PENDING') {
    throw new AppError('This sale has already been approved', 409);
  }

  const note =
    typeof req.body?.note === 'string' && req.body.note.trim()
      ? req.body.note.trim().slice(0, 300)
      : null;

  const sale = await prisma.sale.update({
    where: { id: existing.id },
    data: {
      approvalStatus: 'APPROVED',
      approvedByUid: person.uid,
      approvedAt: new Date(),
      ...(note ? { approvalNote: note } : {}),
    },
    include: SALE_INCLUDE,
  });

  await logActivity({
    userId: person.uid,
    userEmail: person.email || null,
    action: 'sale.approved',
    resource: 'Sale',
    resourceId: sale.id,
    oldValues: { approvalStatus: 'PENDING' },
    newValues: { approvalStatus: 'APPROVED', note },
    metadata: { source: 'expedition-sales' },
    brand: 'expedition',
  }).catch(() => {});

  res.status(200).json({ status: 'success', data: { sale: await serializeSaleForResponse(sale) } });
});

/** GET /internal/sales/sales */
exports.listSales = catchAsync(async (req, res) => {
  const person = actor(req);
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
  const where = buildWhere(req.query, person);

  const [total, sales] = await Promise.all([
    prisma.sale.count({ where }),
    prisma.sale.findMany({
      where,
      include: SALE_INCLUDE,
      orderBy: orderByFor(req.query.sort),
      skip: (page - 1) * limit,
      take: limit,
    }),
  ]);
  const ownershipDisputes = await ownershipDisputesBySaleId(sales.map((sale) => sale.id));

  res.status(200).json({
    status: 'success',
    data: {
      sales: sales.map((sale) => serializeSale(sale, ownershipDisputes.get(sale.id) || null)),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    },
  });
});

/** GET /internal/sales/sales/count — lightweight count for queue badges. */
exports.countSales = catchAsync(async (req, res) => {
  const person = actor(req);
  const where = buildWhere(req.query, person);
  const count = await prisma.sale.count({ where });
  res.status(200).json({ status: 'success', data: { count } });
});

/** GET /internal/sales/sales/:id */
exports.getSale = catchAsync(async (req, res) => {
  const person = actor(req);
  const sale = await prisma.sale.findUnique({
    where: { id: req.params.id },
    include: SALE_INCLUDE,
  });
  if (!sale) throw new AppError('Sale not found', 404);
  if (sale.agentUid !== person.uid && !isManager(person.roles)) {
    throw new AppError('You do not have permission to view that sale', 403);
  }
  res.status(200).json({
    status: 'success',
    data: { sale: await serializeSaleForResponse(sale) },
  });
});

/** POST /internal/sales/sales/:id/void */
exports.voidSale = catchAsync(async (req, res) => {
  const person = actor(req);
  if (!isManager(person.roles)) throw new AppError('Only a manager can void a sale', 403);

  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : '';
  if (reason.length < 3) throw new AppError('Give a reason for voiding the sale', 400);

  const existing = await prisma.sale.findUnique({ where: { id: req.params.id } });
  if (!existing) throw new AppError('Sale not found', 404);
  if (existing.status === 'VOIDED') throw new AppError('This sale is already voided', 409);
  if (Number(existing.commissionPaidUsd || 0) > 0) {
    throw new AppError('Reverse the commission payout covering this sale before voiding it', 409);
  }

  const sale = await prisma.sale.update({
    where: { id: existing.id },
    data: {
      status: 'VOIDED',
      voidedAt: new Date(),
      voidedByUid: person.uid,
      voidReason: reason,
    },
    include: SALE_INCLUDE,
  });

  await logActivity({
    userId: person.uid,
    userEmail: person.email || null,
    action: 'sale.voided',
    resource: 'Sale',
    resourceId: sale.id,
    oldValues: { status: 'ACTIVE' },
    newValues: { status: 'VOIDED', reason },
    metadata: { source: 'expedition-sales' },
    brand: 'expedition',
  }).catch(() => {});

  res.status(200).json({ status: 'success', data: { sale: await serializeSaleForResponse(sale) } });
});

/** PATCH /internal/sales/sales/:id/commission */
exports.setCommission = catchAsync(async (req, res) => {
  const person = actor(req);
  if (!isManager(person.roles)) throw new AppError('Only a manager can set commission', 403);

  const existing = await prisma.sale.findUnique({
    where: { id: req.params.id },
    include: { booking: { select: { status: true } } },
  });
  if (!existing) throw new AppError('Sale not found', 404);
  if (existing.status === 'VOIDED') throw new AppError('A voided sale has no commission', 409);
  // A cancelled or refunded booking can no longer earn commission. The UI
  // greys the form out; this is the server-side copy of the same rule.
  if (existing.booking && isTerminalBookingStatus(existing.booking.status)) {
    throw new AppError(
      `This booking is ${existing.booking.status.toLowerCase()} — commission cannot be set or changed`,
      409,
    );
  }
  if (Number(existing.commissionPaidUsd || 0) > 0) {
    throw new AppError('Reverse the commission payout before changing this sale', 409);
  }

  const base = Number(existing.amountUsd);
  let rate = null;
  let amount = null;

  if (req.body?.rate !== undefined && req.body?.rate !== null && req.body?.rate !== '') {
    const parsed = Number(req.body.rate);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
      throw new AppError('Rate must be between 0 and 1 (0.05 = 5%)', 400);
    }
    rate = parsed;
    amount = roundMoney(base * parsed);
  } else if (req.body?.amount !== undefined && req.body?.amount !== null && req.body?.amount !== '') {
    const parsed = Number(req.body.amount);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > base) {
      throw new AppError('Commission amount must be between 0 and the sale amount', 400);
    }
    amount = roundMoney(parsed);
    rate = base > 0 ? Number((parsed / base).toFixed(4)) : null;
  } else {
    throw new AppError('Provide a rate or an amount', 400);
  }

  const sale = await prisma.sale.update({
    where: { id: existing.id },
    data: {
      commissionRate: rate,
      commissionBaseUsd: base.toFixed(2),
      commissionAmount: amount.toFixed(2),
      commissionSetByUid: person.uid,
      commissionSetAt: new Date(),
      commissionNeedsReview: false,
      // A per-sale override is a deliberate manager decision, not the plan.
      commissionSource: 'MANUAL',
      commissionTierLabel: null,
    },
    include: SALE_INCLUDE,
  });

  await logActivity({
    userId: person.uid,
    userEmail: person.email || null,
    action: 'sale.commission_set',
    resource: 'Sale',
    resourceId: sale.id,
    oldValues: {
      commissionRate: existing.commissionRate,
      commissionAmount: existing.commissionAmount,
    },
    newValues: { commissionRate: rate, commissionAmount: amount },
    metadata: { source: 'expedition-sales' },
    brand: 'expedition',
  }).catch(() => {});

  res.status(200).json({ status: 'success', data: { sale: await serializeSaleForResponse(sale) } });
});

function snapshotFromBooking(booking) {
  const bookingDate = dateOnly(booking.createdAt);
  const activityDate = dateOnly(booking.travelDate);
  if (!bookingDate || !activityDate) {
    throw new AppError('Booking dates are incomplete', 422);
  }
  const bookingAmount = Number(booking.grossAmount);
  if (!Number.isFinite(bookingAmount) || bookingAmount <= 0) {
    throw new AppError('Booking amount is invalid', 422);
  }
  const bookingLink = serializeLink(pickPaymentAttempt(booking.paymentAttempts));
  return {
    bookingNumber: booking.bookingNumber,
    bookingSource: booking.source,
    customerName: customerName(booking),
    tourTitle: (booking.tour && booking.tour.title) || 'Tour',
    tourType: tourTypeFrom(booking.tour && booking.tour.categorization, booking.optionTitle),
    bookingDate: new Date(`${bookingDate}T00:00:00.000Z`),
    activityDate: new Date(`${activityDate}T00:00:00.000Z`),
    amountUsd: bookingAmount.toFixed(2),
    bookingAmountUsd: bookingAmount.toFixed(2),
    bookingCurrency: booking.currency,
    paymentLink: bookingLink?.url || null,
    paymentLinkSource: bookingLink ? 'BOOKING_SYSTEM' : null,
    // Keep a sent timestamp only when a link exists; refresh it on resync.
    paymentLinkSentAt: bookingLink?.url ? new Date() : null,
  };
}

function saleSnapshot(sale) {
  return {
    bookingNumber: sale.bookingNumber,
    bookingSource: sale.bookingSource,
    customerName: sale.customerName,
    tourTitle: sale.tourTitle,
    tourType: sale.tourType,
    bookingDate: dateOnly(sale.bookingDate),
    activityDate: dateOnly(sale.activityDate),
    amountUsd: money(sale.amountUsd),
    bookingAmountUsd: money(sale.bookingAmountUsd),
    bookingCurrency: sale.bookingCurrency,
    paymentLink: sale.paymentLink || null,
    paymentLinkSource: sale.paymentLinkSource || null,
    commissionRate: sale.commissionRate === null ? null : Number(sale.commissionRate),
    commissionAmount: money(sale.commissionAmount),
    commissionBaseUsd: money(sale.commissionBaseUsd),
    commissionNeedsReview: Boolean(sale.commissionNeedsReview),
    status: sale.status,
  };
}



async function loadBookingForSale(sale) {
  const booking = await prisma.booking.findFirst({
    where: { id: sale.bookingId, isSimulated: false },
    select: BOOKING_SELECT,
  });
  if (!booking) throw new AppError('The booking for this sale could not be found', 404);
  if (booking.currency !== 'USD') {
    throw new AppError('Only USD bookings can be recorded', 400);
  }
  return booking;
}

/** POST /internal/sales/sales/:id/resync */
exports.resyncSale = catchAsync(async (req, res) => {
  const person = actor(req);
  if (!isManager(person.roles)) throw new AppError('Only a manager can sync a sale', 403);

  const existing = await prisma.sale.findUnique({ where: { id: req.params.id } });
  if (!existing) throw new AppError('Sale not found', 404);
  if (existing.status === 'VOIDED') throw new AppError('A voided sale cannot be synced', 409);
  if (!existing.bookingId) {
    throw new AppError('This sale was recorded without a booking and cannot be synced', 409);
  }

  const booking = await loadBookingForSale(existing);
  // A cancelled or refunded booking is frozen: syncing would reprice the
  // commission on a sale that can no longer pay out.
  if (isTerminalBookingStatus(booking.status)) {
    throw new AppError(
      `This booking is ${booking.status.toLowerCase()} — the sale cannot be synced`,
      409,
    );
  }
  const snapshot = snapshotFromBooking(booking);
  // Preserve the original sent timestamp when the link itself did not change.
  if (snapshot.paymentLink === (existing.paymentLink || null)) {
    snapshot.paymentLinkSentAt = existing.paymentLinkSentAt || null;
  }
  const newAmount = Number(snapshot.amountUsd);
  const amountChanged = money(existing.amountUsd) !== snapshot.amountUsd;

  if (amountChanged && Number(existing.commissionPaidUsd || 0) > 0) {
    throw new AppError('Reverse the commission payout before syncing a paid sale amount', 409);
  }

  const commission = await repricedForExisting(existing, newAmount);
  const after = {
    ...snapshot,
    commissionRate: commission.commissionRate,
    commissionBaseUsd: commission.commissionBaseUsd,
    commissionAmount: commission.commissionAmount,
    commissionNeedsReview: commission.commissionNeedsReview,
  };
  const before = saleSnapshot(existing);
  const changes = diffSnapshots(before, {
    ...after,
    bookingDate: dateOnly(after.bookingDate),
    activityDate: dateOnly(after.activityDate),
  });

  if (req.body?.dryRun === true) {
    const current = await prisma.sale.findUnique({ where: { id: existing.id }, include: SALE_INCLUDE });
    return res.status(200).json({
      status: 'success',
      data: { sale: await serializeSaleForResponse(current), changes, hasChanges: Object.keys(changes).length > 0 },
    });
  }

  const reason =
    typeof req.body?.reason === 'string' && req.body.reason.trim()
      ? req.body.reason.trim().slice(0, 500)
      : 'Synced from booking';

  if (Object.keys(changes).length === 0) {
    const fresh = await prisma.sale.findUnique({ where: { id: existing.id }, include: SALE_INCLUDE });
    return res.status(200).json({ status: 'success', data: { sale: await serializeSaleForResponse(fresh), changes: {}, hasChanges: false } });
  }

  const sale = await prisma.sale.update({
    where: { id: existing.id },
    data: {
      bookingNumber: snapshot.bookingNumber,
      bookingSource: snapshot.bookingSource,
      customerName: snapshot.customerName,
      tourTitle: snapshot.tourTitle,
      tourType: snapshot.tourType,
      bookingDate: snapshot.bookingDate,
      activityDate: snapshot.activityDate,
      amountUsd: snapshot.amountUsd,
      bookingAmountUsd: snapshot.bookingAmountUsd,
      bookingCurrency: snapshot.bookingCurrency,
      paymentLink: snapshot.paymentLink,
      paymentLinkSource: snapshot.paymentLinkSource,
      paymentLinkSentAt: snapshot.paymentLinkSentAt,
      commissionRate: commission.commissionRate,
      commissionBaseUsd: commission.commissionBaseUsd,
      commissionAmount: commission.commissionAmount,
      commissionNeedsReview: commission.commissionNeedsReview,
      commissionSource: commission.commissionSource,
      commissionTierLabel: commission.commissionTierLabel,
      commissionSetByUid: commission.commissionSetByUid ?? existing.commissionSetByUid,
    },
    include: SALE_INCLUDE,
  });

  await logActivity({
    userId: person.uid,
    userEmail: person.email || null,
    action: 'sale.resynced',
    resource: 'Sale',
    resourceId: sale.id,
    oldValues: before,
    newValues: { ...saleSnapshot(sale), reason },
    metadata: { source: 'expedition-sales', changes },
    brand: 'expedition',
  }).catch(() => {});

  res.status(200).json({ status: 'success', data: { sale: await serializeSaleForResponse(sale), changes, hasChanges: true } });
});

/** POST /internal/sales/sales/:id/restore */
exports.restoreSale = catchAsync(async (req, res) => {
  const person = actor(req);
  if (!isManager(person.roles)) throw new AppError('Only a manager can restore a sale', 403);

  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : '';
  if (reason.length < 3) throw new AppError('Give a reason for restoring the sale', 400);

  const existing = await prisma.sale.findUnique({ where: { id: req.params.id } });
  if (!existing) throw new AppError('Sale not found', 404);
  if (existing.status !== 'VOIDED') throw new AppError('Only a voided sale can be restored', 409);

  // A link-only sale has no booking to re-read; reactivate the snapshot as-is.
  if (!existing.bookingId) {
    const restored = await prisma.sale.update({
      where: { id: existing.id },
      data: { status: 'ACTIVE' },
      include: SALE_INCLUDE,
    });
    await logActivity({
      userId: person.uid,
      userEmail: person.email || null,
      action: 'sale.restored',
      resource: 'Sale',
      resourceId: restored.id,
      oldValues: { status: 'VOIDED' },
      newValues: { status: 'ACTIVE', reason },
      metadata: { source: 'expedition-sales' },
      brand: 'expedition',
    }).catch(() => {});
    return res.status(200).json({ status: 'success', data: { sale: await serializeSaleForResponse(restored) } });
  }

  const booking = await loadBookingForSale(existing);
  if (isTerminalBookingStatus(booking.status)) {
    throw new AppError(`This booking is ${booking.status.toLowerCase()} and cannot be restored`, 409);
  }

  const snapshot = snapshotFromBooking(booking);
  if (snapshot.paymentLink === (existing.paymentLink || null)) {
    snapshot.paymentLinkSentAt = existing.paymentLinkSentAt || null;
  }
  const commission = await repricedForExisting(existing, Number(snapshot.amountUsd));
  const before = saleSnapshot(existing);

  const sale = await prisma.sale.update({
    where: { id: existing.id },
    data: {
      status: 'ACTIVE',
      // Keep void history columns; they are only surfaced when status is VOIDED.
      // Refresh the snapshot so the restored row is authoritative.
      bookingNumber: snapshot.bookingNumber,
      bookingSource: snapshot.bookingSource,
      customerName: snapshot.customerName,
      tourTitle: snapshot.tourTitle,
      tourType: snapshot.tourType,
      bookingDate: snapshot.bookingDate,
      activityDate: snapshot.activityDate,
      amountUsd: snapshot.amountUsd,
      bookingAmountUsd: snapshot.bookingAmountUsd,
      bookingCurrency: snapshot.bookingCurrency,
      paymentLink: snapshot.paymentLink,
      paymentLinkSource: snapshot.paymentLinkSource,
      paymentLinkSentAt: snapshot.paymentLinkSentAt,
      commissionRate: commission.commissionRate,
      commissionBaseUsd: commission.commissionBaseUsd,
      commissionAmount: commission.commissionAmount,
      commissionNeedsReview: commission.commissionNeedsReview,
      commissionSource: commission.commissionSource,
      commissionTierLabel: commission.commissionTierLabel,
      commissionSetByUid: commission.commissionSetByUid ?? existing.commissionSetByUid,
    },
    include: SALE_INCLUDE,
  });

  await logActivity({
    userId: person.uid,
    userEmail: person.email || null,
    action: 'sale.restored',
    resource: 'Sale',
    resourceId: sale.id,
    oldValues: before,
    newValues: { ...saleSnapshot(sale), reason },
    metadata: { source: 'expedition-sales' },
    brand: 'expedition',
  }).catch(() => {});

  res.status(200).json({ status: 'success', data: { sale: await serializeSaleForResponse(sale) } });
});

/** GET /internal/sales/reports/summary */
/**
 * The agent's commission ledger.
 *
 * Earnings are the sale rows (commission set, booking paid). Deductions are
 * derived live from the refund state; payouts are rows in CommissionPayout.
 * Balance = net earned - paid.
 */
function serializeDeduction(row) {
  return {
    id: row.id,
    agentUid: row.agentUid,
    agentName: row.agentName,
    amount: money(row.amountUsd),
    reason: row.reason,
    note: row.note || null,
    status: row.status,
    createdAt: row.createdAt,
    createdByUid: row.createdByUid,
    createdByName: row.createdByName || null,
    reversedAt: row.reversedAt || null,
    reversedByUid: row.reversedByUid || null,
    reversedByName: row.reversedByName || null,
    reversalReason: row.reversalReason || null,
  };
}

async function agentLedger(agentUid, fallbackName, db = prisma) {
  const [sales, payouts, deductions] = await Promise.all([
    db.sale.findMany({
      where: { agentUid, status: 'ACTIVE' },
      include: SALE_INCLUDE,
      orderBy: [{ bookingDate: 'desc' }, { createdAt: 'desc' }],
    }),
    db.commissionPayout.findMany({
      where: { agentUid },
      include: { lines: true },
      orderBy: { paidAt: 'desc' },
    }),
    db.agentCommissionDeduction.findMany({
      where: { agentUid },
      orderBy: { createdAt: 'desc' },
    }),
  ]);

  const ownershipDisputes = await ownershipDisputesBySaleId(
    sales.map((sale) => sale.id),
    db,
  );

  // Only posted payouts count. A reversed payout stays in history.
  const posted = payouts.filter((payout) => payout.status !== 'REVERSED');
  const postedDeductions = deductions.filter((row) => row.status !== 'REVERSED');
  const paidBySale = new Map();
  let unallocatedPaid = 0;
  for (const payout of posted) {
    if (!payout.lines || payout.lines.length === 0) {
      unallocatedPaid += Number(payout.amount);
      continue;
    }
    for (const line of payout.lines) {
      paidBySale.set(line.saleId, (paidBySale.get(line.saleId) || 0) + Number(line.amount));
    }
  }
  // Legacy payouts predate allocation lines. Attribute them FIFO to the oldest
  // payable sales so remaining cannot be paid twice.
  if (unallocatedPaid > 0) {
    const oldestFirst = [...sales].sort((a, b) => {
      const date = String(dateOnly(a.bookingDate) || '').localeCompare(
        String(dateOnly(b.bookingDate) || ''),
      );
      return date || String(a.createdAt).localeCompare(String(b.createdAt));
    });
    for (const sale of oldestFirst) {
      if (unallocatedPaid <= 0) break;
      const state = commissionState({ sale, booking: sale.booking || {} });
      if (state !== 'PAYABLE' && state !== 'AT_RISK') continue;
      const net = netCommission({ sale, booking: sale.booking || {} });
      const already = paidBySale.get(sale.id) || 0;
      const take = Math.min(Math.max(0, net - already), unallocatedPaid);
      if (take > 0) {
        paidBySale.set(sale.id, already + take);
        unallocatedPaid = roundMoney(unallocatedPaid - take);
      }
    }
  }

  const totals = {
    earned: 0,
    deductions: 0,
    net: 0,
    paid: 0,
    payable: 0,
    atRisk: 0,
    pending: 0,
    manualDeductions: 0,
    balance: 0,
    unset: 0,
  };
  const earnings = [];
  let agentName = fallbackName || '';

  // Resolve the manager who set each commission; a bare uid is not readable in
  // the UI, and "default" means it came from the agent's standing rate.
  const setterUids = [
    ...new Set(
      sales
        .map((sale) => sale.commissionSetByUid)
        .filter((uid) => uid && uid !== 'default' && uid !== 'plan'),
    ),
  ];
  const setters = setterUids.length
    ? await db.user.findMany({
        where: {
          OR: [{ firebaseUid: { in: setterUids } }, { id: { in: setterUids } }],
        },
        select: { id: true, firebaseUid: true, name: true },
      })
    : [];
  const setterNames = new Map(
    setters.flatMap((user) => [
      [user.firebaseUid, user.name],
      [user.id, user.name],
    ]),
  );

  for (const sale of sales) {
    agentName = agentName || sale.agentName;
    const booking = sale.booking || {};
    const state = commissionState({ sale, booking });
    const terminalBooking = isTerminalBookingStatus(booking.status);
    const hasCommission = sale.commissionAmount !== null && sale.commissionAmount !== undefined;
    const earned = hasCommission ? Number(sale.commissionAmount) : null;
    // Only settled, still-live commission has a net figure. A commission on an
    // unpaid booking is shown as earned but held, never as payable.
    const countsTowardBalance = state === 'PAYABLE' || state === 'AT_RISK';
    const deduction = countsTowardBalance ? commissionDeduction({ sale, booking }) : 0;
    const net = countsTowardBalance ? netCommission({ sale, booking }) : null;
    const paid = paidBySale.get(sale.id) || 0;
    const remaining = net === null ? null : Math.max(0, net - paid);

    if (state === 'UNSET' && !terminalBooking) totals.unset += 1;

    if (earned !== null) {
      if (state === 'NOT_ELIGIBLE') {
        // Stored but not yet payable. A cancelled or refunded booking will
        // never settle, so it is not "pending" money.
        if (!terminalBooking) totals.pending += earned;
      } else if (state === 'PAYABLE' || state === 'AT_RISK') {
        totals.earned += earned;
        totals.deductions += deduction;
        totals.net += net;
        if (state === 'PAYABLE') totals.payable += net;
        if (state === 'AT_RISK') totals.atRisk += net;
      }
    }

    const setBy = sale.commissionSetByUid
      ? sale.commissionSetByUid === 'default'
        ? 'Default rate'
        : sale.commissionSetByUid === 'plan'
          ? 'Plan tier'
          : setterNames.get(sale.commissionSetByUid) || 'Manager'
      : null;

    earnings.push({
      id: sale.id,
      bookingNumber: sale.bookingNumber,
      bookingSource: sale.bookingSource,
      paymentLink: sale.paymentLink || null,
      bookingDate: dateOnly(sale.bookingDate),
      amountUsd: money(sale.amountUsd),
      bookingAmountUsd: money(sale.bookingAmountUsd),
      state,
      rate: sale.commissionRate === null ? null : Number(sale.commissionRate),
      commissionSource: sale.commissionSource || null,
      commissionTierLabel: sale.commissionTierLabel || null,
      baseUsd: money(sale.commissionBaseUsd),
      earned: earned === null ? null : money(earned),
      deduction: money(deduction),
      net: net === null ? null : money(net),
      paid: money(paid),
      remaining: remaining === null ? null : money(remaining),
      waived: Boolean(sale.commissionDeductionWaived),
      waivedReason: sale.commissionDeductionWaivedReason || null,
      commissionDecision: commissionDecisionFor(sale),
      decisionReason: sale.commissionDecisionReason || sale.commissionForfeitedReason || null,
      bookingStatus: booking.status || null,
      paymentStatus: booking.paymentStatus || null,
      refundStatus: booking.refundStatus || null,
      refundPending:
        booking.refundStatus === 'PENDING' ||
        (Array.isArray(booking.refundClaims) &&
          ['SUBMITTED', 'SUPPLIER_APPROVED', 'PROCESSING'].includes(
            booking.refundClaims[0]?.status,
          )),
      refundAmount: money(booking.refundAmount),
      openDisputes: Array.isArray(booking.disputes) ? booking.disputes.length : 0,
      ownershipDispute: ownershipDisputes.get(sale.id) || null,
      setAt: sale.commissionSetAt || null,
      setBy,
      setByUid: sale.commissionSetByUid || null,
    });
  }

  for (const payout of posted) totals.paid += Number(payout.amount);
  for (const row of postedDeductions) totals.manualDeductions += Number(row.amountUsd);
  // Only settled, still-live commission is payable. Manual deductions reduce
  // the available balance; negative balance means the agent owes the business.
  totals.balance = roundMoney(totals.payable - totals.paid - totals.manualDeductions);

  return {
    agentUid,
    agentName: agentName || fallbackName || 'Agent',
    totals: {
      earned: money(totals.earned),
      deductions: money(totals.deductions),
      net: money(totals.net),
      paid: money(totals.paid),
      payable: money(totals.payable),
      atRisk: money(totals.atRisk),
      pending: money(totals.pending),
      manualDeductions: money(totals.manualDeductions),
      balance: money(totals.balance),
      unset: totals.unset,
    },
    sales: earnings,
    deductions: deductions.map(serializeDeduction),
    payouts: payouts.map((payout) => ({
      id: payout.id,
      amount: money(payout.amount),
      note: payout.note || null,
      method: payout.method || null,
      reference: payout.reference || null,
      periodFrom: payout.periodFrom || null,
      periodTo: payout.periodTo || null,
      status: payout.status,
      paidAt: payout.paidAt,
      paidByUid: payout.paidByUid,
      reversedAt: payout.reversedAt || null,
      reversalReason: payout.reversalReason || null,
      lines: (payout.lines || []).map((line) => ({
        saleId: line.saleId,
        amount: money(line.amount),
      })),
    })),
  };
}

/** GET /internal/sales/agents/:agentUid/commission */
exports.agentCommission = catchAsync(async (req, res) => {
  const person = actor(req);
  const { agentUid } = req.params;
  if (!isManager(person.roles) && person.uid !== agentUid) {
    throw new AppError('You do not have permission to view that ledger', 403);
  }
  const ledger = await agentLedger(agentUid);
  res.status(200).json({ status: 'success', data: ledger });
});

/** POST /internal/sales/agents/:agentUid/payouts */
exports.createPayout = catchAsync(async (req, res) => {
  const person = actor(req);
  if (!isManager(person.roles)) throw new AppError('Only a manager can record a payout', 403);

  const { agentUid } = req.params;
  const methodValues = ['BANK', 'CASH', 'MOBILE_MONEY', 'OTHER'];
  const method =
    typeof req.body?.method === 'string' && methodValues.includes(req.body.method)
      ? req.body.method
      : null;
  const reference =
    typeof req.body?.reference === 'string' ? req.body.reference.trim().slice(0, 100) : null;
  const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : null;
  const idempotencyKey =
    typeof req.body?.idempotencyKey === 'string' && req.body.idempotencyKey.trim()
      ? req.body.idempotencyKey.trim().slice(0, 100)
      : null;
  const periodFrom = parseDate(req.body?.periodFrom);
  const periodTo = parseDate(req.body?.periodTo);
  if (periodFrom && periodTo && periodFrom > periodTo) {
    throw new AppError('The payout period starts after it ends', 400);
  }
  const saleIds =
    Array.isArray(req.body?.saleIds) && req.body.saleIds.length > 0
      ? [...new Set(req.body.saleIds.filter((id) => typeof id === 'string'))].slice(0, 200)
      : null;
  const requestedAmount = req.body?.amount;

  const result = await prisma.$transaction(async (tx) => {
    // Two managers can otherwise read the same balance and both pay it.
    // $executeRaw ignores the function's void return type; $queryRaw cannot
    // deserialize a `void` column.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`payout:${agentUid}`}))`;

    if (idempotencyKey) {
      const existing = await tx.commissionPayout.findUnique({
        where: { idempotencyKey },
        include: { lines: true },
      });
      if (existing) {
        if (existing.agentUid !== agentUid) {
          throw new AppError('That idempotency key belongs to another agent', 409);
        }
        const ledger = await agentLedger(agentUid, existing.agentName, tx);
        return { payout: existing, ledger, replay: true };
      }
    }

    const ledger = await agentLedger(agentUid, null, tx);
    const payable = ledger.sales
      .filter((sale) => sale.state === 'PAYABLE' && Number(sale.remaining) > 0)
      .sort((a, b) => String(a.bookingDate || '').localeCompare(String(b.bookingDate || '')));

    let selected = payable;
    if (saleIds) {
      const byId = new Map(payable.map((sale) => [sale.id, sale]));
      selected = saleIds.map((id) => {
        const row = byId.get(id);
        if (!row) {
          throw new AppError('One of the selected sales is no longer payable', 409);
        }
        return row;
      });
    }

    // A deduction reduces what the agent can actually take home even though
    // it is not allocated against a particular sale. Cap the release at the
    // adjusted balance so payroll never pays deducted money out again.
    const selectedRemaining = roundMoney(
      selected.reduce((sum, sale) => sum + Number(sale.remaining), 0),
    );
    const available = roundMoney(Math.min(selectedRemaining, Number(ledger.totals.balance)));
    if (available <= 0) throw new AppError('There is no payable commission to release', 409);

    const amount =
      requestedAmount === undefined || requestedAmount === null || requestedAmount === ''
        ? available
        : Number(requestedAmount);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new AppError('Enter a payout amount greater than 0', 400);
    }
    if (amount > available + 0.001) {
      throw new AppError(
        `The payout cannot exceed the ${money(available)} payable on the selected sales`,
        400,
      );
    }

    let left = roundMoney(amount);
    const allocations = [];
    for (const sale of selected) {
      if (left <= 0) break;
      const take = roundMoney(Math.min(Number(sale.remaining), left));
      if (take <= 0) continue;
      allocations.push({ saleId: sale.id, amount: take });
      left = roundMoney(left - take);
    }
    if (left > 0.001) {
      throw new AppError('The payout could not be allocated against the selected sales', 409);
    }

    const payout = await tx.commissionPayout.create({
      data: {
        agentUid,
        agentName: ledger.agentName,
        amount: amount.toFixed(2),
        note,
        method,
        reference,
        periodFrom: periodFrom ? new Date(`${periodFrom}T00:00:00.000Z`) : null,
        periodTo: periodTo ? new Date(`${periodTo}T00:00:00.000Z`) : null,
        idempotencyKey,
        paidByUid: person.uid,
        breakdown: {
          balanceBefore: ledger.totals.balance,
          paidBefore: ledger.totals.paid,
          allocations,
        },
        lines: {
          create: allocations.map((allocation) => ({
            saleId: allocation.saleId,
            amount: allocation.amount.toFixed(2),
          })),
        },
      },
      include: { lines: true },
    });

    for (const allocation of allocations) {
      const sale = await tx.sale.findUnique({
        where: { id: allocation.saleId },
        select: { commissionPaidUsd: true },
      });
      const nextPaid = roundMoney(
        Number(sale?.commissionPaidUsd || 0) + Number(allocation.amount),
      );
      await tx.sale.update({
        where: { id: allocation.saleId },
        data: { commissionPaidUsd: nextPaid.toFixed(2) },
      });
    }

    const updated = await agentLedger(agentUid, ledger.agentName, tx);
    return { payout, ledger: updated, replay: false };
  });

  if (!result.replay) {
    await logActivity({
      userId: person.uid,
      userEmail: person.email || null,
      action: 'commission.payout',
      resource: 'CommissionPayout',
      resourceId: result.payout.id,
      newValues: {
        agentUid,
        amount: money(result.payout.amount),
        method,
        reference,
        periodFrom,
        periodTo,
      },
      metadata: { source: 'expedition-sales' },
      brand: 'expedition',
    }).catch(() => {});
  }

  res.status(result.replay ? 200 : 201).json({
    status: 'success',
    data: {
      payout: {
        id: result.payout.id,
        amount: money(result.payout.amount),
        method: result.payout.method || null,
        reference: result.payout.reference || null,
      },
      ledger: result.ledger,
      replay: result.replay,
    },
  });
});

/** POST /internal/sales/payouts/:id/reverse — undo a payout without deleting it. */
exports.reversePayout = catchAsync(async (req, res) => {
  const person = actor(req);
  if (!isManager(person.roles)) {
    throw new AppError('Only a manager can reverse a payout', 403);
  }
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : '';
  if (reason.length < 3) throw new AppError('Give a reason for reversing the payout', 400);

  const result = await prisma.$transaction(async (tx) => {
    const existing = await tx.commissionPayout.findUnique({
      where: { id: req.params.id },
      include: { lines: true },
    });
    if (!existing) throw new AppError('Payout not found', 404);
    if (existing.status === 'REVERSED') {
      throw new AppError('This payout is already reversed', 409);
    }
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`payout:${existing.agentUid}`}))`;

    for (const line of existing.lines) {
      const sale = await tx.sale.findUnique({
        where: { id: line.saleId },
        select: { commissionPaidUsd: true },
      });
      const nextPaid = Math.max(
        0,
        roundMoney(Number(sale?.commissionPaidUsd || 0) - Number(line.amount)),
      );
      await tx.sale.update({
        where: { id: line.saleId },
        data: { commissionPaidUsd: nextPaid.toFixed(2) },
      });
    }

    const payout = await tx.commissionPayout.update({
      where: { id: existing.id },
      data: {
        status: 'REVERSED',
        reversedAt: new Date(),
        reversedByUid: person.uid,
        reversalReason: reason,
      },
    });
    const ledger = await agentLedger(existing.agentUid, existing.agentName, tx);
    return { payout, ledger };
  });

  await logActivity({
    userId: person.uid,
    userEmail: person.email || null,
    action: 'commission.payout_reversed',
    resource: 'CommissionPayout',
    resourceId: result.payout.id,
    oldValues: { status: 'POSTED' },
    newValues: { status: 'REVERSED', reason },
    metadata: { source: 'expedition-sales' },
    brand: 'expedition',
  }).catch(() => {});

  res.status(200).json({
    status: 'success',
    data: {
      payout: { id: result.payout.id, status: result.payout.status },
      ledger: result.ledger,
    },
  });
});

/**
 * POST /internal/sales/sales/:id/commission-decision — the one manager decision
 * on a sale's commission: INELIGIBLE (this sale never earns; reason optional)
 * or FORFEITED (the earned commission is withdrawn; reason required).
 * `decision: null` undoes it. Blocked once a payout covers the sale.
 */
exports.setCommissionDecision = catchAsync(async (req, res) => {
  const person = actor(req);
  if (!isManager(person.roles)) {
    throw new AppError('Only a manager can decide on commission', 403);
  }
  const existing = await prisma.sale.findUnique({ where: { id: req.params.id } });
  if (!existing) throw new AppError('Sale not found', 404);
  if (existing.status === 'VOIDED') throw new AppError('A voided sale has no commission', 409);
  if (Number(existing.commissionPaidUsd || 0) > 0) {
    throw new AppError('Reverse the commission payout before changing the decision', 409);
  }

  const raw = typeof req.body?.decision === 'string' ? req.body.decision.trim().toUpperCase() : '';
  if (raw && raw !== 'INELIGIBLE' && raw !== 'FORFEITED') {
    throw new AppError('Choose ineligible or forfeited', 400);
  }
  const decision = raw || null;
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : '';
  if (decision === 'FORFEITED' && reason.length < 3) {
    throw new AppError('Give a reason for forfeiting the commission', 400);
  }

  const previous = commissionDecisionFor(existing);
  const now = new Date();
  const sale = await prisma.sale.update({
    where: { id: existing.id },
    data: decision
      ? {
          commissionDecision: decision,
          commissionDecisionReason: reason || null,
          commissionDecisionByUid: person.uid,
          commissionDecisionAt: now,
          // Legacy forfeit columns mirror the decision so older readers and the
          // "Commission forfeited" filter stay correct.
          commissionForfeited: decision === 'FORFEITED',
          commissionForfeitedReason: decision === 'FORFEITED' ? reason || null : null,
          commissionForfeitedByUid: decision === 'FORFEITED' ? person.uid : null,
          commissionForfeitedAt: decision === 'FORFEITED' ? now : null,
        }
      : {
          commissionDecision: null,
          commissionDecisionReason: null,
          commissionDecisionByUid: null,
          commissionDecisionAt: null,
          commissionForfeited: false,
          commissionForfeitedReason: null,
          commissionForfeitedByUid: null,
          commissionForfeitedAt: null,
        },
    include: SALE_INCLUDE,
  });

  await logActivity({
    userId: person.uid,
    userEmail: person.email || null,
    action: decision ? 'sale.commission_decision' : 'sale.commission_decision_cleared',
    resource: 'Sale',
    resourceId: sale.id,
    oldValues: { decision: previous },
    newValues: { decision, reason: reason || null },
    metadata: { source: 'expedition-sales' },
    brand: 'expedition',
  }).catch(() => {});

  res.status(200).json({ status: 'success', data: { sale: await serializeSaleForResponse(sale) } });
});

/** GET /internal/sales/commission/overview — manager balances for the team. */
exports.commissionOverview = catchAsync(async (req, res) => {
  const person = actor(req);
  if (!isManager(person.roles)) throw new AppError('Managers only', 403);

  const [sales, grouped, deductionGroups] = await Promise.all([
    prisma.sale.findMany({ where: { status: 'ACTIVE' }, include: SALE_INCLUDE }),
    prisma.commissionPayout.groupBy({
      by: ['agentUid'],
      where: { status: { not: 'REVERSED' } },
      _sum: { amount: true },
    }),
    prisma.agentCommissionDeduction.groupBy({
      by: ['agentUid'],
      where: { status: { not: 'REVERSED' } },
      _sum: { amountUsd: true },
    }),
  ]);
  const paidByAgent = new Map(grouped.map((row) => [row.agentUid, Number(row._sum.amount || 0)]));
  const deductedByAgent = new Map(
    deductionGroups.map((row) => [row.agentUid, Number(row._sum.amountUsd || 0)]),
  );

  const agents = new Map();
  function rowFor(sale) {
    const key = sale.agentUid;
    if (!agents.has(key)) {
      agents.set(key, {
        agentUid: key,
        agentName: sale.agentName,
        earned: 0,
        deductions: 0,
        net: 0,
        paid: paidByAgent.get(key) || 0,
        payable: 0,
        atRisk: 0,
        pending: 0,
        manualDeductions: deductedByAgent.get(key) || 0,
        balance: 0,
        unset: 0,
      });
    }
    return agents.get(key);
  }

  for (const sale of sales) {
    const row = rowFor(sale);
    const booking = sale.booking || {};
    const state = commissionState({ sale, booking });
    const terminalBooking = isTerminalBookingStatus(booking.status);

    if (state === 'UNSET' && !terminalBooking) {
      row.unset += 1;
      continue;
    }
    if (sale.commissionAmount === null || sale.commissionAmount === undefined) continue;

    const commission = Number(sale.commissionAmount);
    if (state === 'NOT_ELIGIBLE') {
      if (!terminalBooking) row.pending += commission;
      continue;
    }
    if (state !== 'PAYABLE' && state !== 'AT_RISK') continue;

    const net = netCommission({ sale, booking });
    row.earned += commission;
    row.deductions += commissionDeduction({ sale, booking });
    row.net += net;
    if (state === 'PAYABLE') row.payable += net;
    if (state === 'AT_RISK') row.atRisk += net;
  }

  // Agents with payouts/deductions but no active sales still need their
  // balance shown.
  for (const [agentUid, paid] of paidByAgent) {
    if (agents.has(agentUid)) continue;
    agents.set(agentUid, {
      agentUid,
      agentName: 'Agent',
      earned: 0,
      deductions: 0,
      net: 0,
      paid,
      payable: 0,
      atRisk: 0,
      pending: 0,
      manualDeductions: deductedByAgent.get(agentUid) || 0,
      balance: 0,
      unset: 0,
    });
  }
  for (const agentUid of deductedByAgent.keys()) {
    if (agents.has(agentUid)) continue;
    agents.set(agentUid, {
      agentUid,
      agentName: 'Agent',
      earned: 0,
      deductions: 0,
      net: 0,
      paid: paidByAgent.get(agentUid) || 0,
      payable: 0,
      atRisk: 0,
      pending: 0,
      manualDeductions: deductedByAgent.get(agentUid) || 0,
      balance: 0,
      unset: 0,
    });
  }

  const list = [...agents.values()]
    .map((row) => ({
      ...row,
      earned: money(row.earned),
      deductions: money(row.deductions),
      net: money(row.net),
      paid: money(row.paid),
      payable: money(row.payable),
      atRisk: money(row.atRisk),
      pending: money(row.pending),
      manualDeductions: money(row.manualDeductions),
      // Only settled, still-live commission can be paid out. Deductions
      // reduce the available balance; negative means the agent owes money.
      balance: money(roundMoney(row.payable - row.paid - row.manualDeductions)),
    }))
    .sort((a, b) => Number(b.balance) - Number(a.balance));

  res.status(200).json({ status: 'success', data: { agents: list } });
});

/** POST /internal/sales/agents/:agentUid/deductions */
exports.createDeduction = catchAsync(async (req, res) => {
  const person = actor(req);
  if (!isManager(person.roles)) {
    throw new AppError('Only a manager can record a deduction', 403);
  }

  const { agentUid } = req.params;
  if (!agentUid || agentUid.length > 200) throw new AppError('Select an agent', 400);
  const amount = parseAmountUsd(req.body?.amount);
  if (!amount) throw new AppError('Enter a deduction amount greater than 0', 400);
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : '';
  if (reason.length < 3) throw new AppError('Give a reason for the deduction', 400);
  const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : null;
  const idempotencyKey =
    typeof req.body?.idempotencyKey === 'string' && req.body.idempotencyKey.trim()
      ? req.body.idempotencyKey.trim().slice(0, 100)
      : null;

  const result = await prisma.$transaction(async (tx) => {
    // Serialise against payouts so a manager cannot pay the same balance
    // that is being deducted at the same moment.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`payout:${agentUid}`}))`;

    if (idempotencyKey) {
      const existing = await tx.agentCommissionDeduction.findFirst({
        where: { idempotencyKey },
      });
      if (existing) {
        if (existing.agentUid !== agentUid) {
          throw new AppError('That idempotency key belongs to another agent', 409);
        }
        return { deduction: existing, replay: true };
      }
    }

    // Identity comes from the sales app; resolve a display name from the
    // agent's own ledger rows, falling back to the passed-in name.
    const [latestSale, latestPayout] = await Promise.all([
      tx.sale.findFirst({
        where: { agentUid },
        orderBy: { createdAt: 'desc' },
        select: { agentName: true },
      }),
      tx.commissionPayout.findFirst({
        where: { agentUid },
        orderBy: { createdAt: 'desc' },
        select: { agentName: true },
      }),
    ]);
    const fallbackName =
      typeof req.body?.agentName === 'string' ? req.body.agentName.trim().slice(0, 200) : '';
    const agentName = latestSale?.agentName || latestPayout?.agentName || fallbackName || 'Agent';

    const deduction = await tx.agentCommissionDeduction.create({
      data: {
        agentUid,
        agentName,
        amountUsd: amount.toFixed(2),
        reason,
        note,
        idempotencyKey,
        createdByUid: person.uid,
        createdByName: person.name || null,
      },
    });
    return { deduction, replay: false };
  });

  if (!result.replay) {
    await logActivity({
      userId: person.uid,
      userEmail: person.email || null,
      action: 'commission.deduction_created',
      resource: 'AgentCommissionDeduction',
      resourceId: result.deduction.id,
      newValues: {
        agentUid,
        amount: money(result.deduction.amountUsd),
        reason,
        note,
      },
      metadata: { source: 'expedition-sales' },
      brand: 'expedition',
    }).catch(() => {});
  }

  const ledger = await agentLedger(agentUid, result.deduction.agentName);
  res.status(result.replay ? 200 : 201).json({
    status: 'success',
    data: { deduction: serializeDeduction(result.deduction), ledger, replay: result.replay },
  });
});

/** PATCH /internal/sales/deductions/:id */
exports.updateDeduction = catchAsync(async (req, res) => {
  const person = actor(req);
  if (!isManager(person.roles)) {
    throw new AppError('Only a manager can edit a deduction', 403);
  }
  const amount = parseAmountUsd(req.body?.amount);
  if (!amount) throw new AppError('Enter a deduction amount greater than 0', 400);
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : '';
  if (reason.length < 3) throw new AppError('Give a reason for the deduction', 400);
  const note =
    typeof req.body?.note === 'string' && req.body.note.trim()
      ? req.body.note.trim().slice(0, 500)
      : null;

  const result = await prisma.$transaction(async (tx) => {
    const existing = await tx.agentCommissionDeduction.findUnique({ where: { id: req.params.id } });
    if (!existing) throw new AppError('Deduction not found', 404);
    if (existing.status === 'REVERSED') {
      throw new AppError('A reversed deduction cannot be edited', 409);
    }
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`payout:${existing.agentUid}`}))`;

    const deduction = await tx.agentCommissionDeduction.update({
      where: { id: existing.id },
      data: {
        amountUsd: amount.toFixed(2),
        reason,
        note,
      },
    });
    return { deduction, existing };
  });

  await logActivity({
    userId: person.uid,
    userEmail: person.email || null,
    action: 'commission.deduction_updated',
    resource: 'AgentCommissionDeduction',
    resourceId: result.deduction.id,
    oldValues: {
      amount: money(result.existing.amountUsd),
      reason: result.existing.reason,
      note: result.existing.note || null,
    },
    newValues: {
      amount: money(result.deduction.amountUsd),
      reason,
      note,
    },
    metadata: { source: 'expedition-sales' },
    brand: 'expedition',
  }).catch(() => {});

  const ledger = await agentLedger(result.deduction.agentUid, result.deduction.agentName);
  res.status(200).json({
    status: 'success',
    data: {
      deduction: serializeDeduction(result.deduction),
      previous: {
        amount: money(result.existing.amountUsd),
        reason: result.existing.reason,
        note: result.existing.note || null,
      },
      ledger,
    },
  });
});

/** POST /internal/sales/deductions/:id/reverse */
exports.reverseDeduction = catchAsync(async (req, res) => {
  const person = actor(req);
  if (!isManager(person.roles)) {
    throw new AppError('Only a manager can reverse a deduction', 403);
  }
  const reason =
    typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : '';
  if (reason.length < 3) throw new AppError('Give a reason for reversing the deduction', 400);

  const result = await prisma.$transaction(async (tx) => {
    const existing = await tx.agentCommissionDeduction.findUnique({ where: { id: req.params.id } });
    if (!existing) throw new AppError('Deduction not found', 404);
    if (existing.status === 'REVERSED') {
      throw new AppError('This deduction is already reversed', 409);
    }
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`payout:${existing.agentUid}`}))`;

    const deduction = await tx.agentCommissionDeduction.update({
      where: { id: existing.id },
      data: {
        status: 'REVERSED',
        reversedAt: new Date(),
        reversedByUid: person.uid,
        reversedByName: person.name || null,
        reversalReason: reason,
      },
    });
    return { deduction };
  });

  await logActivity({
    userId: person.uid,
    userEmail: person.email || null,
    action: 'commission.deduction_reversed',
    resource: 'AgentCommissionDeduction',
    resourceId: result.deduction.id,
    oldValues: { status: 'POSTED' },
    newValues: { status: 'REVERSED', reason },
    metadata: { source: 'expedition-sales' },
    brand: 'expedition',
  }).catch(() => {});

  const ledger = await agentLedger(
    result.deduction.agentUid,
    result.deduction.agentName,
  );
  res.status(200).json({
    status: 'success',
    data: { deduction: serializeDeduction(result.deduction), ledger },
  });
});

/** GET /internal/sales/deductions */
exports.listDeductions = catchAsync(async (req, res) => {
  const person = actor(req);
  if (!isManager(person.roles)) throw new AppError('Only a manager can view deductions', 403);

  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
  const where = {};

  if (typeof req.query.agentUid === 'string' && req.query.agentUid.trim()) {
    where.agentUid = req.query.agentUid.trim();
  }
  if (typeof req.query.status === 'string' && req.query.status.trim()) {
    const status = req.query.status.trim().toUpperCase();
    if (status === 'POSTED' || status === 'REVERSED') where.status = status;
  }
  const from = dateOnly(req.query.from);
  const to = dateOnly(req.query.to);
  if (from || to) {
    where.createdAt = {};
    if (from) where.createdAt.gte = new Date(`${from}T00:00:00.000Z`);
    if (to) where.createdAt.lte = new Date(`${to}T23:59:59.999Z`);
  }
  if (typeof req.query.q === 'string' && req.query.q.trim()) {
    const q = req.query.q.trim().slice(0, 100);
    where.OR = [
      { agentName: { contains: q, mode: 'insensitive' } },
      { reason: { contains: q, mode: 'insensitive' } },
      { note: { contains: q, mode: 'insensitive' } },
      { createdByName: { contains: q, mode: 'insensitive' } },
    ];
  }

  const sort = req.query.sort === 'amount_desc' ? [{ amountUsd: 'desc' }] : [{ createdAt: 'desc' }];

  const [total, rows, postedAgg, reversedAgg, affected] = await Promise.all([
    prisma.agentCommissionDeduction.count({ where }),
    prisma.agentCommissionDeduction.findMany({
      where,
      orderBy: sort,
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.agentCommissionDeduction.aggregate({
      where: { ...where, status: 'POSTED' },
      _sum: { amountUsd: true },
      _count: { _all: true },
    }),
    prisma.agentCommissionDeduction.aggregate({
      where: { ...where, status: 'REVERSED' },
      _sum: { amountUsd: true },
      _count: { _all: true },
    }),
    prisma.agentCommissionDeduction.findMany({
      where: { ...where, status: 'POSTED' },
      distinct: ['agentUid'],
      select: { agentUid: true },
    }),
  ]);

  res.status(200).json({
    status: 'success',
    data: {
      deductions: rows.map(serializeDeduction),
      totals: {
        postedCount: postedAgg._count._all,
        postedAmount: money(postedAgg._sum.amountUsd || 0),
        reversedCount: reversedAgg._count._all,
        reversedAmount: money(reversedAgg._sum.amountUsd || 0),
        agentsAffected: affected.length,
      },
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    },
  });
});

/** POST /internal/sales/sales/:id/waive-deduction */
exports.waiveDeduction = catchAsync(async (req, res) => {
  const person = actor(req);
  if (!isManager(person.roles)) {
    throw new AppError('Only a manager can waive a deduction', 403);
  }

  const existing = await prisma.sale.findUnique({
    where: { id: req.params.id },
    include: SALE_INCLUDE,
  });
  if (!existing) throw new AppError('Sale not found', 404);
  if (existing.commissionAmount === null) {
    throw new AppError('This sale has no commission yet', 409);
  }

  const waive = req.body?.waived !== false;
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : '';
  if (waive && reason.length < 3) {
    throw new AppError('Give a reason for waiving the deduction', 400);
  }

  const sale = await prisma.sale.update({
    where: { id: existing.id },
    data: waive
      ? {
          commissionDeductionWaived: true,
          commissionDeductionWaivedByUid: person.uid,
          commissionDeductionWaivedAt: new Date(),
          commissionDeductionWaivedReason: reason,
        }
      : {
          commissionDeductionWaived: false,
          commissionDeductionWaivedByUid: null,
          commissionDeductionWaivedAt: null,
          commissionDeductionWaivedReason: null,
        },
    include: SALE_INCLUDE,
  });

  await logActivity({
    userId: person.uid,
    userEmail: person.email || null,
    action: waive ? 'sale.deduction_waived' : 'sale.deduction_restored',
    resource: 'Sale',
    resourceId: sale.id,
    newValues: { waived: waive, reason: reason || null },
    metadata: { source: 'expedition-sales' },
    brand: 'expedition',
  }).catch(() => {});

  res.status(200).json({ status: 'success', data: { sale: await serializeSaleForResponse(sale) } });
});

exports.summary = catchAsync(async (req, res) => {
  const person = actor(req);
  const where = buildWhere(req.query, person);

  // Manual deductions are agent-level records rather than sale rows. Scope
  // them to the same agent, and to the selected period by when the manager
  // recorded the deduction, so the dashboard's monthly card and totals agree.
  const deductionWhere = { status: { not: 'REVERSED' } };
  if (where.agentUid) deductionWhere.agentUid = where.agentUid;
  const date = parseDate(req.query.date);
  const fromDate = parseDate(req.query.from);
  const toDate = parseDate(req.query.to);
  if (date) {
    deductionWhere.createdAt = {
      gte: new Date(`${date}T00:00:00.000Z`),
      lte: new Date(`${date}T23:59:59.999Z`),
    };
  } else if (fromDate || toDate) {
    deductionWhere.createdAt = {};
    if (fromDate) deductionWhere.createdAt.gte = new Date(`${fromDate}T00:00:00.000Z`);
    if (toDate) deductionWhere.createdAt.lte = new Date(`${toDate}T23:59:59.999Z`);
  }

  const [sales, deductionRows] = await Promise.all([
    prisma.sale.findMany({ where, include: SALE_INCLUDE }),
    prisma.agentCommissionDeduction.findMany({
      where: deductionWhere,
      select: { agentUid: true, amountUsd: true },
    }),
  ]);
  const deductedByAgent = new Map();
  for (const row of deductionRows) {
    deductedByAgent.set(
      row.agentUid,
      (deductedByAgent.get(row.agentUid) || 0) + Number(row.amountUsd || 0),
    );
  }
  const totals = {
    salesCount: 0,
    grossRecorded: 0,
    bookingGross: 0,
    variance: 0,
    commissionEarned: 0,
    commissionDeductions: 0,
    commissionManualDeductions: 0,
    commissionNet: 0,
    commissionPayable: 0,
    commissionAtRisk: 0,
    commissionPending: 0,
    commissionUnset: 0,
    salesUnset: 0,
    salesAtRisk: 0,
    salesUnpaid: 0,
  };
  const agents = new Map();
  const tours = new Map();
  const daily = new Map();

  for (const sale of sales) {
    const booking = sale.booking || {};
    const state = commissionState({ sale, booking });
    const amount = Number(sale.amountUsd);
    const bookingAmount = Number(sale.bookingAmountUsd);
    const hasCommission = sale.commissionAmount !== null && sale.commissionAmount !== undefined;
    const commission = hasCommission ? Number(sale.commissionAmount) : 0;
    const deduction = commissionDeduction({ sale, booking });
    const net = netCommission({ sale, booking });

    totals.salesCount += 1;
    totals.grossRecorded += amount;
    totals.bookingGross += bookingAmount;
    totals.variance += amount - bookingAmount;
    const terminalBooking = isTerminalBookingStatus(booking.status);

    if (state === 'UNSET' && !terminalBooking) {
      totals.commissionUnset += 1;
      totals.salesUnset += 1;
    }
    if (state === 'NOT_ELIGIBLE') {
      if (!terminalBooking) {
        totals.salesUnpaid += 1;
        if (hasCommission) totals.commissionPending += commission;
      }
    }
    if (state === 'AT_RISK') totals.salesAtRisk += 1;

    if (state === 'PAYABLE' || state === 'AT_RISK') {
      totals.commissionEarned += commission;
      totals.commissionDeductions += deduction;
      totals.commissionNet += net;
    }
    if (state === 'PAYABLE') totals.commissionPayable += net;
    if (state === 'AT_RISK') totals.commissionAtRisk += net;

    const key = sale.agentUid;
    if (!agents.has(key)) {
      agents.set(key, {
        agentUid: key,
        agentName: sale.agentName,
        salesCount: 0,
        grossRecorded: 0,
        commissionEarned: 0,
        commissionDeductions: 0,
        commissionManualDeductions: 0,
        commissionNet: 0,
        commissionPayable: 0,
        commissionAtRisk: 0,
        commissionPending: 0,
        commissionUnset: 0,
        salesUnset: 0,
        salesAtRisk: 0,
        salesUnpaid: 0,
      });
    }
    const row = agents.get(key);
    row.salesCount += 1;
    row.grossRecorded += amount;
    if (state === 'UNSET' && !terminalBooking) {
      row.commissionUnset += 1;
      row.salesUnset += 1;
    }
    if (state === 'NOT_ELIGIBLE') {
      if (!terminalBooking) {
        row.salesUnpaid += 1;
        if (hasCommission) row.commissionPending += commission;
      }
    }
    if (state === 'AT_RISK') row.salesAtRisk += 1;
    if (state === 'PAYABLE' || state === 'AT_RISK') {
      row.commissionEarned += commission;
      row.commissionDeductions += deduction;
      row.commissionNet += net;
    }
    if (state === 'PAYABLE') row.commissionPayable += net;
    if (state === 'AT_RISK') row.commissionAtRisk += net;

    const tourTitle = sale.tourTitle || 'Tour';
    if (!tours.has(tourTitle)) {
      tours.set(tourTitle, { title: tourTitle, salesCount: 0, gross: 0, commissionNet: 0 });
    }
    const tour = tours.get(tourTitle);
    tour.salesCount += 1;
    tour.gross += amount;
    if (state === 'PAYABLE' || state === 'AT_RISK') tour.commissionNet += net;

    const day = dateOnly(sale.bookingDate);
    if (day) {
      if (!daily.has(day)) daily.set(day, { date: day, salesCount: 0, gross: 0, commissionNet: 0 });
      const bucket = daily.get(day);
      bucket.salesCount += 1;
      bucket.gross += amount;
      if (state === 'PAYABLE' || state === 'AT_RISK') bucket.commissionNet += net;
    }
  }

  // Manager-entered deductions are agent-level; total them across every
  // matching deduction record rather than requiring a sale in this period.
  totals.commissionManualDeductions = [...deductedByAgent.values()].reduce(
    (sum, amount) => sum + amount,
    0,
  );

  res.status(200).json({
    status: 'success',
    data: {
      totals: {
        salesCount: totals.salesCount,
        grossRecorded: roundMoney(totals.grossRecorded).toFixed(2),
        bookingGross: roundMoney(totals.bookingGross).toFixed(2),
        variance: roundMoney(totals.variance).toFixed(2),
        commissionEarned: roundMoney(totals.commissionEarned).toFixed(2),
        commissionDeductions: roundMoney(totals.commissionDeductions).toFixed(2),
        commissionManualDeductions: roundMoney(totals.commissionManualDeductions).toFixed(2),
        commissionNet: roundMoney(totals.commissionNet).toFixed(2),
        commissionPayable: roundMoney(totals.commissionPayable).toFixed(2),
        commissionAtRisk: roundMoney(totals.commissionAtRisk).toFixed(2),
        commissionPending: roundMoney(totals.commissionPending).toFixed(2),
        commissionUnset: totals.commissionUnset,
        salesUnset: totals.salesUnset,
        salesAtRisk: totals.salesAtRisk,
        salesUnpaid: totals.salesUnpaid,
      },
      byAgent: [...agents.values()]
        .map((row) => ({
          ...row,
          grossRecorded: roundMoney(row.grossRecorded).toFixed(2),
          commissionEarned: roundMoney(row.commissionEarned).toFixed(2),
          commissionDeductions: roundMoney(row.commissionDeductions).toFixed(2),
          commissionManualDeductions: roundMoney(
            deductedByAgent.get(row.agentUid) || 0,
          ).toFixed(2),
          commissionNet: roundMoney(row.commissionNet).toFixed(2),
          commissionPayable: roundMoney(row.commissionPayable).toFixed(2),
          commissionAtRisk: roundMoney(row.commissionAtRisk).toFixed(2),
          commissionPending: roundMoney(row.commissionPending).toFixed(2),
        }))
        .sort((a, b) => Number(b.grossRecorded) - Number(a.grossRecorded)),
      topTours: [...tours.values()]
        .map((tour) => ({
          title: tour.title,
          salesCount: tour.salesCount,
          grossRecorded: roundMoney(tour.gross).toFixed(2),
          commissionNet: roundMoney(tour.commissionNet).toFixed(2),
        }))
        .sort((a, b) => Number(b.grossRecorded) - Number(a.grossRecorded))
        .slice(0, 8),
      daily: [...daily.values()]
        .map((bucket) => ({
          date: bucket.date,
          salesCount: bucket.salesCount,
          grossRecorded: roundMoney(bucket.gross).toFixed(2),
          commissionNet: roundMoney(bucket.commissionNet).toFixed(2),
        }))
        .sort((a, b) => a.date.localeCompare(b.date)),
    },
  });
});
