jest.mock('../../src/core/services/prismaClient', () => ({
  systemError: { findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
}));
jest.mock('../../src/core/services/auditLogger', () => ({ logActivity: jest.fn(async () => {}) }));

const prisma = require('../../src/core/services/prismaClient');
const { claim, release, resolve, ignore, reopen } = require('../../src/core/services/systemErrorWorkflow');
const { buildCard } = require('../../src/core/services/systemErrorCard');

function incident(overrides = {}) {
  return {
    id: 'err-1',
    route: 'GET /api/homepage',
    domain: 'system',
    severity: 'error',
    name: 'PrismaClientKnownRequestError',
    statusCode: 500,
    count: 13,
    status: 'open',
    claimedByDiscordId: null,
    claimedByName: null,
    claimedAt: null,
    resolvedBy: null,
    resolvedAt: null,
    resolutionNote: null,
    ignoredUntil: null,
    reopenCount: 0,
    firstSeenAt: new Date('2026-12-08T16:18:00Z'),
    lastSeenAt: new Date('2026-12-08T16:19:00Z'),
    discordThreadId: null,
    ...overrides,
  };
}

const ada = { discordId: 'u-ada', name: 'Ada', admin: false };
const kwame = { discordId: 'u-kwame', name: 'Kwame', admin: false };
const admin = { discordId: 'u-admin', name: 'Admin', admin: true };

describe('systemErrorWorkflow', () => {
  beforeEach(() => jest.clearAllMocks());

  describe('claim', () => {
    it('first click wins and records the owner', async () => {
      const row = incident();
      prisma.systemError.updateMany.mockResolvedValue({ count: 1 });
      prisma.systemError.findUnique.mockResolvedValue({ ...row, claimedByDiscordId: ada.discordId, claimedByName: 'Ada', status: 'open' });

      const result = await claim('err-1', ada);

      expect(result.ok).toBe(true);
      expect(prisma.systemError.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 'err-1', OR: expect.any(Array) }),
          data: expect.objectContaining({ claimedByDiscordId: 'u-ada', claimedByName: 'Ada', status: 'open' }),
        }),
      );
    });

    it('rejects a second claimant and names the owner', async () => {
      prisma.systemError.updateMany.mockResolvedValue({ count: 0 });
      prisma.systemError.findUnique.mockResolvedValue(
        incident({ claimedByDiscordId: ada.discordId, claimedByName: 'Ada' }),
      );

      const result = await claim('err-1', kwame);

      expect(result.ok).toBe(false);
      expect(result.reason).toBe('claimed');
      expect(result.claimedByName).toBe('Ada');
    });

    it('is idempotent for the same person', async () => {
      prisma.systemError.updateMany.mockResolvedValue({ count: 1 });
      prisma.systemError.findUnique.mockResolvedValue(
        incident({ claimedByDiscordId: ada.discordId, claimedByName: 'Ada' }),
      );

      const result = await claim('err-1', ada);
      expect(result.ok).toBe(true);
    });

    it('refuses to claim a resolved incident', async () => {
      prisma.systemError.updateMany.mockResolvedValue({ count: 0 });
      prisma.systemError.findUnique.mockResolvedValue(incident({ status: 'resolved' }));

      const result = await claim('err-1', ada);
      expect(result.ok).toBe(false);
      expect(result.reason).toBe('closed');
    });
  });

  describe('resolve', () => {
    it('only the owner can resolve', async () => {
      prisma.systemError.findUnique.mockResolvedValue(
        incident({ claimedByDiscordId: ada.discordId, claimedByName: 'Ada' }),
      );

      const result = await resolve('err-1', kwame, 'fixed');
      expect(result.ok).toBe(false);
      expect(result.reason).toBe('not_owner');
      expect(prisma.systemError.update).not.toHaveBeenCalled();
    });

    it('owner resolves with a one-line note', async () => {
      prisma.systemError.findUnique.mockResolvedValue(
        incident({ claimedByDiscordId: ada.discordId, claimedByName: 'Ada' }),
      );
      prisma.systemError.update.mockResolvedValue(incident({ status: 'resolved', resolutionNote: 'migrated' }));

      const result = await resolve('err-1', ada, '  migrated the column  ');

      expect(result.ok).toBe(true);
      expect(prisma.systemError.update).toHaveBeenCalledWith({
        where: { id: 'err-1' },
        data: expect.objectContaining({ status: 'resolved', resolvedBy: 'Ada', resolutionNote: 'migrated the column' }),
      });
    });

    it('an admin can resolve someone else\'s incident', async () => {
      prisma.systemError.findUnique.mockResolvedValue(
        incident({ claimedByDiscordId: ada.discordId, claimedByName: 'Ada' }),
      );
      prisma.systemError.update.mockResolvedValue(incident({ status: 'resolved' }));

      const result = await resolve('err-1', admin, 'cleaned up');
      expect(result.ok).toBe(true);
    });
  });

  describe('ignore', () => {
    it('requires an admin', async () => {
      const result = await ignore('err-1', ada);
      expect(result.ok).toBe(false);
      expect(result.reason).toBe('not_admin');
    });

    it('sets a seven-day window', async () => {
      jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-08T18:00:00Z'));
      prisma.systemError.update.mockResolvedValue(incident({ status: 'ignored' }));

      const result = await ignore('err-1', admin);

      expect(result.ok).toBe(true);
      const until = prisma.systemError.update.mock.calls[0][0].data.ignoredUntil;
      expect(until.toISOString()).toBe('2026-12-15T18:00:00.000Z');
      jest.restoreAllMocks();
    });
  });

  describe('reopen', () => {
    it('increments the counter and clears the resolution', async () => {
      prisma.systemError.findUnique.mockResolvedValue(incident({ status: 'resolved', resolutionNote: 'x' }));
      prisma.systemError.update.mockResolvedValue(incident({ status: 'open', reopenCount: 1 }));

      await reopen('err-1');

      expect(prisma.systemError.update).toHaveBeenCalledWith({
        where: { id: 'err-1' },
        data: expect.objectContaining({
          status: 'open',
          resolutionNote: null,
          reopenCount: { increment: 1 },
        }),
      });
    });
  });
});

