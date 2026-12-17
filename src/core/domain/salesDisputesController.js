const prisma = require('../services/prismaClient');
const catchAsync = require('../services/catchAsync');
const AppError = require('../services/appError');
const { logActivity } = require('../services/auditLogger');
const { isManager, money, normalizeReference, tourTypeFrom } = require('../services/salesHelpers');
const { DEFAULT_PLAN_KEY, commissionForAmount } = require('../services/commissionPlans');
const { resolveStripeSaleLink } = require('../services/stripeSaleLinks');
const {
  OPEN_DISPUTE_STATUSES,
  RESOLUTION_TYPES,
  canTransition,
  serializeDispute,
  validateDisputeInput,
} = require('../services/saleDisputes');

const MAX_PAGE_SIZE = 100;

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
  customer: { select: { name: true } },
  guest: { select: { name: true } },
  tour: { select: { title: true, categorization: true } },
};

function actor(req) {
  const person = req.salesActor;
  if (!person) throw new AppError('Unauthorized', 401);
  return person;
}

function bookingCustomerName(booking) {
  return (
    (booking.leadTravelerName || '').trim() ||
    (booking.customer && booking.customer.name) ||
    (booking.guest && booking.guest.name) ||
    'Guest'
  );
}

function bookingSnapshot(booking) {
  return {
    id: booking.id,
    bookingNumber: booking.bookingNumber,
    source: booking.source,
    status: booking.status,
    paymentStatus: booking.paymentStatus,
    currency: booking.currency,
    grossAmount: money(booking.grossAmount),
    bookingDate: booking.createdAt ? booking.createdAt.toISOString().slice(0, 10) : null,
    activityDate: booking.travelDate ? booking.travelDate.toISOString().slice(0, 10) : null,
    customerName: bookingCustomerName(booking),
    tourTitle: (booking.tour && booking.tour.title) || 'Tour',
    tourType: tourTypeFrom(booking.tour && booking.tour.categorization, booking.optionTitle),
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

async function findSaleForBooking(bookingId) {
  return prisma.sale.findUnique({
    where: { bookingId },
    select: {
      id: true,
      agentUid: true,
      agentName: true,
      status: true,
      bookingNumber: true,
      amountUsd: true,
      commissionPaidUsd: true,
    },
  });
}

async function findSaleForStripeLink(snapshot) {
  const OR = [{ stripePaymentLinkId: snapshot.linkId }];
  if (snapshot.paymentIntentId) OR.push({ stripePaymentIntentId: snapshot.paymentIntentId });
  return prisma.sale.findFirst({
    where: { OR },
    select: {
      id: true,
      agentUid: true,
      agentName: true,
      status: true,
      bookingNumber: true,
      amountUsd: true,
      commissionPaidUsd: true,
    },
  });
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
    commissionSetAt: new Date(),
    commissionNeedsReview: false,
  };
}

function assertCanView(person, dispute) {
  if (isManager(person.roles)) return;
  if (dispute.submittedByUid === person.uid) return;
  throw new AppError('You do not have permission to view that dispute', 403);
}

async function findOpenDuplicate(where, submittedByUid) {
  return prisma.saleDispute.findFirst({
    where: {
      submittedByUid,
      status: { in: OPEN_DISPUTE_STATUSES },
      ...where,
    },
    select: { id: true },
  });
}

/** POST /internal/sales/disputes */
exports.createDispute = catchAsync(async (req, res) => {
  const person = actor(req);
  const { data, errors } = validateDisputeInput(req.body);
  if (errors.length > 0) throw new AppError(errors[0], 400);

  const base = {
    type: data.type,
    status: 'OPEN',
    reasonCode: data.reasonCode,
    reasonDetails: data.reasonDetails,
    evidenceNote: data.evidenceNote,
    submittedByUid: person.uid,
    submittedByName: person.name || person.email || 'Sales agent',
    submittedByEmail: person.email || null,
  };

  let createData = { ...base };

  if (data.type === 'BOOKING') {
    const booking = await findBookingByReference(data.bookingNumber);
    if (!booking) throw new AppError('No booking matches that reference', 404);
    const existingSale = await findSaleForBooking(booking.id);
    if (existingSale && existingSale.agentUid === person.uid) {
      throw new AppError('This sale is already recorded under your account', 409);
    }
    const duplicate = await findOpenDuplicate({ bookingNumber: booking.bookingNumber }, person.uid);
    if (duplicate) {
      throw new AppError('You already have an open dispute for this booking reference', 409);
    }
    createData = {
      ...createData,
      bookingNumber: booking.bookingNumber,
      bookingId: booking.id,
      bookingSource: booking.source,
      bookingSnapshot: bookingSnapshot(booking),
      existingSaleId: existingSale?.id || null,
      existingSaleAgentUid: existingSale?.agentUid || null,
      existingSaleAgentName: existingSale?.agentName || null,
      matchedAt: existingSale ? new Date() : null,
    };
  } else if (data.type === 'STRIPE') {
    const snapshot = await resolveStripeSaleLink(data.stripePaymentLink);
    const existingSale = await findSaleForStripeLink(snapshot);
    if (existingSale && existingSale.agentUid === person.uid) {
      throw new AppError('This Stripe payment is already recorded under your account', 409);
    }
    const duplicateWhere = snapshot.paymentIntentId
      ? { stripePaymentIntentId: snapshot.paymentIntentId }
      : { stripeLinkId: snapshot.linkId };
    const duplicate = await findOpenDuplicate(duplicateWhere, person.uid);
    if (duplicate) {
      throw new AppError('You already have an open dispute for this Stripe payment', 409);
    }
    createData = {
      ...createData,
      stripePaymentLink: snapshot.url,
      stripeLinkId: snapshot.linkId,
      stripePaymentIntentId: snapshot.paymentIntentId,
      stripeAmountUsd: snapshot.amountUsd,
      stripeCurrency: snapshot.currency,
      stripeCustomerName: snapshot.customerName,
      stripeCustomerEmail: snapshot.customerEmail,
      stripeStatus: snapshot.status,
      existingSaleId: existingSale?.id || null,
      existingSaleAgentUid: existingSale?.agentUid || null,
      existingSaleAgentName: existingSale?.agentName || null,
      matchedAt: existingSale ? new Date() : null,
    };
  } else {
    // CASH: a pure claim (manager verifies manually). No hard dedupe key.
    createData = {
      ...createData,
      cashCustomerName: data.cashCustomerName,
      cashTourTitle: data.cashTourTitle,
      cashAmountUsd: data.cashAmountUsd.toFixed(2),
      cashSaleDate: new Date(`${data.cashSaleDate}T00:00:00.000Z`),
      cashParticipants: data.cashParticipants,
      cashNote: data.cashNote,
    };
  }

  const dispute = await prisma.saleDispute.create({ data: createData });

  await logActivity({
    userId: person.uid,
    userEmail: person.email || null,
    action: 'sale.dispute_submitted',
    resource: 'SaleDispute',
    resourceId: dispute.id,
    newValues: {
      type: dispute.type,
      reasonCode: dispute.reasonCode,
      bookingNumber: dispute.bookingNumber,
      stripePaymentIntentId: dispute.stripePaymentIntentId,
      existingSaleId: dispute.existingSaleId,
      existingSaleAgentUid: dispute.existingSaleAgentUid,
    },
    metadata: { source: 'expedition-sales' },
    brand: 'expedition',
  }).catch(() => {});

  res.status(201).json({ status: 'success', data: { dispute: serializeDispute(dispute) } });
});

/** GET /internal/sales/disputes */
exports.listDisputes = catchAsync(async (req, res) => {
  const person = actor(req);
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, Number.parseInt(req.query.limit, 10) || 20));
  const mine = req.query.mine === '1' || req.query.mine === 'true';
  const where = {};

  if (!isManager(person.roles) || mine) {
    where.submittedByUid = person.uid;
  } else if (typeof req.query.submittedByUid === 'string' && req.query.submittedByUid.trim()) {
    where.submittedByUid = req.query.submittedByUid.trim();
  }

  if (typeof req.query.status === 'string' && req.query.status.trim()) {
    const status = req.query.status.trim().toUpperCase();
    if (['OPEN', 'UNDER_REVIEW', 'RESOLVED', 'DISMISSED', 'WITHDRAWN'].includes(status)) {
      where.status = status;
    } else if (status === 'OPEN_ALL') {
      where.status = { in: OPEN_DISPUTE_STATUSES };
    }
  }
  if (typeof req.query.type === 'string' && req.query.type.trim()) {
    const type = req.query.type.trim().toUpperCase();
    if (['BOOKING', 'STRIPE', 'CASH'].includes(type)) where.type = type;
  }
  if (typeof req.query.q === 'string' && req.query.q.trim()) {
    const q = req.query.q.trim().slice(0, 100);
    where.OR = [
      { bookingNumber: { contains: q, mode: 'insensitive' } },
      { submittedByName: { contains: q, mode: 'insensitive' } },
      { existingSaleAgentName: { contains: q, mode: 'insensitive' } },
      { cashCustomerName: { contains: q, mode: 'insensitive' } },
      { stripeCustomerName: { contains: q, mode: 'insensitive' } },
      { reasonDetails: { contains: q, mode: 'insensitive' } },
    ];
  }

  const [total, disputes] = await Promise.all([
    prisma.saleDispute.count({ where }),
    prisma.saleDispute.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }],
      skip: (page - 1) * limit,
      take: limit,
    }),
  ]);

  res.status(200).json({
    status: 'success',
    data: {
      disputes: disputes.map(serializeDispute),
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    },
  });
});

