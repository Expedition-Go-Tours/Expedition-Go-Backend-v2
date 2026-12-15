/**
 * Reminder planning — timing is anchored to the pay-later charge moment.
 *
 * The card is charged at payLaterChargeAt(travelDate) (T-24h). The payment
 * reminder must land a lead BEFORE that, not alongside it, otherwise the
 * "we will charge you on <date>" notice races the charge it warns about.
 *
 * These tests pin the planned `scheduledFor` values so the anchor can never
 * silently drift back to the activity date.
 */
jest.mock('../../src/core/services/queue', () => ({ enqueueEmail: jest.fn(() => Promise.resolve()) }));
jest.mock('../../src/core/services/adminNotificationService', () => ({ notifyAdmin: jest.fn(() => Promise.resolve()) }));
jest.mock('../../src/core/services/prismaClient', () => ({
  booking: { findMany: jest.fn() },
  bookingReminder: { upsert: jest.fn(() => Promise.resolve({ id: 'r1' })) },
}));

const { planBookingReminders } = require('../../src/core/services/bookingReminders');
const prisma = require('../../src/core/services/prismaClient');

const H = 60 * 60 * 1000;
const now = Date.now();
const hours = (h) => new Date(now + h * H);

const laterBooking = (travelDate) => ({
  id: 'b1',
  status: 'PENDING',
  paymentTiming: 'later',
  paymentStatus: 'PENDING',
  travelDate,
  pickup: null,
  tour: { bookingAndTickets: {}, supplier: { id: 's1' } },
});

/** Planned reminders of a given type, from the upsert create payloads. */
const planned = (type) =>
  prisma.bookingReminder.upsert.mock.calls
    .map((call) => call[0].create)
    .filter((r) => r && r.type === type);

describe('planBookingReminders timing', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.PAY_LATER_CHARGE_BEFORE_HOURS;
    prisma.bookingReminder.upsert.mockResolvedValue({ id: 'r1' });
    // first findMany → upcoming reminders; second → review-due (none)
    prisma.booking.findMany.mockResolvedValueOnce([]);
  });

  it('schedules the payment reminder a lead before the deferred charge', async () => {
    const travel = hours(72);
    prisma.booking.findMany.mockReset();
    prisma.booking.findMany.mockResolvedValueOnce([laterBooking(travel)]).mockResolvedValueOnce([]);

    await planBookingReminders();

    const [reminder] = planned('PAYMENT_DUE_24H');
    expect(reminder).toBeDefined();
    // charge is travel − 24h, reminder lead is a further 24h → travel − 48h
    expect(reminder.scheduledFor.getTime()).toBeCloseTo(travel.getTime() - 48 * H, -3);
    // and strictly before the charge
    expect(reminder.scheduledFor.getTime()).toBeLessThan(travel.getTime() - 24 * H);
  });

  it('moves the reminder with PAY_LATER_CHARGE_BEFORE_HOURS', async () => {
    process.env.PAY_LATER_CHARGE_BEFORE_HOURS = '12';
    const travel = hours(72);
    prisma.booking.findMany.mockReset();
    prisma.booking.findMany.mockResolvedValueOnce([laterBooking(travel)]).mockResolvedValueOnce([]);

    await planBookingReminders();

    const [reminder] = planned('PAYMENT_DUE_24H');
    // charge at travel − 12h, reminder 24h earlier → travel − 36h
    expect(reminder.scheduledFor.getTime()).toBeCloseTo(travel.getTime() - 36 * H, -3);
  });

  it('leaves the plain 24h booking reminder anchored to the activity date', async () => {
    const travel = hours(20);
    prisma.booking.findMany.mockReset();
    prisma.booking.findMany.mockResolvedValueOnce([laterBooking(travel)]).mockResolvedValueOnce([]);

    await planBookingReminders();

    const [customerReminder] = planned('BOOKING_24H');
    expect(customerReminder.scheduledFor.getTime()).toBeCloseTo(travel.getTime() - 24 * H, -3);
  });
});

/**
 * Review cadence — one ask (day 1), two reminders (day 3, day 7) and the
 * supplier nudge (day 8), all anchored to the activity date and all dropped
 * the moment a review exists. The plan sweep must not fire a late burst when
 * touches are discovered overdue: backfill pushes them into the future and
 * spreads them out.
 */
describe('planBookingReminders review cadence', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prisma.bookingReminder.upsert.mockResolvedValue({ id: 'r1' });
    prisma.booking.findMany.mockReset();
  });

  const completed = (travelDate, over = {}) => ({
    id: 'b2',
    travelDate,
    tour: { supplier: { id: 's1' } },
    reminders: [],
    ...over,
  });

  /** Plan with `rows` as the review-due query result (second findMany). */
  const planWith = async (rows) => {
    prisma.booking.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce(rows);
    return planBookingReminders();
  };

  it('plans all four touches on the activity clock', async () => {
    // 25h past the activity: only the day-1 ask is due; the rest plan ahead
    // with their exact offsets (none of them cross the backfill threshold).
    const travel = hours(-25);
    await planWith([completed(travel)]);

    expect(planned('REVIEW_REQUEST')[0].scheduledFor.getTime())
      .toBeCloseTo(travel.getTime() + 24 * H, -3);
    expect(planned('REVIEW_REMINDER_1')[0].scheduledFor.getTime())
      .toBeCloseTo(travel.getTime() + 72 * H, -3);
    expect(planned('REVIEW_REMINDER_2')[0].scheduledFor.getTime())
      .toBeCloseTo(travel.getTime() + 168 * H, -3);
    expect(planned('SUPPLIER_REVIEW_NUDGE')[0].scheduledFor.getTime())
      .toBeCloseTo(travel.getTime() + 192 * H, -3);
  });

  it('spreads overdue touches into the future instead of sending a burst', async () => {
    const travel = hours(-300);
    await planWith([completed(travel)]);

    const at = (type) => planned(type)[0].scheduledFor.getTime();
    // Day-1 ask goes out within hours; the rest are spread a day apart so a
    // backfill can never land three emails in one dispatch run.
    expect(at('REVIEW_REQUEST')).toBeGreaterThan(Date.now() - 1000);
    expect(at('REVIEW_REQUEST')).toBeLessThan(Date.now() + 3 * H);
    expect(at('REVIEW_REMINDER_1')).toBeLessThan(Date.now() + 25 * H);
    expect(at('REVIEW_REMINDER_2')).toBeLessThan(Date.now() + 49 * H);
    expect(at('SUPPLIER_REVIEW_NUDGE')).toBeLessThan(Date.now() + 73 * H);
    expect(at('REVIEW_REMINDER_1')).toBeGreaterThan(at('REVIEW_REQUEST'));
    expect(at('REVIEW_REMINDER_2')).toBeGreaterThan(at('REVIEW_REMINDER_1'));
  });

  it('never re-plans a touch that already exists', async () => {
    const travel = hours(-25);
    await planWith([completed(travel, {
      reminders: [
        { type: 'REVIEW_REQUEST' },
        { type: 'REVIEW_REMINDER_1' },
        { type: 'REVIEW_REMINDER_2' },
        { type: 'SUPPLIER_REVIEW_NUDGE' },
      ],
    })]);

    expect(prisma.bookingReminder.upsert).not.toHaveBeenCalled();
  });

  it('skips the supplier nudge when the tour has no supplier', async () => {
    const travel = hours(-25);
    await planWith([completed(travel, { tour: { supplier: null } })]);

    expect(planned('REVIEW_REQUEST')).toHaveLength(1);
    expect(planned('SUPPLIER_REVIEW_NUDGE')).toHaveLength(0);
  });
});
