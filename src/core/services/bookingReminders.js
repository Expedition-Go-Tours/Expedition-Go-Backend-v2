/**
 * Booking reminder scheduler — plans and dispatches time-based booking emails.
 *
 * Two phases (both idempotent, both safe to re-run):
 *   1. planBookingReminders()  — scans eligible bookings and upserts BookingReminder
 *      rows (unique [bookingId, type]), so every reminder is planned exactly once.
 *   2. dispatchDueReminders()  — finds planned reminders whose scheduledFor has
 *      arrived, sends the email via the queue, then marks them SENT / FAILED.
 *
 * Types planned:
 *   PAYMENT_DUE_24H          — reserve-now-pay-later, still unpaid: remind customer
 *                              that the card will be charged (a lead before the
 *                              deferred charge; see payLaterCharge.js).
 *   BOOKING_24H              — confirmed upcoming booking: customer reminder.
 *   SUPPLIER_BOOKING_24H     — confirmed upcoming booking: supplier reminder.
 *   PICKUP_LOCATION_REQUIRED — tour offers pickup but no location chosen yet:
 *                              remind the customer to add it (72h before).
 *   REVIEW_REQUEST           — completed booking: invite customer to review (24h
 *                              after the activity date).
 *   REVIEW_REMINDER_1        — still no review: second ask (day 3).
 *   REVIEW_REMINDER_2        — still no review: final ask (day 7).
 *   SUPPLIER_REVIEW_NUDGE    — still no review after the customer's final ask:
 *                              hand the supplier the link again (day 8) so they
 *                              can nudge the guest personally.
 *
 * Review touches stop the moment a review exists: planning filters on
 * `review: { is: null }` and dispatch re-checks before every send.
 *
 * All emails go through the queue (typed jobs → emailService), so failures retry
 * with backoff and Redis-unavailable mode falls back to direct send.
 */

const { enqueueEmail } = require('./queue');
const prisma = require('./prismaClient');
const { notifyAdmin } = require('./adminNotificationService');
const { payLaterChargeAt } = require('./payLaterCharge');
const { enqueueReviewReminder } = require('./reviewRequestNotify');

const BOOKING_24H_BEFORE_HOURS = 24;
const PICKUP_REQUIRED_HOURS = 72;
// Pay-later reminders fire a lead *before* the card is charged, so the
// "your card will be charged on <date>" notice arrives ahead of the charge
// rather than alongside it. The charge itself is payLaterChargeAt(travelDate).
const PAYMENT_REMINDER_LEAD_HOURS = 24;

const HOUR_MS = 60 * 60 * 1000;

/**
 * The post-tour review cadence: one ask and two reminders, then silence.
 * Mirrors the review-market norm (GetYourGuide sends exactly three touches).
 * `backfillDelay` only applies when a touch is found long overdue — a booking
 * whose touches all fall in the past (feature deploy, scheduler outage) gets
 * them spread into the future instead of three emails in one dispatch run.
 */
const REVIEW_TOUCHES = [
  { type: 'REVIEW_REQUEST', hoursAfter: 24, variant: 'initial', backfillDelay: 2 * HOUR_MS },
  { type: 'REVIEW_REMINDER_1', hoursAfter: 72, variant: 'reminder1', backfillDelay: 24 * HOUR_MS },
  { type: 'REVIEW_REMINDER_2', hoursAfter: 168, variant: 'reminder2', backfillDelay: 48 * HOUR_MS },
  // A touch more than 6h past its planned time counts as overdue. The plan
  // sweep runs often enough that normal lag never crosses this.
  { type: 'SUPPLIER_REVIEW_NUDGE', hoursAfter: 192, variant: 'nudge', backfillDelay: 72 * HOUR_MS, requiresSupplier: true },
];
const REVIEW_TOUCH_TYPES = new Set(REVIEW_TOUCHES.map((touch) => touch.type));
const REVIEW_BACKFILL_THRESHOLD_MS = 6 * HOUR_MS;

/**
 * Plan every review touch a completed, still-unreviewed booking has earned.
 * One query for all types: the row's `reminders` relation tells us which
 * touches already exist, so re-plans stay no-ops without per-type lookups.
 */
