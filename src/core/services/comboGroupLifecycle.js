/**
 * Stripe combo checkout lifecycle — settle paid groups or expire abandoned
 * ones authoritatively on the server.
 *
 * A combo form submit reserves per-tour CheckoutDrafts and creates ONE Stripe
 * PaymentIntent for the whole group. Before payment the intent sits in
 * `requires_payment_method`; the browser's Payment Element is the only thing
 * that confirms it. If the traveller abandons (or closes the tab), the group
 * must NOT depend on the browser polling `/checkout/combo/:groupId`: a sweep
 * retrieves the intent, materializes an already-paid group, or cancels an
 * unconfirmed intent and releases every draft + the group atomically.
 */

const prisma = require('./prismaClient');
const {
  getStripe,
  createRefund,
  notifyBookingsSettled,
} = require('./stripeHelpers');
const { materializeComboGroupInTx } = require('./comboCheckout');
const { notifyAdmin } = require('./adminNotificationService');

const COMBO_HOLD_GRACE_MINUTES = 2;
const COMBO_SWEEP_LIMIT = 50;

async function expireGroupRowsInTx(tx, groupId, now = new Date()) {
  const drafts = await tx.checkoutDraft.findMany({
    where: { groupId, status: 'HOLDING' },
    select: { id: true },
  });
  await tx.checkoutDraft.updateMany({
    where: { groupId, status: 'HOLDING' },
    data: { status: 'EXPIRED' },
  });
  const updated = await tx.checkoutGroup.updateMany({
    where: { id: groupId, status: 'HOLDING' },
    data: { status: 'EXPIRED' },
  });
  if (updated.count > 0 && tx.superSaleReward) {
    const { releaseSuperSaleRewardForDraft } = require('../../brands/ghana/superSaleReward');
    for (const draft of drafts) {
      await releaseSuperSaleRewardForDraft(tx, draft.id, now).catch(() => {});
    }
  }
  return { released: updated.count > 0 ? drafts.length : 0 };
}

async function expireStripeComboGroupRows(groupId, now = new Date()) {
  return prisma.$transaction(async (tx) => expireGroupRowsInTx(tx, groupId, now));
}

async function settlePaidComboGroup(group, intent) {
  let combo;
  try {
    combo = await prisma.$transaction((tx) => materializeComboGroupInTx(tx, group.id, intent));
  } catch (err) {
    console.error(`[ComboCleanup] Could not materialize paid group ${group.id}:`, err.message);
    return { outcome: 'retry', groupId: group.id, error: err.message };
  }

  if (!combo) return { outcome: 'skipped', groupId: group.id, reason: 'already_settled_or_expired' };
  if (combo.oversold) {
    try {
      await createRefund(intent.id);
    } catch (err) {
      console.error(`[ComboCleanup] Oversold refund failed for ${intent.id}:`, err.message);
      notifyAdmin({
        type: 'REFUND_NEEDS_ATTENTION',
        title: 'Combo Oversold — Refund Failed',
        message: `Combo group ${group.id} was paid but oversold and the Stripe refund for ${intent.id} failed: ${err.message}`,
        data: { groupId: group.id, paymentIntentId: intent.id },
      }).catch(() => {});
      return { outcome: 'refund_failed', groupId: group.id };
    }
    notifyAdmin({
      type: 'REFUND_NEEDS_ATTENTION',
      title: 'Combo Oversold — Refunded',
      message: `Combo group ${group.id} was paid but could not be fulfilled; ${combo.total} ${combo.currency} was refunded in full.`,
      data: { groupId: group.id, paymentIntentId: intent.id },
    }).catch(() => {});
    return { outcome: 'refunded', groupId: group.id };
  }

  if (combo.ok) {
    try {
      notifyBookingsSettled(combo.bookings, {
        paymentIntentId: intent.id,
        source: 'combo_sweep',
      });
    } catch (err) {
      console.error(`[ComboCleanup] Settlement notifications failed for group ${group.id}:`, err.message);
    }
    return { outcome: 'materialized', groupId: group.id, bookings: combo.bookings };
  }
  return { outcome: 'skipped', groupId: group.id };
}

/**
 * Resolve one Stripe combo group from the provider's authoritative state:
 *
 *  - succeeded  → materialize all drafts into bookings (or refund if oversold)
 *  - processing → leave for the next sweep (async payment in flight)
 *  - cancelable → cancel the PaymentIntent, expire drafts + group atomically
 *  - canceled   → expire drafts + group atomically
 *
 * Stripe errors return `retry` without touching holds so the next sweep can
 * reconcile instead of releasing seats whose payment state we could not read.
 */
