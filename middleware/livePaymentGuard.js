/**
 * Safety guard for internal/test accounts on the live Stripe account.
 *
 * Production is the only backend shared by preview/storetabs and admin testers,
 * so a live PaymentIntent created during an internal test shows up on the real
 * Stripe dashboard. Configure internal test account emails in
 * LIVE_PAYMENT_BLOCKED_EMAILS to stop them before any hold or PaymentIntent is
 * created. Stripe test-mode keys and non-live environments are never blocked.
 */

const AppError = require('../src/core/services/appError');

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function blockedLivePaymentEmails() {
  return new Set(
    String(process.env.LIVE_PAYMENT_BLOCKED_EMAILS || '')
      .split(',')
      .map(normalizeEmail)
      .filter(Boolean),
  );
}

function isLiveStripeKeyConfigured() {
  return /^(sk|rk)_live_/.test(String(process.env.STRIPE_SECRET_KEY || ''));
}

function isBlockedLiveCheckoutUser(user) {
  if (!user || !isLiveStripeKeyConfigured()) return false;
  const email = normalizeEmail(user.email);
  if (!email) return false;
  return blockedLivePaymentEmails().has(email);
}

function blockLiveTestCheckout(req, res, next) {
  if (isBlockedLiveCheckoutUser(req.user)) {
    return next(new AppError(
      'This internal test account cannot start a live payment. Sign in with a customer account or use Stripe test mode.',
      403,
      { code: 'LIVE_TEST_ACCOUNT_BLOCKED' },
    ));
  }
  return next();
}

module.exports = {
  blockedLivePaymentEmails,
  isLiveStripeKeyConfigured,
  isBlockedLiveCheckoutUser,
  blockLiveTestCheckout,
};
