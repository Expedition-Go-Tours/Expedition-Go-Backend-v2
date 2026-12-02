const {
  canonicalEmail,
  emailVariants,
  validateEmailDomain,
  clearEmailDomainCache,
} = require('../../src/core/services/bookingEmail');

function resolver({ mx = [], a = [], aaaa = [], errorCode = 'ENOTFOUND' } = {}) {
  const rejection = () => {
    const error = new Error(errorCode);
    error.code = errorCode;
    return Promise.reject(error);
  };
  return {
    resolveMx: jest.fn(() => (errorCode ? rejection() : Promise.resolve(mx))),
    resolve4: jest.fn(() => (a.length ? Promise.resolve(a) : rejection())),
    resolve6: jest.fn(() => (aaaa.length ? Promise.resolve(aaaa) : rejection())),
  };
}

beforeEach(() => clearEmailDomainCache());

describe('canonicalEmail', () => {
  it('trims, lower-cases and converts IDN domains to ASCII', () => {
    expect(canonicalEmail('  TravelPlannerVIP@Outlook.com ')).toBe('travelplannervip@outlook.com');
    expect(canonicalEmail('travelplannervip@outlók.com')).toBe('travelplannervip@xn--outlk-3ta.com');
  });

  it('rejects malformed addresses', () => {
    expect(canonicalEmail('missing-domain@')).toBe('');
    expect(canonicalEmail('@missing-local.com')).toBe('');
    expect(canonicalEmail('no-at-sign')).toBe('');
  });

  it('returns both spellings of an IDN address', () => {
    expect(emailVariants('travelplannervip@outlók.com').sort()).toEqual([
      'travelplannervip@outlók.com',
      'travelplannervip@xn--outlk-3ta.com',
    ].sort());
  });
});

describe('validateEmailDomain', () => {
  it('accepts a domain with MX records', async () => {
    const result = await validateEmailDomain('ada@outlook.com', resolver({
      mx: [{ exchange: 'outlook-com.olc.protection.outlook.com', priority: 5 }],
      errorCode: null,
    }));
    expect(result.ok).toBe(true);
  });

  it('accepts an A-record fallback when there is no MX', async () => {
    const result = await validateEmailDomain('ada@small-host.test', resolver({ a: ['192.0.2.10'] }));
    expect(result.ok).toBe(true);
  });

  it('rejects an NXDOMAIN domain such as the mistyped IDN address', async () => {
    const result = await validateEmailDomain(
      'travelplannervip@xn--outlk-3ta.com',
      resolver({ errorCode: 'ENOTFOUND' }),
    );
    expect(result).toEqual({
      ok: false,
      message: 'This email domain cannot receive mail. Please check the address.',
    });
  });

  it('fails open on a resolver timeout so a transient DNS problem does not block checkout', async () => {
    const result = await validateEmailDomain('ada@outlook.com', resolver({ errorCode: 'ETIMEOUT' }));
    expect(result).toMatchObject({ ok: true, failOpen: true });
  });

  it('caches the result per domain', async () => {
    const resolvers = resolver({
      mx: [{ exchange: 'mx.example.test', priority: 1 }],
      errorCode: null,
    });
    await validateEmailDomain('one@example.test', resolvers);
    await validateEmailDomain('two@example.test', resolvers);
    expect(resolvers.resolveMx).toHaveBeenCalledTimes(1);
  });
});
