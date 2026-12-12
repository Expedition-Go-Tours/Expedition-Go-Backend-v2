/**
 * Name the booking (or held checkout) behind a payment intent.
 *
 * The decline alert used to show "Booking # —" for every online checkout: the
 * webhook only had the PaymentIntent, and a pay-now checkout holds a
 * CheckoutDraft until Stripe confirms — the Booking row does not exist yet.
 * Support then had an amount and an email and nothing else.
 *
 * Resolve the booking first (a retry after materialisation does exist), then
 * fall back to the draft, whose id travels in `metadata.bookingIds`. Both give
 * the tour, the travel date and the travellers, which is enough to recognise
 * the sale and to know whether the seats are still held.
 *
 * Never throws: a missing description must not suppress the alert.
 */

const prisma = require('./prismaClient');

/** "2 adults, 1 child" from the `travelers` JSON both drafts and bookings use. */
function describeTravelers(counts, fallbackSeats = null) {
  const label = (n, singular, plural) => `${n} ${n === 1 ? singular : plural}`;

  if (counts && typeof counts === 'object' && !Array.isArray(counts)) {
    const parts = [];
    if (Number(counts.adults) > 0) parts.push(label(Number(counts.adults), 'adult', 'adults'));
    if (Number(counts.children) > 0) parts.push(label(Number(counts.children), 'child', 'children'));
    if (Number(counts.infants) > 0) parts.push(label(Number(counts.infants), 'infant', 'infants'));
    if (parts.length > 0) return parts.join(', ');
  }

  const seats = Number(fallbackSeats);
  if (seats > 0) return `${seats} traveller${seats === 1 ? '' : 's'}`;
  return null;
}

/**
 * @param {string} paymentIntentId
 * @param {string|null} draftId - `metadata.bookingIds` from the PaymentIntent
 * @returns {Promise<{bookingNumber: string|null, tourTitle: string|null,
 *   tripDate: Date|null, travelers: string|null, holdExpiresAt: Date|null,
 *   draftStatus: string|null}>}
 */
async function describePaymentContext(paymentIntentId, draftId = null) {
  const context = {
    bookingNumber: null,
    tourTitle: null,
    tripDate: null,
    travelers: null,
    holdExpiresAt: null,
    draftStatus: null,
  };

  if (paymentIntentId) {
    try {
      const booking = await prisma.booking.findFirst({
        where: { stripePaymentIntentId: paymentIntentId },
        select: {
          bookingNumber: true,
          travelDate: true,
          travelers: true,
          tour: { select: { title: true } },
        },
      });
      if (booking) {
        context.bookingNumber = booking.bookingNumber || null;
        context.tourTitle = booking.tour?.title || null;
        context.tripDate = booking.travelDate || null;
        context.travelers = describeTravelers(booking.travelers);
        return context;
      }
    } catch (err) {
      console.warn('[paymentContext] booking lookup failed:', err.message);
    }
  }

  if (draftId) {
    try {
      const draft = await prisma.checkoutDraft.findUnique({
        where: { id: draftId },
        select: {
          seats: true,
          travelDate: true,
          expiresAt: true,
          status: true,
          payload: true,
          tour: { select: { title: true } },
        },
      });
      if (draft) {
        const travelers = draft.payload && draft.payload.travelers;
        context.tourTitle = draft.tour?.title || null;
        context.tripDate = draft.travelDate || null;
        context.travelers = describeTravelers(travelers, draft.seats);
        context.draftStatus = draft.status || null;
        // Only a live hold has a deadline worth acting on.
        context.holdExpiresAt = draft.status === 'HOLDING' ? draft.expiresAt || null : null;
      }
    } catch (err) {
      console.warn('[paymentContext] draft lookup failed:', err.message);
    }
  }

  return context;
}

module.exports = { describePaymentContext, describeTravelers };
