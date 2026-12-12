/**
 * Releasing the card hold behind a cancelled reserve-now-pay-later booking.
 *
 * The cancellation itself stops the sweep from charging the row, but the
 * unconfirmed PaymentIntent stayed open on the customer's card. These tests pin
 * that we cancel it, and — just as important — that we never cancel one that
 * already took money or is mid-flight.
 */

const mockRetrieve = jest.fn();
const mockCancel = jest.fn();

jest.mock('../../src/core/services/stripeHelpers', () => ({
  getStripe: jest.fn(() => ({
    paymentIntents: { retrieve: (...args) => mockRetrieve(...args), cancel: (...args) => mockCancel(...args) },
  })),
}));

const { releaseUnsettledPayment } = require('../../src/core/services/releaseUnsettledPayment');

function booking(overrides = {}) {
  return {
    id: 'booking_1',
    paymentStatus: 'PENDING',
    paymentProvider: 'STRIPE',
    stripePaymentIntentId: 'pi_1',
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockCancel.mockResolvedValue({ id: 'pi_1', status: 'canceled' });
});

describe('releaseUnsettledPayment', () => {
  it('cancels the unconfirmed intent of an unpaid booking', async () => {
    mockRetrieve.mockResolvedValue({ id: 'pi_1', status: 'requires_confirmation' });

    const result = await releaseUnsettledPayment(booking());

    expect(result).toEqual({ released: true, reason: 'requires_confirmation' });
    expect(mockCancel).toHaveBeenCalledWith('pi_1', { cancellation_reason: 'requested_by_customer' });
  });

  it('leaves a paid booking alone — the refund path owns it', async () => {
    const result = await releaseUnsettledPayment(booking({ paymentStatus: 'SUCCEEDED' }));

    expect(result.released).toBe(false);
    expect(mockRetrieve).not.toHaveBeenCalled();
    expect(mockCancel).not.toHaveBeenCalled();
  });

  it('never cancels an intent that already succeeded or is processing', async () => {
    for (const status of ['succeeded', 'processing', 'requires_capture']) {
      mockRetrieve.mockResolvedValue({ id: 'pi_1', status });

      const result = await releaseUnsettledPayment(booking());

      expect(result).toEqual({ released: false, reason: status });
    }
    expect(mockCancel).not.toHaveBeenCalled();
  });

  it('is a no-op when the booking holds no intent', async () => {
    const result = await releaseUnsettledPayment(booking({ stripePaymentIntentId: null }));

    expect(result).toEqual({ released: false, reason: 'nothing_held' });
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it('does not try to void a PayPal order', async () => {
    const result = await releaseUnsettledPayment(booking({ paymentProvider: 'PAYPAL' }));

    expect(result.released).toBe(false);
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it('swallows a Stripe failure — the cancellation already committed', async () => {
    mockRetrieve.mockRejectedValue(new Error('network down'));

    const result = await releaseUnsettledPayment(booking());

    expect(result).toEqual({ released: false, reason: 'stripe_error' });
  });
});
