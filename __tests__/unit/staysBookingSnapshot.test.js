const { serializeStayBooking } = require('../../src/brands/ghana/staysShared');

describe('serializeStayBooking booking details snapshot', () => {
  it('returns guest contact, occupancy breakdown, property address and cover photo', () => {
    const row = {
      id: 'booking-1',
      bookingNumber: 'TRG-S-1',
      supplierId: 'supplier-1',
      propertyId: 'prop-1',
      guestFirstName: 'Ama',
      guestLastName: 'Mensah',
      guestName: 'Ama Mensah',
      guestEmail: 'ama@example.com',
      guestPhone: '+233241234567',
      roomId: 'room-1',
      roomName: 'Deluxe Suite',
      ratePlanId: 'plan-1',
      ratePlanName: 'Flexible rate',
      checkIn: new Date('2026-12-20T00:00:00.000Z'),
      checkOut: new Date('2026-12-22T00:00:00.000Z'),
      nights: 2,
      guests: 3,
      adults: 2,
      children: 1,
      childAges: [7],
      rooms: 2,
      amount: 400,
      currency: 'USD',
      status: 'CONFIRMED',
      paymentStatus: 'SUCCEEDED',
      origin: 'MARKETPLACE',
      paymentTiming: 'now',
      specialRequests: 'High floor please',
      propertyCoverPhoto: 'https://cdn.example/snapshot.jpg',
      property: {
        id: 'prop-1',
        name: 'Test Stay',
        slug: 'test-stay',
        supplierId: 'supplier-1',
        city: 'Accra',
        country: 'Ghana',
        data: {
          address: '1 Test Road, Accra',
          photos: ['https://cdn.example/current.jpg'],
        },
      },
      createdAt: new Date('2026-12-01T00:00:00.000Z'),
      updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    };

    const result = serializeStayBooking(row);

    expect(result).toMatchObject({
      guestName: 'Ama Mensah',
      guestFirstName: 'Ama',
      guestLastName: 'Mensah',
      guestEmail: 'ama@example.com',
      guestPhone: '+233241234567',
      adults: 2,
      children: 1,
      childAges: [7],
      rooms: 2,
      guests: 3,
      roomName: 'Deluxe Suite',
      ratePlanName: 'Flexible rate',
      specialRequests: 'High floor please',
      propertyAddress: '1 Test Road, Accra',
      propertyCoverPhoto: 'https://cdn.example/snapshot.jpg',
    });
  });

  it('falls back to legacy fields and the property photo for older bookings', () => {
    const result = serializeStayBooking({
      id: 'booking-2',
      bookingNumber: 'TRG-S-2',
      propertyId: 'prop-2',
      guestName: 'Kofi Guest',
      guestEmail: null,
      guestPhone: null,
      checkIn: new Date('2026-12-20T00:00:00.000Z'),
      checkOut: new Date('2026-12-22T00:00:00.000Z'),
      nights: 2,
      guests: 2,
      amount: 200,
      currency: 'USD',
      status: 'NEW',
      paymentStatus: 'PENDING',
      property: {
        id: 'prop-2',
        name: 'Legacy Stay',
        slug: null,
        data: { photos: ['https://cdn.example/legacy.jpg'] },
        city: 'Kumasi',
        country: 'Ghana',
      },
    });

    expect(result).toMatchObject({
      guestName: 'Kofi Guest',
      guestEmail: '',
      guestPhone: '',
      adults: 2,
      children: 0,
      childAges: [],
      rooms: 1,
      propertyCoverPhoto: 'https://cdn.example/legacy.jpg',
      propertyAddress: 'Kumasi, Ghana',
    });
  });
});
