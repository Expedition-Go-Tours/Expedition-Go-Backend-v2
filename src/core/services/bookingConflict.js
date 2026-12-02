/**
 * Cross-identity booking conflict detection.
 *
 * A booking made while signed in and a booking made as a guest used to be
 * invisible to each other: the account query filtered on `customerId`, and the
 * guest query filtered on `customerId: null` plus the lead email. The same
 * person could therefore hold two active bookings for the same slot.
 *
 * This helper treats the contact email as the bridge between the two forms:
 *
 *   account booking  → customerId, or customer.email
 *   guest booking    → BookingGuest.email / leadTravelerEmail, origin MARKETPLACE
 *
 * Only active statuses are considered. Different emails, dates or slots remain
 * separate bookings.
 */
const prisma = require('./prismaClient');
const { emailVariants } = require('./bookingEmail');
const { claimGuestBookings } = require('./guestBookingClaim');

const ACTIVE_STATUSES = ['PENDING', 'CONFIRMED'];

function conflictScopes({ customerId, emails = [] }) {
  const scopes = [];

  if (customerId) scopes.push({ customerId });

  const variants = [...new Set(emails.flatMap((email) => emailVariants(email)).filter(Boolean))];
  if (variants.length > 0) {
    scopes.push({
      customerId: null,
      origin: 'MARKETPLACE',
      OR: [
        { leadTravelerEmail: { in: variants, mode: 'insensitive' } },
        { guest: { email: { in: variants, mode: 'insensitive' } } },
      ],
    });
    scopes.push({
      customer: {
        email: { in: variants, mode: 'insensitive' },
        emailVerified: true,
      },
    });
  }

  return scopes;
}

/**
 * Find an active booking for the same tour/date/slot that belongs to this
 * account or to any of the supplied contact emails.
 *
 * @param {object} args
 * @param {string} [args.customerId]
 * @param {string[]} [args.emails]
 * @param {string} args.tourId
 * @param {string|Date} args.travelDate
 * @param {string|null} [args.selectedTime]
 * @param {string} [args.excludeId]
 * @param {object} [args.db] Prisma client or transaction client
 */
async function findConflictingBooking({
  customerId,
  emails = [],
  tourId,
  travelDate,
  selectedTime = null,
  excludeId = null,
  db = prisma,
}) {
  const scopes = conflictScopes({ customerId, emails });
  if (scopes.length === 0) return null;

  const where = {
    tourId,
    travelDate: new Date(travelDate),
    ...(selectedTime ? { selectedTime } : {}),
    status: { in: ACTIVE_STATUSES },
    OR: scopes,
  };
  if (excludeId) where.NOT = { id: excludeId };

  return db.booking.findFirst({
    where,
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      bookingNumber: true,
      status: true,
      paymentStatus: true,
      customerId: true,
      guestId: true,
      leadTravelerEmail: true,
      customer: { select: { email: true } },
      guest: { select: { email: true } },
    },
  });
}

function sameContact(existing, emails) {
  const variants = new Set(emails.flatMap((email) => emailVariants(email)).filter(Boolean));
  if (variants.size === 0) return false;
  const contacts = [existing.leadTravelerEmail, existing.guest?.email, existing.customer?.email]
    .flatMap((value) => emailVariants(value));
  return contacts.some((value) => variants.has(value));
}

/**
 * Turn a conflict into a user-facing message, claiming a matching guest
 * booking when the account's email is verified. Claiming is the approved
 * "recommended" behaviour: it makes the paid guest booking visible instead of
 * leaving the customer with two records.
 */
async function resolveCheckoutConflict({ existing, user = null, emails = [] }) {
  const reference = existing.bookingNumber;
  const statusLabel = String(existing.status || 'active').toLowerCase();
  const isGuestBooking = !existing.customerId;
  const contactMatches = sameContact(existing, emails);

  if (isGuestBooking && user?.id && user.emailVerified && contactMatches) {
    try {
      await claimGuestBookings(user, [existing.id]);
      return {
        claimed: true,
        message: `Booking ${reference} already exists under this email and has been added to your account.`,
      };
    } catch {
      // Claim failed (race, verification changed, etc.) — still block the
      // duplicate rather than create a second booking.
    }
  }

  if (user?.id && existing.customerId === user.id) {
    return {
      claimed: false,
      message: `You already have a ${statusLabel} booking (${reference}) for this tour on this date.`,
    };
  }

  if (isGuestBooking && user?.id && contactMatches && !user.emailVerified) {
    return {
      claimed: false,
      message: `Booking ${reference} already exists under this email. Verify your email to add it to your account.`,
    };
  }

  if (isGuestBooking) {
    return {
      claimed: false,
      message: `Booking ${reference} already exists for this tour on this date. Sign in with that email to manage it.`,
    };
  }

  return {
    claimed: false,
    message: `This email already has a ${statusLabel} booking (${reference}) for this tour on this date.`,
  };
}

module.exports = {
  ACTIVE_STATUSES,
  conflictScopes,
  findConflictingBooking,
  resolveCheckoutConflict,
};
