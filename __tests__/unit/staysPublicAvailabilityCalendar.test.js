jest.mock('../../src/core/services/prismaClient', () => ({
  stayProperty: { findFirst: jest.fn() },
  stayAvailabilityOverride: { findMany: jest.fn() },
  stayRestrictionRule: { findMany: jest.fn() },
  stayBooking: { findMany: jest.fn() },
  stayWishlistItem: { findMany: jest.fn() },
  $queryRawUnsafe: jest.fn(),
  $transaction: jest.fn(),
}));
jest.mock('../../src/core/services/queue', () => ({
  enqueueEvent: jest.fn(() => Promise.resolve()),
  enqueueEmail: jest.fn(() => Promise.resolve()),
  enqueueNotification: jest.fn(() => Promise.resolve()),
  isRedisAvailable: jest.fn(() => Promise.resolve(false)),
}));
jest.mock('../../src/core/services/staysRealtime', () => ({ emitStayEvent: jest.fn() }));

const prisma = require('../../src/core/services/prismaClient');
const controller = require('../../src/brands/ghana/staysPublicController');

function makeRes() {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  };
}

function propertyRow(overrides = {}) {
  return {
    id: 'prop-1',
    slug: 'live-property',
    name: 'Live Property',
    status: 'ACTIVE',
    data: {
      currency: 'USD',
      rooms: [{
        id: 'r1',
        name: 'Standard Room',
        count: 2,
        adults: 2,
        children: 0,
        price: 100,
      }],
      ratePlans: [{
        id: 'plan-r1',
        roomId: 'r1',
        name: 'Standard rate',
        price: 100,
      }],
    },
    ...overrides,
  };
}

describe('public stays availability calendar controller', () => {
  let req;
  let res;
  let next;

  beforeEach(() => {
    jest.clearAllMocks();
    req = {
      params: { slug: 'live-property' },
      query: {
        from: '2027-03-10',
        to: '2027-03-12',
        adults: '2',
        children: '0',
        rooms: '1',
      },
    };
    res = makeRes();
    next = jest.fn();
    prisma.stayProperty.findFirst.mockResolvedValue(propertyRow());
    prisma.stayAvailabilityOverride.findMany.mockResolvedValue([]);
    prisma.stayRestrictionRule.findMany.mockResolvedValue([]);
    prisma.stayBooking.findMany.mockResolvedValue([]);
  });

  it('returns per-day room availability for the requested range', async () => {
    await controller.getAvailabilityCalendar(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    const payload = res.json.mock.calls[0][0];
    expect(payload.data).toMatchObject({
      propertyId: 'prop-1',
      slug: 'live-property',
      from: '2027-03-10',
      to: '2027-03-12',
      currency: 'USD',
    });
    expect(payload.data.days).toHaveLength(3);
    expect(payload.data.days[0]).toMatchObject({
      date: '2027-03-10',
      status: 'available',
      availableRooms: 2,
      totalRooms: 2,
    });
  });

  it('subtracts active bookings and honours closed overrides', async () => {
    prisma.stayBooking.findMany.mockResolvedValue([
      {
        roomId: 'r1',
        ratePlanId: 'plan-r1',
        checkIn: new Date('2027-03-10T00:00:00.000Z'),
        checkOut: new Date('2027-03-11T00:00:00.000Z'),
        status: 'CONFIRMED',
      },
      {
        roomId: 'r1',
        ratePlanId: 'plan-r1',
        checkIn: new Date('2027-03-11T00:00:00.000Z'),
        checkOut: new Date('2027-03-12T00:00:00.000Z'),
        status: 'CONFIRMED',
      },
    ]);
    prisma.stayAvailabilityOverride.findMany.mockResolvedValue([
      {
        roomId: 'r1',
        ratePlanId: '',
        date: new Date('2027-03-12T00:00:00.000Z'),
        count: null,
        closed: true,
        minStay: null,
        maxStay: null,
        closedArrival: false,
        closedDeparture: false,
      },
    ]);

    await controller.getAvailabilityCalendar(req, res, next);

    const days = res.json.mock.calls[0][0].data.days;
    expect(days[0]).toMatchObject({ status: 'limited', availableRooms: 1 });
    expect(days[1]).toMatchObject({ status: 'limited', availableRooms: 1 });
    expect(days[2]).toMatchObject({ status: 'closed', availableRooms: 0, closed: true });
  });

  it('rejects invalid and oversized ranges', async () => {
    req.query = { from: '2027-03-12', to: '2027-03-10', adults: '2' };
    await controller.getAvailabilityCalendar(req, res, next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));

    next.mockClear();
    req.query = { from: '2027-01-01', to: '2027-06-30', adults: '2' };
    await controller.getAvailabilityCalendar(req, res, next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({
      statusCode: 400,
      message: expect.stringContaining('93 days'),
    }));
  });

  it('returns a clean 404 when the property is not public', async () => {
    prisma.stayProperty.findFirst.mockResolvedValue(null);
    await controller.getAvailabilityCalendar(req, res, next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 404 }));
  });

  it('publishes builder facilities as public property features', async () => {
    const row = propertyRow();
    row.data.facilities = ['Free WiFi', 'Air conditioning', { name: 'Pool' }, ''];
    prisma.stayProperty.findFirst.mockResolvedValue(row);
    req = { params: { slug: 'live-property' } };

    await controller.getStay(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.json.mock.calls[0][0].data.stay.features).toEqual([
      'Free WiFi',
      'Air conditioning',
      'Pool',
    ]);
  });
});
