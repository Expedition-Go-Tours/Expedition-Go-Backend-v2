jest.mock('../../src/core/services/prismaClient', () => ({
  stayBooking: { findFirst: jest.fn() },
}));

const prisma = require('../../src/core/services/prismaClient');
const { assertStayBookingCustomer } = require('../../src/brands/ghana/staysChatAccess');

describe('assertStayBookingCustomer', () => {
  let req;
  let next;

  beforeEach(() => {
    jest.clearAllMocks();
    req = {
      supplierId: 'sup-1',
      user: { id: 'user-1' },
      body: { recipientId: 'guest-1', stayBookingId: 'sb-1' },
    };
    next = jest.fn();
  });

  it('stamps the booking context and forces a Stays supplier/customer thread', async () => {
    prisma.stayBooking.findFirst.mockResolvedValue({
      id: 'sb-1',
      customerId: 'guest-1',
      propertyId: 'sp-1',
    });

    await assertStayBookingCustomer(req, {}, next);

    expect(prisma.stayBooking.findFirst).toHaveBeenCalledWith({
      where: { id: 'sb-1', supplierId: 'sup-1' },
      select: { id: true, customerId: true, propertyId: true },
    });
    expect(req.body).toEqual({
      recipientId: 'guest-1',
      stayBookingId: 'sb-1',
      type: 'SUPPLIER_CUSTOMER',
      domain: 'STAYS',
      propertyId: 'sp-1',
    });
    expect(next).toHaveBeenCalledWith();
  });

  it('rejects a recipient who is not the booking customer', async () => {
    prisma.stayBooking.findFirst.mockResolvedValue({
      id: 'sb-1',
      customerId: 'guest-other',
      propertyId: 'sp-1',
    });

    await assertStayBookingCustomer(req, {}, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
    expect(req.body.type).toBeUndefined();
  });

  it('rejects a reservation with no linked customer account', async () => {
    prisma.stayBooking.findFirst.mockResolvedValue({
      id: 'sb-1',
      customerId: null,
      propertyId: 'sp-1',
    });

    await assertStayBookingCustomer(req, {}, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
  });

  it('rejects a reservation outside the supplier account', async () => {
    prisma.stayBooking.findFirst.mockResolvedValue(null);

    await assertStayBookingCustomer(req, {}, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 404 }));
  });

  it('requires both the customer and reservation ids', async () => {
    req.body = { stayBookingId: 'sb-1' };
    await assertStayBookingCustomer(req, {}, next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));

    next.mockClear();
    req.body = { recipientId: 'guest-1' };
    await assertStayBookingCustomer(req, {}, next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
  });
});
