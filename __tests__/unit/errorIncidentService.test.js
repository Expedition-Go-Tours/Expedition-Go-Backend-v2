const { recordError } = require('../../src/core/services/errorIncidentService');

jest.mock('../../src/core/services/prismaClient', () => ({
  systemError: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
}));
jest.mock('../../src/core/services/adminNotificationService', () => ({
  notifyAdmin: jest.fn().mockResolvedValue({ success: true }),
}));

const prisma = require('../../src/core/services/prismaClient');
const { notifyAdmin } = require('../../src/core/services/adminNotificationService');

const incident = {
  key: 'payment:/api/travioghana/checkout/confirm:PrismaClientValidationError:abc123',
  domain: 'payment',
  severity: 'critical',
  name: 'PrismaClientValidationError',
  message: 'Unknown argument `guest`',
  route: 'POST /api/travioghana/checkout/confirm',
  statusCode: 500,
  title: 'Customer-facing failure in a checkout / payment',
  messagePlain: 'A data-shape bug…',
  storefront: 'ghana',
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe('errorIncidentService', () => {
  it('creates the incident and notifies once on first occurrence', async () => {
    prisma.systemError.findUnique.mockResolvedValue(null);
    prisma.systemError.create.mockResolvedValue({ id: 'e1' });

    const notified = await recordError(incident);

    expect(notified).toBe(true);
    expect(prisma.systemError.create).toHaveBeenCalledTimes(1);
    expect(notifyAdmin).toHaveBeenCalledTimes(1);
    expect(notifyAdmin.mock.calls[0][0]).toMatchObject({
      type: 'SYSTEM_ALERT',
      title: incident.title,
      message: incident.messagePlain,
      storefront: 'ghana',
    });
  });

  it('bumps the count but does not re-notify a still-open incident', async () => {
    prisma.systemError.findUnique.mockResolvedValue({ id: 'e1', status: 'open', count: 5 });
    prisma.systemError.update.mockResolvedValue({});

    const notified = await recordError(incident);

    expect(notified).toBe(false);
    expect(prisma.systemError.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'e1' },
        data: expect.objectContaining({ count: { increment: 1 } }),
      }),
    );
    expect(notifyAdmin).not.toHaveBeenCalled();
  });

  it('re-notifies when a resolved/ignored incident reopens', async () => {
    prisma.systemError.findUnique.mockResolvedValue({ id: 'e1', status: 'resolved', count: 3 });
    prisma.systemError.update.mockResolvedValue({});

    const notified = await recordError(incident);

    expect(notified).toBe(true);
    expect(prisma.systemError.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'open', resolvedBy: null }),
      }),
    );
    expect(notifyAdmin).toHaveBeenCalledTimes(1);
  });

  it('never throws when the store is unavailable', async () => {
    prisma.systemError.findUnique.mockRejectedValue(new Error('db down'));
    await expect(recordError(incident)).resolves.toBe(false);
  });
});
