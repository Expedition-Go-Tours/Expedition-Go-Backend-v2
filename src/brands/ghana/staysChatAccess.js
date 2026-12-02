const prisma = require('../../core/services/prismaClient');
const AppError = require('../../core/services/appError');

/**
 * A Stays reservation can only start a conversation with the customer
 * account linked to that reservation. This guard prevents a supplier member
 * from using the booking context as a way to message an arbitrary user.
 */
async function assertStayBookingCustomer(req, _res, next) {
  try {
    const body = req.body || {};
    const recipientId = typeof body.recipientId === 'string' ? body.recipientId.trim() : '';
    const stayBookingId = typeof body.stayBookingId === 'string' ? body.stayBookingId.trim() : '';
    if (!recipientId) return next(new AppError('recipientId is required', 400));
    if (!stayBookingId) return next(new AppError('stayBookingId is required', 400));

    const supplierId = req.supplierId || req.user?.id;
    const booking = await prisma.stayBooking.findFirst({
      where: { id: stayBookingId, supplierId },
      select: { id: true, customerId: true, propertyId: true },
    });
    if (!booking) return next(new AppError('Reservation not found', 404));
    if (!booking.customerId || booking.customerId !== recipientId) {
      return next(new AppError('This reservation is not linked to a customer account', 400));
    }

    // Force the context the chat controller uses; never trust client-supplied
    // type/domain/property for a Stays reservation conversation.
    req.body = {
      ...body,
      recipientId,
      stayBookingId,
      type: 'SUPPLIER_CUSTOMER',
      domain: 'STAYS',
      propertyId: booking.propertyId,
    };
    next();
  } catch (error) {
    next(error);
  }
}

module.exports = { assertStayBookingCustomer };