async function planReviewTouches(now) {
  const reviewDue = await prisma.booking.findMany({
    where: {
      status: 'COMPLETED',
      travelDate: { lte: new Date(now.getTime() - REVIEW_TOUCHES[0].hoursAfter * HOUR_MS) },
      review: { is: null },
    },
    select: {
      id: true,
      travelDate: true,
      tour: { select: { supplier: { select: { id: true } } } },
      reminders: { select: { type: true } },
    },
  });

  let planned = 0;
  for (const booking of reviewDue) {
    const existing = new Set((booking.reminders || []).map((row) => row.type));
    for (const touch of REVIEW_TOUCHES) {
      if (existing.has(touch.type)) continue;
      // Without a supplier there is nobody to forward the link; skip the
      // supplier nudge instead of planning an email that cannot be sent.
      if (touch.requiresSupplier && !booking.tour?.supplier) continue;

      let scheduledFor = new Date(booking.travelDate.getTime() + touch.hoursAfter * HOUR_MS);
      if (scheduledFor.getTime() < now.getTime() - REVIEW_BACKFILL_THRESHOLD_MS) {
        scheduledFor = new Date(now.getTime() + touch.backfillDelay);
      }
      try {
        await prisma.bookingReminder.upsert({
          where: { bookingId_type: { bookingId: booking.id, type: touch.type } },
          create: { bookingId: booking.id, type: touch.type, scheduledFor },
          update: {}, // never reschedule once planned
        });
        planned += 1;
      } catch (err) {
        console.error(`[Reminders] Plan ${touch.type} for booking ${booking.id} failed:`, err.message);
      }
    }
  }
  return planned;
}

/**
 * Scan for bookings that need reminders planned. Creates BookingReminder rows
 * only when they do not already exist (unique [bookingId, type]).
 */
async function planBookingReminders() {
  const now = new Date();
  const in24h = new Date(now.getTime() + BOOKING_24H_BEFORE_HOURS * 60 * 60 * 1000);
  const in72h = new Date(now.getTime() + PICKUP_REQUIRED_HOURS * 60 * 60 * 1000);

  const upcoming = await prisma.booking.findMany({
    where: {
      // Pay-later bookings stay PENDING until the deferred charge settles, so
      // reminders must plan for them regardless of status.
      OR: [{ status: 'CONFIRMED' }, { paymentTiming: 'later' }],
      travelDate: { gte: now, lte: in72h },
    },
    select: {
      id: true,
      status: true,
      paymentTiming: true,
      paymentStatus: true,
      travelDate: true,
      pickup: true,
      tour: {
        select: {
          bookingAndTickets: true,
          supplier: { select: { id: true } },
        },
      },
    },
  });

  const reminders = [];
  for (const booking of upcoming) {
    const date = booking.travelDate;

    // 24h-before reminders (both customer + supplier)
    if (date <= in24h) {
      reminders.push({
        bookingId: booking.id,
        type: 'BOOKING_24H',
        scheduledFor: new Date(date.getTime() - BOOKING_24H_BEFORE_HOURS * 60 * 60 * 1000),
      });
      reminders.push({
        bookingId: booking.id,
        type: 'SUPPLIER_BOOKING_24H',
        scheduledFor: new Date(date.getTime() - BOOKING_24H_BEFORE_HOURS * 60 * 60 * 1000),
      });
    }

    // Pay-later payment reminder. The card is charged at
    // payLaterChargeAt(travelDate) (T-24h by default), so the reminder must
    // land a lead before that; otherwise the "we will charge you on <date>"
    // notice races the charge it is warning about.
    if (booking.paymentTiming === 'later' && booking.paymentStatus === 'PENDING') {
      const chargeAt = payLaterChargeAt(date);
      if (chargeAt) {
        reminders.push({
          bookingId: booking.id,
          type: 'PAYMENT_DUE_24H',
          scheduledFor: new Date(chargeAt.getTime() - PAYMENT_REMINDER_LEAD_HOURS * 60 * 60 * 1000),
        });
      }
    }

    // Pickup location still required (tour offers pickup but none chosen).
    // Detects the canonical deferred state AND back-compat for pay-now
    // bookings stored as `{ skipValidation: true }` (pre-normalization rows).
    const ticket = booking.tour?.bookingAndTickets || {};
    const offersPickup = !!ticket.pickupProvided || !!ticket.pickupAvailable;
    const pickupObj = booking.pickup && typeof booking.pickup === 'object' ? booking.pickup : null;
    const pickupDeferred = !!(pickupObj && (pickupObj.pickupLater || pickupObj.skipValidation || pickupObj.status === 'deferred'));
    const pickupMissing = offersPickup && (!booking.pickup || pickupDeferred);
    if (pickupMissing) {
      reminders.push({
        bookingId: booking.id,
        type: 'PICKUP_LOCATION_REQUIRED',
        scheduledFor: new Date(date.getTime() - PICKUP_REQUIRED_HOURS * 60 * 60 * 1000),
      });
    }

    // Supplier-side nudge: a CONFIRMED booking whose pickup is still missing is
    // surfaced to the operator in the same window so they can coordinate the
    // exact pickup time/location (GetYourGuide/Viator style).
    if (booking.status === 'CONFIRMED' && pickupMissing) {
      reminders.push({
        bookingId: booking.id,
        type: 'SUPPLIER_PICKUP_REQUIRED',
        scheduledFor: new Date(date.getTime() - PICKUP_REQUIRED_HOURS * 60 * 60 * 1000),
      });
    }
  }

  // No early return when `reminders` is empty: the review cadence below must
  // plan even on quiet weeks with no upcoming bookings.
  let planned = 0;
  for (const reminder of reminders) {
    try {
      const result = await prisma.bookingReminder.upsert({
        where: {
          bookingId_type: { bookingId: reminder.bookingId, type: reminder.type },
        },
        create: reminder,
        update: {}, // never reschedule once planned
      });
      if (result) planned += 1;
    } catch (err) {
      console.error(`[Reminders] Plan ${reminder.type} for booking ${reminder.bookingId} failed:`, err.message);
    }
  }

  // Review cadence for completed bookings (day 1 ask, day 3 + day 7 reminders,
  // day 8 supplier nudge — see REVIEW_TOUCHES).
  planned += await planReviewTouches(now);

  return { planned };
}

