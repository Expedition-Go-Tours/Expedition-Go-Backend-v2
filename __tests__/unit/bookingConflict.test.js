jest.mock('../../src/core/services/prismaClient', () => ({
  booking: { findFirst: jest.fn() },
}));
jest.mock('../../src/core/services/guestBookingClaim', () => ({
  claimGuestBookings: jest.fn(() => Promise.resolve({ claimed: 1 })),
}));

const prisma = require('../../src/core/services/prismaClient');
const { claimGuestBookings } = require('../../src/core/services/guestBookingClaim');
const {
  findConflictingBooking,
  resolveCheckoutConflict,
} = require('../../src/core/services/bookingConflict');

function guestBooking(overrides = {}) {
  return {
    id: 'b-guest',
    bookingNumber: 'TRG-GUEST-1',
    status: 'CONFIRMED',
    paymentStatus: 'SUCCEEDED',
    customerId: null,
    guestId: 'guest-1',
    leadTravelerEmail: 'ada@example.com',
    customer: null,
    guest: { email: 'ada@example.com' },
    ...overrides,
  };
}

beforeEach(() => jest.clearAllMocks());

describe('findConflictingBooking', () => {
  it('queries account, guest and customer-email scopes for the same slot', async () => {
    prisma.booking.findFirst.mockResolvedValue(guestBooking());

    await findConflictingBooking({
      customerId: 'u-1',
      emails: ['ada@example.com'],
      tourId: 'tour-1',
      travelDate: '2026-12-03',
      selectedTime: '09:00',
    });

    const where = prisma.booking.findFirst.mock.calls[0][0].where;
    expect(where).toMatchObject({
      tourId: 'tour-1',
      selectedTime: '09:00',
      status: { in: ['PENDING', 'CONFIRMED'] },
    });
    expect(where.travelDate).toEqual(new Date('2026-12-03'));
    expect(where.OR).toEqual(expect.arrayContaining([
      { customerId: 'u-1' },
      expect.objectContaining({
        customerId: null,
        origin: 'MARKETPLACE',
        OR: expect.arrayContaining([
          { leadTravelerEmail: { in: ['ada@example.com'], mode: 'insensitive' } },
          { guest: { email: { in: ['ada@example.com'], mode: 'insensitive' } } },
        ]),
      }),
      { customer: { email: { in: ['ada@example.com'], mode: 'insensitive' }, emailVerified: true } },
    ]));
  });

  it('returns null when there is no identity to match on', async () => {
    const result = await findConflictingBooking({
      customerId: null,
      emails: [],
      tourId: 'tour-1',
      travelDate: '2026-12-03',
    });
    expect(result).toBeNull();
    expect(prisma.booking.findFirst).not.toHaveBeenCalled();
  });

  it('matches both ASCII and Unicode spellings of an IDN address', async () => {
    prisma.booking.findFirst.mockResolvedValue(null);
    await findConflictingBooking({
      customerId: null,
      emails: ['travelplannervip@outlók.com'],
      tourId: 'tour-1',
      travelDate: '2026-12-03',
    });
    const where = prisma.booking.findFirst.mock.calls[0][0].where;
    const guestScope = where.OR.find((scope) => scope.origin === 'MARKETPLACE');
    expect(guestScope.OR[0].leadTravelerEmail.in).toEqual(expect.arrayContaining([
      'travelplannervip@xn--outlk-3ta.com',
      'travelplannervip@outlók.com',
    ]));
  });
});

describe('resolveCheckoutConflict', () => {
  it('claims a matching guest booking for a verified account', async () => {
    const result = await resolveCheckoutConflict({
      existing: guestBooking(),
      user: { id: 'u-1', email: 'ada@example.com', emailVerified: true },
      emails: ['ada@example.com'],
    });

    expect(claimGuestBookings).toHaveBeenCalledWith(
      { id: 'u-1', email: 'ada@example.com', emailVerified: true },
      ['b-guest'],
    );
    expect(result).toMatchObject({
      claimed: true,
      message: expect.stringContaining('has been added to your account'),
    });
  });

  it('does not claim when the account is unverified', async () => {
    const result = await resolveCheckoutConflict({
      existing: guestBooking(),
      user: { id: 'u-1', email: 'ada@example.com', emailVerified: false },
      emails: ['ada@example.com'],
    });

    expect(claimGuestBookings).not.toHaveBeenCalled();
    expect(result.message).toMatch(/Verify your email/);
  });

  it('blocks a duplicate account booking without claiming', async () => {
    const result = await resolveCheckoutConflict({
      existing: guestBooking({ customerId: 'u-1', guest: null }),
      user: { id: 'u-1', email: 'ada@example.com', emailVerified: true },
      emails: ['ada@example.com'],
    });

    expect(claimGuestBookings).not.toHaveBeenCalled();
    expect(result.message).toMatch(/You already have a confirmed booking/);
  });

  it('does not expose another account as claimable', async () => {
    const result = await resolveCheckoutConflict({
      existing: guestBooking({
        customerId: 'someone-else',
        customer: { email: 'someone@example.com' },
        guest: null,
        leadTravelerEmail: null,
      }),
      user: { id: 'u-1', email: 'ada@example.com', emailVerified: true },
      emails: ['ada@example.com'],
    });

    expect(claimGuestBookings).not.toHaveBeenCalled();
    expect(result.message).toMatch(/already has a confirmed booking/);
  });
});
