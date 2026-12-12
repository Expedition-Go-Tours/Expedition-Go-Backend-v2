/**
 * Cancellation notices — the supplier team copy and the admin-bell record.
 *
 * The rule this protects: every cancel path tells the supplier and records it
 * for ops, and the wording has to say who cancelled and what happened to the
 * money, because that is the first question support is asked.
 */

jest.mock('../../src/core/services/queue', () => ({ enqueueNotification: jest.fn() }));
jest.mock('../../src/core/services/adminNotificationService', () => ({ notifyAdmin: jest.fn() }));

const { enqueueNotification } = require('../../src/core/services/queue');
const { notifyAdmin } = require('../../src/core/services/adminNotificationService');
const {
  notifyBookingCancelled,
  notifyAdminBookingCancelled,
  notifySupplierBookingCancelled,
} = require('../../src/core/services/bookingCancelledNotice');

function booking(overrides = {}) {
  return {
    id: 'b-1',
    bookingNumber: 'TRG-1234-2026-1',
    grossAmount: 250,
    paymentStatus: 'SUCCEEDED',
    tour: { title: 'Accra City Walk', supplierId: 'sup-1' },
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  enqueueNotification.mockResolvedValue({ id: 'n-1' });
  notifyAdmin.mockResolvedValue({ success: true });
});

describe('notifySupplierBookingCancelled', () => {
  it('sends BOOKING_CANCELLED to the supplier so the team fan-out can run', async () => {
    await notifySupplierBookingCancelled(booking(), { origin: 'CUSTOMER', code: 'CUSTOMER_REQUESTED_CANCEL' });

    expect(enqueueNotification).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'sup-1',
      type: 'BOOKING_CANCELLED',
      title: expect.stringContaining('by Customer'),
      data: expect.objectContaining({ bookingId: 'b-1', cancellationOrigin: 'CUSTOMER' }),
    }));
    expect(enqueueNotification.mock.calls[0][0].message).toContain('the customer asked to cancel');
  });

  it('skips without a supplier instead of throwing', async () => {
    const result = await notifySupplierBookingCancelled(booking({ tour: { title: 'X' } }), {});
    expect(result).toEqual({ skipped: 'no-supplier' });
    expect(enqueueNotification).not.toHaveBeenCalled();
  });

  it('accepts an explicit supplierId for bookings loaded without a tour join', async () => {
    await notifySupplierBookingCancelled(
      booking({ tour: undefined }),
      { origin: 'SYSTEM', supplierId: 'sup-2' },
    );
    expect(enqueueNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: 'sup-2' }));
  });

  it('never rejects when the queue rejects', async () => {
    enqueueNotification.mockRejectedValue(new Error('redis down'));
    await expect(
      notifySupplierBookingCancelled(booking(), { origin: 'SYSTEM' }),
    ).resolves.toBeUndefined();
  });
});

describe('notifyAdminBookingCancelled', () => {
  it('records the cancellation for ops with the triage fields attached', async () => {
    await notifyAdminBookingCancelled(booking(), {
      origin: 'SUPPLIER',
      code: 'PAYMENT_NOT_COLLECTED',
      refundStatus: 'SUCCEEDED',
      refundAmount: 250,
    });

    expect(notifyAdmin).toHaveBeenCalledWith(expect.objectContaining({
      type: 'BOOKING_CANCELLED',
      title: 'Booking Cancelled by Supplier',
      data: expect.objectContaining({
        bookingId: 'b-1',
        bookingNumber: 'TRG-1234-2026-1',
        tourTitle: 'Accra City Walk',
        supplierId: 'sup-1',
        cancellationOrigin: 'SUPPLIER',
        refundStatus: 'SUCCEEDED',
        refundAmount: 250,
        amount: 250,
      }),
    }));
  });

  it('distinguishes a failed refund from a cancellation with no money involved', async () => {
    await notifyAdminBookingCancelled(booking({ paymentStatus: 'SUCCEEDED' }), {
      origin: 'CUSTOMER',
      refundStatus: 'FAILED',
    });
    expect(notifyAdmin.mock.calls[0][0].message).toContain('Refund FAILED');

    notifyAdmin.mockClear();
    await notifyAdminBookingCancelled(booking({ paymentStatus: 'PENDING' }), {
      origin: 'SYSTEM',
      refundStatus: 'NOT_APPLICABLE',
    });
    expect(notifyAdmin.mock.calls[0][0].message).toContain('Nothing was charged');
  });

  it('defaults to the platform origin when none is given', async () => {
    await notifyAdminBookingCancelled(booking(), {});
    expect(notifyAdmin.mock.calls[0][0].title).toBe('Booking Cancelled by Platform');
  });
});

describe('notifyBookingCancelled', () => {
  it('writes both notices exactly once', async () => {
    await notifyBookingCancelled(booking(), { origin: 'SYSTEM', reason: 'the checkout session expired' });
    expect(enqueueNotification).toHaveBeenCalledTimes(1);
    expect(notifyAdmin).toHaveBeenCalledTimes(1);
  });

  it('resolves even when both sinks fail', async () => {
    enqueueNotification.mockRejectedValue(new Error('queue down'));
    notifyAdmin.mockRejectedValue(new Error('db down'));
    await expect(notifyBookingCancelled(booking(), {})).resolves.toBeUndefined();
  });
});