/**
 * Find due reminders (PENDING + scheduledFor <= now) and send their emails.
 */
async function dispatchDueReminders() {
  const due = await prisma.bookingReminder.findMany({
    where: { status: 'PENDING', scheduledFor: { lte: new Date() } },
    orderBy: { scheduledFor: 'asc' },
    take: 200,
  });

  let sent = 0;
  let failed = 0;
  for (const reminder of due) {
    const email = emailForReminder(reminder.type, reminder.bookingId);
    if (!email) {
      await markReminder(reminder.id, 'SKIPPED', 'No email type mapped');
      failed += 1;
      continue;
    }

    // A review touch scheduled earlier must not send after the customer has
    // already submitted a review.
    if (REVIEW_TOUCH_TYPES.has(reminder.type)) {
      const still = await prisma.booking.findUnique({
        where: { id: reminder.bookingId },
        select: { id: true, review: { select: { id: true } } },
      });
      if (!still || still.review) {
        await markReminder(reminder.id, 'SKIPPED', 'Already reviewed');
        continue;
      }
    }

    // Reminders are planned up to 72h ahead, so the booking can change between
    // planning and firing. Re-check the live state before sending anything:
    // a cancelled booking has nothing to remind either party about, and an
    // uncharged reserve-now-pay-later booking must not receive transactional
    // mail — the charge-time confirmation emails (pay-later-charged /
    // supplier-pay-later-charged) carry the same booking details once the
    // card is settled.
    const gate = await prisma.booking.findUnique({
      where: { id: reminder.bookingId },
      select: {
        status: true,
        paymentTiming: true,
        paymentStatus: true,
        travelDate: true,
        customerId: true,
        source: true,
        clientOrigin: true,
        tour: { select: { id: true, slug: true, title: true, supplier: { select: { id: true } } } },
      },
    });
    if (!gate) {
      await markReminder(reminder.id, 'SKIPPED', 'Booking no longer exists');
      continue;
    }
    if (gate.status === 'CANCELLED') {
      await markReminder(reminder.id, 'SKIPPED', 'Booking cancelled');
      continue;
    }

    // The supplier nudge re-sends a link the supplier can forward; without a
    // supplier there is no recipient and no link to forward.
    if (reminder.type === 'SUPPLIER_REVIEW_NUDGE' && !gate.tour?.supplier) {
      await markReminder(reminder.id, 'SKIPPED', 'No supplier on the tour');
      continue;
    }

    // "Your card will be charged" is wrong once the charge has landed. The
    // reminder is planned a lead ahead of payLaterChargeAt(), but a slow or
    // failing sweep can still land the charge first.
    if (reminder.type === 'PAYMENT_DUE_24H' && gate.paymentStatus === 'SUCCEEDED') {
      await markReminder(reminder.id, 'SKIPPED', 'Already charged');
      continue;
    }

    const unpaidPayLater = gate.paymentTiming === 'later' && gate.paymentStatus !== 'SUCCEEDED';
    if (unpaidPayLater && reminder.type !== 'PAYMENT_DUE_24H') {
      if (reminder.type === 'PICKUP_LOCATION_REQUIRED') {
        // Re-arm a few hours past the charge (payLaterChargeAt + 4h, i.e. T-20h
        // by default) so a customer who does pay still gets the pickup nudge.
        // Bounded to a single re-arm: on the second pass that point is no
        // longer in the future, so the reminder falls through to SKIPPED below
        // and can never loop.
        const chargeAt = payLaterChargeAt(gate.travelDate);
        const rearmAt = chargeAt ? new Date(chargeAt.getTime() + 4 * 60 * 60 * 1000) : null;
        if (rearmAt && rearmAt > new Date()) {
          await prisma.bookingReminder.update({
            where: { id: reminder.id },
            data: { scheduledFor: rearmAt },
          });
          continue;
        }
      }
      await markReminder(reminder.id, 'SKIPPED', 'Pay-later booking not charged yet');
      continue;
    }
    try {
      await enqueueEmail(email);
      await markReminder(reminder.id, 'SENT');
      sent += 1;

      // The follow-up asks also land in-app. REVIEW_REQUEST is skipped here
      // on purpose: the completion flow already queued its in-app twin, and
      // the day-1 email is the same ask in a second channel.
      if (reminder.type === 'REVIEW_REMINDER_1' || reminder.type === 'REVIEW_REMINDER_2') {
        try {
          await enqueueReviewReminder(
            { id: reminder.bookingId, ...gate },
            reminder.type === 'REVIEW_REMINDER_1' ? 'reminder1' : 'reminder2',
          );
        } catch (err) {
          console.error(`[Reminders] In-app review reminder for booking ${reminder.bookingId} failed:`, err.message);
        }
      }

      // Notify admin when a pay-later charge is upcoming
      if (reminder.type === 'PAYMENT_DUE_24H') {
        try {
          const booking = await prisma.booking.findUnique({
            where: { id: reminder.bookingId },
            select: { bookingNumber: true, grossAmount: true, travelDate: true, tour: { select: { title: true } } },
          });
          if (booking) {
            const amount = parseFloat(booking.grossAmount).toFixed(2);
            // The alert names the CHARGE date, which is payLaterChargeAt()
            // (T-24h), not the activity date the customer travels on.
            const chargeAt = payLaterChargeAt(booking.travelDate);
            const dateStr = chargeAt
              ? chargeAt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
              : 'soon';
            notifyAdmin({
              type: 'PAYMENT_UPCOMING',
              title: 'Pay-later charge upcoming',
              message: `Booking #${booking.bookingNumber} — $${amount} for "${booking.tour?.title || 'a tour'}" will be charged on ${dateStr}`,
              data: { bookingId: reminder.bookingId, travelDate: booking.travelDate, source: 'expedition' },
            }).catch(() => {});
          }
        } catch (err) {
          /* best-effort */
        }
      }
    } catch (err) {
      console.error(`[Reminders] Dispatch ${reminder.type} for booking ${reminder.bookingId} failed:`, err.message);
      await markReminder(reminder.id, 'FAILED', err.message);
      failed += 1;
    }
  }

  return { due: due.length, sent, failed };
}

