/**
 * A failed checkout must be recognisable from the alert alone.
 *
 * Pay-now checkouts hold a CheckoutDraft until Stripe confirms and only then
 * write a Booking, so a decline usually has no booking number. The context
 * resolver reads whichever exists and never throws into the webhook.
 */
jest.mock('../../src/core/services/prismaClient', () => ({
  booking: { findFirst: jest.fn() },
  checkoutDraft: { findUnique: jest.fn() },
}));

const prisma = require('../../src/core/services/prismaClient');
const { describePaymentContext, describeTravelers } = require('../../src/core/services/paymentContext');

const tripDate = new Date('2026-12-14T00:00:00.000Z');
const holdUntil = new Date('2026-12-12T08:47:08.660Z');

describe('describeTravelers', () => {
  it('reads the adults/children/infants counts', () => {
    expect(describeTravelers({ adults: 2, children: 1, infants: 0 })).toBe('2 adults, 1 child');
  });

  it('falls back to the seat count when the counts are missing', () => {
    expect(describeTravelers(null, 2)).toBe('2 travellers');
    expect(describeTravelers({}, 1)).toBe('1 traveller');
  });

  it('returns null when nothing can be counted', () => {
    expect(describeTravelers(null, null)).toBeNull();
  });
});

describe('describePaymentContext', () => {
  afterEach(() => jest.clearAllMocks());

  it('names the booking once it exists (a retry after materialisation)', async () => {
    prisma.booking.findFirst.mockResolvedValue({
      bookingNumber: 'TRG-21147536-2026-308',
      travelDate: tripDate,
      travelers: { adults: 2, children: 0, infants: 0 },
      tour: { title: 'Waterfalls Massage With Aburi Gardens' },
    });

    const context = await describePaymentContext('pi_1', 'draft_1');

    expect(context).toEqual({
      bookingNumber: 'TRG-21147536-2026-308',
      tourTitle: 'Waterfalls Massage With Aburi Gardens',
      tripDate,
      travelers: '2 adults',
      holdExpiresAt: null,
      draftStatus: null,
    });
    expect(prisma.checkoutDraft.findUnique).not.toHaveBeenCalled();
  });

  it('falls back to the held draft before the booking is written', async () => {
    prisma.booking.findFirst.mockResolvedValue(null);
    prisma.checkoutDraft.findUnique.mockResolvedValue({
      seats: 2,
      travelDate: tripDate,
      expiresAt: holdUntil,
      status: 'HOLDING',
      payload: { travelers: { adults: 2, children: 0, infants: 0 } },
      tour: { title: 'Waterfalls Massage With Aburi Gardens' },
    });

    const context = await describePaymentContext('pi_1', 'draft_1');

    expect(context).toEqual({
      bookingNumber: null,
      tourTitle: 'Waterfalls Massage With Aburi Gardens',
      tripDate,
      travelers: '2 adults',
      holdExpiresAt: holdUntil,
      draftStatus: 'HOLDING',
    });
  });

  it('does not advertise a hold deadline once the draft is no longer holding', async () => {
    prisma.booking.findFirst.mockResolvedValue(null);
    prisma.checkoutDraft.findUnique.mockResolvedValue({
      seats: 2,
      travelDate: tripDate,
      expiresAt: holdUntil,
      status: 'EXPIRED',
      payload: { travelers: { adults: 2 } },
      tour: { title: 'Aburi Gardens' },
    });

    const context = await describePaymentContext('pi_1', 'draft_1');

    expect(context.holdExpiresAt).toBeNull();
    expect(context.draftStatus).toBe('EXPIRED');
  });

  it('never throws when the database is unavailable', async () => {
    prisma.booking.findFirst.mockRejectedValue(new Error('db down'));
    prisma.checkoutDraft.findUnique.mockRejectedValue(new Error('db down'));
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    const context = await describePaymentContext('pi_1', 'draft_1');

    expect(context).toEqual({
      bookingNumber: null,
      tourTitle: null,
      tripDate: null,
      travelers: null,
      holdExpiresAt: null,
      draftStatus: null,
    });
    console.warn.mockRestore();
  });
});
