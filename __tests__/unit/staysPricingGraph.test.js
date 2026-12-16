const {
  normalizePricingData,
  planPrice,
  deriveFromPrice,
  selectStayOffers,
  applyOffersToRate,
  normalizeOfferDataInput,
} = require('../../src/brands/ghana/staysPricing');

const ROOM = {
  id: 'r1', name: 'Deluxe', kind: 'Room', count: 3, price: 750, weekend: 850, adults: 2, children: 0, checkin: '14:00',
};

function buildProperty(price = 750) {
  return normalizePricingData({
    id: 'p1',
    currency: 'USD',
    checkin: '14:00',
    rooms: [{ ...ROOM, price }],
    ratePlans: [
      {
        id: 'plan-r1', roomId: 'r1', name: 'Standard rate', isBase: true,
        pricingModel: 'Derived from room base rate', basePlanId: null, adjustmentPct: 0,
        price, weekend: 850,
      },
      {
        id: 'nonref', roomId: 'r1', name: 'Non-refundable', isBase: false,
        pricingModel: 'Derived from room base rate', basePlanId: 'plan-r1', adjustmentPct: -10,
        price: 675,
      },
    ],
  });
}

function offer(overrides = {}) {
  return {
    id: 'offer-1',
    name: 'Basic deal',
    offerType: 'LIMITED_TIME',
    promotionKind: 'BASIC_DEAL',
    discountType: 'PERCENTAGE',
    discountPercentage: 10,
    fixedDiscountValue: null,
    startDate: new Date('2026-12-01T00:00:00.000Z'),
    endDate: new Date('2026-12-31T23:59:59.999Z'),
    isActive: true,
    capacityType: 'UNLIMITED',
    maxSpots: null,
    spotsSold: 0,
    timeSlotMode: 'ALL_DAYS',
    specificWeekdays: [],
    promoCode: '',
    maxRedemptionsPerCustomer: null,
    stackable: false,
    promotionConfig: { audience: 'EVERYONE' },
    targets: [{ propertyId: 'p1', roomId: null }],
    ...overrides,
  };
}

describe('stays pricing graph', () => {
  it('propagates a room base change to base, derived plans and the from price', () => {
    const property = buildProperty();
    expect(deriveFromPrice(property)).toBe(675);
    expect(property.pricePerNight).toBe('675.00');

    const updated = normalizePricingData({
      ...property,
      rooms: [{ ...property.rooms[0], price: 800 }],
    });
    expect(updated.ratePlans.find((plan) => plan.id === 'plan-r1').price).toBe(800);
    expect(updated.ratePlans.find((plan) => plan.id === 'nonref').price).toBe(720);
    expect(updated.pricePerNight).toBe('720.00');
  });

  it('resolves weekend, room override and derived adjustment correctly', () => {
    const property = buildProperty();
    const nonref = property.ratePlans.find((plan) => plan.id === 'nonref');
    expect(planPrice(nonref, property.rooms[0], property.ratePlans)).toBe(675);
    expect(planPrice(nonref, property.rooms[0], property.ratePlans, { dateKey: '2026-12-11' })).toBe(765);
    expect(planPrice(nonref, property.rooms[0], property.ratePlans, {
      dateKey: '2026-12-07', roomOverridePrice: 800,
    })).toBe(720);
    expect(planPrice(nonref, property.rooms[0], property.ratePlans, {
      dateKey: '2026-12-07', planOverridePrice: 500,
    })).toBe(500);
  });

  it('rounds percentage adjustments to cents', () => {
    const room = { ...ROOM, price: 333.33 };
    const derived = {
      id: 'd', roomId: 'r1', pricingModel: 'Derived from room base rate', adjustmentPct: -12.5,
    };
    expect(planPrice(derived, room, [derived])).toBe(291.66);
  });
});

describe('stay special offers', () => {
  const nights = ['2026-12-07', '2026-12-08'];
  const context = { now: new Date('2026-12-01T10:00:00.000Z') };

  it('selects an eligible offer and applies it per eligible night', () => {
    const property = buildProperty();
    const room = property.rooms[0];
    const plan = property.ratePlans[0];
    const result = selectStayOffers({
      property, room, plan, checkIn: nights[0], checkOut: '2026-12-09', nights,
      ratesBeforeOffers: [750, 750],
      offers: [offer()],
      context,
    });
    expect(result.selected.map((row) => row.id)).toEqual(['offer-1']);
    expect(applyOffersToRate(750, result.selected)).toBe(675);
  });

  it('requires codes and member context, combines stackables, respects capacity', () => {
    const property = buildProperty();
    const room = property.rooms[0];
    const plan = property.ratePlans[0];
    const baseArgs = {
      property, room, plan, checkIn: nights[0], checkOut: '2026-12-09', nights,
      ratesBeforeOffers: [750, 750],
    };
    const coded = offer({ promoCode: 'WEEKEND15' });
    expect(selectStayOffers({ ...baseArgs, offers: [coded], context }).selected).toHaveLength(0);
    expect(selectStayOffers({ ...baseArgs, offers: [coded], context: { ...context, promoCode: 'weekend15' } }).selected).toHaveLength(1);

    const secret = offer({ promotionConfig: { audience: 'MEMBERS' } });
    expect(selectStayOffers({ ...baseArgs, offers: [secret], context }).selected).toHaveLength(0);
    expect(selectStayOffers({ ...baseArgs, offers: [secret], context: { ...context, audience: 'members' } }).selected).toHaveLength(1);

    const stackA = offer({ id: 'a', stackable: true, discountPercentage: 10 });
    const stackB = offer({ id: 'b', stackable: true, discountPercentage: 15 });
    const solo = offer({ id: 'c', stackable: false, discountPercentage: 20 });
    const combined = selectStayOffers({ ...baseArgs, offers: [stackA, stackB, solo], context });
    expect(combined.selected.map((row) => row.id).sort()).toEqual(['a', 'b']);
    expect(applyOffersToRate(750, combined.selected)).toBe(573.75);

    const exhausted = offer({ capacityType: 'CAPPED', maxSpots: 1, spotsSold: 1 });
    expect(selectStayOffers({ ...baseArgs, offers: [exhausted], context }).selected).toHaveLength(0);
  });

  it('normalises legacy rules and promo codes', () => {
    const normalized = normalizeOfferDataInput({
      offerType: 'EARLY_BIRD',
      promoCode: ' save10 ',
      earlyBirdAdvanceDays: 14,
      minQuantity: 3,
      promotionConfig: {},
    });
    expect(normalized.promoCode).toBe('SAVE10');
    expect(normalized.promotionConfig.bookWindow).toEqual({ mode: 'MIN_DAYS', days: 14 });
    expect(normalized.promotionConfig.minimumNights).toBe(3);
  });
});
