/**
 * The post-tour review cadence emails: day-1 ask, day-3 reminder, day-7 final
 * ask, and the day-8 supplier nudge. One template per audience, one variant
 * per touch. These tests pin the escalating copy (subject, heading, body) per
 * variant, the fallback to the day-1 ask for an unknown variant, and the
 * standing hygiene rules (no unresolved variables, no em dashes).
 */
jest.mock('resend', () => {
  const send = jest.fn();
  return { Resend: jest.fn(() => ({ emails: { send } })), __send: send };
});
jest.mock('../../src/core/services/prismaClient', () => ({}));
jest.mock('../../src/core/services/notificationRecipientService', () => ({
  resolveRecipients: jest.fn(),
}));

const { __send } = require('resend');
const { resolveRecipients } = require('../../src/core/services/notificationRecipientService');
const {
  sendReviewRequestEmail,
  sendSupplierReviewInviteEmail,
} = require('../../src/core/services/emailService');

const booking = (overrides = {}) => ({
  id: 'booking-1',
  source: 'GHANA',
  bookingNumber: 'TB-001',
  customerId: 'cust-1',
  tourId: 'tour-1',
  createdAt: new Date('2026-06-20T00:00:00Z'),
  travelDate: new Date('2026-07-01T10:00:00Z'),
  selectedTime: '10:00',
  travelers: { adults: 2, children: 0, infants: 0 },
  subtotal: 200,
  taxes: 20,
  grossAmount: 220,
  currency: 'USD',
  paymentStatus: 'SUCCEEDED',
  customer: { id: 'cust-1', name: 'John Doe', email: 'john@test.com' },
  tour: {
    id: 'tour-1',
    title: 'Test Tour',
    slug: 'test-tour',
    coverPhoto: 'https://res.cloudinary.com/dfpagrtoy/image/upload/v1787749419/user-photos/abc.png',
    productContent: {},
    supplier: { id: 'sup-1', name: 'Supplier Co', email: 's@t.com' },
  },
  ...overrides,
});

beforeAll(() => {
  process.env.RESEND_API_KEY = 're_testkey';
  process.env.EMAIL_FROM = 'Travio Ghana <noreply@travioghana.com>';
});

beforeEach(() => {
  jest.clearAllMocks();
  __send.mockResolvedValue({ data: { id: 'msg-1' }, error: null });
  resolveRecipients.mockResolvedValue([{ email: 'supplier@example.com', recipientId: null }]);
});

const sent = () => {
  const { to, subject, html } = __send.mock.calls[0][0];
  return { to, subject, html };
};

describe('customer review cadence', () => {
  it('day 1: keeps the established ask and star deep-links', async () => {
    await sendReviewRequestEmail(booking());
    const { subject, html } = sent();

    expect(subject).toBe('How was your experience?');
    expect(html).toContain('How was your experience?');
    expect(html).toContain('you did Test Tour on');
    for (let n = 1; n <= 5; n += 1) expect(html).toContain(`rating=${n}`);
    expect(html).toContain('Write a review');
  });

  it('day 3: asks again with the review form as the only CTA', async () => {
    await sendReviewRequestEmail(booking(), { variant: 'reminder1' });
    const { subject, html } = sent();

    expect(subject).toBe('How was Test Tour?');
    expect(html).toContain('How did it go?');
    expect(html).toContain('we have not heard how Test Tour went');
    expect(html).toContain('Write a review');
    // Reminder touches stay lean: no "what to share" explainer.
    expect(html).not.toContain('What to share');
  });

  it('day 7: says it is the last ask and does not ask again', async () => {
    await sendReviewRequestEmail(booking(), { variant: 'reminder2' });
    const { subject, html } = sent();

    expect(subject).toBe('Last call: review Test Tour');
    expect(html).toContain('One last nudge');
    expect(html).toContain('this is the last email we will send');
    expect(html).toContain('we would rather read about it than wonder');
  });

  it('falls back to the day-1 ask for an unknown variant', async () => {
    await sendReviewRequestEmail(booking(), { variant: 'bogus' });
    const { subject, html } = sent();

    expect(subject).toBe('How was your experience?');
    expect(html).toContain('How was your experience?');
    expect(html).not.toContain('One last nudge');
  });

  it('renders cleanly with no unresolved variables or em dashes', async () => {
    for (const variant of ['initial', 'reminder1', 'reminder2']) {
      await sendReviewRequestEmail(booking(), { variant });
      const { html } = sent();
      expect(html).not.toContain('{{');
      expect(html).not.toContain('\u2014');
      __send.mockClear();
    }
  });
});

describe('supplier review nudge', () => {
  it('arrives as the "no review yet" follow-up, not the completion invite', async () => {
    await sendSupplierReviewInviteEmail(booking({ leadTravelerName: 'Ada Lovelace' }), {
      variant: 'nudge',
    });
    const { subject, html } = sent();

    expect(subject).toBe('No review yet from Ada Lovelace (Ref: TB-001)');
    expect(html).toContain('Waiting on a review');
    expect(html).toContain('Ada Lovelace has not left a review yet');
    expect(html).toContain('One message from you is often all it takes');
    // The link is still the hero; the portal CTA is still secondary.
    expect(html).toContain('review/test-tour?bookingId=booking-1');
    expect(html).toContain('>Copy link</a>');
    expect(html).toContain('Open booking in portal');
  });

  it('keeps the completion invite copy when no variant is queued', async () => {
    await sendSupplierReviewInviteEmail(booking({ leadTravelerName: 'Ada Lovelace' }));
    const { subject, html } = sent();

    expect(subject).toBe('Activity completed - send Ada Lovelace the review link (Ref: TB-001)');
    expect(html).toContain('Invite Ada Lovelace to share their experience');
    expect(html).not.toContain('Waiting on a review');
  });

  it('renders the nudge cleanly with no unresolved variables or em dashes', async () => {
    await sendSupplierReviewInviteEmail(booking({ leadTravelerName: 'Ada Lovelace' }), {
      variant: 'nudge',
    });
    const { html } = sent();

    expect(html).not.toContain('{{');
    expect(html).not.toContain('\u2014');
  });
});
