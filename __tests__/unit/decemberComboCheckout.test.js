const {
  HERO_TOUR_IDS,
  COMBO_DUPLICATE_DATE_MESSAGE,
} = require('../../src/brands/ghana/decemberDeals');

const [capeCoast, accraCity, shaiHills, botiFalls] = HERO_TOUR_IDS;
const EXTRA = 'extra-tour-id';
const ITEM_DATES = {
  [capeCoast]: '2026-12-20',
  [accraCity]: '2026-12-21',
  [shaiHills]: '2026-12-22',
  [botiFalls]: '2026-12-23',
  [EXTRA]: '2026-12-24',
};

const mockStripePaymentIntents = { retrieve: jest.fn(), cancel: jest.fn() };

const mockPrisma = {
  tour: { findFirst: jest.fn() },
  travioGhanaTour: { findUnique: jest.fn() },
  checkoutGroup: {
    findUnique: jest.fn(),
    findMany: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
  },
  checkoutDraft: { findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
};

jest.mock('../../src/core/services/prismaClient', () => mockPrisma);

jest.mock('../../src/core/services/availabilityCore', () => ({
  ...jest.requireActual('../../src/core/services/availabilityCore'),
  checkTourAvailability: jest.fn(),
  evaluateBookingAvailability: jest.fn(),
  resolveSlotCutoffHours: jest.fn(() => 0),
  cutoffLabel: jest.fn(() => '0 hours'),
  getTourTimezone: jest.fn(() => 'UTC'),
  zonedDateKey: jest.fn((d) => d),
  zonedTimeToUtc: jest.fn(() => new Date()),
  toDateKey: jest.fn((d) => new Date(d).toISOString().slice(0, 10)),
  cutoffAnchorUtc: jest.fn(() => new Date()),
}));

const availabilityCore = require('../../src/core/services/availabilityCore');

jest.mock('../../src/core/services/tourHelpers', () => ({
  checkTourAvailability: jest.fn(),
  calculateTourPrice: jest.fn(),
}));

const tourHelpers = require('../../src/core/services/tourHelpers');

jest.mock('../../src/core/services/bookingHelpers', () => ({
  generateBookingNumber: jest.fn(async (prefix = 'TRG') => `${prefix}-TEST`),
  validateTravelerInfo: jest.fn(() => ({ isValid: true, errors: [] })),
  isValidEmail: jest.fn(() => true),
}));

jest.mock('../../src/core/services/passengerMix', () => ({
  validatePassengerMix: jest.fn(() => ({ ok: true, errors: [] })),
}));

jest.mock('../../src/core/services/tourOptions', () => ({
  applyOption: jest.fn(() => ({ tour: null, optionScope: null, optionId: null, optionTitle: null })),
  resolveTourOption: jest.fn(() => ({ option: null })),
  optionScopeFor: jest.fn(() => null),
}));

jest.mock('../../src/core/services/stripeHelpers', () => ({
  createCustomCheckoutPaymentIntent: jest.fn(),
  calculateCommission: jest.fn(async () => ({ rate: 0.15, amount: 1, supplierPayout: 9 })),
  getStripe: jest.fn(() => ({ paymentIntents: mockStripePaymentIntents })),
  ensureStripeCustomer: jest.fn(async () => 'cus_test'),
}));

const stripeHelpers = require('../../src/core/services/stripeHelpers');

jest.mock('../../src/core/services/checkoutHold', () => ({
  acquireHold: jest.fn(),
  releaseHold: jest.fn(async () => true),
  HOLD_MINUTES: 30,
}));

const checkoutHold = require('../../src/core/services/checkoutHold');

jest.mock('../../src/core/services/payments', () => ({
  capabilities: jest.fn(),
  startComboPaypalCheckout: jest.fn(),
  captureComboAndSettlePaypal: jest.fn(),
  getComboPaypalApproval: jest.fn(),
}));

const payments = require('../../src/core/services/payments');

jest.mock('../../src/core/services/bookingConflict', () => ({
  findConflictingBooking: jest.fn(async () => null),
  resolveCheckoutConflict: jest.fn(),
}));

jest.mock('../../src/core/services/bookingEmail', () => ({
  validateEmailDomain: jest.fn(async () => ({ ok: true })),
}));

jest.mock('../../src/core/services/guestAccess', () => ({
  guestCheckoutEnabled: jest.fn(() => true),
  issueGuestAccess: jest.fn(async () => ({ token: 'guest-token' })),
  ownsGuest: jest.fn(() => false),
}));

jest.mock('../../src/core/services/clientOrigin', () => ({
  resolveAllowedClientUrl: jest.fn(() => 'http://localhost:5175'),
}));

jest.mock('../../src/core/services/getConfig', () => jest.fn(async (_key, fallback) => fallback));

jest.mock('../../src/core/services/cacheHelper', () => ({
  invalidateKeys: jest.fn(async () => {}),
  getOrSet: jest.fn(async (_k, fn) => fn()),
}));

jest.mock('../../src/core/services/comboGroupLifecycle', () => ({
  settleOrExpireStripeComboGroup: jest.fn(),
}));

const comboGroupLifecycle = require('../../src/core/services/comboGroupLifecycle');

const controller = require('../../src/brands/ghana/comboCheckoutController');
const { materializeComboGroupInTx } = require('../../src/core/services/comboCheckout');

function tourFor(id) {
  return {
    id,
    title: `Tour ${id}`,
    slug: `tour-${id}`,
    coverPhoto: 'https://img/x.jpg',
    city: 'Accra',
    country: 'Ghana',
    durationMinutes: 360,
    supplier: { name: 'Expedition-Go Tours LTD' },
    bookingAndTickets: { pickupProvided: true, pickupType: 'area', pickupAreas: [{ name: 'Accra', lat: 5.6, lng: -0.2, radiusKm: 10 }] },
  };
}

function priceFor(tour) {
  // Every tour: $100 subtotal, 20% existing December Sale -> $80 after offer.
  return { success: true, subtotal: 100, discount: 20, total: 80, currency: 'USD', appliedOffer: { id: `offer-${tour.id}`, name: 'December Sale' } };
}

function makeRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

async function callCalculate(body) {
  const req = { body, user: null };
  const res = makeRes();
  const next = jest.fn();
  await controller.calculateComboCheckout(req, res, next);
  return { res, next };
}

async function callConfirm(body, user = null) {
  const req = { body, user };
  const res = makeRes();
  const next = jest.fn();
  await controller.confirmComboBooking(req, res, next);
  return { res, next };
}

beforeEach(() => {
  jest.useFakeTimers().setSystemTime(new Date('2026-12-16T12:00:00Z'));
  jest.clearAllMocks();
  mockPrisma.tour.findFirst.mockImplementation(async ({ where }) => tourFor(where.id));
  mockPrisma.travioGhanaTour.findUnique.mockResolvedValue({ isActive: true });
  mockPrisma.checkoutGroup.findMany.mockResolvedValue([]);
  mockPrisma.checkoutGroup.create.mockImplementation(async ({ data }) => ({ id: 'group-1', ...data }));
  mockPrisma.checkoutGroup.update.mockResolvedValue({});
  mockPrisma.checkoutGroup.updateMany.mockResolvedValue({ count: 1 });
  mockStripePaymentIntents.retrieve.mockResolvedValue({
    id: 'pi_123',
    client_secret: 'cs_123',
    status: 'requires_payment_method',
  });
  mockStripePaymentIntents.cancel.mockResolvedValue({});
  stripeHelpers.getStripe.mockReturnValue({ paymentIntents: mockStripePaymentIntents });
  comboGroupLifecycle.settleOrExpireStripeComboGroup.mockResolvedValue({
    outcome: 'expired',
    groupId: 'group-1',
    released: 2,
  });
  tourHelpers.checkTourAvailability.mockResolvedValue({ available: true, availableSpots: 20 });
  tourHelpers.calculateTourPrice.mockImplementation(async (tour) => priceFor(tour));
  availabilityCore.evaluateBookingAvailability.mockResolvedValue({ ok: true });
  stripeHelpers.createCustomCheckoutPaymentIntent.mockResolvedValue({
    id: 'pi_123',
    client_secret: 'cs_123',
  });
  checkoutHold.acquireHold.mockImplementation(async ({ tourId }) => ({ draftId: `draft-${tourId}` }));
  checkoutHold.releaseHold.mockResolvedValue(true);
  payments.capabilities.mockReturnValue({
    stripe: { available: true },
    paypal: { available: false, reason: 'disabled' },
  });
  payments.startComboPaypalCheckout.mockResolvedValue({
    orderId: 'PP-ORDER-1',
    approvalUrl: 'https://www.sandbox.paypal.com/checkoutnow?token=PP-ORDER-1',
  });
  payments.captureComboAndSettlePaypal.mockResolvedValue({ ok: true, groupId: 'group-1' });
  payments.getComboPaypalApproval.mockResolvedValue({
    ok: true,
    status: 'HOLDING',
    orderStatus: 'CREATED',
    approvalUrl: 'https://www.sandbox.paypal.com/checkoutnow?token=PP-ORDER-1',
    groupId: 'group-1',
    summary: { tier: 'COMBO', amount: 160, currency: 'USD', expiresAt: null },
  });
});

afterEach(() => {
  jest.useRealTimers();
});

describe('POST /checkout/combo/calculate', () => {
  const item = (tourId) => ({
    tourId,
    travelDate: ITEM_DATES[tourId] || '2026-12-25',
    travelers: { adults: 2, children: 0, infants: 0 },
  });

  it('Combo Deal: 2 heroes get no extra combo discount', async () => {
    const { res, next } = await callCalculate({ items: [item(capeCoast), item(accraCity)] });
    expect(next).not.toHaveBeenCalled();
    const data = res.json.mock.calls[0][0].data;
    expect(data.tier.key).toBe('COMBO');
    expect(data.totals.saleDiscount).toBe(40);
    expect(data.totals.comboDiscount).toBe(0);
    expect(data.totals.total).toBe(160);
  });

  it('TravioGhana Special: 1.5% comes off the fourth chosen tour only', async () => {
    tourHelpers.calculateTourPrice.mockImplementation(async (tour) => {
      if (tour.id === EXTRA) return { success: true, subtotal: 150, discount: 50, total: 100, currency: 'USD', appliedOffer: null };
      return priceFor(tour);
    });
    const { res, next } = await callCalculate({ items: [item(capeCoast), item(accraCity), item(shaiHills), item(EXTRA)] });
    expect(next).not.toHaveBeenCalled();
    const data = res.json.mock.calls[0][0].data;
    expect(data.tier.key).toBe('SPECIAL');
    expect(data.totals.saleDiscount).toBe(110);
    expect(data.totals.comboDiscount).toBe(1.5);
    expect(data.totals.total).toBe(338.5);
    const extraItem = data.items.find((entry) => entry.tourId === EXTRA);
    expect(extraItem.pricing.comboDiscount).toBe(1.5);
    expect(extraItem.pricing.total).toBe(98.5);
    expect(data.items.find((entry) => entry.tourId === capeCoast).pricing.comboDiscount).toBe(0);
  });

  it('rejects a Special fourth tour that is not operated by Expedition-Go Tours', async () => {
    mockPrisma.tour.findFirst.mockImplementation(async ({ where }) => (
      where.id === EXTRA
        ? { ...tourFor(where.id), supplier: { name: 'Kadelo Travels' } }
        : tourFor(where.id)
    ));
    const { next } = await callCalculate({
      items: [item(capeCoast), item(accraCity), item(shaiHills), item(EXTRA)],
    });
    expect(next).toHaveBeenCalled();
    expect(next.mock.calls[0][0].statusCode).toBe(400);
    expect(next.mock.calls[0][0].message).toMatch(/Expedition-Go Tours/i);
  });

  it('TravioGhana Super Sale: December Sale prices only (no discount on the four); earns the next-tour reward instead', async () => {
    const { res, next } = await callCalculate({
      items: HERO_TOUR_IDS.map((id) => item(id)),
    });
    expect(next).not.toHaveBeenCalled();
    const data = res.json.mock.calls[0][0].data;
    expect(data.tier.key).toBe('SUPER_SALE');
    expect(data.tier.nextTourDiscountPct).toBe(3);
    expect(data.totals.saleDiscount).toBe(80);
    expect(data.totals.comboDiscount).toBe(0);
    expect(data.totals.total).toBe(320);
    const shareSum = Math.round(data.items.reduce((sum, entry) => sum + entry.pricing.comboDiscount, 0) * 100) / 100;
    expect(shareSum).toBe(0);
    expect(data.items.every((entry) => entry.pricing.total === 80)).toBe(true);
  });

  it('allows three hero tours with no fourth tour as TravioGhana Special at December Sale prices', async () => {
    const { res, next } = await callCalculate({
      items: [item(capeCoast), item(accraCity), item(shaiHills)],
    });
    expect(next).not.toHaveBeenCalled();
    const data = res.json.mock.calls[0][0].data;
    expect(data.tier.key).toBe('SPECIAL');
    expect(data.items).toHaveLength(3);
    expect(data.totals.comboDiscount).toBe(0);
    expect(data.totals.total).toBe(240);
    expect(data.items.every((entry) => entry.pricing.comboDiscount === 0)).toBe(true);
  });

  it('rejects travel dates after the December Deals expiry (10 January 2027)', async () => {
    const { next } = await callCalculate({
      items: [
        { ...item(capeCoast), travelDate: '2027-01-11' },
        item(accraCity),
      ],
    });
    expect(next).toHaveBeenCalled();
    const err = next.mock.calls[0][0];
    expect(err.statusCode).toBe(400);
    expect(err.message).toMatch(/between 1 December 2026 and 10 January 2027/i);
  });

  it('allows travel on the final day, 10 January 2027', async () => {
    const { res, next } = await callCalculate({
      items: [
        { ...item(capeCoast), travelDate: '2027-01-09' },
        { ...item(accraCity), travelDate: '2027-01-10' },
      ],
    });
    expect(next).not.toHaveBeenCalled();
    expect(res.json.mock.calls[0][0].data.totals.total).toBe(160);
  });

  it('rejects the same travel date for every tour in the combo', async () => {
    const { res, next } = await callCalculate({
      items: [
        { ...item(capeCoast), travelDate: '2026-12-20' },
        { ...item(accraCity), travelDate: '2026-12-20' },
      ],
    });
    expect(next).toHaveBeenCalled();
    const err = next.mock.calls[0][0];
    expect(err.statusCode).toBe(400);
    expect(err.message).toBe(COMBO_DUPLICATE_DATE_MESSAGE);
    expect(res.json).not.toHaveBeenCalled();
    expect(tourHelpers.checkTourAvailability).not.toHaveBeenCalled();
  });

  it('rejects a partial duplicate date across combo tours', async () => {
    const { next } = await callCalculate({
      items: [
        item(capeCoast),
        item(accraCity),
        { ...item(shaiHills), travelDate: ITEM_DATES[capeCoast] },
      ],
    });
    expect(next).toHaveBeenCalled();
    expect(next.mock.calls[0][0].statusCode).toBe(400);
  });

  it('rejects a selection after the campaign ends', async () => {
    jest.setSystemTime(new Date('2027-01-11T12:00:00Z'));
    const { next } = await callCalculate({ items: [item(capeCoast), item(accraCity)] });
    expect(next).toHaveBeenCalled();
    expect(next.mock.calls[0][0].statusCode).toBe(400);
  });
});

describe('POST /checkout/combo/confirm — shared pickup choice', () => {
  const item = (tourId) => ({
    tourId,
    travelDate: ITEM_DATES[tourId] || '2026-12-25',
    travelers: { adults: 2, children: 0, infants: 0 },
  });
  const body = (pickup, items = [item(capeCoast), item(accraCity)]) => ({
    items,
    ...(pickup !== undefined ? { pickup } : {}),
    leadTraveler: { name: 'Test User', email: 'test@example.com', phone: '+233241234567' },
  });

  it('accepts "pickup later" and stores a deferred pickup on every pickup-enabled tour', async () => {
    const { res, next } = await callConfirm(body({ pickupLater: true }));

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
    expect(mockPrisma.checkoutGroup.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ pickup: { pickupLater: true } }),
      }),
    );
    expect(checkoutHold.acquireHold).toHaveBeenCalledTimes(2);
    for (const call of checkoutHold.acquireHold.mock.calls) {
      expect(call[0].payload.pickup).toEqual({ pickupLater: true, skipValidation: true });
    }
  });

  it('rejects a Special fourth tour from another supplier before creating holds', async () => {
    mockPrisma.tour.findFirst.mockImplementation(async ({ where }) => (
      where.id === EXTRA
        ? { ...tourFor(where.id), supplier: { name: 'Kadelo Travels' } }
        : tourFor(where.id)
    ));
    const { next } = await callConfirm(
      body({ pickupLater: true }, [item(capeCoast), item(accraCity), item(shaiHills), item(EXTRA)]),
    );

    expect(next).toHaveBeenCalled();
    expect(next.mock.calls[0][0].statusCode).toBe(400);
    expect(next.mock.calls[0][0].message).toMatch(/Expedition-Go Tours/i);
    expect(mockPrisma.checkoutGroup.create).not.toHaveBeenCalled();
    expect(checkoutHold.acquireHold).not.toHaveBeenCalled();
  });

  it('confirms a three-hero Special combo with no fourth tour', async () => {
    const { res, next } = await callConfirm(
      body({ pickupLater: true }, [item(capeCoast), item(accraCity), item(shaiHills)]),
    );

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
    expect(mockPrisma.checkoutGroup.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ tier: 'SPECIAL', pickup: { pickupLater: true } }),
      }),
    );
    expect(checkoutHold.acquireHold).toHaveBeenCalledTimes(3);
    // The hold step never mints a Stripe PaymentIntent.
    expect(stripeHelpers.createCustomCheckoutPaymentIntent).not.toHaveBeenCalled();
    const data = res.json.mock.calls[0][0].data;
    expect(data.payment).toMatchObject({ provider: 'stripe', groupId: 'group-1', amount: 240 });
    expect(data.payment).not.toHaveProperty('clientSecret');
  });

  it.each([
    ['Combo Deal', [item(capeCoast), item(accraCity)], 16000, 2],
    ['TravioGhana Special', [item(capeCoast), item(accraCity), item(shaiHills)], 24000, 3],
    ['TravioGhana Super Sale', [item(capeCoast), item(accraCity), item(shaiHills), item(botiFalls)], 32000, 4],
  ])(
    'lets %s pay with no pickup location yet (defaults to pickup later)',
    async (_label, items, amountCents, holdCount) => {
      const { res, next } = await callConfirm(body(undefined, items));

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(201);
      expect(mockPrisma.checkoutGroup.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ pickup: { pickupLater: true } }),
        }),
      );
      expect(checkoutHold.acquireHold).toHaveBeenCalledTimes(holdCount);
      for (const call of checkoutHold.acquireHold.mock.calls) {
        expect(call[0].payload.pickup).toEqual({ pickupLater: true, skipValidation: true });
      }
      expect(stripeHelpers.createCustomCheckoutPaymentIntent).not.toHaveBeenCalled();
      const data = res.json.mock.calls[0][0].data;
      expect(data.payment).toMatchObject({ provider: 'stripe', groupId: 'group-1', amount: amountCents / 100 });
      expect(data.payment).not.toHaveProperty('clientSecret');
    },
  );

  it('reuses an identical unexpired HOLDING Stripe group without creating another PaymentIntent', async () => {
    const items = [item(capeCoast), item(accraCity)];
    mockPrisma.checkoutGroup.findMany.mockResolvedValue([
      {
        id: 'group-existing',
        status: 'HOLDING',
        paymentProvider: 'STRIPE',
        pickup: { pickupLater: true },
        total: 160,
        currency: 'USD',
        expiresAt: new Date('2026-12-16T12:30:00Z'),
        stripePaymentIntentId: null,
        drafts: [
          {
            id: 'draft-a',
            tourId: capeCoast,
            travelDate: new Date(`${ITEM_DATES[capeCoast]}T00:00:00Z`),
            selectedTime: null,
            optionId: null,
            status: 'HOLDING',
            payload: { travelers: { adults: 2 } },
          },
          {
            id: 'draft-b',
            tourId: accraCity,
            travelDate: new Date(`${ITEM_DATES[accraCity]}T00:00:00Z`),
            selectedTime: null,
            optionId: null,
            status: 'HOLDING',
            payload: { travelers: { adults: 2 } },
          },
        ],
      },
    ]);

    const { res, next } = await callConfirm(
      body({ pickupLater: true }, items),
      { id: 'cust-1' },
    );

    expect(next).not.toHaveBeenCalled();
    expect(mockPrisma.checkoutGroup.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          customerId: 'cust-1',
          status: 'HOLDING',
          paymentProvider: 'STRIPE',
        }),
      }),
    );
    expect(mockPrisma.checkoutGroup.findMany.mock.calls[0][0].where).not.toHaveProperty('stripePaymentIntentId');
    expect(mockPrisma.checkoutGroup.create).not.toHaveBeenCalled();
    expect(checkoutHold.acquireHold).not.toHaveBeenCalled();
    expect(stripeHelpers.getStripe).not.toHaveBeenCalled();
    expect(stripeHelpers.createCustomCheckoutPaymentIntent).not.toHaveBeenCalled();
    const payment = res.json.mock.calls[0][0].data.payment;
    expect(payment).toMatchObject({
      provider: 'stripe',
      groupId: 'group-existing',
      amount: 160,
      currency: 'USD',
    });
    expect(payment.draftIds).toEqual(['draft-a', 'draft-b']);
    expect(payment).not.toHaveProperty('clientSecret');
    expect(payment).not.toHaveProperty('paymentIntentId');
  });

  it('reuses an identical HOLDING group whose stored Stripe intent is still confirmable', async () => {
    const items = [item(capeCoast), item(accraCity)];
    stripeHelpers.getStripe.mockReturnValue({
      paymentIntents: {
        retrieve: jest.fn(async () => ({
          id: 'pi_existing',
          status: 'requires_payment_method',
          client_secret: 'cs_existing',
        })),
        cancel: jest.fn(),
      },
    });
    mockPrisma.checkoutGroup.findMany.mockResolvedValue([
      {
        id: 'group-existing',
        status: 'HOLDING',
        paymentProvider: 'STRIPE',
        pickup: { pickupLater: true },
        total: 160,
        currency: 'USD',
        expiresAt: new Date('2026-12-16T12:30:00Z'),
        stripePaymentIntentId: 'pi_existing',
        drafts: [
          {
            id: 'draft-a',
            tourId: capeCoast,
            travelDate: new Date(`${ITEM_DATES[capeCoast]}T00:00:00Z`),
            selectedTime: null,
            optionId: null,
            status: 'HOLDING',
            payload: { travelers: { adults: 2 } },
          },
          {
            id: 'draft-b',
            tourId: accraCity,
            travelDate: new Date(`${ITEM_DATES[accraCity]}T00:00:00Z`),
            selectedTime: null,
            optionId: null,
            status: 'HOLDING',
            payload: { travelers: { adults: 2 } },
          },
        ],
      },
    ]);

    const { res, next } = await callConfirm(
      body({ pickupLater: true }, items),
      { id: 'cust-1' },
    );

    expect(next).not.toHaveBeenCalled();
    expect(mockPrisma.checkoutGroup.create).not.toHaveBeenCalled();
    expect(checkoutHold.acquireHold).not.toHaveBeenCalled();
    expect(stripeHelpers.createCustomCheckoutPaymentIntent).not.toHaveBeenCalled();
    const payment = res.json.mock.calls[0][0].data.payment;
    expect(payment).toMatchObject({
      provider: 'stripe',
      groupId: 'group-existing',
      amount: 160,
    });
    expect(payment.draftIds).toEqual(['draft-a', 'draft-b']);
    expect(payment).not.toHaveProperty('clientSecret');
    expect(payment).not.toHaveProperty('paymentIntentId');
  });

  it('rejects duplicate travel dates before creating holds or payment', async () => {
    const items = [
      { ...item(capeCoast), travelDate: '2026-12-20' },
      { ...item(accraCity), travelDate: '2026-12-20' },
    ];
    const { next } = await callConfirm(body({ pickupLater: true }, items));

    expect(next).toHaveBeenCalled();
    const err = next.mock.calls[0][0];
    expect(err.statusCode).toBe(400);
    expect(err.message).toBe(COMBO_DUPLICATE_DATE_MESSAGE);
    expect(mockPrisma.checkoutGroup.create).not.toHaveBeenCalled();
    expect(checkoutHold.acquireHold).not.toHaveBeenCalled();
  });

  it('still rejects an explicitly chosen invalid pickup address', async () => {
    const pickup = {
      address: { name: 'Nowhere', address: 'Nowhere', lat: 0, lng: 0 },
    };
    const { next } = await callConfirm(body(pickup));

    expect(next).toHaveBeenCalled();
    const err = next.mock.calls[0][0];
    expect(err.statusCode).toBe(400);
    expect(err.message).toMatch(/pickup/i);
    expect(mockPrisma.checkoutGroup.create).not.toHaveBeenCalled();
    expect(checkoutHold.acquireHold).not.toHaveBeenCalled();
  });

  it('keeps validating a confirmed in-area pickup as before', async () => {
    const pickup = {
      address: { name: 'Accra', address: 'Accra, Ghana', lat: 5.6, lng: -0.2 },
    };
    const { res, next } = await callConfirm(body(pickup));

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
    expect(mockPrisma.checkoutGroup.create.mock.calls[0][0].data.pickup).toEqual(pickup);
    for (const call of checkoutHold.acquireHold.mock.calls) {
      expect(call[0].payload.pickup).toEqual({ ...pickup, skipValidation: false });
    }
  });

  it('keeps skipValidation for a confirmed out-of-zone pickup', async () => {
    const pickup = {
      address: { name: 'Kumasi', address: 'Kumasi, Ghana', lat: 6.6885, lng: -1.6244 },
      skipValidation: true,
    };
    const { res, next } = await callConfirm(body(pickup));

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
    for (const call of checkoutHold.acquireHold.mock.calls) {
      expect(call[0].payload.pickup).toEqual({ ...pickup, skipValidation: true });
    }
  });

  it('creates a PayPal order for a PayPal combo checkout without creating a Stripe PaymentIntent', async () => {
    payments.capabilities.mockReturnValue({ stripe: { available: true }, paypal: { available: true } });
    const { res, next } = await callConfirm({ ...body({ pickupLater: true }), paymentProvider: 'paypal' });

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(201);
    expect(mockPrisma.checkoutGroup.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ paymentProvider: 'PAYPAL' }),
      }),
    );
    expect(payments.startComboPaypalCheckout).toHaveBeenCalledWith(
      expect.objectContaining({
        groupId: 'group-1',
        amountMinor: 16000,
        currency: 'USD',
      }),
    );
    expect(mockPrisma.checkoutGroup.update).toHaveBeenCalledWith({
      where: { id: 'group-1' },
      data: { paymentProvider: 'PAYPAL', paypalOrderId: 'PP-ORDER-1' },
    });
    expect(checkoutHold.acquireHold).toHaveBeenCalledTimes(2);
    expect(stripeHelpers.createCustomCheckoutPaymentIntent).not.toHaveBeenCalled();
    const data = res.json.mock.calls[0][0].data;
    expect(data.payment).toMatchObject({
      provider: 'paypal',
      groupId: 'group-1',
      orderId: 'PP-ORDER-1',
      approvalUrl: 'https://www.sandbox.paypal.com/checkoutnow?token=PP-ORDER-1',
    });
  });

  it('rejects an explicit PayPal choice when PayPal is unavailable — never falls back to Stripe', async () => {
    payments.capabilities.mockReturnValue({ stripe: { available: true }, paypal: { available: false, reason: 'disabled' } });
    const { next } = await callConfirm({ ...body({ pickupLater: true }), paymentProvider: 'paypal' });

    expect(next).toHaveBeenCalled();
    const err = next.mock.calls[0][0];
    expect(err.statusCode).toBe(400);
    expect(err.message).toMatch(/PayPal is not available/i);
    expect(mockPrisma.checkoutGroup.create).not.toHaveBeenCalled();
    expect(checkoutHold.acquireHold).not.toHaveBeenCalled();
    expect(stripeHelpers.createCustomCheckoutPaymentIntent).not.toHaveBeenCalled();
  });

  it('rejects an unknown payment provider', async () => {
    const { next } = await callConfirm({ ...body({ pickupLater: true }), paymentProvider: 'klarna' });
    expect(next).toHaveBeenCalled();
    expect(next.mock.calls[0][0].statusCode).toBe(400);
    expect(next.mock.calls[0][0].message).toMatch(/Choose Stripe or PayPal/i);
    expect(mockPrisma.checkoutGroup.create).not.toHaveBeenCalled();
  });

  it('releases holds and reports an error if PayPal order creation fails — never falls back to Stripe', async () => {
    payments.capabilities.mockReturnValue({ stripe: { available: true }, paypal: { available: true } });
    payments.startComboPaypalCheckout.mockRejectedValueOnce(new Error('PayPal unavailable'));
    const { next } = await callConfirm({ ...body({ pickupLater: true }), paymentProvider: 'paypal' });

    expect(next).toHaveBeenCalled();
    expect(next.mock.calls[0][0].statusCode).toBe(502);
    expect(next.mock.calls[0][0].message).toMatch(/PayPal payment could not be started/i);
    expect(checkoutHold.acquireHold).toHaveBeenCalledTimes(2);
    expect(checkoutHold.releaseHold).toHaveBeenCalledTimes(2);
    expect(mockPrisma.checkoutGroup.update).toHaveBeenCalledWith({
      where: { id: 'group-1' },
      data: { status: 'EXPIRED' },
    });
    expect(stripeHelpers.createCustomCheckoutPaymentIntent).not.toHaveBeenCalled();
  });
});

