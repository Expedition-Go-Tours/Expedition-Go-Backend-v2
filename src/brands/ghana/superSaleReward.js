/**
 * TravioGhana Super Sale — email-bound next-tour reward.
 *
 * Booking all four hero tours as one paid SUPER_SALE CheckoutGroup earns one
 * 3% reward on the customer's NEXT tour, provided it is:
 *  - not one of the four hero tours,
 *  - booked while signed in with the same account email as the Super Sale,
 *  - booked with the same contact/lead-traveler email,
 *  - used once before SUPER_SALE_REWARD_EXPIRES_AT (10 Jan 2027 23:59 UTC).
 *
 * Lifecycle: ACTIVE → RESERVED (pay-now checkout draft holds it) → USED (the
 * webhook materializes the booking); abandoned/expired drafts release it back
 * to ACTIVE; cancelling/fully refunding the reward-bearing booking restores
 * it if still in date; refunding the source Super Sale group revokes it.
 */

const prisma = require('../../core/services/prismaClient');
const bookingEmail = require('../../core/services/bookingEmail');
const {
  HERO_TOUR_IDS,
  SUPER_SALE_NEXT_TOUR_PCT,
  SUPER_SALE_REWARD_EXPIRES_AT,
  isHeroTourId,
  isExpeditionGoSupplier,
} = require('./decemberDeals');

function normalizeEmail(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';
  // Tests sometimes partially mock bookingEmail; production always provides
  // canonicalEmail (lowercase local part + ASCII/punycode domain).
  return typeof bookingEmail.canonicalEmail === 'function'
    ? bookingEmail.canonicalEmail(raw)
    : raw.toLowerCase();
}

