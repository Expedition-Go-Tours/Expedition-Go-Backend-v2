const dashboard = require('../../src/brands/ghana/staysDashboard');

const NOW = new Date('2026-12-01T12:00:00.000Z');

function property(overrides = {}) {
  return {
    id: 'sp-1',
    name: 'Akwaaba Coast Hotel',
    status: 'ACTIVE',
    city: 'Accra',
    country: 'Ghana',
    data: {
      rooms: [{ id: 'r1' }],
      ratePlans: [{ id: 'plan-1', minStay: 5 }],
      photos: ['https://img.example/1.jpg', 'https://img.example/2.jpg', 'https://img.example/3.jpg'],
      description: 'Sea view hotel',
      facilities: ['wifi', 'pool', 'parking', 'bar'],
      address: '1 Beach Road',
      city: 'Accra',
      region: 'Greater Accra',
      checkin: '14:00',
      checkout: '11:00',
      cancellation: 'Flexible',
      hostProfile: { property: { included: true } },
      maxGuests: 2,
      bathrooms: 1,
      services: { breakfast: 'Yes', parking: 'No' },
      promotion: true,
    },
    ...overrides,
  };
}

function booking(overrides = {}) {
  return {
    id: 'sb-1',
    propertyId: 'sp-1',
    checkIn: new Date('2026-11-28T00:00:00.000Z'),
    checkOut: new Date('2026-12-02T00:00:00.000Z'),
    nights: 4,
    amount: 400,
    status: 'CONFIRMED',
    createdAt: new Date('2026-11-20T09:00:00.000Z'),
    updatedAt: new Date('2026-11-20T09:00:00.000Z'),
    ...overrides,
  };
}

