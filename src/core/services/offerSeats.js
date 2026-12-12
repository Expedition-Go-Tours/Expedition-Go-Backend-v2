/**
 * Seats sold against a SpecialOffer, derived from the bookings themselves.
 *
 * `spotsSold` used to be maintained by nine separate increment/decrement sites,
 * each deciding for itself when a seat is consumed. They disagreed: payment
 * incremented only when `paymentStatus` became SUCCEEDED, while every cancel
 * decremented — including bookings that were never paid for — and two sites
 * decremented `travelerCount(...) || 1`. The column drifted (7 of 19 offers
 * disagreed with their own bookings; the stored total was -5 where the true
 * count was 3) and nothing failed to say so.
 *
 * The fix is to stop maintaining a delta. Every mutation calls syncOfferSeats()
 * inside its transaction, which locks the offer row, counts the live bookings
 * and writes the result. There is no delta left to get wrong. A site that
 * forgets to call it is caught by the nightly reconcile, not by a customer.
 */

const prisma = require('./prismaClient');
const { travelerCount } = require('./availabilityCore');

/**
 * Statuses that still hold the seat they were sold.
 *
 * NO_SHOW counts: the discounted seat was granted and the tour ran, so
 * releasing it would let a 20-spot offer grant a 21st discount. CANCELLED and
 * REFUNDED release, because the seat is genuinely free to resell — whatever
 * happened to the money.
 */
const SEAT_HOLDING_STATUSES = ['PENDING', 'CONFIRMED', 'COMPLETED', 'NO_SHOW'];

/**
 * Seats actually sold against an offer, counted from bookings.
 *
 * Summed with the same `travelerCount` that decided what to charge, so the
 * offer counter and the booking can never use different notions of a traveller.
 * Deliberately not expressed in SQL: a second implementation of the headcount
 * rule is what drifted the column in the first place.
 */
async function consumedSeats(client, offerId) {
  if (!offerId) return 0;

  const rows = await client.booking.findMany({
    where: {
      appliedOfferId: offerId,
      paymentStatus: 'SUCCEEDED',
      status: { in: SEAT_HOLDING_STATUSES },
    },
    select: { travelers: true },
  });

  return rows.reduce((total, row) => total + travelerCount(row.travelers), 0);
}

/**
 * Lock the offer row for the rest of the transaction.
 *
 * This replaces the atomicity the old `UPDATE ... WHERE "spotsSold" + n <=
 * "maxSpots"` guard got for free from being a single statement: two payments for
 * the last spot now queue on this row instead of each counting from its own
 * snapshot and both writing "19 sold".
 *
 * Returns the current stored count alongside the cap, so a caller that only
 * wants to repair a drift can compare under the same lock the writers use.
 *
 * Lock order matters. Every caller writes its Booking row first and takes this
 * lock second. A caller that took the offer lock before rewriting bookings could
 * deadlock against a confirmation waiting on a booking row.
 */
async function lockOffer(client, offerId) {
  const rows = await client.$queryRaw`
    SELECT id, "capacityType", "maxSpots", "spotsSold"
    FROM "SpecialOffer"
    WHERE id = ${offerId}
    FOR UPDATE
  `;
  return rows[0] || null;
}

/**
 * Recompute and store the seats sold for one offer.
 *
 * Must run inside the caller's transaction, after the booking row it is
 * reacting to has been written, so the count includes that change.
 *
 * @returns {Promise<{seats: number, offer: object|null}>} the row that was
 *   locked (callers need `capacityType`/`maxSpots` for the cap check) and the
 *   seat count that was written.
 */
async function syncOfferSeats(offerId, client = prisma) {
  if (!offerId) return { seats: 0, offer: null };

  const offer = await lockOffer(client, offerId);
  // Deleted mid-flight: nothing to reconcile against.
  if (!offer) return { seats: 0, offer: null };

  const seats = await consumedSeats(client, offerId);
  await client.specialOffer.update({
    where: { id: offerId },
    data: { spotsSold: seats },
  });

  return { seats, offer };
}

module.exports = {
  SEAT_HOLDING_STATUSES,
  consumedSeats,
  lockOffer,
  syncOfferSeats,
};
