jest.mock('../../src/core/services/prismaClient', () => {
  const prisma = {
    $transaction: jest.fn((fn) => fn(prisma)),
    sale: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      findFirst: jest.fn(),
      count: jest.fn(),
      update: jest.fn(),
    },
    saleDispute: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
    },
    agentCommissionPlan: { findUnique: jest.fn() },
    commissionPayoutLine: { findFirst: jest.fn() },
    commissionPayout: { findMany: jest.fn(), groupBy: jest.fn() },
    agentCommissionDeduction: { findMany: jest.fn(), groupBy: jest.fn() },
    user: { findMany: jest.fn() },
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
const salesController = require('../../src/core/domain/salesController');
const disputesController = require('../../src/core/domain/salesDisputesController');

function res() {
  const response = {};
  response.status = jest.fn(() => response);
  response.json = jest.fn(() => response);
  return response;
}

function managerReq(body = {}, params = {}) {
  return {
    salesActor: {
      uid: 'manager-1',
      name: 'Manager',
      email: 'manager@example.com',
      roles: ['MANAGER'],
    },
    body,
    params,
    query: {},
  };
}

const sale = {
  id: 'sale-1',
  bookingId: 'booking-1',
  bookingNumber: 'TRG-1',
  bookingSource: 'BOOKINGS',
  agentUid: 'agent-2',
  agentName: 'Claimant',
  customerName: 'Guest',
  tourTitle: 'Tour',
  tourType: 'Tour',
  bookingDate: new Date('2026-12-01T00:00:00.000Z'),
  activityDate: new Date('2026-12-02T00:00:00.000Z'),
  amountUsd: '64.80',
  bookingAmountUsd: '64.80',
  bookingCurrency: 'USD',
  commissionRate: 0.0231,
  commissionBaseUsd: '64.80',
  commissionAmount: '1.50',
  commissionSource: 'PLAN',
  commissionTierLabel: '$50.00 – $99.99',
  commissionSetByUid: 'plan',
  commissionSetAt: new Date('2026-12-17T10:00:00.000Z'),
  commissionNeedsReview: false,
  commissionPaidUsd: '0.00',
  commissionDecision: null,
  commissionDeductionWaived: false,
  status: 'ACTIVE',
  createdAt: new Date('2026-12-01T00:00:00.000Z'),
  updatedAt: new Date('2026-12-01T00:00:00.000Z'),
  booking: {
    status: 'CONFIRMED',
    paymentStatus: 'SUCCEEDED',
    refundStatus: null,
    refundAmount: null,
    grossAmount: '64.80',
    paymentAttempts: [],
    disputes: [],
    refundClaims: [],
    customer: { name: 'Guest' },
    guest: null,
    tour: { title: 'Tour', categorization: {} },
  },
};

beforeEach(() => {
  jest.clearAllMocks();
  prisma.$transaction.mockImplementation((fn) => fn(prisma));
  prisma.sale.findUnique.mockResolvedValue(sale);
  prisma.sale.count.mockResolvedValue(1);
  prisma.sale.findMany.mockResolvedValue([sale]);
  prisma.saleDispute.findFirst.mockResolvedValue(null);
  prisma.saleDispute.findMany.mockResolvedValue([]);
  prisma.agentCommissionPlan.findUnique.mockResolvedValue({ planKey: 'STANDARD' });
  prisma.commissionPayoutLine.findFirst.mockResolvedValue(null);
  prisma.commissionPayout.findMany.mockResolvedValue([]);
  prisma.commissionPayout.groupBy.mockResolvedValue([]);
  prisma.agentCommissionDeduction.findMany.mockResolvedValue([]);
  prisma.agentCommissionDeduction.groupBy.mockResolvedValue([]);
  prisma.user.findMany.mockResolvedValue([]);
});

describe('ownership dispute reassignment', () => {
  it('reassigns the sale to the claimant with a clean commission and plan pricing', async () => {
    const existingDispute = {
      id: 'dispute-1',
      status: 'UNDER_REVIEW',
      existingSaleId: 'sale-1',
      submittedByUid: 'agent-2',
      submittedByName: 'Claimant',
      existingSaleAgentUid: 'agent-1',
      existingSaleAgentName: 'Original',
    };
    prisma.saleDispute.findUnique.mockResolvedValue(existingDispute);
    prisma.sale.findUnique.mockResolvedValue({
      ...sale,
      agentUid: 'agent-1',
      agentName: 'Original',
      commissionDecision: 'FORFEITED',
      commissionForfeited: true,
      commissionDeductionWaived: true,
    });
    prisma.sale.update.mockImplementation(async ({ data }) => ({ ...sale, ...data }));
    prisma.saleDispute.update.mockImplementation(async ({ data }) => ({
      ...existingDispute,
      ...data,
    }));

    const response = res();
    await disputesController.resolveDispute(
      managerReq(
        { resolutionType: 'REASSIGNED_SALE', resolutionNote: 'Verified booking owner' },
        { id: 'dispute-1' },
      ),
      response,
      jest.fn(),
    );

    expect(prisma.sale.update).toHaveBeenCalledWith({
      where: { id: 'sale-1' },
      data: expect.objectContaining({
        agentUid: 'agent-2',
        agentName: 'Claimant',
        commissionAmount: '2.50',
        commissionSource: 'PLAN',
        commissionSetByUid: 'plan',
        commissionDecision: null,
        commissionForfeited: false,
        commissionDeductionWaived: false,
      }),
    });
    expect(prisma.saleDispute.update).toHaveBeenCalledWith({
      where: { id: 'dispute-1' },
      data: expect.objectContaining({
        status: 'RESOLVED',
        resolutionType: 'REASSIGNED_SALE',
        reassignedSaleId: 'sale-1',
      }),
    });
    const payload = response.json.mock.calls[0][0].data;
    expect(payload.dispute.status).toBe('RESOLVED');
    expect(payload.reassignedSale.agentUid).toBe('agent-2');
  });

  it('refuses reassignment when a posted payout line still covers the sale', async () => {
    prisma.saleDispute.findUnique.mockResolvedValue({
      id: 'dispute-1',
      status: 'OPEN',
      existingSaleId: 'sale-1',
      submittedByUid: 'agent-2',
      submittedByName: 'Claimant',
    });
    prisma.commissionPayoutLine.findFirst.mockResolvedValue({ id: 'line-1' });
    const next = jest.fn();

    await disputesController.resolveDispute(
      managerReq(
        { resolutionType: 'REASSIGNED_SALE', resolutionNote: 'Verified booking owner' },
        { id: 'dispute-1' },
      ),
      res(),
      next,
    );

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409 }));
    expect(prisma.sale.update).not.toHaveBeenCalled();
  });

  it('attaches dispute-in-favor details to sale list rows', async () => {
    prisma.saleDispute.findMany.mockResolvedValue([
      {
        id: 'dispute-1',
        status: 'RESOLVED',
        resolutionType: 'REASSIGNED_SALE',
        resolutionNote: 'Verified booking owner',
        resolvedAt: new Date('2026-12-17T10:30:00.000Z'),
        resolvedByUid: 'manager-1',
        resolvedByName: 'Manager',
        submittedByUid: 'agent-2',
        submittedByName: 'Claimant',
        existingSaleAgentUid: 'agent-1',
        existingSaleAgentName: 'Original',
        reassignedSaleId: 'sale-1',
      },
    ]);

    const response = res();
    await salesController.listSales(managerReq(), response, jest.fn());

    expect(prisma.saleDispute.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: 'RESOLVED',
          resolutionType: 'REASSIGNED_SALE',
          reassignedSaleId: { in: ['sale-1'] },
        }),
      }),
    );
    const row = response.json.mock.calls[0][0].data.sales[0];
    expect(row.ownershipDispute).toEqual(
      expect.objectContaining({
        id: 'dispute-1',
        awardedToName: 'Claimant',
        previousAgentName: 'Original',
        resolutionType: 'REASSIGNED_SALE',
      }),
    );
  });

  it('attaches dispute-in-favor details to the agent commission ledger', async () => {
    prisma.saleDispute.findMany.mockResolvedValue([
      {
        id: 'dispute-1',
        status: 'RESOLVED',
        resolutionType: 'REASSIGNED_SALE',
        resolutionNote: 'Verified booking owner',
        resolvedAt: new Date('2026-12-17T10:30:00.000Z'),
        resolvedByUid: 'manager-1',
        resolvedByName: 'Manager',
        submittedByUid: 'agent-2',
        submittedByName: 'Claimant',
        existingSaleAgentUid: 'agent-1',
        existingSaleAgentName: 'Original',
        reassignedSaleId: 'sale-1',
      },
    ]);

    const response = res();
    await salesController.agentCommission(
      {
        salesActor: {
          uid: 'agent-2',
          name: 'Claimant',
          email: 'claimant@example.com',
          roles: ['AGENT'],
        },
        params: { agentUid: 'agent-2' },
        query: {},
      },
      response,
      jest.fn(),
    );

    const payload = response.json.mock.calls[0][0].data;
    expect(payload.sales[0].ownershipDispute).toEqual(
      expect.objectContaining({
        awardedToName: 'Claimant',
        previousAgentName: 'Original',
      }),
    );
  });
});
