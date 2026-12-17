jest.mock('../../src/core/services/appError', () => class AppError extends Error {
  constructor(message, statusCode, meta = {}) {
    super(message);
    this.statusCode = statusCode;
    this.errorCode = meta.code || null;
  }
});

const {
  isBlockedLiveCheckoutUser,
  blockLiveTestCheckout,
} = require('../../middleware/livePaymentGuard');

const originalEnv = { ...process.env };

afterEach(() => {
  process.env.STRIPE_SECRET_KEY = originalEnv.STRIPE_SECRET_KEY;
  process.env.LIVE_PAYMENT_BLOCKED_EMAILS = originalEnv.LIVE_PAYMENT_BLOCKED_EMAILS;
});

describe('livePaymentGuard', () => {
  beforeEach(() => {
    process.env.STRIPE_SECRET_KEY = 'rk_live_example';
    process.env.LIVE_PAYMENT_BLOCKED_EMAILS = 'expdeveloper2@gmail.com, other@example.com';
  });

  it('blocks a configured test email on a live Stripe key', () => {
    expect(isBlockedLiveCheckoutUser({ email: 'EXPDeveloper2@gmail.com' })).toBe(true);
    const next = jest.fn();
    blockLiveTestCheckout({ user: { email: 'expdeveloper2@gmail.com' } }, {}, next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({
      statusCode: 403,
      errorCode: 'LIVE_TEST_ACCOUNT_BLOCKED',
    }));
  });

  it('allows normal customers and anonymous requests', () => {
    const next = jest.fn();
    blockLiveTestCheckout({ user: { email: 'customer@example.com' } }, {}, next);
    expect(next).toHaveBeenCalledWith();
    const nextAnon = jest.fn();
    blockLiveTestCheckout({}, {}, nextAnon);
    expect(nextAnon).toHaveBeenCalledWith();
  });

  it('does not block on test keys or when the allow-list is empty', () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_example';
    expect(isBlockedLiveCheckoutUser({ email: 'expdeveloper2@gmail.com' })).toBe(false);
    process.env.STRIPE_SECRET_KEY = 'rk_live_example';
    process.env.LIVE_PAYMENT_BLOCKED_EMAILS = '';
    expect(isBlockedLiveCheckoutUser({ email: 'expdeveloper2@gmail.com' })).toBe(false);
  });
});
