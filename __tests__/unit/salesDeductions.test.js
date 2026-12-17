jest.mock('../../src/core/services/prismaClient', () => {
  const prisma = {
    $executeRaw: jest.fn().mockResolvedValue(0),
    $transaction: jest.fn((fn) => fn(prisma)),
    sale: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    commissionPayout: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      groupBy: jest.fn(),
    },
    agentCommissionDeduction: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      groupBy: jest.fn(),
      count: jest.fn(),
      aggregate: jest.fn(),
    },
    user: { findMany: jest.fn() },
    saleDispute: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
    commissionPayoutLine: { findFirst: jest.fn().mockResolvedValue(null) },
  };
  return prisma;
});

jest.mock('../../src/core/services/auditLogger', () => ({
  logActivity: jest.fn().mockResolvedValue({}),
}));

jest.mock('../../src/core/services/stripeSaleLinks', () => ({
  resolveStripeSaleLink: jest.fn(),
}));

jest.mock('../../src/core/services/workSchedule', () => ({
  DEFAULT_TIMEZONE: 'Africa/Accra',
  evaluateWorkSchedule: jest.fn(),
  serializeWorkSchedule: jest.fn((value) => value),
  validateScheduleInput: jest.fn(),
}));

const prisma = require('../../src/core/services/prismaClient');
const controller = require('../../src/core/domain/salesController');

const sale = {
  id: 'sale-1',
  agentUid: 'agent-1',
  agentName: 'Agent One',
  bookingNumber: 'BK-1',
  bookingSource: 'BOOKINGS',
  customerName: 'Guest',
  tourTitle: 'Tour',
  tourType: 'Tour',
  bookingDate: new Date('2026-12-01T00:00:00.000Z'),
  activityDate: new Date('2026-12-02T00:00:00.000Z'),
  amountUsd: '10.00',
  bookingAmountUsd: '10.00',
  commissionAmount: '7.00',
  commissionRate: null,
  commissionBaseUsd: null,
  commissionSetByUid: null,
  commissionSetAt: null,
  commissionNeedsReview: false,
  status: 'ACTIVE',
  paymentLink: null,
  stripePaymentStatus: null,
  approvalStatus: null,
  createdAt: new Date('2026-12-01T00:00:00.000Z'),
  updatedAt: new Date('2026-12-01T00:00:00.000Z'),
  booking: {
    status: 'CONFIRMED',
    paymentStatus: 'SUCCEEDED',
    refundStatus: null,
    refundAmount: null,
    grossAmount: '10.00',
    paymentAttempts: [],
    disputes: [],
    refundClaims: [],
    customer: { name: 'Guest' },
    guest: null,
    tour: { title: 'Tour', categorization: {} },
  },
};

const postedDeduction = {
  id: 'ded-1',
  agentUid: 'agent-1',
  agentName: 'Agent One',
  amountUsd: '5.00',
  reason: 'Booking mistake',
  note: null,
  status: 'POSTED',
  createdAt: new Date('2026-12-02T00:00:00.000Z'),
  createdByUid: 'manager-1',
  createdByName: 'Manager',
  reversedAt: null,
  reversedByUid: null,
  reversedByName: null,
  reversalReason: null,
};

function res() {
  const response = {};
  response.status = jest.fn(() => response);
  response.json = jest.fn(() => response);
  return response;
}

function req(roles, body = {}, params = {}) {
  return { salesActor: { uid: 'manager-1', name: 'Manager', email: 'm@example.com', roles }, body, params };
}

