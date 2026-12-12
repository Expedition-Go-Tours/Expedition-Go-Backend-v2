/**
 * The single definition of "sold seats" for a special offer.
 *
 * `spotsSold` used to be a counter with nine writers, each maintaining its own
 * delta. They disagreed and the column drifted negative. These tests pin the
 * replacement: the number is computed from the bookings, under a row lock, and
 * no caller gets to add or subtract.
 */

jest.mock('../../src/core/services/prismaClient', () => ({
  booking: { findMany: jest.fn() },
  specialOffer: { update: jest.fn() },
  $queryRaw: jest.fn(),
}));

const prisma = require('../../src/core/services/prismaClient');
const {
  consumedSeats,
  lockOffer,
  syncOfferSeats,
  SEAT_HOLDING_STATUSES,
} = require('../../src/core/services/offerSeats');

function rowsFor(...travelersList) {
  return travelersList.map((travelers) => ({ travelers }));
}

beforeEach(() => {
  jest.clearAllMocks();
  prisma.$queryRaw.mockResolvedValue([
    { id: 'offer-1', capacityType: 'CAPPED', maxSpots: 10, spotsSold: 0 },
  ]);
  prisma.specialOffer.update.mockResolvedValue({});
  prisma.booking.findMany.mockResolvedValue([]);
});

describe('consumedSeats', () => {
  it('counts every traveller category a supplier defines', async () => {
    prisma.booking.findMany.mockResolvedValue(
      rowsFor({ adults: 1, seniors: 2, students: 1, youth: 1 })
    );

    await expect(consumedSeats(prisma, 'offer-1')).resolves.toBe(5);
  });

  it('ignores contact metadata that happens to be numeric', async () => {
    prisma.booking.findMany.mockResolvedValue(
      rowsFor({ adults: 2, phoneNumber: '0244123456', location: '123456' })
    );

    await expect(consumedSeats(prisma, 'offer-1')).resolves.toBe(2);
  });

  it('only counts bookings that were actually paid for and still hold a seat', async () => {
    await consumedSeats(prisma, 'offer-1');

    expect(prisma.booking.findMany).toHaveBeenCalledWith({
      where: {
        appliedOfferId: 'offer-1',
        paymentStatus: 'SUCCEEDED',
        status: { in: SEAT_HOLDING_STATUSES },
      },
      select: { travelers: true },
    });
  });

  it('treats a no-show as still holding the discounted seat', () => {
    // The seat was granted and the tour ran; releasing it would let a 20-spot
    // offer grant a 21st discount.
    expect(SEAT_HOLDING_STATUSES).toContain('NO_SHOW');
  });

  it('frees the seat of a cancelled or refunded booking', () => {
    expect(SEAT_HOLDING_STATUSES).not.toContain('CANCELLED');
    expect(SEAT_HOLDING_STATUSES).not.toContain('REFUNDED');
  });

  it('is zero for a booking with no offer', async () => {
    await expect(consumedSeats(prisma, null)).resolves.toBe(0);
    expect(prisma.booking.findMany).not.toHaveBeenCalled();
  });
});

describe('lockOffer', () => {
  it('locks the offer row so concurrent confirmations serialise', async () => {
    await lockOffer(prisma, 'offer-1');

    const sql = prisma.$queryRaw.mock.calls[0][0].join('?');
    expect(sql).toContain('FOR UPDATE');
    expect(sql).toContain('"SpecialOffer"');
  });

  it('returns null when the offer has been deleted', async () => {
    prisma.$queryRaw.mockResolvedValue([]);

    await expect(lockOffer(prisma, 'gone')).resolves.toBeNull();
  });
});

describe('syncOfferSeats', () => {
  it('writes the recounted total rather than a delta', async () => {
    prisma.booking.findMany.mockResolvedValue(rowsFor({ adults: 2 }, { adults: 1, children: 1 }));

    const result = await syncOfferSeats('offer-1', prisma);

    expect(result.seats).toBe(4);
    expect(prisma.specialOffer.update).toHaveBeenCalledWith({
      where: { id: 'offer-1' },
      data: { spotsSold: 4 },
    });
  });

  it('overwrites a drifted counter instead of adding to it', async () => {
    // The stored value is never read, which is the whole point: a counter at
    // -3 and a truth of 4 must end at 4, not at 1.
    prisma.booking.findMany.mockResolvedValue(rowsFor({ adults: 4 }));

    await syncOfferSeats('offer-1', prisma);

    expect(prisma.specialOffer.update).toHaveBeenCalledWith({
      where: { id: 'offer-1' },
      data: { spotsSold: 4 },
    });
  });

  it('hands back the locked row so callers can apply the cap', async () => {
    const result = await syncOfferSeats('offer-1', prisma);

    expect(result.offer).toEqual({
      id: 'offer-1', capacityType: 'CAPPED', maxSpots: 10, spotsSold: 0,
    });
  });

  it('does nothing for a booking with no offer', async () => {
    const result = await syncOfferSeats(null, prisma);

    expect(result).toEqual({ seats: 0, offer: null });
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.specialOffer.update).not.toHaveBeenCalled();
  });

  it('does not write when the offer was deleted mid-flight', async () => {
    prisma.$queryRaw.mockResolvedValue([]);

    await syncOfferSeats('offer-1', prisma);

    expect(prisma.specialOffer.update).not.toHaveBeenCalled();
  });
});
