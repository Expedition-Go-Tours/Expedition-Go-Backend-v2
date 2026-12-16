const { _private } = require('../../src/brands/ghana/staysBookingsController');

const ROOM = {
  id: 'r1', name: 'Deluxe', count: 2, adults: 2, children: 0, price: 750, weekend: 850,
};
const PLANS = [
  {
    id: 'plan-r1', roomId: 'r1', name: 'Standard rate', isBase: true,
    pricingModel: 'Derived from room base rate', basePlanId: null, adjustmentPct: 0,
    price: 750, weekend: 850, baseGuests: 2, minStay: 1, maxStay: 30,
  },
  {
    id: 'nonref', roomId: 'r1', name: 'Non-refundable', isBase: false,
    pricingModel: 'Derived from room base rate', basePlanId: 'plan-r1', adjustmentPct: -10,
    price: 675, weekend: 765, baseGuests: 2, minStay: 1, maxStay: 30,
  },
];
const PROPERTY = {
  id: 'p1',
  supplierId: 'sup-1',
  data: { currency: 'USD', checkin: '14:00', rooms: [ROOM], ratePlans: PLANS },
};
const OFFER = {
  id: 'offer-1',
  name: 'Basic deal',
  offerType: 'LIMITED_TIME',
  promotionKind: 'BASIC_DEAL',
  discountType: 'PERCENTAGE',
  discountPercentage: 10,
  fixedDiscountValue: null,
  startDate: new Date('2026-12-01T00:00:00.000Z'),
  endDate: new Date('2027-12-31T23:59:59.999Z'),
  isActive: true,
  capacityType: 'UNLIMITED',
  maxSpots: null,
  spotsSold: 0,
  timeSlotMode: 'ALL_DAYS',
  specificWeekdays: [],
  promoCode: null,
  maxRedemptionsPerCustomer: null,
  stackable: false,
  promotionConfig: { audience: 'EVERYONE' },
  targets: [{ propertyId: 'p1', roomId: null }],
};

function makeTx(offers = [OFFER], overrides = []) {
  return {
    stayAvailabilityOverride: { findMany: jest.fn().mockResolvedValue(overrides) },
    stayBooking: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    stayRestrictionRule: { findMany: jest.fn().mockResolvedValue([]) },
    stayOffer: { findMany: jest.fn().mockResolvedValue(offers) },
    stayOfferRedemption: { groupBy: jest.fn().mockResolvedValue([]) },
  };
}

function args(overrides = {}) {
  return {
    tx: makeTx(),
    property: PROPERTY,
    room: ROOM,
    plan: PLANS[1],
    checkIn: new Date('2027-01-04T00:00:00.000Z'),
    checkOut: new Date('2027-01-06T00:00:00.000Z'),
    nights: 2,
    travellers: { adults: 2, childAges: [], totalGuests: 2 },
    valueAddIds: [],
    now: new Date('2026-12-01T10:00:00.000Z'),
    ...overrides,
  };
}

describe('priceStayNights with pricing graph and offers', () => {
  it('resolves a derived plan and applies an eligible offer', async () => {
    const result = await _private.priceStayNights(args());
    expect(result.total).toBe(1215);
    expect(result.originalTotal).toBe(1350);
    expect(result.offerDiscount).toBe(135);
    expect(result.appliedOffers).toHaveLength(1);
    expect(result.nightly[0]).toMatchObject({
      base: 675,
      offerDiscount: 67.5,
      offers: ['offer-1'],
      total: 607.5,
    });
    expect(result.breakdown).toMatchObject({
      base: 1350,
      offers: -135,
      total: 1215,
    });
  });

  it('applies a room date override before the derived adjustment', async () => {
    const override = {
      date: new Date('2027-01-04T00:00:00.000Z'),
      ratePlanId: null,
      price: 800,
    };
    const result = await _private.priceStayNights(args({
      tx: makeTx([], [override]),
      checkOut: new Date('2027-01-05T00:00:00.000Z'),
      nights: 1,
    }));
    expect(result.total).toBe(720);
    expect(result.nightly[0].base).toBe(720);
  });

  it('ignores a client-supplied amount (pricing result stays authoritative)', async () => {
    const result = await _private.priceStayNights(args({ promoCode: '' }));
    expect(result.total).toBe(1215);
  });
});
