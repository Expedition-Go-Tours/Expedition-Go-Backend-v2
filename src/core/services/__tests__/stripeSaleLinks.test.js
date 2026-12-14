const { normalizeStripeLinkUrl, resolveStripeSaleLink } = require('../stripeSaleLinks');
const { getStripe } = require('../stripeHelpers');

jest.mock('../stripeHelpers', () => ({
  getStripe: jest.fn(),
}));

describe('normalizeStripeLinkUrl', () => {
  it('accepts buy.stripe.com links with or without the scheme', () => {
    expect(normalizeStripeLinkUrl('https://buy.stripe.com/8x29ASby07DW6NR4Ea0011Q')).toBe(
      'https://buy.stripe.com/8x29ASby07DW6NR4Ea0011Q',
    );
    expect(normalizeStripeLinkUrl('buy.stripe.com/8x29ASby07DW6NR4Ea0011Q/')).toBe(
      'https://buy.stripe.com/8x29ASby07DW6NR4Ea0011Q',
    );
  });

  it('rejects non-Stripe hosts and empty input', () => {
    expect(() => normalizeStripeLinkUrl('https://example.com/abc')).toThrow(/buy\.stripe\.com/);
    expect(() => normalizeStripeLinkUrl('')).toThrow(/Stripe payment link/);
  });
});

describe('resolveStripeSaleLink', () => {
  const URL_VALUE = 'https://buy.stripe.com/8x29ASby07DW6NR4Ea0011Q';

  beforeEach(() => {
    getStripe.mockReset();
  });

  it('returns the customer, amount and paid state from the latest paid session', async () => {
    const url = 'https://buy.stripe.com/paidTEST00000000000000001';
    getStripe.mockReturnValue({
      paymentLinks: {
        list: jest.fn().mockResolvedValue({
          data: [{ id: 'plink_1', url, active: true, created: 1700000000 }],
          has_more: false,
        }),
        listLineItems: jest.fn(),
      },
      checkout: {
        sessions: {
          list: jest.fn().mockResolvedValue({
            data: [
              {
                id: 'cs_1',
                created: 1700000100,
                amount_total: 7500,
                currency: 'usd',
                payment_status: 'paid',
                payment_intent: 'pi_1',
                customer_details: { name: 'Ama Mensah', email: 'ama@example.com' },
              },
            ],
          }),
          listLineItems: jest
            .fn()
            .mockResolvedValue({ data: [{ description: 'Cape Coast Tour', currency: 'usd' }] }),
        },
      },
    });

    const result = await resolveStripeSaleLink(url);
    expect(result).toMatchObject({
      linkId: 'plink_1',
      paymentIntentId: 'pi_1',
      status: 'PAID',
      amountUsd: '75.00',
      currency: 'USD',
      customerName: 'Ama Mensah',
      customerEmail: 'ama@example.com',
      description: 'Cape Coast Tour',
    });
  });

  it('returns an open link with no payment yet', async () => {
    const url = 'https://buy.stripe.com/openTEST00000000000000002';
    getStripe.mockReturnValue({
      paymentLinks: {
        list: jest.fn().mockResolvedValue({
          data: [{ id: 'plink_2', url, active: true, created: 1700000000 }],
          has_more: false,
        }),
        listLineItems: jest.fn().mockResolvedValue({
          data: [{ description: 'Accra City Tour', currency: 'usd', amount_total: 5000 }],
        }),
      },
      checkout: {
        sessions: { list: jest.fn().mockResolvedValue({ data: [] }), listLineItems: jest.fn() },
      },
    });

    const result = await resolveStripeSaleLink(url);
    expect(result).toMatchObject({
      status: 'OPEN',
      amountUsd: '50.00',
      description: 'Accra City Tour',
    });
  });

  it('rejects a link that is not in our Stripe account', async () => {
    const url = 'https://buy.stripe.com/missingTEST0000000000000003';
    getStripe.mockReturnValue({
      paymentLinks: { list: jest.fn().mockResolvedValue({ data: [], has_more: false }) },
      checkout: { sessions: { list: jest.fn() } },
    });
    await expect(resolveStripeSaleLink(url)).rejects.toThrow(/not found in our Stripe account/);
  });
});
