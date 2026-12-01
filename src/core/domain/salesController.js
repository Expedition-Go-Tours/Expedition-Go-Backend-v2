const { Prisma } = require('@prisma/client');

const prisma = require('../services/prismaClient');
const catchAsync = require('../services/catchAsync');
const AppError = require('../services/appError');
const { logActivity } = require('../services/auditLogger');
const {
  commissionDeduction,
  commissionState,
  dateOnly,
  isManager,
  isSafeHttpsUrl,
  isTerminalBookingStatus,
  money,
  netCommission,
  normalizeReference,
  parseAmountUsd,
  roundMoney,
  tourTypeFrom,
} = require('../services/salesHelpers');

const OPEN_DISPUTE_STATUSES = ['OPEN', 'UNDER_REVIEW'];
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
  return (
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

function serializeSale(sale) {
  const booking = sale.booking || {};
  const amount = Number(sale.amountUsd);
  const bookingAmount = Number(sale.bookingAmountUsd);
  const state = commissionState({ sale, booking });
  const settles = state === 'PAYABLE' || state === 'AT_RISK';
  return {
    id: sale.id,
    bookingId: sale.bookingId,
    bookingNumber: sale.bookingNumber,
    bookingSource: sale.bookingSource,
    agentUid: sale.agentUid,
    agentName: sale.agentName,
    customerName: sale.customerName,
    tourTitle: sale.tourTitle,
    tourType: sale.tourType,
    bookingDate: dateOnly(sale.bookingDate),
    activityDate: dateOnly(sale.activityDate),
    amountUsd: money(sale.amountUsd),
    bookingAmountUsd: money(sale.bookingAmountUsd),
    bookingCurrency: sale.bookingCurrency,
    amountVariance: money(amount - bookingAmount),
    paymentLink: sale.paymentLink || null,
    paymentLinkSource: sale.paymentLinkSource || null,
    paymentLinkSentAt: sale.paymentLinkSentAt || null,
    status: sale.status,
    voidedAt: sale.voidedAt || null,
    voidReason: sale.voidReason || null,
    commission: {
      state,
      rate: sale.commissionRate === null ? null : Number(sale.commissionRate),
      baseUsd: money(sale.commissionBaseUsd),
      amount: money(sale.commissionAmount),
      deduction: settles ? money(commissionDeduction({ sale, booking })) : null,
      net: settles ? money(netCommission({ sale, booking })) : null,
      waived: Boolean(sale.commissionDeductionWaived),
      waivedReason: sale.commissionDeductionWaivedReason || null,
      setAt: sale.commissionSetAt || null,
      needsReview: sale.commissionNeedsReview,
    },
    booking: {
      status: booking.status || null,
      paymentStatus: booking.paymentStatus || null,
      refundStatus: booking.refundStatus || null,
      refundAmount: money(booking.refundAmount),
      openDisputes: Array.isArray(booking.disputes) ? booking.disputes.length : 0,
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
exports.createSale = catchAsync(async (req, res) => {
  const person = actor(req);
  // Recording is the agent's job. Managers and admins oversee the ledger; the
  // BFF hides the action, and this check makes the rule true at the API too.
  if (!person.roles.includes('AGENT')) {
    throw new AppError('Only a sales agent can record a sale', 403);
  }
  const body = req.body || {};
  const booking = await findBookingByReference(body.reference);
  if (!booking) throw new AppError('No booking matches that reference', 404);

  if (booking.currency !== 'USD') {
    throw new AppError('Only USD bookings can be recorded', 400);
  }
  if (isTerminalBookingStatus(booking.status)) {
    throw new AppError(`This booking is ${booking.status.toLowerCase()} and cannot be sold again`, 409);
  }

  const bookingAmount = Number(booking.grossAmount);
  let amount = bookingAmount;
  if (body.amountUsd !== undefined && body.amountUsd !== null && body.amountUsd !== '') {
    const parsed = parseAmountUsd(body.amountUsd);
    if (parsed === null) throw new AppError('Enter a USD amount greater than 0', 400);
    amount = parsed;
  }

  const overrideName =
    typeof body.customerName === 'string' && body.customerName.trim()
      ? body.customerName.trim().slice(0, 200)
      : null;

  let paymentLink = null;
  let paymentLinkSource = null;
  if (body.paymentLink) {
    if (!isSafeHttpsUrl(body.paymentLink)) {
      throw new AppError('The payment link must be a valid https URL', 400);
    }
    paymentLink = String(body.paymentLink).trim();
    const bookingLink = serializeLink(pickPaymentAttempt(booking.paymentAttempts));
    paymentLinkSource = bookingLink && bookingLink.url === paymentLink ? 'BOOKING_SYSTEM' : 'MANUAL';
  }

  // The agent's manager-set default commission, applied to this new sale. A
  // manager can still override it on the sale afterwards.
  let commissionRate = null;
  if (body.commissionRate !== undefined && body.commissionRate !== null && body.commissionRate !== '') {
    const parsed = Number(body.commissionRate);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) commissionRate = parsed;
  }

  const bookingDate = dateOnly(booking.createdAt);
  const activityDate = dateOnly(booking.travelDate);
  if (!bookingDate || !activityDate) throw new AppError('Booking dates are incomplete', 422);

  let sale;
  try {
    sale = await prisma.sale.create({
      data: {
        bookingId: booking.id,
        agentUid: person.uid,
        agentName: person.name || person.email || 'Sales agent',
        recordedByUid: person.uid,
        bookingNumber: booking.bookingNumber,
        bookingSource: booking.source,
        customerName: overrideName || customerName(booking),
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
        commissionRate,
        commissionBaseUsd: commissionRate === null ? null : amount.toFixed(2),
        commissionAmount:
          commissionRate === null ? null : roundMoney(amount * commissionRate).toFixed(2),
        commissionSetByUid: commissionRate === null ? null : 'default',
        commissionSetAt: commissionRate === null ? null : new Date(),
      },
      include: SALE_INCLUDE,
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const existing = await prisma.sale.findUnique({
        where: { bookingId: booking.id },
        select: { agentName: true, createdAt: true },
      });
      return res.status(409).json({
        status: 'error',
        message: existing
          ? `Already recorded by ${existing.agentName}`
          : 'This booking already has a sale',
        data: existing
          ? { agentName: existing.agentName, createdAt: existing.createdAt }
          : null,
      });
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
    },
    metadata: { source: 'expedition-sales' },
    brand: 'expedition',
  }).catch(() => {});

  res.status(201).json({ status: 'success', data: { sale: serializeSale(sale) } });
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

  if (!(isManager(person.roles) && query.includeVoided === 'true')) {
    where.status = 'ACTIVE';
  }

  return where;
}

function orderByFor(sort) {
  switch (sort) {
    case 'oldest':
      return [{ bookingDate: 'asc' }, { createdAt: 'asc' }];
    case 'amount-desc':
      return [{ amountUsd: 'desc' }];
    case 'amount-asc':
      return [{ amountUsd: 'asc' }];
    default:
      return [{ bookingDate: 'desc' }, { createdAt: 'desc' }];
  }
}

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

  res.status(200).json({
    status: 'success',
    data: {
      sales: sales.map(serializeSale),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    },
  });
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
  res.status(200).json({ status: 'success', data: { sale: serializeSale(sale) } });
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

  res.status(200).json({ status: 'success', data: { sale: serializeSale(sale) } });
});

/** PATCH /internal/sales/sales/:id/commission */
exports.setCommission = catchAsync(async (req, res) => {
  const person = actor(req);
  if (!isManager(person.roles)) throw new AppError('Only a manager can set commission', 403);

  const existing = await prisma.sale.findUnique({ where: { id: req.params.id } });
  if (!existing) throw new AppError('Sale not found', 404);
  if (existing.status === 'VOIDED') throw new AppError('A voided sale has no commission', 409);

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

  res.status(200).json({ status: 'success', data: { sale: serializeSale(sale) } });
});

/** PATCH /internal/sales/sales/:id/link */
exports.updateLink = catchAsync(async (req, res) => {
  const person = actor(req);
  const existing = await prisma.sale.findUnique({ where: { id: req.params.id } });
  if (!existing) throw new AppError('Sale not found', 404);
  if (existing.agentUid !== person.uid && !isManager(person.roles)) {
    throw new AppError('You do not have permission to edit that sale', 403);
  }

  const link = req.body?.paymentLink;
  if (link !== null && link !== undefined && !isSafeHttpsUrl(link)) {
    throw new AppError('The payment link must be a valid https URL', 400);
  }

  const sale = await prisma.sale.update({
    where: { id: existing.id },
    data: {
      paymentLink: link ? String(link).trim() : null,
      paymentLinkSource: link ? 'MANUAL' : null,
      paymentLinkSentAt: link ? new Date() : null,
    },
    include: SALE_INCLUDE,
  });

  res.status(200).json({ status: 'success', data: { sale: serializeSale(sale) } });
});

/** GET /internal/sales/reports/summary */
/**
 * The agent's commission ledger.
 *
 * Earnings are the sale rows (commission set, booking paid). Deductions are
 * derived live from the refund state; payouts are rows in CommissionPayout.
 * Balance = net earned - paid.
 */
async function agentLedger(agentUid, fallbackName) {
  const [sales, payouts] = await Promise.all([
    prisma.sale.findMany({
      where: { agentUid, status: 'ACTIVE' },
      include: SALE_INCLUDE,
      orderBy: [{ bookingDate: 'desc' }, { createdAt: 'desc' }],
    }),
    prisma.commissionPayout.findMany({
      where: { agentUid },
      orderBy: { paidAt: 'desc' },
    }),
  ]);

  const totals = {
    earned: 0,
    deductions: 0,
    net: 0,
    paid: 0,
    payable: 0,
    atRisk: 0,
    pending: 0,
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
        .filter((uid) => uid && uid !== 'default'),
    ),
  ];
  const setters = setterUids.length
    ? await prisma.user.findMany({
        where: { firebaseUid: { in: setterUids } },
        select: { firebaseUid: true, name: true },
      })
    : [];
  const setterNames = new Map(setters.map((user) => [user.firebaseUid, user.name]));

  for (const sale of sales) {
    agentName = agentName || sale.agentName;
    const booking = sale.booking || {};
    const state = commissionState({ sale, booking });
    const hasCommission = sale.commissionAmount !== null && sale.commissionAmount !== undefined;
    const earned = hasCommission ? Number(sale.commissionAmount) : null;
    // Only settled, still-live commission has a net figure. A commission on an
    // unpaid booking is shown as earned but held, never as payable.
    const countsTowardBalance = state === 'PAYABLE' || state === 'AT_RISK';
    const deduction = countsTowardBalance ? commissionDeduction({ sale, booking }) : 0;
    const net = countsTowardBalance ? netCommission({ sale, booking }) : null;

    if (state === 'UNSET') totals.unset += 1;

    if (earned !== null) {
      if (state === 'NOT_ELIGIBLE') {
        // Stored but not yet payable: the booking has not settled.
        totals.pending += earned;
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
        : setterNames.get(sale.commissionSetByUid) || 'Manager'
      : null;

    earnings.push({
      id: sale.id,
      bookingNumber: sale.bookingNumber,
      bookingDate: dateOnly(sale.bookingDate),
      amountUsd: money(sale.amountUsd),
      state,
      rate: sale.commissionRate === null ? null : Number(sale.commissionRate),
      baseUsd: money(sale.commissionBaseUsd),
      earned: earned === null ? null : money(earned),
      deduction: money(deduction),
      net: net === null ? null : money(net),
      waived: Boolean(sale.commissionDeductionWaived),
      waivedReason: sale.commissionDeductionWaivedReason || null,
      setAt: sale.commissionSetAt || null,
      setBy,
      setByUid: sale.commissionSetByUid || null,
    });
  }

  for (const payout of payouts) totals.paid += Number(payout.amount);
  // Only settled, still-live commission is payable. At-risk commission is held
  // back until the refund/dispute resolves, and pending commission is not paid.
  totals.balance = roundMoney(totals.payable - totals.paid);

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
      balance: money(totals.balance),
      unset: totals.unset,
    },
    sales: earnings,
    payouts: payouts.map((payout) => ({
      id: payout.id,
      amount: money(payout.amount),
      note: payout.note || null,
      paidAt: payout.paidAt,
      paidByUid: payout.paidByUid,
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
  const ledger = await agentLedger(agentUid);
  const amount = Number(req.body?.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new AppError('Enter a payout amount greater than 0', 400);
  }
  if (amount > Number(ledger.totals.balance) + 0.001) {
    throw new AppError(
      `The payout cannot exceed the balance of $${ledger.totals.balance}`,
      400,
    );
  }

  const note =
    typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 500) : null;

  const payout = await prisma.commissionPayout.create({
    data: {
      agentUid,
      agentName: ledger.agentName,
      amount: amount.toFixed(2),
      note,
      breakdown: {
        balanceBefore: ledger.totals.balance,
        paidBefore: ledger.totals.paid,
        sales: ledger.sales.map((sale) => ({
          id: sale.id,
          bookingNumber: sale.bookingNumber,
          net: sale.net,
          state: sale.state,
        })),
      },
      paidByUid: person.uid,
    },
  });

  await logActivity({
    userId: person.uid,
    userEmail: person.email || null,
    action: 'commission.payout',
    resource: 'CommissionPayout',
    resourceId: payout.id,
    newValues: { agentUid, amount: money(payout.amount), note },
    metadata: { source: 'expedition-sales' },
    brand: 'expedition',
  }).catch(() => {});

  const updated = await agentLedger(agentUid);
  res.status(201).json({ status: 'success', data: { payout: { id: payout.id }, ledger: updated } });
});

/** GET /internal/sales/commission/overview — manager balances for the team. */
exports.commissionOverview = catchAsync(async (req, res) => {
  const person = actor(req);
  if (!isManager(person.roles)) throw new AppError('Managers only', 403);

  const [sales, grouped] = await Promise.all([
    prisma.sale.findMany({ where: { status: 'ACTIVE' }, include: SALE_INCLUDE }),
    prisma.commissionPayout.groupBy({ by: ['agentUid'], _sum: { amount: true } }),
  ]);
  const paidByAgent = new Map(grouped.map((row) => [row.agentUid, Number(row._sum.amount || 0)]));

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

    if (state === 'UNSET') {
      row.unset += 1;
      continue;
    }
    if (sale.commissionAmount === null || sale.commissionAmount === undefined) continue;

    const commission = Number(sale.commissionAmount);
    if (state === 'NOT_ELIGIBLE') {
      row.pending += commission;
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

  // Agents with payouts but no active sales still need their balance shown.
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
      // Only settled, still-live commission can be paid out.
      balance: money(roundMoney(row.payable - row.paid)),
    }))
    .sort((a, b) => Number(b.balance) - Number(a.balance));

  res.status(200).json({ status: 'success', data: { agents: list } });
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

  res.status(200).json({ status: 'success', data: { sale: serializeSale(sale) } });
});

exports.summary = catchAsync(async (req, res) => {
  const person = actor(req);
  const where = buildWhere(req.query, person);

  const sales = await prisma.sale.findMany({ where, include: SALE_INCLUDE });
  const totals = {
    salesCount: 0,
    grossRecorded: 0,
    bookingGross: 0,
    variance: 0,
    commissionEarned: 0,
    commissionDeductions: 0,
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

    if (state === 'UNSET') {
      totals.commissionUnset += 1;
      totals.salesUnset += 1;
    }
    if (state === 'NOT_ELIGIBLE') {
      totals.salesUnpaid += 1;
      if (hasCommission) totals.commissionPending += commission;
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
    if (state === 'UNSET') {
      row.commissionUnset += 1;
      row.salesUnset += 1;
    }
    if (state === 'NOT_ELIGIBLE') {
      row.salesUnpaid += 1;
      if (hasCommission) row.commissionPending += commission;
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
