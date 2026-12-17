const { HERO_TOUR_IDS, SUPER_SALE_REWARD_EXPIRES_AT } = require('../../src/brands/ghana/decemberDeals');

jest.mock('../../src/core/services/prismaClient', () => ({}));

const {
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
} = require('../../src/brands/ghana/superSaleReward');

const [capeCoast, accraCity, shaiHills, botiFalls] = HERO_TOUR_IDS;
const NON_HERO = 'other-tour-id';
const reward = {
  id: 'reward-1',
  email: 'customer@example.com',
  discountPercent: 3,
  status: 'ACTIVE',
  expiresAt: new Date('2027-01-10T23:59:59.999Z'),
  sourceGroupId: 'group-1',
};

describe('Super Sale next-tour reward', () => {
  it('normalizes emails for matching', () => {
    expect(normalizeEmail('  Customer@Example.COM ')).toBe('customer@example.com');
    expect(normalizeEmail('not-an-email')).toBe('');
  });

  it('applies 3% on the after-offer total in cents', () => {
    const pricing = { currency: 'USD', subtotal: 100, discount: 20, total: 80, appliedOffer: { id: 'offer-1' } };
    const result = applySuperSaleRewardToPricing(pricing, reward);
    expect(result.total).toBe(77.6);
    expect(result.discount).toBe(22.4);
    expect(result.superSaleRewardId).toBe('reward-1');
    expect(result.superSaleRewardDiscount).toBe(2.4);
    expect(result.superSaleReward).toEqual({
      id: 'reward-1',
      email: 'customer@example.com',
      discountPercent: 3,
      discount: 2.4,
    });
  });

  it('issues one reward for a paid Super Sale group covering all four hero tours', async () => {
    const create = jest.fn(async ({ data }) => ({ id: 'reward-1', ...data }));
    const tx = { superSaleReward: { create } };
    const bookings = [capeCoast, accraCity, shaiHills, botiFalls].map((tourId) => ({ tourId }));
    const result = await issueSuperSaleRewardForGroup(
      tx,
      {
        id: 'group-1',
        tier: 'SUPER_SALE',
        customerId: 'cust-1',
        customer: { email: 'Customer@Example.com' },
        leadTraveler: { email: 'lead@example.com' },
      },
      bookings,
    );
    expect(result.id).toBe('reward-1');
    expect(create).toHaveBeenCalledWith({
      data: {
        email: 'customer@example.com',
        customerId: 'cust-1',
        sourceGroupId: 'group-1',
        discountPercent: 3,
        status: 'ACTIVE',
        expiresAt: new Date(SUPER_SALE_REWARD_EXPIRES_AT),
      },
    });
  });

  it('does not issue for non-Super-Sale or incomplete groups, and is idempotent on duplicates', async () => {
    const create = jest.fn(async () => ({ id: 'reward-1' }));
    const tx = { superSaleReward: { create } };
    const bookings = [capeCoast, accraCity, shaiHills, botiFalls].map((tourId) => ({ tourId }));
    expect(await issueSuperSaleRewardForGroup(tx, { id: 'g', tier: 'COMBO' }, bookings)).toBeNull();
    expect(await issueSuperSaleRewardForGroup(tx, { id: 'g', tier: 'SUPER_SALE' }, bookings.slice(0, 3))).toBeNull();
    expect(create).not.toHaveBeenCalled();

    create.mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }));
    expect(
      await issueSuperSaleRewardForGroup(
        tx,
        { id: 'group-1', tier: 'SUPER_SALE', guestEmail: 'guest@example.com' },
        bookings,
      ),
    ).toBeNull();
  });

  it('only matches signed-in account + contact emails on non-hero Expedition-Go Tours tours', async () => {
    const findFirst = jest.fn(async () => reward);
    const client = { superSaleReward: { findFirst } };
    const now = new Date('2026-12-20T12:00:00Z');

    const ok = await findRedeemableSuperSaleReward({
      accountEmail: 'CUSTOMER@example.com',
      contactEmail: ' customer@example.com ',
      tourId: NON_HERO,
      supplierName: 'Expedition-Go Tours LTD',
      now,
      client,
    });
    expect(ok).toBe(reward);
    expect(findFirst).toHaveBeenCalledWith({
      where: { email: 'customer@example.com', status: 'ACTIVE', expiresAt: { gt: now } },
      orderBy: { issuedAt: 'asc' },
    });

    // Guest (no account), mismatched contact email, a hero tour, another
    // supplier, or a missing supplier name → no reward.
    expect(await findRedeemableSuperSaleReward({
      accountEmail: '', contactEmail: 'customer@example.com', tourId: NON_HERO, supplierName: 'Expedition-Go Tours LTD', now, client,
    })).toBeNull();
    expect(await findRedeemableSuperSaleReward({
      accountEmail: 'customer@example.com', contactEmail: 'other@example.com', tourId: NON_HERO, supplierName: 'Expedition-Go Tours LTD', now, client,
    })).toBeNull();
    expect(await findRedeemableSuperSaleReward({
      accountEmail: 'customer@example.com', contactEmail: 'customer@example.com', tourId: capeCoast, supplierName: 'Expedition-Go Tours LTD', now, client,
    })).toBeNull();
    expect(await findRedeemableSuperSaleReward({
      accountEmail: 'customer@example.com', contactEmail: 'customer@example.com', tourId: NON_HERO, supplierName: 'Kadelo Travels', now, client,
    })).toBeNull();
    expect(await findRedeemableSuperSaleReward({
      accountEmail: 'customer@example.com', contactEmail: 'customer@example.com', tourId: NON_HERO, now, client,
    })).toBeNull();
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it('matches Expedition-Go Tours supplier name variants and supplier objects', async () => {
    const findFirst = jest.fn(async () => reward);
    const client = { superSaleReward: { findFirst } };
    const now = new Date('2026-12-20T12:00:00Z');
    const base = {
      accountEmail: 'customer@example.com',
      contactEmail: 'customer@example.com',
      tourId: NON_HERO,
      now,
      client,
    };

    expect(await findRedeemableSuperSaleReward({ ...base, supplierName: 'Expedition Go Tours Limited' })).toBe(reward);
    expect(await findRedeemableSuperSaleReward({ ...base, supplierName: '  expedition-go tours ltd  ' })).toBe(reward);
    expect(await findRedeemableSuperSaleReward({ ...base, supplier: { name: 'Expedition-Go Tours Ltd' } })).toBe(reward);
    expect(await findRedeemableSuperSaleReward({ ...base, supplierName: 'Expedition-Go Tours Ltd Ghana' })).toBeNull();
  });

  it('reserves, releases, finalizes and claims the reward only while available', async () => {
    const makeRewardModel = (count) => ({ updateMany: jest.fn(async () => ({ count })) });

    const active = makeRewardModel(1);
    expect(await reserveSuperSaleRewardForDraft({ superSaleReward: active }, 'reward-1', 'draft-1')).toBe(true);
    expect(active.updateMany).toHaveBeenCalledWith({
      where: { id: 'reward-1', status: 'ACTIVE', expiresAt: { gt: expect.any(Date) } },
      data: { status: 'RESERVED', reservedDraftId: 'draft-1' },
    });

    const used = makeRewardModel(1);
    expect(await claimSuperSaleRewardForBooking({ superSaleReward: used }, 'reward-1')).toBe(true);
    expect(used.updateMany).toHaveBeenCalledWith({
      where: { id: 'reward-1', status: 'ACTIVE', expiresAt: { gt: expect.any(Date) } },
      data: { status: 'USED', usedAt: expect.any(Date), reservedDraftId: null },
    });

    const none = makeRewardModel(0);
    expect(await reserveSuperSaleRewardForDraft({ superSaleReward: none }, 'reward-1', 'draft-2')).toBe(false);
    expect(await claimSuperSaleRewardForBooking({ superSaleReward: none }, 'reward-1')).toBe(false);

    const finalized = makeRewardModel(1);
    expect(await finalizeSuperSaleRewardForDraft({ superSaleReward: finalized }, 'reward-1', 'draft-1')).toBe(true);
    expect(finalized.updateMany).toHaveBeenCalledWith({
      where: { id: 'reward-1', status: 'RESERVED', reservedDraftId: 'draft-1' },
      data: { status: 'USED', reservedDraftId: null, usedAt: expect.any(Date) },
    });

    const release = makeRewardModel(1);
    const now = new Date('2026-12-20T12:00:00Z');
    await releaseSuperSaleRewardForDraft({ superSaleReward: release }, 'draft-1', now);
    expect(release.updateMany).toHaveBeenCalledWith({
      where: { reservedDraftId: 'draft-1', status: 'RESERVED', expiresAt: { lte: now } },
      data: { status: 'EXPIRED', reservedDraftId: null },
    });
    expect(release.updateMany).toHaveBeenCalledWith({
      where: { reservedDraftId: 'draft-1', status: 'RESERVED', expiresAt: { gt: now } },
      data: { status: 'ACTIVE', reservedDraftId: null },
    });
  });

  it('restores a used reward on cancellation while in date and keeps the source group paid', async () => {
    const updateMany = jest.fn(async () => ({ count: 1 }));
    const client = {
      booking: { findUnique: jest.fn(async () => ({ id: 'booking-1', superSaleRewardId: 'reward-1' })) },
      superSaleReward: {
        findUnique: jest.fn(async () => ({ ...reward, status: 'USED' })),
        updateMany,
      },
      checkoutGroup: { findUnique: jest.fn(async () => ({ status: 'PAID' })) },
    };
    const now = new Date('2026-12-20T12:00:00Z');
    expect(await restoreSuperSaleRewardForBooking(client, 'booking-1', now)).toBe(true);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'reward-1', status: 'USED' },
      data: { status: 'ACTIVE', usedAt: null },
    });

    // Expired reward → EXPIRED, not restored.
    client.superSaleReward.findUnique.mockResolvedValueOnce({ ...reward, status: 'USED', expiresAt: new Date('2026-12-19T00:00:00Z') });
    updateMany.mockClear();
    expect(await restoreSuperSaleRewardForBooking(client, 'booking-1', now)).toBe(false);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'reward-1', status: 'USED' },
      data: { status: 'EXPIRED', usedAt: null },
    });
  });

  it('revokes an unused reward when its Super Sale group is refunded/cancelled', async () => {
    const updateMany = jest.fn(async () => ({ count: 1 }));
    expect(await revokeSuperSaleRewardForGroup({ superSaleReward: { updateMany } }, 'group-1')).toBe(true);
    expect(updateMany).toHaveBeenCalledWith({
      where: { sourceGroupId: 'group-1', status: 'ACTIVE' },
      data: { status: 'REVOKED' },
    });

    const client = {
      checkoutGroup: { findUnique: jest.fn(async () => ({ id: 'group-1', tier: 'SUPER_SALE', status: 'PAID' })) },
      booking: { count: jest.fn(async () => 0), findUnique: jest.fn() },
      superSaleReward: { updateMany },
    };
    expect(await revokeSuperSaleRewardIfGroupCancelled(client, { id: 'b1', comboGroupId: 'group-1' })).toBe(true);
    expect(client.booking.count).toHaveBeenCalled();
    expect(client.superSaleReward.updateMany).toHaveBeenCalledWith({
      where: { sourceGroupId: 'group-1', status: 'ACTIVE' },
      data: { status: 'REVOKED' },
    });
  });
});