describe('POST /checkout/combo/:groupId/payment-intent — lazy Stripe intent creation', () => {
  const STRIPE_GROUP = {
    id: 'group-1',
    customerId: 'cust-1',
    status: 'HOLDING',
    paymentProvider: 'STRIPE',
    currency: 'USD',
    total: 160,
    stripePaymentIntentId: null,
    expiresAt: new Date(Date.now() + 20 * 60 * 1000),
    drafts: [
      { id: 'draft-2', status: 'HOLDING', tourId: accraCity },
      { id: 'draft-1', status: 'HOLDING', tourId: capeCoast },
    ],
  };

  async function callCreateIntent(groupId = 'group-1') {
    const req = { params: { groupId }, body: {}, user: { id: 'cust-1' } };
    const res = makeRes();
    const next = jest.fn();
    await controller.createComboPaymentIntent(req, res, next);
    return { res, next };
  }

  it('creates the PaymentIntent lazily with a deterministic idempotency key and stores its id', async () => {
    mockPrisma.checkoutGroup.findUnique.mockResolvedValue(STRIPE_GROUP);

    const { res, next } = await callCreateIntent();

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(stripeHelpers.createCustomCheckoutPaymentIntent).toHaveBeenCalledWith({
      amount: 16000,
      currency: 'USD',
      customerId: 'cus_test',
      draftId: 'draft-1,draft-2',
      source: 'ghana',
      user: { id: 'cust-1' },
      comboGroupId: 'group-1',
      idempotencyKey: 'combo-payment-intent:group-1',
    });
    expect(mockPrisma.checkoutGroup.updateMany).toHaveBeenCalledWith({
      where: { id: 'group-1', status: 'HOLDING' },
      data: { stripePaymentIntentId: 'pi_123' },
    });
    expect(mockPrisma.checkoutGroup.update).not.toHaveBeenCalled();
    expect(res.json.mock.calls[0][0].data).toMatchObject({
      provider: 'stripe',
      groupId: 'group-1',
      paymentIntentId: 'pi_123',
      clientSecret: 'cs_123',
      amount: 160,
      currency: 'USD',
    });
  });

  it('reuses the already-stored PaymentIntent instead of creating another one', async () => {
    mockPrisma.checkoutGroup.findUnique.mockResolvedValue({
      ...STRIPE_GROUP,
      stripePaymentIntentId: 'pi_existing',
    });
    mockStripePaymentIntents.retrieve.mockResolvedValue({
      id: 'pi_existing',
      client_secret: 'cs_existing',
      status: 'requires_payment_method',
    });

    const { res, next } = await callCreateIntent();

    expect(next).not.toHaveBeenCalled();
    expect(mockStripePaymentIntents.retrieve).toHaveBeenCalledWith('pi_existing');
    expect(stripeHelpers.createCustomCheckoutPaymentIntent).not.toHaveBeenCalled();
    expect(mockPrisma.checkoutGroup.updateMany).not.toHaveBeenCalled();
    expect(res.json.mock.calls[0][0].data).toMatchObject({
      paymentIntentId: 'pi_existing',
      clientSecret: 'cs_existing',
    });
  });

  it('replaces a canceled stored PaymentIntent with a fresh idempotent one', async () => {
    mockPrisma.checkoutGroup.findUnique.mockResolvedValue({
      ...STRIPE_GROUP,
      stripePaymentIntentId: 'pi_canceled',
    });
    mockStripePaymentIntents.retrieve.mockResolvedValue({
      id: 'pi_canceled',
      client_secret: 'cs_old',
      status: 'canceled',
    });
    stripeHelpers.createCustomCheckoutPaymentIntent.mockResolvedValue({
      id: 'pi_new',
      client_secret: 'cs_new',
    });

    const { res, next } = await callCreateIntent();

    expect(next).not.toHaveBeenCalled();
    expect(stripeHelpers.createCustomCheckoutPaymentIntent).toHaveBeenCalledWith(
      expect.objectContaining({
        comboGroupId: 'group-1',
        idempotencyKey: 'combo-payment-intent:group-1:recover:pi_canceled',
      }),
    );
    expect(mockPrisma.checkoutGroup.updateMany).toHaveBeenCalledWith({
      where: { id: 'group-1', status: 'HOLDING' },
      data: { stripePaymentIntentId: 'pi_new' },
    });
    expect(res.json.mock.calls[0][0].data).toMatchObject({
      paymentIntentId: 'pi_new',
      clientSecret: 'cs_new',
    });
  });

  it('cancels the newly created intent when the hold expired while it was being created', async () => {
    mockPrisma.checkoutGroup.findUnique.mockResolvedValue(STRIPE_GROUP);
    mockPrisma.checkoutGroup.updateMany.mockResolvedValue({ count: 0 });

    const { next } = await callCreateIntent();

    expect(next).toHaveBeenCalled();
    expect(next.mock.calls[0][0].statusCode).toBe(409);
    expect(mockStripePaymentIntents.cancel).toHaveBeenCalledWith('pi_123');
  });

  it('rejects another customer\'s group without touching Stripe', async () => {
    mockPrisma.checkoutGroup.findUnique.mockResolvedValue({ ...STRIPE_GROUP, customerId: 'someone-else' });

    const { next } = await callCreateIntent();

    expect(next).toHaveBeenCalled();
    expect(next.mock.calls[0][0].statusCode).toBe(404);
    expect(stripeHelpers.createCustomCheckoutPaymentIntent).not.toHaveBeenCalled();
  });

  it('expires an elapsed hold through the lifecycle helper and refuses to create an intent', async () => {
    mockPrisma.checkoutGroup.findUnique.mockResolvedValue({
      ...STRIPE_GROUP,
      expiresAt: new Date(Date.now() - 1000),
    });

    const { next } = await callCreateIntent();

    expect(next).toHaveBeenCalled();
    expect(next.mock.calls[0][0].statusCode).toBe(409);
    expect(comboGroupLifecycle.settleOrExpireStripeComboGroup).toHaveBeenCalledWith('group-1');
    expect(stripeHelpers.createCustomCheckoutPaymentIntent).not.toHaveBeenCalled();
  });

  it('settles an already-paid expired hold instead of minting another intent', async () => {
    mockPrisma.checkoutGroup.findUnique.mockResolvedValue({
      ...STRIPE_GROUP,
      expiresAt: new Date(Date.now() - 1000),
      stripePaymentIntentId: 'pi_paid',
    });
    comboGroupLifecycle.settleOrExpireStripeComboGroup.mockResolvedValue({
      outcome: 'materialized',
      groupId: 'group-1',
      bookings: [],
    });

    const { res, next } = await callCreateIntent();

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].data).toMatchObject({
      provider: 'stripe',
      groupId: 'group-1',
      status: 'PAID',
    });
    expect(stripeHelpers.createCustomCheckoutPaymentIntent).not.toHaveBeenCalled();
  });

  it('refuses a PayPal group on the Stripe intent endpoint', async () => {
    mockPrisma.checkoutGroup.findUnique.mockResolvedValue({
      ...STRIPE_GROUP,
      paymentProvider: 'PAYPAL',
    });

    const { next } = await callCreateIntent();

    expect(next).toHaveBeenCalled();
    expect(next.mock.calls[0][0].statusCode).toBe(409);
    expect(stripeHelpers.createCustomCheckoutPaymentIntent).not.toHaveBeenCalled();
  });

  it('does not create an intent when reading a fresh Stripe hold', async () => {
    mockPrisma.checkoutGroup.findUnique.mockResolvedValue({
      ...STRIPE_GROUP,
      tier: 'COMBO',
      pickup: null,
      subtotal: 200,
      discounts: 40,
      comboDiscount: 0,
      leadTraveler: { name: 'Test User', email: 'test@example.com' },
      createdAt: new Date(),
      drafts: [
        {
          id: 'draft-1',
          tourId: 'tour-1',
          status: 'HOLDING',
          tour: { id: 'tour-1', title: 'Tour 1', slug: 'tour-1', coverPhoto: null, photos: [], city: 'Accra', country: 'Ghana' },
          travelDate: new Date('2026-12-20T00:00:00Z'),
          selectedTime: null,
          optionId: null,
          payload: { travelers: { adults: 2 } },
          pricing: { currency: 'USD', subtotal: 100, saleDiscount: 20, comboDiscountShare: 0, total: 80 },
        },
      ],
      bookings: [],
    });
    const req = { params: { groupId: 'group-1' }, body: {}, user: { id: 'cust-1' } };
    const res = makeRes();
    const next = jest.fn();

    await controller.getComboCheckoutGroup(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(stripeHelpers.createCustomCheckoutPaymentIntent).not.toHaveBeenCalled();
    expect(mockStripePaymentIntents.retrieve).not.toHaveBeenCalled();
    expect(res.json.mock.calls[0][0].data.group.payment).toBeNull();
  });
});

