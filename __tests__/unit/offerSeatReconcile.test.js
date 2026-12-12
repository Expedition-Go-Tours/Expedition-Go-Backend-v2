/**
 * The nightly offer-seat tripwire.
 *
 * Every mutation recounts under the offer row lock, so drift should never
 * appear again. This job is what makes that assumption cheap to hold: if some
 * future path writes `spotsSold` without recounting, the number is repaired and
 * the code path is reported instead of being discovered by a customer.
 */

jest.mock('../../src/core/services/prismaClient', () => {
  // One set of functions shared by the base client and the transaction client:
  // the job locks and counts through `tx`, and the tests drive both.
  const booking = { findMany: jest.fn() };
  const specialOffer = { findMany: jest.fn(), update: jest.fn() };
  const $queryRaw = jest.fn();
  const tx = { booking, specialOffer, $queryRaw };
  return {
    __tx: tx,
    __queryRaw: $queryRaw,
    $transaction: jest.fn(async (fn) => fn(tx)),
    booking,
    specialOffer,
    $queryRaw,
  };
});

jest.mock('../../src/core/services/adminNotificationService', () => ({
  notifyAdmin: jest.fn(async () => {}),
}));

const prisma = require('../../src/core/services/prismaClient');
const { notifyAdmin } = require('../../src/core/services/adminNotificationService');
const { reconcileOffer, reconcileOfferSeats } = require('../../src/core/services/offerSeatReconcile');

beforeEach(() => {
  jest.clearAllMocks();
  prisma.specialOffer.findMany.mockResolvedValue([]);
  prisma.specialOffer.update.mockResolvedValue({});
  prisma.__tx.specialOffer.update.mockResolvedValue({});
  prisma.booking.findMany.mockResolvedValue([]);
  notifyAdmin.mockResolvedValue(undefined);
});

function storedOffer({ id = 'offer-1', spotsSold = 3, capacityType = 'CAPPED', maxSpots = 20 } = {}) {
  prisma.__queryRaw.mockResolvedValue([{ id, capacityType, maxSpots, spotsSold }]);
  return id;
}

describe('reconcileOffer', () => {
  it('leaves a correct count alone', async () => {
    storedOffer({ spotsSold: 2 });
    prisma.booking.findMany.mockResolvedValue([{ travelers: { adults: 2 } }]);

    const drift = await reconcileOffer('offer-1');

    expect(drift).toBeNull();
    expect(prisma.__tx.specialOffer.update).not.toHaveBeenCalled();
  });

  it('repairs a counter that has drifted negative', async () => {
    storedOffer({ spotsSold: -3 });
    prisma.booking.findMany.mockResolvedValue([{ travelers: { adults: 3 } }]);

    const drift = await reconcileOffer('offer-1');

    expect(drift).toEqual({
      id: 'offer-1',
      capacityType: 'CAPPED',
      maxSpots: 20,
      stored: -3,
      derived: 3,
    });
    expect(prisma.__tx.specialOffer.update).toHaveBeenCalledWith({
      where: { id: 'offer-1' },
      data: { spotsSold: 3 },
    });
  });

  it('skips an offer that was deleted mid-run', async () => {
    prisma.__queryRaw.mockResolvedValue([]);

    await expect(reconcileOffer('gone')).resolves.toBeNull();
    expect(prisma.__tx.specialOffer.update).not.toHaveBeenCalled();
  });
});

describe('reconcileOfferSeats', () => {
  it('reports a clean sweep without alerting', async () => {
    prisma.specialOffer.findMany.mockResolvedValue([{ id: 'offer-1', name: 'December Sale' }]);
    storedOffer({ spotsSold: 0 });

    const result = await reconcileOfferSeats();

    expect(result).toEqual({ checked: 1, repaired: [] });
    expect(notifyAdmin).not.toHaveBeenCalled();
  });

  it('names the drifted offers in the admin alert', async () => {
    prisma.specialOffer.findMany.mockResolvedValue([{ id: 'offer-1', name: 'December Sale' }]);
    storedOffer({ spotsSold: -3 });
    prisma.booking.findMany.mockResolvedValue([{ travelers: { adults: 3 } }]);

    const result = await reconcileOfferSeats();

    expect(result.checked).toBe(1);
    expect(result.repaired).toHaveLength(1);
    expect(notifyAdmin).toHaveBeenCalledWith(expect.objectContaining({
      type: 'OFFER_SEATS_DRIFT',
      message: expect.stringContaining('December Sale: -3 → 3'),
    }));
  });

  it('still repairs when the alert itself fails', async () => {
    prisma.specialOffer.findMany.mockResolvedValue([{ id: 'offer-1', name: 'December Sale' }]);
    storedOffer({ spotsSold: -3 });
    prisma.booking.findMany.mockResolvedValue([{ travelers: { adults: 3 } }]);
    notifyAdmin.mockRejectedValue(new Error('discord down'));

    const result = await reconcileOfferSeats();

    expect(result.repaired).toHaveLength(1);
    expect(prisma.__tx.specialOffer.update).toHaveBeenCalled();
  });
});
