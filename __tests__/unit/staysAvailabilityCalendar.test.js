const { buildAvailabilityCalendar } = require('../../src/brands/ghana/staysAvailabilityEngine');

const baseData = {
  currency: 'GHS',
  maxGuests: 6,
  rooms: [
    { id: 'r1', name: 'Deluxe King Room', count: 3, adults: 2, children: 1, price: 120 },
    { id: 'r2', name: 'Garden Suite', count: 1, adults: 4, children: 0, price: 200 },
  ],
  ratePlans: [
    { id: 'plan-r1', roomId: 'r1', name: 'Standard rate', price: 120, minStay: 1 },
    { id: 'plan-r2', roomId: 'r2', name: 'Suite rate', price: 200, minStay: 2 },
  ],
};

const travellers = { adults: 2, childAges: [], totalGuests: 2 };

function build(overrides = {}) {
  return buildAvailabilityCalendar({
    from: '2027-03-10',
    to: '2027-03-12',
    data: baseData,
    rooms: baseData.rooms,
    ratePlans: baseData.ratePlans,
    overrides: [],
    rules: [],
    bookings: [],
    travellers,
    ...overrides,
  });
}

function date(day) {
  return new Date(`2027-03-${String(day).padStart(2, '0')}T00:00:00.000Z`);
}

describe('stays availability calendar engine', () => {
  it('starts from room inventory and subtracts active bookings per night', () => {
    const days = build({
      bookings: [
        {
          roomId: 'r1',
          ratePlanId: 'plan-r1',
          checkIn: date(10),
          checkOut: date(12),
          status: 'CONFIRMED',
        },
        {
          roomId: 'r2',
          ratePlanId: 'plan-r2',
          checkIn: date(11),
          checkOut: date(13),
          status: 'NEW',
        },
        {
          // Cancelled bookings release inventory.
          roomId: 'r1',
          ratePlanId: 'plan-r1',
          checkIn: date(10),
          checkOut: date(12),
          status: 'CANCELLED',
        },
      ],
    });

    expect(days.map((day) => day.date)).toEqual(['2027-03-10', '2027-03-11', '2027-03-12']);
    expect(days[0]).toMatchObject({ status: 'available', availableRooms: 3, totalRooms: 4 });
    expect(days[1]).toMatchObject({ status: 'available', availableRooms: 2, totalRooms: 4 });
    expect(days[2]).toMatchObject({ status: 'available', availableRooms: 3, totalRooms: 4 });
  });

  it('turns a one-room remainder into limited availability', () => {
    const days = build({
      bookings: [
        {
          roomId: 'r1',
          ratePlanId: 'plan-r1',
          checkIn: date(10),
          checkOut: date(11),
          status: 'CONFIRMED',
        },
        {
          roomId: 'r1',
          ratePlanId: 'plan-r1',
          checkIn: date(10),
          checkOut: date(11),
          status: 'CHECKED_IN',
        },
        {
          roomId: 'r2',
          ratePlanId: 'plan-r2',
          checkIn: date(10),
          checkOut: date(11),
          status: 'CONFIRMED',
        },
      ],
    });

    expect(days[0]).toMatchObject({
      status: 'limited',
      availableRooms: 1,
      availableRoomTypes: 1,
      closed: false,
    });
  });

  it('honours room count and closed overrides', () => {
    const days = build({
      overrides: [
        { roomId: 'r1', ratePlanId: '', date: date(10), count: 1, closed: false },
        {
          roomId: 'r1',
          ratePlanId: '',
          date: date(11),
          count: null,
          closed: true,
        },
        {
          roomId: 'r2',
          ratePlanId: '',
          date: date(11),
          count: null,
          closed: true,
        },
      ],
    });

    expect(days[0].availableRooms).toBe(2); // r1 capped at 1, r2 still 1
    expect(days[1]).toMatchObject({ status: 'closed', availableRooms: 0, closed: true });
  });

  it('distinguishes sold out nights from explicitly closed nights', () => {
    const days = build({
      overrides: [
        { roomId: 'r1', ratePlanId: '', date: date(10), count: 0, closed: false },
        { roomId: 'r2', ratePlanId: '', date: date(10), count: 0, closed: false },
      ],
    });

    expect(days[0]).toMatchObject({ status: 'sold_out', availableRooms: 0, closed: false });
  });

  it('applies plan-level closures and stop-sell restriction rules', () => {
    const days = build({
      overrides: [
        { roomId: 'r1', ratePlanId: 'plan-r1', date: date(10), closed: true },
      ],
      rules: [
        {
          roomIds: ['r1'],
          weekdays: [],
          stopSell: true,
          closedToArrival: false,
          closedToDeparture: false,
          startDate: date(11),
          endDate: date(11),
          isActive: true,
        },
      ],
    });

    expect(days[0].rooms.find((room) => room.id === 'r1')).toMatchObject({
      available: false,
      availableCount: 0,
      closed: true,
    });
    expect(days[0].availableRooms).toBe(1); // r2 still open
    expect(days[1].rooms.find((room) => room.id === 'r1')).toMatchObject({
      available: false,
      closed: true,
    });
  });

  it('applies occupancy limits to the selected party', () => {
    const days = build({
      travellers: { adults: 4, childAges: [], totalGuests: 4 },
    });

    expect(days[0].rooms.find((room) => room.id === 'r1')).toMatchObject({
      available: false,
      availableCount: 0,
    });
    expect(days[0].rooms.find((room) => room.id === 'r2')).toMatchObject({
      available: true,
      availableCount: 1,
    });
    expect(days[0].availableRooms).toBe(1);
  });

  it('surfaces min/max stay, closed-to-arrival and closed-to-departure flags', () => {
    const days = build({
      rules: [
        {
          roomIds: [],
          weekdays: [],
          minStay: 3,
          maxStay: 7,
          closedToArrival: true,
          closedToDeparture: false,
          startDate: date(10),
          endDate: date(10),
          isActive: true,
        },
      ],
    });

    expect(days[0]).toMatchObject({
      minStay: 3,
      maxStay: 7,
      closedToArrival: true,
      closedToDeparture: false,
    });
    // Sunday-only rules do not apply to a Wednesday.
    const filtered = build({
      rules: [
        {
          roomIds: [],
          weekdays: ['sunday'],
          stopSell: true,
          startDate: date(10),
          endDate: date(12),
          isActive: true,
        },
      ],
    });
    expect(filtered.every((day) => day.status === 'available')).toBe(true);
  });

  it('returns no days for an invalid range', () => {
    expect(build({ from: '2027-03-12', to: '2027-03-10' })).toEqual([]);
    expect(build({ from: 'not-a-date', to: '2027-03-10' })).toEqual([]);
  });
});
