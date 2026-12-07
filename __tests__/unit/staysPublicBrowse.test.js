jest.mock('../../src/core/services/prismaClient', () => ({
  stayProperty: {
    findMany: jest.fn(),
    findFirst: jest.fn(),
  },
}));

const prisma = require('../../src/core/services/prismaClient');
const controller = require('../../src/brands/ghana/staysPublicBrowseController');

const NOW = new Date('2026-12-01T10:00:00.000Z');

function makeRes() {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  };
}

function row(overrides = {}) {
  return {
    id: 'sp-1',
    supplierId: 'sup-1',
    name: 'Expedition Guest House',
    type: 'Hotel',
    city: 'Accra',
    country: 'Ghana',
    status: 'ACTIVE',
    step: 10,
    data: {
      area: 'Ridge',
      region: 'Greater Accra',
      address: '1 Test Road',
      description: 'A test stay',
      photos: ['https://res.cloudinary.com/demo/photo.jpg'],
      features: ['Free Wi-Fi', { name: 'Pool' }],
      categories: ['hotels'],
      rooms: [
        {
          id: 'room-1',
          name: 'Deluxe Room',
          kind: 'Deluxe',
          count: 2,
          adults: 2,
          children: 0,
          price: 150,
        },
      ],
      ratePlans: [
        {
          id: 'plan-1',
          roomId: 'room-1',
          name: 'Flexible rate',
          price: 160,
          minStay: 1,
          maxStay: 14,
        },
      ],
      currency: 'GHS',
      maxGuests: 2,
    },
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.STAYS_GHS_PER_USD = '15.5';
});

describe('staysPublicBrowse serializer', () => {
  it('serializes the storefront fields from the builder payload', () => {
    const stay = controller._private.serializeStay(row());

    expect(stay).toMatchObject({
      id: 'sp-1',
      slug: 'sp-1',
      name: 'Expedition Guest House',
      type: 'Hotel',
      city: 'Accra',
      area: 'Ridge',
      region: 'Greater Accra',
      country: 'Ghana',
      address: '1 Test Road',
      description: 'A test stay',
      coverPhoto: 'https://res.cloudinary.com/demo/photo.jpg',
      features: ['Free Wi-Fi', 'Pool'],
      categories: ['hotels'],
      priceGhs: 160,
      priceUsd: 10.32,
      sourceCurrency: 'GHS',
      currency: 'USD',
      roomCount: 1,
      maxGuests: 2,
      rating: 0,
      reviewCount: 0,
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
    });
    expect(stay.rooms).toBeUndefined();
  });

  it('includes rooms and rate plans on the detail payload', () => {
    const stay = controller._private.serializeStay(row(), { detail: true });

    expect(stay.rooms).toHaveLength(1);
    expect(stay.rooms[0]).toMatchObject({
      id: 'room-1',
      name: 'Deluxe Room',
      kind: 'Deluxe',
      count: 2,
      adults: 2,
      priceGhs: 160,
      priceUsd: 10.32,
      ratePlans: [
        {
          id: 'plan-1',
          name: 'Flexible rate',
          priceGhs: 160,
          priceUsd: 10.32,
          minStay: 1,
          maxStay: 14,
        },
      ],
    });
  });

  it('falls back to the property price and tolerates missing photos', () => {
    const stay = controller._private.serializeStay(row({
      data: {
        pricePerNight: '29.00',
        currency: 'GHS',
      },
    }));

    expect(stay.photos).toEqual([]);
    expect(stay.coverPhoto).toBeNull();
    expect(stay.priceGhs).toBe(29);
    expect(stay.priceUsd).toBe(1.87);
    expect(stay.roomCount).toBe(0);
  });

  it('normalises a USD builder price back to GHS for the storefront bands', () => {
    const stay = controller._private.serializeStay(row({
      data: {
        pricePerNight: 100,
        currency: 'USD',
      },
    }));

    expect(stay.priceGhs).toBe(1550);
    expect(stay.priceUsd).toBe(100);
    expect(stay.sourceCurrency).toBe('USD');
  });
});

describe('staysPublicBrowse listStays', () => {
  it('queries only active properties, newest first', async () => {
    prisma.stayProperty.findMany.mockResolvedValue([
      row(),
      row({ id: 'sp-2', name: 'Second Stay', updatedAt: new Date('2026-11-30T10:00:00.000Z') }),
    ]);
    const res = makeRes();

    await controller.listStays({}, res);

    expect(prisma.stayProperty.findMany).toHaveBeenCalledWith({
      where: { status: 'ACTIVE' },
      orderBy: { updatedAt: 'desc' },
      take: 200,
    });
    expect(res.status).toHaveBeenCalledWith(200);
    const payload = res.json.mock.calls[0][0];
    expect(payload.status).toBe('success');
    expect(payload.data.currency).toBe('USD');
    expect(payload.data.total).toBe(2);
    expect(payload.data.stays.map((stay) => stay.id)).toEqual(['sp-1', 'sp-2']);
  });
});

describe('staysPublicBrowse getStay', () => {
  it('returns an active property by id', async () => {
    prisma.stayProperty.findFirst.mockResolvedValue(row());
    const res = makeRes();

    await controller.getStay({ params: { slug: 'sp-1' } }, res);

    expect(prisma.stayProperty.findFirst).toHaveBeenCalledWith({
      where: { id: 'sp-1', status: 'ACTIVE' },
    });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].data.stay.rooms).toHaveLength(1);
  });

  it('returns 404 for a missing or non-active property', async () => {
    prisma.stayProperty.findFirst.mockResolvedValue(null);
    const res = makeRes();
    const next = jest.fn();

    await controller.getStay({ params: { slug: 'draft-property' } }, res, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 404 }));
    expect(res.json).not.toHaveBeenCalled();
  });
});