describe('combo PayPal group approval/capture endpoints', () => {
  const PAYPAL_GROUP = {
    id: 'group-1',
    customerId: 'cust-1',
    status: 'HOLDING',
    paymentProvider: 'PAYPAL',
    paypalOrderId: 'PP-ORDER-1',
  };

  it('returns a fresh PayPal approval link for an owned group', async () => {
    mockPrisma.checkoutGroup.findUnique.mockResolvedValue(PAYPAL_GROUP);
    const req = { params: { groupId: 'group-1' }, body: {}, user: { id: 'cust-1' } };
    const res = makeRes();
    const next = jest.fn();

    await controller.getComboPaypalApproval(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].data).toMatchObject({
      status: 'HOLDING',
      orderStatus: 'CREATED',
      approvalUrl: 'https://www.sandbox.paypal.com/checkoutnow?token=PP-ORDER-1',
      groupId: 'group-1',
    });
  });

  it('captures and settles an owned PayPal combo group', async () => {
    mockPrisma.checkoutGroup.findUnique.mockResolvedValue(PAYPAL_GROUP);
    const req = { params: {}, body: { groupId: 'group-1', orderId: 'PP-ORDER-1' }, user: { id: 'cust-1' } };
    const res = makeRes();
    const next = jest.fn();

    await controller.captureComboPaypalPayment(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(payments.captureComboAndSettlePaypal).toHaveBeenCalledWith('PP-ORDER-1', {
      customerId: 'cust-1',
      groupId: 'group-1',
    });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].data).toEqual({
      status: 'PAID',
      groupId: 'group-1',
      orderId: 'PP-ORDER-1',
    });
  });

  it('rejects capture attempts for a group owned by another customer', async () => {
    mockPrisma.checkoutGroup.findUnique.mockResolvedValue(PAYPAL_GROUP);
    const req = { params: {}, body: { groupId: 'group-1', orderId: 'PP-ORDER-1' }, user: { id: 'someone-else' } };
    const res = makeRes();
    const next = jest.fn();

    await controller.captureComboPaypalPayment(req, res, next);

    expect(next).toHaveBeenCalled();
    expect(next.mock.calls[0][0].statusCode).toBe(404);
    expect(payments.captureComboAndSettlePaypal).not.toHaveBeenCalled();
  });

  it('returns a tour photo fallback for combo payment summary thumbnails', async () => {
    mockPrisma.checkoutGroup.findUnique.mockResolvedValue({
      ...PAYPAL_GROUP,
      tier: 'COMBO',
      pickup: null,
      currency: 'USD',
      subtotal: 200,
      discounts: 40,
      comboDiscount: 0,
      total: 160,
      leadTraveler: { name: 'Test User', email: 'test@example.com' },
      expiresAt: new Date(Date.now() + 30 * 60 * 1000),
      createdAt: new Date(),
      drafts: [
        {
          tourId: 'tour-1',
          tour: {
            id: 'tour-1',
            title: 'Cape Coast Castle',
            slug: 'cape-coast',
            coverPhoto: null,
            photos: ['https://img.example/cape-coast.jpg'],
            city: 'Cape Coast',
            country: 'Ghana',
          },
          travelDate: new Date('2026-12-20T00:00:00Z'),
          selectedTime: null,
          optionId: null,
          payload: { travelers: { adults: 2 } },
          pricing: { currency: 'USD', subtotal: 100, saleDiscount: 20, comboDiscountShare: 0, total: 80 },
        },
      ],
      bookings: [],
    });
    const req = { params: { groupId: 'group-1' }, body: {}, user: { id: 'cust-1' } };
    const res = makeRes();
    const next = jest.fn();

    await controller.getComboCheckoutGroup(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.json.mock.calls[0][0].data.group.items[0].coverPhoto).toBe(
      'https://img.example/cape-coast.jpg',
    );
  });

  it('exposes PayPal payment state on the combo group read', async () => {
    mockPrisma.checkoutGroup.findUnique.mockResolvedValue({
      ...PAYPAL_GROUP,
      tier: 'COMBO',
      pickup: null,
      currency: 'USD',
      subtotal: 200,
      discounts: 40,
      comboDiscount: 0,
      total: 160,
      leadTraveler: { name: 'Test User', email: 'test@example.com' },
      expiresAt: new Date(Date.now() + 30 * 60 * 1000),
      createdAt: new Date(),
      drafts: [],
      bookings: [],
    });
    const req = { params: { groupId: 'group-1' }, body: {}, user: { id: 'cust-1' } };
    const res = makeRes();
    const next = jest.fn();

    await controller.getComboCheckoutGroup(req, res, next);

    expect(next).not.toHaveBeenCalled();
    const group = res.json.mock.calls[0][0].data.group;
    expect(group.paymentProvider).toBe('PAYPAL');
    expect(group.payment).toEqual({ provider: 'paypal', paypalOrderId: 'PP-ORDER-1' });
  });
});