/** GET /internal/sales/disputes/:id */
exports.getDispute = catchAsync(async (req, res) => {
  const person = actor(req);
  const dispute = await prisma.saleDispute.findUnique({ where: { id: req.params.id } });
  if (!dispute) throw new AppError('Dispute not found', 404);
  assertCanView(person, dispute);
  res.status(200).json({ status: 'success', data: { dispute: serializeDispute(dispute) } });
});

/** POST /internal/sales/disputes/:id/review */
exports.reviewDispute = catchAsync(async (req, res) => {
  const person = actor(req);
  if (!isManager(person.roles)) throw new AppError('Only a manager can review disputes', 403);
  const existing = await prisma.saleDispute.findUnique({ where: { id: req.params.id } });
  if (!existing) throw new AppError('Dispute not found', 404);
  if (!canTransition(existing.status, 'review')) {
    throw new AppError('This dispute can no longer be moved to review', 409);
  }
  const dispute = await prisma.saleDispute.update({
    where: { id: existing.id },
    data: { status: 'UNDER_REVIEW' },
  });
  await logActivity({
    userId: person.uid,
    userEmail: person.email || null,
    action: 'sale.dispute_reviewed',
    resource: 'SaleDispute',
    resourceId: dispute.id,
    oldValues: { status: existing.status },
    newValues: { status: dispute.status },
    metadata: { source: 'expedition-sales' },
    brand: 'expedition',
  }).catch(() => {});
  res.status(200).json({ status: 'success', data: { dispute: serializeDispute(dispute) } });
});

