jest.mock('../../src/core/services/prismaClient', () => ({}));

const seed = require('../../scripts/seed-stays-demo');

describe('stays demo seed data', () => {
  it('contains the fourteen reference reservations with unique TRS numbers', () => {
    expect(seed.DEMO_BOOKINGS).toHaveLength(14);
    const references = seed.DEMO_BOOKINGS.map((booking) => booking.reference);
    expect(new Set(references).size).toBe(references.length);
    expect(references.every((reference) => /^TRS-\d{6}-\d{3}$/.test(reference))).toBe(true);
  });

  it('maps a new reservation to the API booking shape', () => {
    const propertyById = new Map(seed.DEMO_PROPERTIES.map((property) => [property.key, property]));
    const booking = seed.DEMO_BOOKINGS.find((row) => row.id === 'TG-S-20601');
    const data = seed.bookingData({ id: 'sup-1' }, booking, propertyById);

    expect(data).toEqual(expect.objectContaining({
      bookingNumber: 'TRS-842013-012',
      supplierId: 'sup-1',
      propertyId: 'stays-demo-p1',
      roomId: 'stays-demo-r1',
      roomName: 'Deluxe King Room',
      guestName: 'Ama Serwaa',
      guestEmail: 'ama.serwaa@example.com',
      status: 'NEW',
      paymentStatus: 'PENDING',
      amount: 2250,
      currency: 'USD',
      commissionRate: 0.15,
      platformCommission: 337.5,
      supplierPayout: 1912.5,
    }));
  });

  it('maps a cancelled reservation and its refund', () => {
    const propertyById = new Map(seed.DEMO_PROPERTIES.map((property) => [property.key, property]));
    const booking = seed.DEMO_BOOKINGS.find((row) => row.id === 'TG-S-20496');
    const data = seed.bookingData({ id: 'sup-1' }, booking, propertyById);

    expect(data).toEqual(expect.objectContaining({
      status: 'CANCELLED',
      paymentStatus: 'REFUNDED',
      refundAmount: 1400,
      countsTowardRate: true,
      cancellationReason: 'Property unavailable',
    }));
  });

  it('refuses production without the explicit opt-in', () => {
    const previous = process.env.NODE_ENV;
    const previousFlag = process.env.STAYS_DEMO_ALLOW_PRODUCTION;
    process.env.NODE_ENV = 'production';
    delete process.env.STAYS_DEMO_ALLOW_PRODUCTION;
    try {
      expect(() => seed.assertSeedAllowed()).toThrow(/Refusing to seed demo reservations/);
    } finally {
      process.env.NODE_ENV = previous;
      if (previousFlag === undefined) delete process.env.STAYS_DEMO_ALLOW_PRODUCTION;
      else process.env.STAYS_DEMO_ALLOW_PRODUCTION = previousFlag;
    }
  });
});