describe('systemErrorCard', () => {
  it('offers claim, resolve and ignore while open', () => {
    const card = buildCard(incident());
    const ids = card.components.flatMap((row) => row.components.map((c) => c.custom_id));
    expect(ids).toContain('inc:claim:err-1');
    expect(ids).toContain('inc:resolve:err-1');
    expect(ids).toContain('inc:ignore:err-1');
  });

  it('says "Take over" when someone owns it', () => {
    const card = buildCard(incident({ claimedByDiscordId: 'u-ada', claimedByName: 'Ada' }));
    const labels = card.components.flatMap((row) => row.components.map((c) => c.label));
    expect(labels).toContain('Take over');
  });

  it('names a dropped database connection as the likely cause', () => {
    // 2026-12-09: unattended-upgrades restarted Postgres three times in 50s and
    // the card opened with a raw Prisma error class, which reads like a bug.
    const card = buildCard(incident({
      message: "Invalid `prisma.supplierProfile.findFirst()` invocation: Can't reach database server at `localhost:5432`",
    }));
    const hint = card.embeds[0].fields.find((f) => f.name === 'Likely cause');
    expect(hint).toBeTruthy();
    expect(hint.value).toContain('Postgres restart');
    expect(hint.value).not.toMatch(/localhost:5432/);
  });

  it('adds no hint when the message is an ordinary data error', () => {
    const card = buildCard(incident({ message: 'Unique constraint failed on the fields: (`email`)' }));
    expect(card.embeds[0].fields.find((f) => f.name === 'Likely cause')).toBeUndefined();
  });

  it('removes the buttons once resolved and shows the resolution note', () => {
    const card = buildCard(incident({ status: 'resolved', resolutionNote: 'migrated', resolvedBy: 'Ada' }));
    expect(card.components).toHaveLength(0);
    expect(JSON.stringify(card.embeds)).toContain('migrated');
  });
});
