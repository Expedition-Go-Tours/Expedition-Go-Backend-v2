/**
 * Customer "payment unsuccessful" email — must show the card provider's
 * decline reason (full text, escaped) and degrade cleanly when no reason is
 * available.
 */
jest.mock('resend', () => {
  const send = jest.fn();
  return { Resend: jest.fn(() => ({ emails: { send } })), __send: send };
});
jest.mock('../../src/core/services/prismaClient', () => ({
  user: { findUnique: jest.fn() },
  tour: { findUnique: jest.fn() },
  booking: { findUnique: jest.fn() },
  $disconnect: jest.fn(),
}));

// Set BEFORE the requires below: config/emailUrls.js reads CLIENT_URL once at
// module load, so a later assignment (e.g. in beforeAll) has no effect.
process.env.CLIENT_URL = 'https://travioafrica.com';

const { __send } = require('resend');
const {
  sendPaymentUnsuccessfulEmail,
} = require('../../src/core/services/emailService');

beforeAll(() => {
  process.env.RESEND_API_KEY = 're_testkey';
  process.env.EMAIL_FROM = 'Travio Africa <noreply@travioafrica.com>';
  process.env.SUPPORT_EMAIL = 'support@expeditiongo.com';
});

beforeEach(() => {
  jest.clearAllMocks();
  __send.mockResolvedValue({ data: { id: 'msg-1' }, error: null });
});

const travelDate = new Date('2026-07-01T10:00:00Z');

const booking = () => ({
  id: 'booking-1',
  bookingNumber: 'TB-001',
  customerId: 'cust-1',
  tourId: 'tour-1',
  status: 'PENDING',
  travelDate,
  selectedTime: '10:00',
  travelers: { adults: 2, children: 0, infants: 0 },
  subtotal: 200,
  taxes: 20,
  grossAmount: 220,
  currency: 'USD',
  platformCommission: 33,
  supplierPayout: 187,
  paymentStatus: 'PENDING',
  paymentTiming: 'later',
  customer: { id: 'cust-1', name: 'John Doe', email: 'john@test.com' },
  tour: {
    id: 'tour-1',
    title: 'Test Tour',
    description: 'A wonderful tour',
    productContent: {},
    bookingAndTickets: {
      cancellationPolicy: { text: 'Free cancellation up to 48 hours before your experience.' },
    },
    supplier: { name: 'Supplier Co', email: 's@t.com', phone: '+1234567890' },
  },
});

describe('payment-unsuccessful email', () => {
  it('renders the full card-provider reason', async () => {
    const reason = 'Your card was declined. You can call your bank for details. (decline code: generic_decline)';
    await sendPaymentUnsuccessfulEmail(booking(), { failureReason: reason });

    const { html } = __send.mock.calls[0][0];
    expect(html).toContain('Reason from your card provider');
    expect(html).toContain(reason);
  });

  it('omits the reason row when no provider reason is available', async () => {
    await sendPaymentUnsuccessfulEmail(booking());

    const { html } = __send.mock.calls[0][0];
    expect(html).not.toContain('Reason from your card provider');
  });

  it('escapes provider text instead of injecting markup', async () => {
    await sendPaymentUnsuccessfulEmail(booking(), {
      failureReason: 'Card <b>declined</b> & "try again"',
    });

    const { html } = __send.mock.calls[0][0];
    expect(html).toContain('Card &lt;b&gt;declined&lt;/b&gt; &amp; &quot;try again&quot;');
    expect(html).not.toContain('Card <b>declined</b>');
  });
});