beforeEach(() => {
  jest.clearAllMocks();
  prisma.$transaction.mockImplementation((fn) => fn(prisma));
  prisma.sale.findMany.mockResolvedValue([sale]);
  prisma.sale.findFirst.mockResolvedValue({ agentName: 'Agent One' });
  prisma.commissionPayout.findMany.mockResolvedValue([]);
  prisma.commissionPayout.groupBy.mockResolvedValue([]);
  prisma.user.findMany.mockResolvedValue([]);
  prisma.agentCommissionDeduction.findMany.mockResolvedValue([postedDeduction]);
  prisma.agentCommissionDeduction.groupBy.mockResolvedValue([
    { agentUid: 'agent-1', _sum: { amountUsd: 5 } },
  ]);
  prisma.agentCommissionDeduction.create.mockResolvedValue(postedDeduction);
  prisma.agentCommissionDeduction.update.mockResolvedValue({
    ...postedDeduction,
    status: 'REVERSED',
    reversedAt: new Date(),
    reversalReason: 'Recorded in error',
  });
  prisma.agentCommissionDeduction.count.mockResolvedValue(1);
  prisma.agentCommissionDeduction.aggregate.mockResolvedValue({
    _sum: { amountUsd: '5.00' },
    _count: { _all: 1 },
  });
});