function requireResolutionNote(body) {
  const note = typeof body?.resolutionNote === 'string' ? body.resolutionNote.trim().slice(0, 1000) : '';
  if (note.length < 3) throw new AppError('Add a short resolution note', 400);
  return note;
}

/** POST /internal/sales/disputes/:id/dismiss */
exports.dismissDispute = catchAsync(async (req, res) => {
  const person = actor(req);
  if (!isManager(person.roles)) throw new AppError('Only a manager can dismiss disputes', 403);
  const existing = await prisma.saleDispute.findUnique({ where: { id: req.params.id } });
  if (!existing) throw new AppError('Dispute not found', 404);
  if (!canTransition(existing.status, 'dismiss')) {
    throw new AppError('This dispute can no longer be dismissed', 409);
  }
  const resolutionNote = requireResolutionNote(req.body);
  const dispute = await prisma.saleDispute.update({
    where: { id: existing.id },
    data: {
      status: 'DISMISSED',
      resolutionType: 'DISMISSED',
      resolutionNote,
      resolvedByUid: person.uid,
      resolvedByName: person.name || person.email || 'Manager',
      resolvedAt: new Date(),
    },
  });
  await logActivity({
    userId: person.uid,
    userEmail: person.email || null,
    action: 'sale.dispute_dismissed',
    resource: 'SaleDispute',
    resourceId: dispute.id,
    oldValues: { status: existing.status },
    newValues: { status: 'DISMISSED', resolutionType: 'DISMISSED', resolutionNote },
    metadata: { source: 'expedition-sales' },
    brand: 'expedition',
  }).catch(() => {});
  res.status(200).json({ status: 'success', data: { dispute: serializeDispute(dispute) } });
});