/**
 * Map a reminder type to the typed queue email job it should send.
 */
function emailForReminder(type, bookingId) {
  switch (type) {
    case 'BOOKING_24H':
      return { type: 'booking-reminder', bookingId };
    case 'SUPPLIER_BOOKING_24H':
      return { type: 'supplier-booking-reminder', bookingId };
    case 'PAYMENT_DUE_24H':
      return { type: 'payment-reminder', bookingId };
    case 'PICKUP_LOCATION_REQUIRED':
      return { type: 'pickup-location-required', bookingId };
    case 'SUPPLIER_PICKUP_REQUIRED':
      return { type: 'supplier-pickup-required', bookingId };
    // Review cadence: same two templates, one variant per touch so the copy
    // escalates without a job type per subject line.
    case 'REVIEW_REQUEST':
      return { type: 'review-request', bookingId, data: { variant: 'initial' } };
    case 'REVIEW_REMINDER_1':
      return { type: 'review-request', bookingId, data: { variant: 'reminder1' } };
    case 'REVIEW_REMINDER_2':
      return { type: 'review-request', bookingId, data: { variant: 'reminder2' } };
    case 'SUPPLIER_REVIEW_NUDGE':
      return { type: 'supplier-review-invite', bookingId, data: { variant: 'nudge' } };
    default:
      return null;
  }
}

async function markReminder(id, status, error = null) {
  try {
    await prisma.bookingReminder.update({
      where: { id },
      data: {
        status,
        error: error || null,
        sentAt: status === 'SENT' ? new Date() : undefined,
      },
    });
  } catch (err) {
    console.error(`[Reminders] Mark ${id} ${status} failed:`, err.message);
  }
}

module.exports = { planBookingReminders, dispatchDueReminders };
