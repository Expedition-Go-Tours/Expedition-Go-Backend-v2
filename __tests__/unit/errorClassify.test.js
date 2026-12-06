const { buildIncident, classifyErrorDomain, causeHint } = require('../../src/core/services/errorClassify');

describe('errorClassify', () => {
  it('maps route prefixes to the right domain', () => {
    expect(classifyErrorDomain('/api/webhooks/stripe')).toBe('stripe');
    expect(classifyErrorDomain('/api/travioghana/checkout/confirm')).toBe('payment');
    expect(classifyErrorDomain('/api/v1/bookings')).toBe('booking');
    expect(classifyErrorDomain('/api/v1/suppliers')).toBe('supplier');
    expect(classifyErrorDomain('/api/v1/tours')).toBe('tours');
    expect(classifyErrorDomain('/api/v1/unknown/thing')).toBe('system');
  });

  it('flags 5xx money-path failures as critical and Ghana storefront as ghana', () => {
    const inc = buildIncident(
      { name: 'PrismaClientValidationError', message: 'Unknown argument `guest`. Did you mean `guestId`?' },
      { originalUrl: '/api/travioghana/checkout/confirm', method: 'POST' },
      500,
    );
    expect(inc).toBeTruthy();
    expect(inc.domain).toBe('payment');
    expect(inc.severity).toBe('critical');
    expect(inc.storefront).toBe('ghana');
    expect(inc.statusCode).toBe(500);
    // Human-readable copy, not the raw Prisma jargon.
    expect(inc.title).toMatch(/checkout|payment/i);
    expect(inc.messagePlain).toMatch(/data-shape bug/i);
    expect(inc.messagePlain).not.toMatch(/Unknown argument/);
  });

  it('flags other 5xx as error (not critical)', () => {
    const inc = buildIncident(
      { name: 'TypeError', message: "Cannot read properties of undefined (reading 'findMany')" },
      { originalUrl: '/api/v1/tours', method: 'GET' },
      500,
    );
    expect(inc.domain).toBe('tours');
    expect(inc.severity).toBe('error');
    expect(inc.storefront).toBeNull();
  });

  it('does not create incidents for 4xx (business/client outcomes)', () => {
    const inc = buildIncident(
      { name: 'AppError', message: 'Card declined' },
      { originalUrl: '/api/travioghana/checkout/confirm', method: 'POST' },
      400,
    );
    expect(inc).toBeNull();
  });

  it('produces a stable key for the same failure and different keys across routes', () => {
    const a = buildIncident({ name: 'TypeError', message: 'boom' }, { originalUrl: '/api/v1/tours', method: 'GET' }, 500);
    const b = buildIncident({ name: 'TypeError', message: 'boom' }, { originalUrl: '/api/v1/tours', method: 'GET' }, 500);
    const c = buildIncident({ name: 'TypeError', message: 'boom' }, { originalUrl: '/api/v1/bookings', method: 'POST' }, 500);
    expect(a.key).toBe(b.key);
    expect(a.key).not.toBe(c.key);
  });

  it('gives a human cause hint for common failure shapes', () => {
    expect(causeHint({ name: 'PrismaClientValidationError' })).toMatch(/data-shape bug/i);
    expect(causeHint({ name: 'StripeError' })).toMatch(/provider rejected/i);
    expect(causeHint({ name: 'TypeError' })).toMatch(/server code/i);
  });
});
