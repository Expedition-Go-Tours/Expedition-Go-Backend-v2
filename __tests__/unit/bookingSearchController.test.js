const controller = require('../../src/brands/ghana/bookingSearchController');

function response(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Ghana Booking.com search fallback', () => {
  let req;
  let res;
  let next;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.SERPAPI_API_KEY = 'server-key';
    req = {
      query: {
        q: 'Accra',
        city: 'Accra',
        checkIn: '2027-01-10',
        checkOut: '2027-01-12',
        adults: '2',
        children: '0',
        rooms: '1',
      },
    };
    res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    next = jest.fn();
  });

  afterEach(() => {
    delete process.env.SERPAPI_API_KEY;
    delete global.fetch;
  });

  it('returns raw Booking.com properties for the middleware fallback', async () => {
    const fetchMock = jest.fn().mockResolvedValue(response({
      properties: [{ property_id: 1, name: 'Accra Hotel' }],
    }));
    global.fetch = fetchMock;

    await controller.search(req, res, next);

    const called = new URL(fetchMock.mock.calls[0][0]);
    expect(called.searchParams.get('q')).toBe('Accra, Ghana');
    expect(called.searchParams.get('limit')).toBe('100');
    expect(called.searchParams.get('api_key')).toBe('server-key');
    expect(res.json).toHaveBeenCalledWith({
      status: 'success',
      data: { properties: [{ property_id: 1, name: 'Accra Hotel' }] },
    });
  });

  it('refuses malformed dates and missing keys', async () => {
    req.query.checkOut = '2027-01-10';
    await controller.search(req, res, next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));

    req.query.checkOut = '2027-01-12';
    delete process.env.SERPAPI_API_KEY;
    await controller.search(req, res, next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 503 }));
  });

  it('maps upstream quota to a 429 reason', async () => {
    global.fetch = jest.fn().mockResolvedValue(response({}, 429));

    await controller.search(req, res, next);

    expect(res.status).toHaveBeenCalledWith(429);
    expect(res.json).toHaveBeenCalledWith({ status: 'fail', reason: 'quota' });
  });
});
