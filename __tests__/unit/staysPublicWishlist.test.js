jest.mock('../../src/core/services/prismaClient', () => ({
  stayWishlistItem: {
    findMany: jest.fn(),
    upsert: jest.fn(),
    deleteMany: jest.fn(),
  },
  stayProperty: { findFirst: jest.fn() },
}));
jest.mock('../../src/core/services/stripeHelpers', () => ({
  getStripe: jest.fn(),
  createRefund: jest.fn(),
  calculateCommission: jest.fn(),
}));
jest.mock('../../src/core/services/queue', () => ({
  enqueueNotification: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../src/core/services/payments/paypalPayments', () => ({
  createOrder: jest.fn(),
  captureOrder: jest.fn(),
  readCapture: jest.fn(),
  refundCapture: jest.fn(),
  getOrder: jest.fn(),
}));
jest.mock('../../src/core/services/staysRealtime', () => ({
  emitStayEvent: jest.fn(),
}));

const prisma = require('../../src/core/services/prismaClient');
const controller = require('../../src/brands/ghana/staysPublicController');

const property = {
  id: 'prop-1',
  slug: 'the-suite',
  name: 'The Suite',
  type: 'Apartment',
  city: 'Accra',
  country: 'Ghana',
  status: 'ACTIVE',
  revision: 2,
  data: {
    photos: ['https://example.com/suite.jpg'],
    rooms: [{ id: 'room-1', adults: 2, children: 0, price: 250 }],
    ratePlans: [{ id: 'plan-1', roomId: 'room-1', price: 250 }],
    currency: 'USD',
    features: ['Wi-Fi'],
    categories: ['apartments'],
    address: '1 Test Road',
    maxGuests: 2,
    cancellationPolicy: { cancellation: 'Free cancellation', freeCancellationHours: 24 },
  },
  createdAt: new Date('2026-12-01T00:00:00.000Z'),
  updatedAt: new Date('2026-12-02T00:00:00.000Z'),
};

describe('Stays wishlist controller', () => {
  let req;
  let res;
  let next;

  beforeEach(() => {
    jest.clearAllMocks();
    req = { user: { id: 'user-1' }, params: {} };
    res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    next = jest.fn();
    prisma.stayWishlistItem.findMany.mockResolvedValue([]);
    prisma.stayWishlistItem.upsert.mockResolvedValue({ id: 'saved-1' });
    prisma.stayWishlistItem.deleteMany.mockResolvedValue({ count: 1 });
    prisma.stayProperty.findFirst.mockResolvedValue({ id: property.id });
  });

  it('returns active saved stays with the public card shape and addedAt', async () => {
    const addedAt = new Date('2026-12-03T10:00:00.000Z');
    prisma.stayWishlistItem.findMany.mockResolvedValue([{ property, addedAt }]);

    await controller.listWishlist(req, res);

    expect(prisma.stayWishlistItem.findMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', property: { status: 'ACTIVE' } },
      orderBy: { addedAt: 'desc' },
      include: { property: true },
    });
    const body = res.json.mock.calls[0][0];
    expect(body.results).toBe(1);
    expect(body.data.stays[0]).toMatchObject({
      id: 'prop-1',
      slug: 'the-suite',
      name: 'The Suite',
      city: 'Accra',
      priceUsd: 250,
      coverPhoto: 'https://example.com/suite.jpg',
      addedAt,
    });
  });

  it('adds an active property idempotently', async () => {
    req.params.propertyId = 'prop-1';

    await controller.addWishlist(req, res, next);

    expect(prisma.stayWishlistItem.upsert).toHaveBeenCalledWith({
      where: { userId_propertyId: { userId: 'user-1', propertyId: 'prop-1' } },
      create: { userId: 'user-1', propertyId: 'prop-1' },
      update: {},
    });
    expect(res.json).toHaveBeenCalledWith({
      status: 'success',
      data: { isWishlisted: true },
    });
  });

  it('rejects a property that is not live', async () => {
    req.params.propertyId = 'missing';
    prisma.stayProperty.findFirst.mockResolvedValue(null);

    await controller.addWishlist(req, res, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 404 }));
    expect(prisma.stayWishlistItem.upsert).not.toHaveBeenCalled();
  });

  it('removes a saved stay idempotently', async () => {
    req.params.propertyId = 'prop-1';

    await controller.removeWishlist(req, res);

    expect(prisma.stayWishlistItem.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', propertyId: 'prop-1' },
    });
    expect(res.json).toHaveBeenCalledWith({
      status: 'success',
      data: { isWishlisted: false },
    });
  });
});