describe('materializeComboGroupInTx', () => {
  function makeDraft(id, tourId, overrides = {}) {
    return {
      id,
      tourId,
      status: 'HOLDING',
      travelDate: new Date('2026-12-20T00:00:00Z'),
      selectedTime: null,
      optionId: null,
      customerId: null,
      guestName: 'Test User',
      guestEmail: 'test@example.com',
      guestPhone: '+233241234567',
      pricing: { subtotal: 100, discount: 28, total: 72, currency: 'USD', comboDiscountShare: 2.4, appliedOffer: { id: 'o1', name: 'December Sale' } },
      commissionRate: 0.15,
      platformCommission: 10,
      supplierPayout: 60,
      payload: {
        travelers: { adults: 2 },
        leadTraveler: { name: 'Test User', email: 'test@example.com', phone: '+233241234567' },
        pickup: { address: { name: 'Accra', address: 'Accra, Ghana', lat: 5.6, lng: -0.2 }, skipValidation: false },
        _source: 'GHANA',
        _bookingPrefix: 'TRG',
      },
      tour: { id: tourId, title: `Tour ${tourId}`, bookingAndTickets: { pickupType: 'area', pickupAreas: [] } },
      ...overrides,
    };
  }

  function makeTx(drafts, groupOverrides = {}) {
    return {
      checkoutGroup: {
        findUnique: jest.fn(async () => ({
          id: 'group-1',
          source: 'GHANA',
          status: 'HOLDING',
          customerId: null,
          leadTraveler: { name: 'Test User', email: 'test@example.com' },
          currency: 'USD',
          total: 144,
          drafts,
          ...groupOverrides,
        })),
        update: jest.fn(async () => ({})),
      },
      checkoutDraft: {
        update: jest.fn(async () => ({})),
        updateMany: jest.fn(async () => ({ count: drafts.length })),
      },
      bookingGuest: { create: jest.fn(async () => ({ id: 'guest-1' })) },
      booking: { create: jest.fn(async ({ data }) => ({ id: `booking-${data.tourId}`, ...data, tour: { id: data.tourId, title: `Tour ${data.tourId}`, supplierId: 'sup-1' } })) },
      $queryRawUnsafe: jest.fn(async () => [{ id: 'locked' }]),
    };
  }

  it('materializes one linked booking per draft when payment settles', async () => {
    const drafts = [makeDraft('d1', capeCoast), makeDraft('d2', accraCity)];
    const tx = makeTx(drafts);
    const result = await materializeComboGroupInTx(tx, 'group-1', { id: 'pi_123', amount: 14400, currency: 'usd' });

    expect(result.ok).toBe(true);
    expect(result.bookings).toHaveLength(2);
    expect(tx.booking.create).toHaveBeenCalledTimes(2);
    const firstData = tx.booking.create.mock.calls[0][0].data;
    expect(firstData.comboGroupId).toBe('group-1');
    expect(firstData.comboDiscount).toBe(2.4);
    expect(firstData.grossAmount).toBe(72);
    expect(firstData.stripePaymentIntentId).toBe('pi_123');
    expect(firstData.status).toBe('CONFIRMED');
    expect(tx.checkoutGroup.update).toHaveBeenCalledWith({ where: { id: 'group-1' }, data: { status: 'PAID' } });
  });

  it('issues one Super Sale next-tour reward when all four hero tours settle', async () => {
    const priced = { subtotal: 80, discount: 20, total: 80, currency: 'USD', comboDiscountShare: 0, appliedOffer: null };
    const drafts = HERO_TOUR_IDS.map((id, index) =>
      makeDraft(`d${index}`, id, { pricing: { ...priced } }),
    );
    const tx = makeTx(drafts, {
      tier: 'SUPER_SALE',
      customerId: 'cust-1',
      customer: { email: 'Buyer@Example.com' },
      total: 320,
    });
    tx.superSaleReward = { create: jest.fn(async ({ data }) => ({ id: 'reward-1', ...data })) };

    const result = await materializeComboGroupInTx(tx, 'group-1', { id: 'pi_123', amount: 32000, currency: 'usd' });
    expect(result.ok).toBe(true);
    expect(tx.superSaleReward.create).toHaveBeenCalledWith({
      data: {
        email: 'buyer@example.com',
        customerId: 'cust-1',
        sourceGroupId: 'group-1',
        discountPercent: 3,
        status: 'ACTIVE',
        expiresAt: new Date('2027-01-10T23:59:59.999Z'),
      },
    });
  });

  it('records PayPal references on each booking when a combo settles via PayPal', async () => {
    const drafts = [makeDraft('d1', capeCoast), makeDraft('d2', accraCity)];
    const tx = makeTx(drafts);
    const result = await materializeComboGroupInTx(tx, 'group-1', {
      id: null,
      amount: 14400,
      currency: 'usd',
      provider: 'PAYPAL',
      orderId: 'PP-ORDER-1',
      captureId: 'CAP-1',
    });

    expect(result.ok).toBe(true);
    expect(tx.booking.create).toHaveBeenCalledTimes(2);
    const firstData = tx.booking.create.mock.calls[0][0].data;
    expect(firstData.paymentProvider).toBe('PAYPAL');
    expect(firstData.paypalOrderId).toBe('PP-ORDER-1');
    expect(firstData.paypalCaptureId).toBe('CAP-1');
    expect(firstData.stripePaymentIntentId).toBeUndefined();
  });

  it('refunds the group (no bookings) when a tour is oversold at settlement', async () => {
    const drafts = [makeDraft('d1', capeCoast), makeDraft('d2', accraCity)];
    const tx = makeTx(drafts);
    availabilityCore.evaluateBookingAvailability.mockResolvedValueOnce({ ok: false, reason: 'Sold out' });

    const result = await materializeComboGroupInTx(tx, 'group-1', { id: 'pi_123', amount: 14400, currency: 'usd' });

    expect(result.ok).toBe(false);
    expect(result.oversold).toBe(true);
    expect(tx.booking.create).not.toHaveBeenCalled();
    expect(tx.checkoutGroup.update).toHaveBeenCalledWith({ where: { id: 'group-1' }, data: { status: 'REFUNDED' } });
  });

  it('rejects a PaymentIntent amount that does not match the frozen drafts', async () => {
    const drafts = [makeDraft('d1', capeCoast), makeDraft('d2', accraCity)];
    const tx = makeTx(drafts);
    await expect(
      materializeComboGroupInTx(tx, 'group-1', { id: 'pi_123', amount: 999, currency: 'usd' }),
    ).rejects.toThrow(/amount mismatch/i);
    expect(tx.booking.create).not.toHaveBeenCalled();
  });

  it('is a no-op for a group that is not HOLDING', async () => {
    const drafts = [makeDraft('d1', capeCoast)];
    const tx = makeTx(drafts, { status: 'PAID' });
    const result = await materializeComboGroupInTx(tx, 'group-1', { id: 'pi_123', amount: 7200, currency: 'usd' });
    expect(result).toBeNull();
    expect(tx.booking.create).not.toHaveBeenCalled();
  });
});
