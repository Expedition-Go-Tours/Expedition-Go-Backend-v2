/**
 * Nightly tripwire for `spotsSold`.
 *
 * Every mutation now recounts the offer from its bookings, under a row lock, so
 * the column should never drift again. This job exists for the paths that do
 * not go through that code: a manual SQL fix, a script, a future endpoint that
 * writes the column directly. Without it, the next such path is discovered by a
 * customer hitting a sold-out offer that is not sold out.
 *
 * It repairs as well as reports — the recount is authoritative, so a drifted
 * row is stale by definition and needs no human decision. The alert is about the
 * code path that produced it, not about the number.
 *
 * Runs daily rather than on the sweep cadence on purpose: a repair loop every
 * few minutes would paper over a regression before anyone could see it.
 */

const prisma = require('./prismaClient');
const { consumedSeats, lockOffer } = require('./offerSeats');

/**
 * Recount one offer inside a transaction that holds its row lock, so a sale
 * landing at the same moment cannot be overwritten by a stale count.
 *
 * @returns {Promise<{id, name, capacityType, maxSpots, stored, derived}|null>}
 *   the drift that was repaired, or null when the stored count was already right.
 */
async function reconcileOffer(offerId) {
  return prisma.$transaction(async (tx) => {
    const offer = await lockOffer(tx, offerId);
    if (!offer) return null;

    const derived = await consumedSeats(tx, offerId);
    if (derived === offer.spotsSold) return null;

    await tx.specialOffer.update({
      where: { id: offerId },
      data: { spotsSold: derived },
    });

    return {
      id: offerId,
      capacityType: offer.capacityType,
      maxSpots: offer.maxSpots,
      stored: offer.spotsSold,
      derived,
    };
  });
}

/**
 * Recount every offer. Called by the queue scheduler once a day.
 *
 * @param {object} [options]
 * @param {boolean} [options.notify] alert admins when drift was found
 * @returns {Promise<{checked: number, repaired: object[]}>}
 */
async function reconcileOfferSeats({ notify = true } = {}) {
  const offers = await prisma.specialOffer.findMany({
    select: { id: true, name: true },
    orderBy: { name: 'asc' },
  });

  const repairs = [];
  for (const offer of offers) {
    const drift = await reconcileOffer(offer.id);
    if (drift) repairs.push({ ...drift, name: offer.name });
  }

  if (repairs.length === 0) {
    console.log(`[OfferSeats] ${offers.length} offer(s) checked, no drift`);
    return { checked: offers.length, repaired: [] };
  }

  const summary = repairs
    .map((r) => `${r.name}: ${r.stored} → ${r.derived}`)
    .join('; ');

  console.warn(`[OfferSeats] Repaired ${repairs.length} drifted offer(s): ${summary}`);

  if (notify) {
    // Best-effort: a failed alert must not fail the repair that already ran.
    const { notifyAdmin } = require('./adminNotificationService');
    await notifyAdmin({
      type: 'OFFER_SEATS_DRIFT',
      title: 'Special offer seat counts had drifted',
      message: `Recounted ${repairs.length} offer(s) from their bookings: ${summary}. `
        + 'The numbers are correct now — this alert is about whatever wrote them, '
        + 'because every mutation should have recounted under the offer row lock.',
      data: { repairs },
    }).catch((err) => console.error('[OfferSeats] Drift alert failed:', err.message));
  }

  return { checked: offers.length, repaired: repairs };
}

module.exports = { reconcileOffer, reconcileOfferSeats };