function round2(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

/**
 * Apply the reward to an already-priced tour (after existing offers/promo).
 * Computes 3% on the after-offer total in integer cents. Returns the updated
 * pricing object with reward snapshot fields, or the original pricing when
 * there is nothing to discount.
 */
function applySuperSaleRewardToPricing(pricing, reward) {
  if (!pricing || !reward) return pricing;
  const baseTotal = Number(pricing.total);
  if (!Number.isFinite(baseTotal) || baseTotal <= 0) return pricing;

  const percent = Number.isFinite(Number(reward.discountPercent))
    ? Number(reward.discountPercent)
    : SUPER_SALE_NEXT_TOUR_PCT;
  const totalCents = Math.round(baseTotal * 100);
  const discountCents = Math.min(totalCents, Math.round((totalCents * percent) / 100));
  if (discountCents <= 0) return pricing;

  const discount = discountCents / 100;
  const total = Math.max(0, (totalCents - discountCents) / 100);
  const previousDiscount = Number(pricing.discount) || 0;

  return {
    ...pricing,
    discount: round2(previousDiscount + discount),
    total,
    superSaleRewardId: reward.id,
    superSaleRewardDiscount: discount,
    superSaleReward: {
      id: reward.id,
      email: reward.email,
      discountPercent: percent,
      discount,
    },
  };
}

/**
 * Issue the single reward for a paid SUPER_SALE group. Idempotent: the unique
 * sourceGroupId index means duplicate webhook deliveries / retries cannot
 * create a second reward.
 */
async function issueSuperSaleRewardForGroup(tx, group, bookings) {
  if (!tx?.superSaleReward || !group || group.tier !== 'SUPER_SALE') return null;
  if (!Array.isArray(bookings) || bookings.length !== HERO_TOUR_IDS.length) return null;
  const ids = new Set(bookings.map((booking) => booking.tourId));
  if (!HERO_TOUR_IDS.every((id) => ids.has(id))) return null;

  const email = normalizeEmail(
    group.customer?.email
    || group.leadTraveler?.email
    || group.guestEmail
    || bookings.find((booking) => booking?.leadTravelerEmail)?.leadTravelerEmail
    || '',
  );
  if (!email) return null;

  try {
    return await tx.superSaleReward.create({
      data: {
        email,
        customerId: group.customerId || null,
        sourceGroupId: group.id,
        discountPercent: SUPER_SALE_NEXT_TOUR_PCT,
        status: 'ACTIVE',
        expiresAt: new Date(SUPER_SALE_REWARD_EXPIRES_AT),
      },
    });
  } catch (err) {
    // P2002: reward already issued for this group (idempotent webhook retry).
    if (err && err.code === 'P2002') return null;
    throw err;
  }
}

/**
 * Find a reward the signed-in customer can redeem for this tour right now.
 * Both the account email and the checkout contact email must match the email
 * used for the Super Sale; guests (no account email) are never eligible.
 */
async function findRedeemableSuperSaleReward({
  accountEmail,
  contactEmail,
  tourId,
  supplierName,
  supplier,
  now = new Date(),
  client = prisma,
}) {
  const account = normalizeEmail(accountEmail);
  const contact = normalizeEmail(contactEmail);
  if (!account || !contact || account !== contact) return null;
  if (isHeroTourId(tourId)) return null;
  const resolvedSupplierName = typeof supplierName === 'string' ? supplierName : supplier?.name;
  if (!isExpeditionGoSupplier(resolvedSupplierName)) return null;
  if (!client?.superSaleReward) return null;

  const reward = await client.superSaleReward.findFirst({
    where: {
      email: account,
      status: 'ACTIVE',
      expiresAt: { gt: now },
    },
    orderBy: { issuedAt: 'asc' },
  });
  if (!reward) return null;
  // Defensive guard against a database row carrying a malformed expiry.
  if (reward.expiresAt && new Date(reward.expiresAt) <= now) return null;
  return reward;
}

/** Pay-later path: atomically spend an ACTIVE reward with the new booking. */
async function claimSuperSaleRewardForBooking(tx, rewardId, now = new Date()) {
  if (!rewardId) return true;
  if (!tx?.superSaleReward) return false;
  const result = await tx.superSaleReward.updateMany({
    where: { id: rewardId, status: 'ACTIVE', expiresAt: { gt: now } },
    data: { status: 'USED', usedAt: now, reservedDraftId: null },
  });
  return result.count > 0;
}

/** Pay-now path: reserve the reward on the checkout draft transactionally. */
async function reserveSuperSaleRewardForDraft(tx, rewardId, draftId, now = new Date()) {
  if (!rewardId) return true;
  if (!tx?.superSaleReward) return false;
  const result = await tx.superSaleReward.updateMany({
    where: { id: rewardId, status: 'ACTIVE', expiresAt: { gt: now } },
    data: { status: 'RESERVED', reservedDraftId: draftId },
  });
  return result.count > 0;
}

/** Release a reward held by draftId (expired/released/superseded draft). */
async function releaseSuperSaleRewardForDraft(client, draftId, now = new Date()) {
  if (!draftId || !client?.superSaleReward) return;
  await client.superSaleReward.updateMany({
    where: { reservedDraftId: draftId, status: 'RESERVED', expiresAt: { lte: now } },
    data: { status: 'EXPIRED', reservedDraftId: null },
  });
  await client.superSaleReward.updateMany({
    where: { reservedDraftId: draftId, status: 'RESERVED', expiresAt: { gt: now } },
    data: { status: 'ACTIVE', reservedDraftId: null },
  });
}

/** Settlement: the reserved draft became a real booking. */
async function finalizeSuperSaleRewardForDraft(tx, rewardId, draftId, now = new Date()) {
  if (!rewardId) return true;
  if (!tx?.superSaleReward) return false;
  const result = await tx.superSaleReward.updateMany({
    where: { id: rewardId, status: 'RESERVED', reservedDraftId: draftId },
    data: { status: 'USED', reservedDraftId: null, usedAt: now },
  });
  return result.count > 0;
}

/**
 * Cancel/refund of a reward-bearing booking: restore the reward if it is
 * still in date and the source Super Sale group is still paid.
 */
async function restoreSuperSaleRewardForBooking(client, bookingId, now = new Date()) {
  if (!bookingId || !client?.booking || !client?.superSaleReward) return false;
  const booking = await client.booking.findUnique({
    where: { id: bookingId },
    select: { id: true, superSaleRewardId: true },
  });
  if (!booking?.superSaleRewardId) return false;
  const reward = await client.superSaleReward.findUnique({
    where: { id: booking.superSaleRewardId },
  });
  if (!reward || reward.status !== 'USED') return false;

  if (reward.expiresAt && new Date(reward.expiresAt) <= now) {
    await client.superSaleReward.updateMany({
      where: { id: reward.id, status: 'USED' },
      data: { status: 'EXPIRED', usedAt: null },
    });
    return false;
  }

  if (client.checkoutGroup) {
    const group = await client.checkoutGroup.findUnique({
      where: { id: reward.sourceGroupId },
      select: { status: true },
    });
    if (group && group.status && group.status !== 'PAID') {
      await client.superSaleReward.updateMany({
        where: { id: reward.id, status: 'USED' },
        data: { status: 'REVOKED', usedAt: null },
      });
      return false;
    }
  }

  await client.superSaleReward.updateMany({
    where: { id: reward.id, status: 'USED' },
    data: { status: 'ACTIVE', usedAt: null },
  });
  return true;
}

/** Revoke an unused reward when its source Super Sale group is refunded. */
async function revokeSuperSaleRewardForGroup(client, groupId) {
  if (!groupId || !client?.superSaleReward) return false;
  const result = await client.superSaleReward.updateMany({
    where: { sourceGroupId: groupId, status: 'ACTIVE' },
    data: { status: 'REVOKED' },
  });
  return result.count > 0;
}

/**
 * Cancel/refund hook for a Super Sale source booking: if the whole SUPER_SALE
 * group is cancelled/refunded, revoke a still-unused reward.
 */
async function revokeSuperSaleRewardIfGroupCancelled(client, booking) {
  if (!booking?.comboGroupId || !client?.checkoutGroup || !client?.booking) return false;
  const group = await client.checkoutGroup.findUnique({
    where: { id: booking.comboGroupId },
    select: { id: true, tier: true, status: true },
  });
  if (!group || group.tier !== 'SUPER_SALE') return false;
  if (group.status === 'REFUNDED') {
    return revokeSuperSaleRewardForGroup(client, group.id);
  }
  const remaining = await client.booking.count({
    where: {
      comboGroupId: group.id,
      id: { not: booking.id },
      status: { notIn: ['CANCELLED', 'REFUNDED'] },
    },
  });
  if (remaining === 0) return revokeSuperSaleRewardForGroup(client, group.id);
  return false;
}

module.exports = {
  normalizeEmail,
  applySuperSaleRewardToPricing,
  issueSuperSaleRewardForGroup,
  findRedeemableSuperSaleReward,
  claimSuperSaleRewardForBooking,
  reserveSuperSaleRewardForDraft,
  releaseSuperSaleRewardForDraft,
  finalizeSuperSaleRewardForDraft,
  restoreSuperSaleRewardForBooking,
  revokeSuperSaleRewardForGroup,
  revokeSuperSaleRewardIfGroupCancelled,
};
