const { HERO_TOUR_IDS } = require('../../src/brands/ghana/decemberDeals');

const [capeCoast, accraCity, shaiHills, botiFalls] = HERO_TOUR_IDS;
const EXTRA = 'extra-tour-id';

const mockPrisma = {
  tour: { findFirst: jest.fn() },
  travioGhanaTour: { findUnique: jest.fn() },
  checkoutGroup: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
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
  getStripe: jest.fn(() => ({ paymentIntents: { retrieve: jest.fn(), cancel: jest.fn() } })),
  ensureStripeCustomer: jest.fn(async () => null),
}));

const stripeHelpers = require('../../src/core/services/stripeHelpers');

jest.mock('../../src/core/services/checkoutHold', () => ({
  acquireHold: jest.fn(),
  releaseHold: jest.fn(async () => true),
  HOLD_MINUTES: 30,
}));

const checkoutHold = require('../../src/core/services/checkoutHold');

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

async function callConfirm(body) {
  const req = { body, user: null };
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
  mockPrisma.checkoutGroup.create.mockImplementation(async ({ data }) => ({ id: 'group-1', ...data }));
  mockPrisma.checkoutGroup.update.mockResolvedValue({});
  tourHelpers.checkTourAvailability.mockResolvedValue({ available: true, availableSpots: 20 });
  tourHelpers.calculateTourPrice.mockImplementation(async (tour) => priceFor(tour));
  availabilityCore.evaluateBookingAvailability.mockResolvedValue({ ok: true });
  stripeHelpers.createCustomCheckoutPaymentIntent.mockResolvedValue({
    id: 'pi_123',
    client_secret: 'cs_123',
  });
  checkoutHold.acquireHold.mockImplementation(async ({ tourId }) => ({ draftId: `draft-${tourId}` }));
});

afterEach(() => {
  jest.useRealTimers();
});

describe('POST /checkout/combo/calculate', () => {
  const item = (tourId) => ({
    tourId,
    travelDate: '2026-12-20',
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
        { ...item(capeCoast), travelDate: '2027-01-10' },
        { ...item(accraCity), travelDate: '2027-01-10' },
      ],
    });
    expect(next).not.toHaveBeenCalled();
    expect(res.json.mock.calls[0][0].data.totals.total).toBe(160);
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
    travelDate: '2026-12-20',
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
    expect(stripeHelpers.createCustomCheckoutPaymentIntent).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 24000 }),
    );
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
      expect(stripeHelpers.createCustomCheckoutPaymentIntent).toHaveBeenCalledWith(
        expect.objectContaining({ amount: amountCents }),
      );
    },
  );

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