async function settleOrExpireStripeComboGroup(groupOrId, opts = {}) {
  const now = opts.now || new Date();
  const groupId = typeof groupOrId === 'string' ? groupOrId : groupOrId?.id;
  if (!groupId) return { outcome: 'skipped', reason: 'missing_group' };

  const group = await prisma.checkoutGroup.findUnique({
    where: { id: groupId },
    select: {
      id: true,
      status: true,
      paymentProvider: true,
      stripePaymentIntentId: true,
      expiresAt: true,
    },
  });
  if (!group || group.status !== 'HOLDING') {
    return { outcome: 'skipped', groupId, status: group?.status || null };
  }
  if (group.paymentProvider !== 'STRIPE') {
    return { outcome: 'skipped', groupId, reason: 'not_stripe' };
  }

  let intent = null;
  if (group.stripePaymentIntentId) {
    try {
      intent = await getStripe().paymentIntents.retrieve(group.stripePaymentIntentId);
    } catch (err) {
      console.error(`[ComboCleanup] Could not retrieve PaymentIntent for ${groupId}:`, err.message);
      return { outcome: 'retry', groupId, error: err.message };
    }

    if (intent.status === 'succeeded') {
      return settlePaidComboGroup(group, intent);
    }
    if (intent.status === 'processing') {
      return { outcome: 'retry', groupId, reason: 'processing' };
    }
    if (intent.status !== 'canceled') {
      try {
        intent = await getStripe().paymentIntents.cancel(intent.id);
      } catch (err) {
        // The intent may have succeeded/canceled between retrieve and cancel.
        try {
          const refreshed = await getStripe().paymentIntents.retrieve(intent.id);
          if (refreshed.status === 'succeeded') {
            return settlePaidComboGroup(group, refreshed);
          }
          if (refreshed.status === 'processing') {
            return { outcome: 'retry', groupId, reason: 'processing' };
          }
          if (refreshed.status !== 'canceled') {
            console.error(`[ComboCleanup] Could not cancel PaymentIntent ${intent.id}:`, err.message);
            return { outcome: 'retry', groupId, error: err.message };
          }
          intent = refreshed;
        } catch (refreshErr) {
          console.error(`[ComboCleanup] PaymentIntent state unknown for ${intent.id}:`, refreshErr.message);
          return { outcome: 'retry', groupId, error: refreshErr.message };
        }
      }
    }
  }

  try {
    const { released } = await expireStripeComboGroupRows(group.id, now);
    return {
      outcome: 'expired',
      groupId: group.id,
      released,
      paymentIntentId: group.stripePaymentIntentId || null,
    };
  } catch (err) {
    console.error(`[ComboCleanup] Could not expire group ${group.id}:`, err.message);
    return { outcome: 'retry', groupId: group.id, error: err.message };
  }
}

/**
 * Server-side sweep for abandoned Stripe combo holds. Runs from the cleanup
 * worker and is independent of the browser: every HOLDING Stripe group past
 * `expiresAt + grace` is settled or canceled exactly once.
 */
async function expireStaleStripeComboGroups(opts = {}) {
  const now = opts.now || new Date();
  const graceMinutes = opts.graceMinutes != null ? opts.graceMinutes : COMBO_HOLD_GRACE_MINUTES;
  const cutoff = new Date(now.getTime() - graceMinutes * 60 * 1000);

  const groups = await prisma.checkoutGroup.findMany({
    where: {
      status: 'HOLDING',
      paymentProvider: 'STRIPE',
      expiresAt: { lt: cutoff },
    },
    orderBy: { expiresAt: 'asc' },
    take: COMBO_SWEEP_LIMIT,
    select: { id: true, expiresAt: true },
  });

  const summary = {
    stale: groups.length,
    expired: 0,
    materialized: 0,
    refunded: 0,
    skipped: 0,
    retried: 0,
  };
  if (groups.length === 0) return summary;

  for (const group of groups) {
    const result = await settleOrExpireStripeComboGroup(group, { now });
    if (result.outcome === 'expired') summary.expired += 1;
    else if (result.outcome === 'materialized') summary.materialized += 1;
    else if (result.outcome === 'refunded' || result.outcome === 'refund_failed') summary.refunded += 1;
    else if (result.outcome === 'retry') summary.retried += 1;
    else summary.skipped += 1;
  }

  console.log(
    `[ComboCleanup] Stripe combo sweep: ${summary.stale} stale → ${summary.materialized} materialized, ` +
    `${summary.expired} expired, ${summary.refunded} refunded, ${summary.retried} retried, ${summary.skipped} skipped`
  );
  return summary;
}

module.exports = {
  COMBO_HOLD_GRACE_MINUTES,
  settleOrExpireStripeComboGroup,
  expireStaleStripeComboGroups,
};
