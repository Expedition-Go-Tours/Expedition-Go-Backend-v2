/**
 * The `modify` block on a customer booking detail.
 *
 * Two handlers build that response — the shared storefront one and Travio
 * Ghana's brand one — and the brand handler used to omit the block entirely.
 * The storefront hides "Edit trip" unless `modify.allowed` is true, so the
 * omission took the button away from every Travio Ghana booking while the API
 * happily accepted the changes. These tests pin the block's shape and the four
 * ways the policy can say no, so a future handler cannot drop it quietly.
 */

jest.mock('../../src/core/services/prismaClient', () => ({
  bookingChange: { findFirst: jest.fn() },
}));

const prisma = require('../../src/core/services/prismaClient');
const { customerModifyState } = require('../../src/core/services/bookingHelpers');

const DAY = 24 * 60 * 60 * 1000;

function isoDate(offsetDays) {
  return new Date(Date.now() + offsetDays * DAY).toISOString().slice(0, 10);
}

function makeBooking(overrides = {}) {
  return {
    id: 'booking_1',
    status: 'PENDING',
    paymentTiming: 'later',
    paymentStatus: 'PENDING',
    travelDate: new Date(`${isoDate(30)}T00:00:00.000Z`),
    selectedTime: null,
    tour: {
      bookingAndTickets: {
        cancellationPolicy: { type: 'standard', cancellationWindowHours: 24 },
      },
    },
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  prisma.bookingChange.findFirst.mockResolvedValue(null);
});

describe('customerModifyState', () => {
  it('allows a reserve-now-pay-later booking and publishes the deadline', async () => {
    const booking = makeBooking();
    const state = await customerModifyState(booking);

    expect(state.allowed).toBe(true);
    expect(state.reason).toBeNull();
    expect(state.cutoffHours).toBe(24);
    expect(state.deadline).toBe(
      new Date(booking.travelDate.getTime() - 24 * 60 * 60 * 1000).toISOString()
    );
    expect(state.pendingPayment).toBeNull();
  });

  it('refuses inside the cutoff, and says why', async () => {
    const state = await customerModifyState(makeBooking({ travelDate: new Date(`${isoDate(0)}T00:00:00.000Z`) }));

    expect(state.allowed).toBe(false);
    expect(state.reason).toMatch(/24 hours/);
  });

  it('refuses a finished booking', async () => {
    const state = await customerModifyState(makeBooking({ status: 'COMPLETED' }));

    expect(state.allowed).toBe(false);
    expect(state.reason).toMatch(/status/i);
  });

  it('refuses an all-sales-final tour', async () => {
    const state = await customerModifyState(
      makeBooking({
        tour: {
          bookingAndTickets: {
            cancellationPolicy: { type: 'all_sales_final', cancellationWindowHours: 24 },
          },
        },
      })
    );

    expect(state.allowed).toBe(false);
    expect(state.reason).toMatch(/not available/i);
  });

  it('refuses a tour that switched changes off', async () => {
    const state = await customerModifyState(
      makeBooking({ tour: { bookingAndTickets: { changesAllowed: false, cancellationWindowHours: 24 } } })
    );

    expect(state.allowed).toBe(false);
  });

  it('surfaces a parked top-up so the customer can finish paying it', async () => {
    prisma.bookingChange.findFirst.mockResolvedValue({
      id: 'change_1',
      delta: 79.2,
      expiresAt: new Date('2026-12-12T09:30:00.000Z'),
      createdAt: new Date('2026-12-12T09:00:00.000Z'),
      paymentIntentId: 'pi_1',
    });

    const state = await customerModifyState(makeBooking());

    expect(state.pendingPayment).toEqual({
      changeId: 'change_1',
      amount: 79.2,
      expiresAt: '2026-12-12T09:30:00.000Z',
      createdAt: '2026-12-12T09:00:00.000Z',
    });
  });

  it('still answers when the BookingChange table is unavailable', async () => {
    prisma.bookingChange.findFirst.mockRejectedValue(new Error('relation does not exist'));

    const state = await customerModifyState(makeBooking());

    expect(state.allowed).toBe(true);
    expect(state.pendingPayment).toBeNull();
  });
});