describe('staysDashboard helpers', () => {
  it('normalises unknown period and comparison values', () => {
    expect(dashboard.normalizePeriod('bogus')).toBe('month-to-date');
    expect(dashboard.normalizePeriod('last-30-days')).toBe('last-30-days');
    expect(dashboard.normalizeComparison('bogus')).toBe('none');
    expect(dashboard.normalizeComparison('previous-year')).toBe('previous-year');
  });

  it('computes inclusive period and comparison bounds', () => {
    expect(dashboard.performanceBounds('month-to-date', NOW)).toEqual({
      from: '2026-12-01',
      to: '2026-12-01',
    });
    expect(dashboard.performanceBounds('last-7-days', NOW)).toEqual({
      from: '2026-11-25',
      to: '2026-12-01',
    });
    expect(dashboard.performanceBounds('year-to-date', NOW)).toEqual({
      from: '2026-01-01',
      to: '2026-12-01',
    });
    expect(dashboard.previousBounds('month-to-date', 'previous-period', NOW)).toEqual({
      from: '2026-11-01',
      to: '2026-11-01',
    });
    expect(dashboard.previousBounds('last-7-days', 'previous-year', NOW)).toEqual({
      from: '2025-11-25',
      to: '2025-12-01',
    });
  });

  it('builds performance metrics, previous summary and property rows', () => {
    const bookings = [
      booking(),
      booking({
        id: 'sb-2',
        checkIn: new Date('2026-11-30T00:00:00.000Z'),
        nights: 2,
        amount: 100,
        status: 'CANCELLED',
        createdAt: new Date('2026-11-10T00:00:00.000Z'),
      }),
      booking({
        id: 'sb-3',
        checkIn: new Date('2026-11-27T00:00:00.000Z'),
        checkOut: new Date('2026-11-29T00:00:00.000Z'),
        nights: 2,
        amount: 250,
        createdAt: new Date('2026-11-22T00:00:00.000Z'),
      }),
      booking({
        id: 'sb-4',
        checkIn: new Date('2026-11-26T00:00:00.000Z'),
        checkOut: new Date('2026-11-27T00:00:00.000Z'),
        nights: 1,
        amount: 90,
        status: 'NO_SHOW',
      }),
    ];
    const previousBookings = [
      booking({
        id: 'sb-prev',
        checkIn: new Date('2026-11-20T00:00:00.000Z'),
        checkOut: new Date('2026-11-22T00:00:00.000Z'),
        nights: 2,
        amount: 200,
      }),
    ];
    const reviews = [
      { propertyId: 'sp-1', rating: 4, createdAt: new Date('2026-11-29T00:00:00.000Z') },
    ];

    const result = dashboard.buildPerformance({
      properties: [property()],
      bookings,
      previousBookings,
      reviews,
      period: 'last-7-days',
      comparison: 'previous-period',
      bounds: dashboard.performanceBounds('last-7-days', NOW),
      previousRange: dashboard.previousBounds('last-7-days', 'previous-period', NOW),
      now: NOW,
    });

    expect(result.period).toEqual({
      key: 'last-7-days',
      label: 'Last 7 days',
      from: '2026-11-25',
      to: '2026-12-01',
    });
    expect(result.comparison).toEqual({
      key: 'previous-period',
      label: 'Previous period',
    });
    expect(result.summary).toEqual({
      bookedAvgDailyRate: 108.33,
      stayedAvgDailyRate: 125,
      cancellationRate: 25,
      stayedRoomNights: 2,
      stayedEarnings: 250,
      avgBookingWindow: 6.5,
      avgLengthOfStay: 3,
      openProperties: 1,
      totalProperties: 1,
    });
    expect(result.previous).toMatchObject({
      bookedAvgDailyRate: 100,
      stayedAvgDailyRate: 100,
      cancellationRate: 0,
      stayedRoomNights: 2,
      stayedEarnings: 200,
    });
    expect(result.properties[0]).toMatchObject({
      id: 'sp-1',
      bookedAvgDailyRate: 108.33,
      stayedAvgDailyRate: 125,
      cancellationRate: 25,
      stayedRoomNights: 2,
      stayedEarnings: 250,
      bookedRoomNights: 6,
      bookedEarnings: 650,
      cancellations: 1,
      noShows: 1,
      avgBookingWindow: 6.5,
      avgLengthOfStay: 3,
      reviewScore: 8,
      reviewCount: 1,
      reservations: 2,
      bookable: true,
    });
  });

  it('builds the operations tiles and per-property rows', () => {
    const bookings = [
      booking({
        id: 'arrival-today',
        checkIn: new Date('2026-12-01T00:00:00.000Z'),
        checkOut: new Date('2026-12-03T00:00:00.000Z'),
        createdAt: new Date('2026-12-01T08:00:00.000Z'),
      }),
      booking({
        id: 'arrival-tomorrow',
        checkIn: new Date('2026-12-02T00:00:00.000Z'),
        checkOut: new Date('2026-12-04T00:00:00.000Z'),
      }),
      booking({
        id: 'departure-today',
        checkIn: new Date('2026-11-29T00:00:00.000Z'),
        checkOut: new Date('2026-12-01T00:00:00.000Z'),
      }),
      booking({
        id: 'cancelled-today',
        status: 'CANCELLED',
        updatedAt: new Date('2026-12-01T10:00:00.000Z'),
      }),
    ];
    const unreadByProperty = new Map([
      ['sp-1', { guest: 2, support: 1 }],
      ['sp-2', { guest: 1, support: 0 }],
    ]);

    expect(dashboard.buildHappeningToday({
      bookings,
      totalReservations: 7,
      unrepliedReviews: 3,
      now: NOW,
    })).toEqual({
      reservations: 7,
      arrivals: 1,
      departures: 1,
      reviews: 3,
      cancellations: 1,
    });

    const rows = dashboard.buildOperationsProperties({
      properties: [
        property(),
        property({ id: 'sp-2', name: 'Draft Lodge', status: 'DRAFT', data: {} }),
      ],
      bookings,
      unreadByProperty,
      now: NOW,
    });

    expect(rows[0]).toMatchObject({
      id: 'sp-1',
      status: 'Live',
      bookable: true,
      city: 'Accra',
      region: 'Greater Accra',
      country: 'Ghana',
      photo: 'https://img.example/1.jpg',
      arrivalsNext48h: 2,
      departuresNext48h: 1,
      guestMessages: 2,
      supportMessages: 1,
    });
    expect(rows[1]).toMatchObject({
      id: 'sp-2',
      status: 'Draft',
      bookable: false,
      arrivalsNext48h: 0,
      departuresNext48h: 0,
      guestMessages: 1,
      supportMessages: 0,
    });
  });

  it('builds settings rows with the strictest minimum stay and listing score', () => {
    const rows = dashboard.buildSettingsProperties([
      property(),
      property({ id: 'sp-2', name: 'Draft Lodge', status: 'DRAFT', data: {} }),
    ]);

    expect(rows[0]).toMatchObject({
      id: 'sp-1',
      rewardsEligible: true,
      preferredEligible: false,
      minimumStay: 5,
      localRates: false,
      mobileRates: false,
      listingScore: 100,
    });
    expect(rows[1]).toMatchObject({
      id: 'sp-2',
      rewardsEligible: false,
      minimumStay: 1,
      listingScore: 0,
    });
  });
});
