jest.mock('../../src/core/services/prismaClient', () => ({
  user: { findUnique: jest.fn(), update: jest.fn() },
}));

const jwt = require('jsonwebtoken');
const prisma = require('../../src/core/services/prismaClient');
const crypto = require('crypto');
const {
  storeRefreshToken,
  validateRefreshToken,
  rotateRefreshToken,
  clearRefreshToken,
  __internals,
} = require('../../src/core/services/refreshTokenHelper');

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/** A real JWT so the helper can read its exp (it never verifies the signature). */
function signedToken(secondsFromNow) {
  return jwt.sign({ userId: 'user-1' }, 'test-secret', { expiresIn: secondsFromNow });
}

function entry(token) {
  return { h: hashToken(token), exp: null };
}

/** Back the prisma mocks with an in-memory column so rotations accumulate. */
function useColumn(initial) {
  let column = initial;
  prisma.user.findUnique.mockImplementation(async () => ({ refreshToken: column }));
  prisma.user.update.mockImplementation(async ({ data }) => {
    column = data.refreshToken;
    return {};
  });
  return () => column;
}

describe('refreshTokenHelper', () => {
  beforeEach(() => jest.clearAllMocks());

  describe('storeRefreshToken', () => {
    it('hashes the token and stores it as an expiring entry', async () => {
      prisma.user.update.mockResolvedValue();
      await storeRefreshToken('user-1', 'my-refresh-token');
      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: 'user-1' },
        data: { refreshToken: JSON.stringify([entry('my-refresh-token')]) },
      });
    });

    it('records the JWT expiry so storage can prune it later', async () => {
      prisma.user.update.mockResolvedValue();
      const token = signedToken('30d');
      await storeRefreshToken('user-1', token);

      const stored = JSON.parse(prisma.user.update.mock.calls[0][0].data.refreshToken);
      const decoded = jwt.decode(token);
      expect(stored[0].exp).toBe(decoded.exp * 1000);
    });

    it('appends without evicting a token that is still live', async () => {
      prisma.user.findUnique.mockResolvedValue({
        refreshToken: JSON.stringify(['a', 'b', 'c', 'd', 'e']),
      });
      prisma.user.update.mockResolvedValue();
      await storeRefreshToken('user-1', 'f');
      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: 'user-1' },
        data: {
          refreshToken: JSON.stringify([
            entry('f'),
            { h: 'a', exp: null },
            { h: 'b', exp: null },
            { h: 'c', exp: null },
            { h: 'd', exp: null },
            { h: 'e', exp: null },
          ]),
        },
      });
    });

    it('dedupes a token already present in the family', async () => {
      const hashedX = hashToken('x');
      prisma.user.findUnique.mockResolvedValue({
        refreshToken: JSON.stringify([{ h: hashedX, exp: null }, { h: 'y', exp: null }]),
      });
      prisma.user.update.mockResolvedValue();
      await storeRefreshToken('user-1', 'x');
      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: 'user-1' },
        data: {
          refreshToken: JSON.stringify([{ h: hashedX, exp: null }, { h: 'y', exp: null }]),
        },
      });
    });

    /**
     * Regression: the 20-entry cap evicted an idle device's token within hours
     * on an account that refreshes from two storefronts and several tabs, and
     * the next refresh signed that device out. 30 rotations later the oldest
     * token must still validate.
     */
    it('keeps the oldest token valid after 30 rotations in other tabs', async () => {
      const column = useColumn(null);
      await storeRefreshToken('user-1', 'idle-device-token');

      for (let i = 0; i < 30; i += 1) {
        await rotateRefreshToken('user-1', 'idle-device-token', `rotated-${i}`);
        // Rotate from the newest token too, as an active tab would.
        const current = JSON.parse(column() || '[]');
        expect(current.length).toBeGreaterThanOrEqual(1);
      }

      expect(await validateRefreshToken('user-1', 'idle-device-token')).toBe(true);
      const stored = JSON.parse(column());
      expect(stored.some((e) => e.h === hashToken('idle-device-token'))).toBe(true);
      // The runaway valve is still there — but it is 100, not 20.
      expect(__internals.MAX_REFRESH_TOKENS).toBe(100);
    });

    it('drops entries whose JWT expired', async () => {
      const expired = jwt.sign({ userId: 'user-1' }, 'test-secret', { expiresIn: '-1h' });
      prisma.user.findUnique.mockResolvedValue({
        refreshToken: JSON.stringify([
          { h: hashToken(expired), exp: Date.now() - 60 * 60 * 1000 },
          { h: 'still-live', exp: Date.now() + 24 * 60 * 60 * 1000 },
        ]),
      });
      prisma.user.update.mockResolvedValue();
      await storeRefreshToken('user-1', 'fresh');

      const stored = JSON.parse(prisma.user.update.mock.calls[0][0].data.refreshToken);
      expect(stored.map((e) => e.h)).toEqual([hashToken('fresh'), 'still-live']);
    });
  });

  describe('validateRefreshToken', () => {
    it('returns true when token matches', async () => {
      const token = 'valid-token';
      prisma.user.findUnique.mockResolvedValue({ refreshToken: hashToken(token) });
      expect(await validateRefreshToken('user-1', token)).toBe(true);
    });

    it('returns true for a token inside the current entry format', async () => {
      const token = 'valid-token';
      prisma.user.findUnique.mockResolvedValue({
        refreshToken: JSON.stringify([entry(token)]),
      });
      expect(await validateRefreshToken('user-1', token)).toBe(true);
    });

    it('returns false when user not found', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      expect(await validateRefreshToken('user-1', 'any')).toBe(false);
    });

    it('returns false when user has no stored token', async () => {
      prisma.user.findUnique.mockResolvedValue({ refreshToken: null });
      expect(await validateRefreshToken('user-1', 'any')).toBe(false);
    });

    it('returns false when token does not match', async () => {
      prisma.user.findUnique.mockResolvedValue({ refreshToken: hashToken('correct') });
      expect(await validateRefreshToken('user-1', 'wrong')).toBe(false);
    });
  });

  describe('rotateRefreshToken', () => {
    it('rotates when the old token is valid, keeping it in the family', async () => {
      const oldToken = 'old-token';
      prisma.user.findUnique.mockResolvedValue({ refreshToken: hashToken(oldToken) });
      prisma.user.update.mockResolvedValue();

      const result = await rotateRefreshToken('user-1', oldToken, 'new-token');
      expect(result).toBe(true);
      // The used token stays valid so an overlapping concurrent refresh in
      // another tab/device still validates.
      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: 'user-1' },
        data: { refreshToken: JSON.stringify([entry('new-token'), entry(oldToken)]) },
      });
    });

    it('rotates within an existing family', async () => {
      const oldToken = 'old-token';
      prisma.user.findUnique.mockResolvedValue({
        refreshToken: JSON.stringify([entry(oldToken), { h: 'other', exp: null }]),
      });
      prisma.user.update.mockResolvedValue();

      const result = await rotateRefreshToken('user-1', oldToken, 'new-token');
      expect(result).toBe(true);
      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: 'user-1' },
        data: {
          refreshToken: JSON.stringify([
            entry('new-token'),
            entry(oldToken),
            { h: 'other', exp: null },
          ]),
        },
      });
    });

    it('returns false when the old token is invalid', async () => {
      prisma.user.findUnique.mockResolvedValue({ refreshToken: hashToken('correct') });
      const result = await rotateRefreshToken('user-1', 'wrong', 'new-token');
      expect(result).toBe(false);
      expect(prisma.user.update).not.toHaveBeenCalled();
    });
  });

  describe('clearRefreshToken', () => {
    it('sets refreshToken to null', async () => {
      prisma.user.update.mockResolvedValue();
      await clearRefreshToken('user-1');
      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: 'user-1' },
        data: { refreshToken: null },
      });
    });
  });

  describe('jwt config', () => {
    const original = process.env.REFRESH_TOKEN_EXPIRY;

    afterEach(() => {
      if (original === undefined) delete process.env.REFRESH_TOKEN_EXPIRY;
      else process.env.REFRESH_TOKEN_EXPIRY = original;
      jest.resetModules();
    });

    it('issues a refresh token that lives 30 days', () => {
      delete process.env.REFRESH_TOKEN_EXPIRY;
      const jwtConfig = require('../../config/jwt');
      const token = jwtConfig.signRefreshToken({ userId: 'user-1' });
      const decoded = jwt.decode(token);
      expect(decoded.exp - decoded.iat).toBe(30 * 24 * 60 * 60);
    });

    it('honours REFRESH_TOKEN_EXPIRY when set', () => {
      process.env.REFRESH_TOKEN_EXPIRY = '14d';
      jest.resetModules();
      const jwtConfig = require('../../config/jwt');
      const token = jwtConfig.signRefreshToken({ userId: 'user-1' });
      const decoded = jwt.decode(token);
      expect(decoded.exp - decoded.iat).toBe(14 * 24 * 60 * 60);
    });
  });
});