/** POST /internal/sales/disputes/:id/withdraw */
exports.withdrawDispute = catchAsync(async (req, res) => {
  const person = actor(req);
  const existing = await prisma.saleDispute.findUnique({ where: { id: req.params.id } });
  if (!existing) throw new AppError('Dispute not found', 404);
  if (existing.submittedByUid !== person.uid) {
    throw new AppError('You can only withdraw your own dispute', 403);
  }
  if (!canTransition(existing.status, 'withdraw')) {
    throw new AppError('Only an open dispute can be withdrawn', 409);
  }
  const dispute = await prisma.saleDispute.update({
    where: { id: existing.id },
    data: { status: 'WITHDRAWN', withdrawnAt: new Date() },
  });
  await logActivity({
    userId: person.uid,
    userEmail: person.email || null,
    action: 'sale.dispute_withdrawn',
    resource: 'SaleDispute',
    resourceId: dispute.id,
    oldValues: { status: existing.status },
    newValues: { status: 'WITHDRAWN' },
    metadata: { source: 'expedition-sales' },
    brand: 'expedition',
  }).catch(() => {});
  res.status(200).json({ status: 'success', data: { dispute: serializeDispute(dispute) } });
});

/** POST /internal/sales/disputes/:id/resolve */
exports.resolveDispute = catchAsync(async (req, res) => {
  const person = actor(req);
  if (!isManager(person.roles)) throw new AppError('Only a manager can resolve disputes', 403);

  const existing = await prisma.saleDispute.findUnique({ where: { id: req.params.id } });
  if (!existing) throw new AppError('Dispute not found', 404);
  if (!canTransition(existing.status, 'resolve')) {
    throw new AppError('This dispute can no longer be resolved', 409);
  }

  const resolutionType =
    typeof req.body?.resolutionType === 'string' ? req.body.resolutionType.trim().toUpperCase() : '';
  if (!RESOLUTION_TYPES[resolutionType] || resolutionType === 'DISMISSED') {
    throw new AppError('Choose a valid resolution', 400);
  }
  const resolutionNote = requireResolutionNote(req.body);

  let reassignedSale = null;
  let dispute;

  if (resolutionType === 'REASSIGNED_SALE') {
    if (!existing.existingSaleId) {
      throw new AppError('There is no matched sale to reassign for this dispute', 409);
    }
    const result = await prisma.$transaction(async (tx) => {
      const sale = await tx.sale.findUnique({ where: { id: existing.existingSaleId } });
      if (!sale) throw new AppError('The matched sale could not be found', 404);
      if (sale.status === 'VOIDED') throw new AppError('A voided sale cannot be reassigned', 409);
      const paidLine = await tx.commissionPayoutLine.findFirst({
        where: { saleId: sale.id, payout: { status: { not: 'REVERSED' } } },
        select: { id: true },
      });
      if (Number(sale.commissionPaidUsd || 0) > 0 || paidLine) {
        throw new AppError(
          'This sale has commission already paid out. Reverse the payout before reassigning it.',
          409,
        );
      }
      if (sale.agentUid === existing.submittedByUid) {
        throw new AppError('This sale is already assigned to the claimant', 409);
      }

      const planKey = (await tx.agentCommissionPlan.findUnique({
        where: { agentUid: existing.submittedByUid },
      }))?.planKey || DEFAULT_PLAN_KEY;
      const commission = planCommission(planKey, Number(sale.amountUsd));

      const updatedSale = await tx.sale.update({
        where: { id: sale.id },
        data: {
          agentUid: existing.submittedByUid,
          agentName: existing.submittedByName,
          // A new owner gets a clean commission record; the old owner's
          // decision, waiver and review flags must not follow the sale.
          commissionDecision: null,
          commissionDecisionReason: null,
          commissionDecisionByUid: null,
          commissionDecisionAt: null,
          commissionForfeited: false,
          commissionForfeitedByUid: null,
          commissionForfeitedAt: null,
          commissionForfeitedReason: null,
          commissionDeductionWaived: false,
          commissionDeductionWaivedByUid: null,
          commissionDeductionWaivedAt: null,
          commissionDeductionWaivedReason: null,
          ...(commission
            ? {
                ...commission,
                // keep commissionNeedsReview false; plan-priced
              }
            : {
                commissionRate: null,
                commissionBaseUsd: null,
                commissionAmount: null,
                commissionSource: null,
                commissionTierLabel: null,
                commissionSetByUid: null,
                commissionSetAt: null,
                commissionNeedsReview: false,
              }),
        },
      });

      const updatedDispute = await tx.saleDispute.update({
        where: { id: existing.id },
        data: {
          status: 'RESOLVED',
          resolutionType,
          resolutionNote,
          resolvedByUid: person.uid,
          resolvedByName: person.name || person.email || 'Manager',
          resolvedAt: new Date(),
          reassignedSaleId: updatedSale.id,
          existingSaleAgentUid: sale.agentUid,
          existingSaleAgentName: sale.agentName,
        },
      });

      return { sale: updatedSale, dispute: updatedDispute, previousSale: sale, planKey };
    });

    reassignedSale = result.sale;
    dispute = result.dispute;

    await logActivity({
      userId: person.uid,
      userEmail: person.email || null,
      action: 'sale.dispute_resolved',
      resource: 'SaleDispute',
      resourceId: dispute.id,
      oldValues: {
        status: existing.status,
        saleAgentUid: result.previousSale.agentUid,
        saleAgentName: result.previousSale.agentName,
        commissionAmount: result.previousSale.commissionAmount,
      },
      newValues: {
        status: 'RESOLVED',
        resolutionType,
        reassignedSaleId: reassignedSale.id,
        newAgentUid: reassignedSale.agentUid,
        newAgentName: reassignedSale.agentName,
        commissionAmount: reassignedSale.commissionAmount,
        planKey: result.planKey,
      },
      metadata: { source: 'expedition-sales' },
      brand: 'expedition',
    }).catch(() => {});

    await logActivity({
      userId: person.uid,
      userEmail: person.email || null,
      action: 'sale.reassigned',
      resource: 'Sale',
      resourceId: reassignedSale.id,
      oldValues: {
        agentUid: result.previousSale.agentUid,
        agentName: result.previousSale.agentName,
        commissionAmount: result.previousSale.commissionAmount,
        commissionSource: result.previousSale.commissionSource,
      },
      newValues: {
        agentUid: reassignedSale.agentUid,
        agentName: reassignedSale.agentName,
        commissionAmount: reassignedSale.commissionAmount,
        commissionSource: reassignedSale.commissionSource,
      },
      metadata: { source: 'expedition-sales', disputeId: dispute.id },
      brand: 'expedition',
    }).catch(() => {});
  } else {
    dispute = await prisma.saleDispute.update({
      where: { id: existing.id },
      data: {
        status: 'RESOLVED',
        resolutionType,
        resolutionNote,
        resolvedByUid: person.uid,
        resolvedByName: person.name || person.email || 'Manager',
        resolvedAt: new Date(),
      },
    });

    await logActivity({
      userId: person.uid,
      userEmail: person.email || null,
      action: 'sale.dispute_resolved',
      resource: 'SaleDispute',
      resourceId: dispute.id,
      oldValues: { status: existing.status },
      newValues: { status: 'RESOLVED', resolutionType, resolutionNote },
      metadata: { source: 'expedition-sales' },
      brand: 'expedition',
    }).catch(() => {});
  }

  res.status(200).json({
    status: 'success',
    data: {
      dispute: serializeDispute(dispute),
      ...(reassignedSale
        ? {
            reassignedSale: {
              id: reassignedSale.id,
              agentUid: reassignedSale.agentUid,
              agentName: reassignedSale.agentName,
            },
          }
        : {}),
    },
  });
});

exports.serializeDispute = serializeDispute;
