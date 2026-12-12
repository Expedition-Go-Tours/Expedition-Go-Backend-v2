/**
 * Cancellation notices — the admin-bell record.
 *
 * The rule this protects: every cancel path records itself for operations, and
 * the wording says who cancelled and what happened to the money, because that
 * is the first question support is asked. The supplier is deliberately NOT
 * notified from here — they are told by the paths that own a confirmed booking
 * (a declined card never became a booking they knew about).
 */

jest.mock('../../src/core/services/adminNotificationService', () => ({ notifyAdmin: jest.fn() }));

const { notifyAdmin } = require('../../src/core/services/adminNotificationService');
const notice = require('../../src/core/services/bookingCancelledNotice');
const { notifyAdminBookingCancelled } = notice;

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
  notifyAdmin.mockResolvedValue({ success: true });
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

  it('spells out known cancellation codes', async () => {
    await notifyAdminBookingCancelled(booking({ paymentStatus: 'PENDING' }), {
      origin: 'SYSTEM',
      code: 'PAYMENT_NOT_COMPLETED',
    });
    expect(notifyAdmin.mock.calls[0][0].message).toContain('payment was not completed');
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

  it('names the origin, defaulting to the platform', async () => {
    await notifyAdminBookingCancelled(booking(), {});
    expect(notifyAdmin.mock.calls[0][0].title).toBe('Booking Cancelled by Platform');
  });

  it('resolves even when the write fails', async () => {
    notifyAdmin.mockRejectedValue(new Error('db down'));
    await expect(notifyAdminBookingCancelled(booking(), {})).resolves.toBeUndefined();
  });
});

describe('scope of this module', () => {
  it('does not export a supplier notifier', () => {
    // The supplier's copy belongs to the paths that own a confirmed booking.
    // Re-adding a supplier push here would resurrect the "cancelled a booking
    // they never heard of" noise that GetYourGuide's model avoids.
    expect(notice.notifySupplierBookingCancelled).toBeUndefined();
    expect(notice.notifyBookingCancelled).toBeUndefined();
  });
});