describe('agent-level deductions', () => {
  it('reduces the available balance by posted deductions', async () => {
    const response = res();
    await controller.agentCommission(req(['MANAGER'], {}, { agentUid: 'agent-1' }), response, jest.fn());
    expect(response.status).toHaveBeenCalledWith(200);
    const payload = response.json.mock.calls[0][0].data;
    expect(payload.totals.payable).toBe('7.00');
    expect(payload.totals.manualDeductions).toBe('5.00');
    expect(payload.totals.balance).toBe('2.00');
    expect(payload.deductions).toHaveLength(1);
  });

  it('excludes reversed deductions from the overview balance', async () => {
    const response = res();
    await controller.commissionOverview(req(['MANAGER']), response, jest.fn());
    const row = response.json.mock.calls[0][0].data.agents[0];
    expect(row.manualDeductions).toBe('5.00');
    expect(row.balance).toBe('2.00');
  });

  it('lets a manager create a deduction with a reason', async () => {
    const response = res();
    const next = jest.fn();
    await controller.createDeduction(
      req(['MANAGER'], { amount: 5, reason: 'Booking mistake' }, { agentUid: 'agent-1' }),
      response,
      next,
    );
    expect(next).not.toHaveBeenCalled();
    expect(response.status).toHaveBeenCalledWith(201);
    expect(prisma.agentCommissionDeduction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          agentUid: 'agent-1',
          amountUsd: '5.00',
          reason: 'Booking mistake',
          createdByUid: 'manager-1',
        }),
      }),
    );
  });

  it('refuses deductions from agents', async () => {
    const next = jest.fn();
    await controller.createDeduction(
      req(['AGENT'], { amount: 5, reason: 'Booking mistake' }, { agentUid: 'agent-1' }),
      res(),
      next,
    );
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
    expect(prisma.agentCommissionDeduction.create).not.toHaveBeenCalled();
  });

  it('requires a reason and a valid amount', async () => {
    const next = jest.fn();
    await controller.createDeduction(
      req(['MANAGER'], { amount: 5, reason: '' }, { agentUid: 'agent-1' }),
      res(),
      next,
    );
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
  });

  it('reverses a deduction and restores the balance', async () => {
    prisma.agentCommissionDeduction.findUnique.mockResolvedValue(postedDeduction);
    prisma.agentCommissionDeduction.findMany.mockResolvedValue([]);
    const response = res();
    await controller.reverseDeduction(
      req(['MANAGER'], { reason: 'Recorded in error' }, { id: 'ded-1' }),
      response,
      jest.fn(),
    );
    expect(response.status).toHaveBeenCalledWith(200);
    expect(prisma.agentCommissionDeduction.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'REVERSED', reversalReason: 'Recorded in error' }),
      }),
    );
    expect(response.json.mock.calls[0][0].data.ledger.totals.balance).toBe('7.00');
  });

  it('lists deductions with filters and totals for managers', async () => {
    prisma.agentCommissionDeduction.count.mockResolvedValue(1);
    prisma.agentCommissionDeduction.findMany
      .mockResolvedValueOnce([postedDeduction])
      .mockResolvedValueOnce([{ agentUid: 'agent-1' }]);
    prisma.agentCommissionDeduction.aggregate
      .mockResolvedValueOnce({ _sum: { amountUsd: '5.00' }, _count: { _all: 1 } })
      .mockResolvedValueOnce({ _sum: { amountUsd: '0.00' }, _count: { _all: 0 } });

    const response = res();
    await controller.listDeductions(
      {
        salesActor: { uid: 'manager-1', name: 'Manager', email: 'm@example.com', roles: ['MANAGER'] },
        query: { agentUid: 'agent-1', status: 'POSTED', q: 'mistake', page: '1', limit: '20' },
      },
      response,
      jest.fn(),
    );

    expect(response.status).toHaveBeenCalledWith(200);
    expect(prisma.agentCommissionDeduction.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          agentUid: 'agent-1',
          status: 'POSTED',
          OR: expect.any(Array),
        }),
      }),
    );
    const payload = response.json.mock.calls[0][0].data;
    expect(payload.deductions[0].id).toBe('ded-1');
    expect(payload.totals.postedAmount).toBe('5.00');
    expect(payload.totals.reversedCount).toBe(0);
    expect(payload.totals.agentsAffected).toBe(1);
    expect(payload.pagination.total).toBe(1);
  });

  it('refuses deduction list to non-managers', async () => {
    const next = jest.fn();
    await controller.listDeductions(
      { salesActor: { uid: 'agent-1', name: 'Agent', email: 'a@example.com', roles: ['AGENT'] }, query: {} },
      res(),
      next,
    );
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
  });

  it('lets a manager edit a posted deduction and recalculates the ledger', async () => {
    prisma.agentCommissionDeduction.findUnique.mockResolvedValue(postedDeduction);
    prisma.agentCommissionDeduction.update.mockResolvedValue({
      ...postedDeduction,
      amountUsd: '3.00',
      reason: 'Corrected booking mistake',
      note: 'Adjusted after agent concern',
    });
    prisma.agentCommissionDeduction.findMany.mockResolvedValue([
      { ...postedDeduction, amountUsd: '3.00', reason: 'Corrected booking mistake' },
    ]);
    const response = res();
    await controller.updateDeduction(
      req(
        ['MANAGER'],
        { amount: 3, reason: 'Corrected booking mistake', note: 'Adjusted after agent concern' },
        { id: 'ded-1' },
      ),
      response,
      jest.fn(),
    );

    expect(prisma.agentCommissionDeduction.update).toHaveBeenCalledWith({
      where: { id: 'ded-1' },
      data: {
        amountUsd: '3.00',
        reason: 'Corrected booking mistake',
        note: 'Adjusted after agent concern',
      },
    });
    const payload = response.json.mock.calls[0][0].data;
    expect(payload.deduction.amount).toBe('3.00');
    expect(payload.previous.amount).toBe('5.00');
    expect(payload.ledger.totals.manualDeductions).toBe('3.00');
    expect(payload.ledger.totals.balance).toBe('4.00');
  });

  it('refuses editing a reversed deduction', async () => {
    prisma.agentCommissionDeduction.findUnique.mockResolvedValue({
      ...postedDeduction,
      status: 'REVERSED',
    });
    const next = jest.fn();
    await controller.updateDeduction(
      req(['MANAGER'], { amount: 3, reason: 'Corrected booking mistake' }, { id: 'ded-1' }),
      res(),
      next,
    );
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409 }));
    expect(prisma.agentCommissionDeduction.update).not.toHaveBeenCalled();
  });

  it('includes period-scoped manual deductions in the report summary', async () => {
    const response = res();
    await controller.summary(
      {
        salesActor: { uid: 'manager-1', name: 'Manager', email: 'm@example.com', roles: ['MANAGER'] },
        query: { agentUid: 'agent-1', from: '2026-12-01', to: '2026-12-31' },
      },
      response,
      jest.fn(),
    );

    expect(prisma.agentCommissionDeduction.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          agentUid: 'agent-1',
          status: { not: 'REVERSED' },
          createdAt: {
            gte: new Date('2026-12-01T00:00:00.000Z'),
            lte: new Date('2026-12-31T23:59:59.999Z'),
          },
        }),
      }),
    );
    const payload = response.json.mock.calls[0][0].data;
    expect(payload.totals.commissionManualDeductions).toBe('5.00');
    expect(payload.byAgent[0].commissionManualDeductions).toBe('5.00');
  });
});
