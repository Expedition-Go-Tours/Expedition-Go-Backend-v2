jest.mock('../../src/core/services/prismaClient', () => ({
  stayBooking: { findUnique: jest.fn(), findMany: jest.fn() },
  stayReview: { findMany: jest.fn(), create: jest.fn() },
  stayProperty: { findFirst: jest.fn(), findMany: jest.fn() },
  stayWishlistItem: { findMany: jest.fn() },
  stayPayment: { findUnique: jest.fn() },
  $transaction: jest.fn(),
  $queryRawUnsafe: jest.fn(),
}));
jest.mock('../../src/core/services/queue', () => ({
  enqueueNotification: jest.fn(() => Promise.resolve()),
  enqueueEvent: jest.fn(() => Promise.resolve()),
  enqueueEmail: jest.fn(() => Promise.resolve()),
}));
jest.mock('../../src/core/services/staysRealtime', () => ({ emitStayEvent: jest.fn() }));

const prisma = require('../../src/core/services/prismaClient');
const { enqueueNotification } = require('../../src/core/services/queue');
const controller = require('../../src/brands/ghana/staysPublicController');

function makeRes() {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  };
}

const booking = {
  id: 'booking-1',
  bookingNumber: 'TRG-S-1',
  supplierId: 'supplier-1',
  propertyId: 'prop-1',
  customerId: 'user-1',
  guestName: 'Ama Guest',
  guestEmail: 'ama@example.com',
  roomName: 'Standard Room',
  checkIn: new Date('2026-12-01T00:00:00.000Z'),
  checkOut: new Date('2026-12-03T00:00:00.000Z'),
  nights: 2,
  amount: 200,
  currency: 'USD',
  status: 'CONFIRMED',
  paymentStatus: 'SUCCEEDED',
  origin: 'MARKETPLACE',
  property: { id: 'prop-1', name: 'Test Stay', slug: 'test-stay', supplierId: 'supplier-1' },
  reviews: [],
};

const createdReview = {
  id: 'review-1',
  propertyId: 'prop-1',
  bookingId: 'booking-1',
  rating: 5,
  text: 'Lovely stay',
  status: 'APPROVED',
  guestName: 'Ama Guest',
  reply: null,
  repliedAt: null,
  createdAt: new Date('2026-12-04T00:00:00.000Z'),
  updatedAt: new Date('2026-12-04T00:00:00.000Z'),
  property: {
    id: 'prop-1',
    name: 'Test Stay',
    slug: 'test-stay',
    data: { photos: ['https://cdn.example/stay.jpg'] },
  },
  booking: {
    id: 'booking-1',
    bookingNumber: 'TRG-S-1',
    roomName: 'Standard Room',
    checkIn: new Date('2026-12-01T00:00:00.000Z'),
    checkOut: new Date('2026-12-03T00:00:00.000Z'),
    nights: 2,
  },
};

describe('Stays customer reviews', () => {
  let res;
  let next;

  beforeEach(() => {
    jest.clearAllMocks();
    res = makeRes();
    next = jest.fn();
  });

  it('lists the signed-in customer stay reviews with property and booking context', async () => {
    prisma.stayReview.findMany.mockResolvedValue([createdReview]);
    const req = { user: { id: 'user-1' } };

    await controller.listMyReviews(req, res, next);

    expect(prisma.stayReview.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { customerId: 'user-1' },
    }));
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      status: 'success',
      data: {
        reviews: [expect.objectContaining({
          id: 'review-1',
          propertyName: 'Test Stay',
          propertySlug: 'test-stay',
          propertyPhoto: 'https://cdn.example/stay.jpg',
          bookingNumber: 'TRG-S-1',
          checkIn: '2026-12-01',
          checkOut: '2026-12-03',
          rating: 5,
          text: 'Lovely stay',
          status: 'APPROVED',
        })],
      },
    });
  });

  it('rejects a review before the stay check-out date', async () => {
    prisma.stayBooking.findUnique.mockResolvedValue({
      ...booking,
      checkOut: new Date('2099-01-01T00:00:00.000Z'),
    });
    const req = {
      user: { id: 'user-1', name: 'Ama Guest' },
      params: { id: 'booking-1' },
      body: { rating: 5, text: 'Great' },
    };

    await controller.createBookingReview(req, res, next);

    expect(prisma.stayReview.create).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({
      message: 'You can review your stay after check-out',
    }));
  });

  it('rejects a second review for the same booking', async () => {
    prisma.stayBooking.findUnique.mockResolvedValue({
      ...booking,
      reviews: [{ id: 'existing-review' }],
    });
    const req = {
      user: { id: 'user-1', name: 'Ama Guest' },
      params: { id: 'booking-1' },
      body: { rating: 4, text: 'Again' },
    };

    await controller.createBookingReview(req, res, next);

    expect(prisma.stayReview.create).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({
      message: 'You have already reviewed this stay',
    }));
  });

  it('creates an approved review after check-out and notifies the supplier', async () => {
    prisma.stayBooking.findUnique.mockResolvedValue(booking);
    prisma.stayReview.create.mockResolvedValue(createdReview);
    const req = {
      user: { id: 'user-1', name: 'Ama Guest' },
      params: { id: 'booking-1' },
      body: { rating: 5, text: '  Lovely stay  ' },
    };

    await controller.createBookingReview(req, res, next);

    expect(prisma.stayReview.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        bookingId: 'booking-1',
        customerId: 'user-1',
        propertyId: 'prop-1',
        supplierId: 'supplier-1',
        rating: 5,
        text: 'Lovely stay',
        status: 'APPROVED',
      }),
      include: expect.any(Object),
    });
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith({
      status: 'success',
      data: { review: expect.objectContaining({ id: 'review-1', rating: 5 }) },
    });
    expect(enqueueNotification).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'supplier-1',
      type: 'REVIEW_RECEIVED',
      domain: 'STAYS',
    }));
  });

  it('rejects ratings outside 1–5', async () => {
    prisma.stayBooking.findUnique.mockResolvedValue(booking);
    const req = {
      user: { id: 'user-1', name: 'Ama Guest' },
      params: { id: 'booking-1' },
      body: { rating: 0, text: 'Bad input' },
    };

    await controller.createBookingReview(req, res, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({
      message: 'Choose a rating from 1 to 5',
    }));
  });
});
