/**
 * Transactional-email previews — shared source of truth.
 *
 * Renders every compiled template (sendgrid-templates/generated/*.html) with
 * realistic sample data. Two callers use it:
 *
 *   - the dev scripts (scripts/preview-email-template.js, preview-all.js)
 *   - the admin gallery endpoint (GET /api/admin/email-previews), which is
 *     gated by a short-lived signed token so it can be opened in a browser
 *     without an admin Bearer token.
 *
 * It lives in src/ (not scripts/) because the production image excludes
 * scripts/, and the endpoint needs this at runtime. All sample data is
 * anonymised — it is mock content, never a real customer.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { render } = require('./emailRenderer');

const GENERATED_DIR = path.join(__dirname, '..', '..', '..', 'sendgrid-templates', 'generated');

// Shell vars — mirror resolveShellVars() for the Ghana brand.
const SHELL = {
  brandName: 'Travio Ghana',
  supportEmail: 'support@travioghana.com',
  logoUrl: 'https://res.cloudinary.com/dfpagrtoy/image/upload/v1789926536/TravioG_csfsyl.png',
  poweredByLabel: '',
  year: new Date().getFullYear(),
  preheader: 'New reservation TRG-48808538-2026-11, payment pending',
  // Brand accent tokens — the GYG-variant templates read these instead of
  // hard-coding a colour, so the same HTML renders Ghana-green or Africa-green.
  accentColor: '#065F46',
  accentDark: '#044B3B',
  accentSoft: '#E7F5EF',
};

// A fully-populated SAMPLE booking so every conditional row renders. All values
// are fabricated (ada@example.com, +233 24 000 0000) — never real PII.
const SAMPLE = {
  // identity / links
  bookingNumber: 'TRG-48808538-2026-11',
  supplierReference: '',
  brandName: 'Travio Ghana',
  customerName: 'Ada Mensah',
  customerInitials: 'AM',
  customerFirstName: 'Ada',
  // A sample review, including the fields the supplier review email needs.
  rating: 5,
  ratingStars: '&#9733;&#9733;&#9733;&#9733;&#9733;',
  reviewComment:
    'A really thoughtful morning. Our guide knew the history of every stop and made time for questions.',
  reviewDateLabel: '6 November 2026',
  supplierReviewUrl:
    'https://supplier.travioghana.com/reviews?reviewId=cmv2v1rxj0200i4nqlq9n1fau',
  supplierReplyUrl:
    'https://supplier.travioghana.com/reviews?reviewId=cmv2v1rxj0200i4nqlq9n1fau&reply=1',
  // No avatar URL: the contact card falls back to the initials circle, which
  // is exactly what most accounts look like.
  customerAvatarUrl: '',
  customerEmail: 'ada@example.com',
  customerPhone: '+233 24 000 0000',
  supplierName: 'Sample Experiences Ltd',

  // lead traveler (the person going on the trip)
  leadTravelerName: 'Ada Mensah',
  leadTravelerEmail: 'ada@example.com',
  leadTravelerPhone: '+233 24 000 0000',
  leadTravelerInitials: 'AM',
  // Same account and lead traveller in the sample, so the supplier templates'
  // "Booked by" line correctly stays hidden.
  bookedByDifferent: false,
  // Address used by the supplier review-invite email (lead traveller → account
  // holder → "your guest"). Mirrors the sender's resolved value.
  guestName: 'Ada Mensah',

  // experience
  tourTitle: 'Accra Flying Dress Experience',
  tourImageUrl:
    'https://res.cloudinary.com/dfpagrtoy/image/upload/c_fill,g_auto,w_1200,h_520,f_jpg,q_auto/v1787749419/user-photos/f7k7m3eeasci5xgt0csk.png',
  dateLabel: 'Wed, 4 Nov 2026',
  experienceDateLabel: 'Wed, 4 Nov 2026',
  timeLabel: '09:00',
  durationLabel: '6 hours',
  languageLabel: 'English',
  travelersLabel: '2 adults, 1 child',
  bookingTypeLabel: 'Reserve now, pay later',
  specialRequirements: 'Vegetarian meals for all travellers, please.',

  // Similar activities rail (see emailService.buildSimilarTours).
  similarTours: [
    {
      url: 'https://travioghana.com/tour/cmv2v1rxj0201i4nqlq9n1fau/jamestown-walking-tour',
      imageUrl: 'https://res.cloudinary.com/dfpagrtoy/image/upload/c_fill,w_480,h_480/v1787749419/user-photos/f7k7m3eeasci5xgt0csk.png',
      title: 'Jamestown & Usshertown Walking Tour',
      place: 'Accra, Ghana',
      hasRating: true,
      ratingLabel: '4.9',
      reviewCountLabel: '214 reviews',
      hasPrice: true,
      priceLabel: '$38.00',
    },
    {
      url: 'https://travioghana.com/tour/cmv2v1rxj0202i4nqlq9n1fau/accra-street-food-crawl',
      imageUrl: 'https://res.cloudinary.com/dfpagrtoy/image/upload/c_fill,w_480,h_480/v1787749419/user-photos/f7k7m3eeasci5xgt0csk.png',
      title: 'Accra Street Food Crawl',
      place: 'Accra, Ghana',
      hasRating: true,
      ratingLabel: '4.7',
      reviewCountLabel: '96 reviews',
      hasPrice: true,
      priceLabel: '$45.00',
    },
    {
      url: 'https://travioghana.com/tour/cmv2v1rxj0203i4nqlq9n1fau/cape-coast-castle-day-trip',
      imageUrl: 'https://res.cloudinary.com/dfpagrtoy/image/upload/c_fill,w_480,h_480/v1787749419/user-photos/f7k7m3eeasci5xgt0csk.png',
      title: 'Cape Coast Castle & Kakum Day Trip',
      place: 'Cape Coast, Ghana',
      hasRating: true,
      ratingLabel: '4.8',
      reviewCountLabel: '341 reviews',
      hasPrice: true,
      priceLabel: '$72.00',
    },
  ],

  // pickup
  pickupRequiredLabel: 'Yes',
  pickupIncludedLabel: 'Yes',
  pickupLocation: 'Kempinski Hotel Gold Coast City, Accra',
  pickupTime: '08:15',
  meetingPoint: 'Kempinski Hotel lobby',
  meetingTime: '08:30',
  directionsUrl: 'https://www.google.com/maps/dir/?api=1&destination=Kempinski%20Hotel%20lobby',

  // money
  totalLabel: '$385.00',
  commissionLabel: '$57.75',
  payoutAmountLabel: '$327.25',
  amountPaidLabel: '$385.00',
  amountPaidTodayLabel: '$0.00',
  // Supplier-created (offline) money facts. Never "amount paid": the guest
  // pays the supplier, and the platform only records what the supplier says
  // they collected.
  collectedLabel: '$150.00',
  balanceLabel: '$235.00',
  commissionRateLabel: '15%',
  commissionNote: 'Commission of 15% applies to money you record as collected. It is settled from your Travio Ghana earnings, never added to the guest\'s price.',
  paidDirectlyNote: 'Sample Experiences Ltd collects payment directly. Travio Ghana has not taken any payment for this booking.',
  supplierContactUrl: 'mailto:ops@example.com',
  supplierContactLabel: 'Contact the supplier',
  scheduledPaymentLabel: '$385.00',
  paymentAmountLabel: '$385.00',
  paymentMethodLabel: 'Visa •••• 4242',
  paymentStatusLabel: 'Pending',

  // pay-later timing
  chargeDateLabel: 'Tue, 3 Nov 2026',
  chargeAtLabel: 'Tue, 3 Nov 2026, 00:15 GMT',
  chargedAtLabel: 'Tue, 3 Nov 2026, 00:15 GMT',
  bookedAtLabel: '9 Oct 2026',
  cancellationPolicyText: 'Free cancellation up to 24 hours before your experience.',
  cancelDeadlineLabel: 'November 3, 2026, 9:00 AM',
  cancellationDeadlineLabel: 'November 3, 2026, 9:00 AM',
  cancelledAtLabel: '15 Oct 2026, 20:01 GMT',
  cancellationReason: 'Severe weather in the region',
  compensationLabel: '$327.25',
  cancellationFeeLabel: '$385.00',
  refundAmountLabel: '$385.00',
  refundStatusLabel: 'Refund issued',
  refundTimeline: 'It is on its way back to your original payment method. Most banks show it within 3\u20135 business days.',
  refundDestinationNote: 'Back to your original payment method.',
  refundFailed: false,
  hasRefund: true,
  refundReference: 're_3Qk2Lm2eZvKYlo2C1xAMPLE',
  refundedAtLabel: '15 Oct 2026, 20:05 GMT',
  statusLabel: 'Scheduled',
  payoutReference: 'po_1Qk2Lm2eZvKYlo2C1xAMPLE',
  payoutDateLabel: 'Fri, 20 Nov 2026',
  paymentDestination: 'GTBank •••• 7781',
  payoutReason: 'The bank account on file is no longer valid.',

  // links
  bookingUrl: 'https://travioghana.com/bookings/cmv2v1rxj0200i4nqlq9n1fau',
  tourUrl: 'https://travioghana.com/tour/cmv2v1rxj0200i4nqlq9n1fau/accra-flying-dress-experience',
  reviewUrl: 'https://travioghana.com/review/accra-flying-dress-experience?bookingId=cmv2v1rxj0200i4nqlq9n1fau&tourId=cmv2v1rxj0200i4nqlq9n1fau',
  reviewShareUrl: 'https://supplier.travioghana.com/share/review-link?url=https%3A%2F%2Ftravioghana.com%2Freview%2Faccra-flying-dress-experience%3FbookingId%3Dcmv2v1rxj0200i4nqlq9n1fau%26tourId%3Dcmv2v1rxj0200i4nqlq9n1fau&guest=Ada+Mensah&tour=Accra+Flying+Dress+Experience',
  rating1Url: 'https://travioghana.com/review/accra-flying-dress-experience?bookingId=cmv2v1rxj0200i4nqlq9n1fau&tourId=cmv2v1rxj0200i4nqlq9n1fau&rating=1',
  rating2Url: 'https://travioghana.com/review/accra-flying-dress-experience?bookingId=cmv2v1rxj0200i4nqlq9n1fau&tourId=cmv2v1rxj0200i4nqlq9n1fau&rating=2',
  rating3Url: 'https://travioghana.com/review/accra-flying-dress-experience?bookingId=cmv2v1rxj0200i4nqlq9n1fau&tourId=cmv2v1rxj0200i4nqlq9n1fau&rating=3',
  rating4Url: 'https://travioghana.com/review/accra-flying-dress-experience?bookingId=cmv2v1rxj0200i4nqlq9n1fau&tourId=cmv2v1rxj0200i4nqlq9n1fau&rating=4',
  rating5Url: 'https://travioghana.com/review/accra-flying-dress-experience?bookingId=cmv2v1rxj0200i4nqlq9n1fau&tourId=cmv2v1rxj0200i4nqlq9n1fau&rating=5',
  manageUrl: 'https://travioghana.com/bookings/cmv2v1rxj0200i4nqlq9n1fau/manage',
  managePaymentUrl: 'https://travioghana.com/bookings/cmv2v1rxj0200i4nqlq9n1fau/payment',
  voucherUrl: 'https://travioghana.com/bookings/cmv2v1rxj0200i4nqlq9n1fau/voucher',
  refundUrl: 'https://travioghana.com/bookings/cmv2v1rxj0200i4nqlq9n1fau/refund',
  cancellationUrl: 'https://travioghana.com/bookings/cmv2v1rxj0200i4nqlq9n1fau/cancellation',
  browseUrl: 'https://travioghana.com/tours',
  supportUrl: 'https://travioghana.com/support',
  // Conversion-email links and price facts (Sprint 1).
  resumeUrl: 'https://travioghana.com/tour/cmv2v1rxj0200i4nqlq9n1fau/accra-flying-dress-experience?date=2026-11-04',
  placeLabel: 'Accra, Ghana',
  oldPriceLabel: '$85.00',
  newPriceLabel: '$68.00',
  savingsLabel: '$17.00',
  priceLabel: '$68.00',
  // Supplier refund request (Sprint 1 follow-on).
  requestNumber: 'SR-20261102-4F2A',
  chargeLabel: '$120.98',
  reasonLabel: 'Service quality fell short',
  operatedLabel: 'Yes',
  attendedLabel: 'Yes',
  note: 'Guide arrived 45 minutes late; the group missed the first stop.',
  adminUrl: 'https://admin.travioghana.com/refund-requests?request=req_1',
  chargesUrl: 'https://supplier.travioghana.com/finance/charges',
  decisionTitle: 'Refund approved',
  decisionBadge: 'Approved',
  decisionTone: 'success',
  decisionBody: 'Your refund request for <strong>Accra Flying Dress Experience</strong> was approved and the traveller has been refunded.',
  approved: true,
  decisionNote: '',
  supplierBookingUrl: 'https://supplier.travioghana.com/bookings?bookingId=cmv2v1rxj0200i4nqlq9n1fau',
  supplierPayoutUrl: 'https://supplier.travioghana.com/finance',
  dashboardUrl: 'https://supplier.travioghana.com/',
};

// Templates touched by the current change set — highlighted in the gallery.
const CHANGED = new Set([
  'booking-confirmed',
  'supplier-created-booking-confirmation',
  'supplier-booking-recorded',
  'supplier-new-booking',
  'supplier-pay-later-charged',
  'supplier-payment-action-required',
  'supplier-review-invite',
  'refund-processing',
  'refund-completed',
  'supplier-payout-scheduled',
  'supplier-payout-completed',
  'supplier-payout-failed',
  'customer-cancelled-full-refund',
  'customer-cancelled-unpaid',
  'customer-cancelled-non-refundable',
  'customer-cancelled-no-refund',
  'supplier-cancelled-booking',
  'supplier-customer-cancelled-free',
  'supplier-customer-cancelled-unpaid',
  'supplier-customer-cancelled-non-refundable',
  'supplier-customer-cancelled-late',
  'supplier-platform-cancelled',
  'review-request',
  'supplier-review-received',
]);

// Grouping is presentation-only: first matching prefix wins, else "Other".
const GROUPS = [
  { label: 'Customer', test: (k) => !/^(supplier|admin|team|chat)-/.test(k) },
  { label: 'Supplier', test: (k) => k.startsWith('supplier-') },
  { label: 'Admin', test: (k) => k.startsWith('admin-') },
  { label: 'Team', test: (k) => k.startsWith('team-') },
  { label: 'Chat', test: (k) => k.startsWith('chat-') },
];

function groupFor(key) {
  const group = GROUPS.find((g) => g.test(key));
  return group ? group.label : 'Other';
}

function titleize(key) {
  return key
    .split('-')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Every compiled template key, derived from the generated artifacts on disk. */
function listTemplateKeys() {
  if (!fs.existsSync(GENERATED_DIR)) return [];
  return fs
    .readdirSync(GENERATED_DIR)
    .filter((f) => f.endsWith('.html'))
    .map((f) => f.slice(0, -'.html'.length))
    .sort();
}

/**
 * Render one compiled template against the sample data. Reads the committed
 * artifact (not the builder output) so a preview always reflects what would
 * actually be sent. Throws for an unknown key.
 */
/**
 * Per-template sample corrections.
 *
 * The shared sample describes a marketplace booking, so a template whose world
 * is deliberately different has to say so. An offline booking was not "reserve
 * now, pay later"; the supplier recorded it and collects the money themselves.
 */
const SAMPLE_OVERRIDES = {
  // Guest checkout is the default for the marketplace, so the gallery shows
  // the account nudge that only guests receive.
  'booking-confirmed': {
    guestClaimUrl: 'https://www.travioghana.com/booking/access?token=sample-token&claim=1',
  },
  'verify-email': {
    verifyUrl: 'https://www.travioghana.com/verify-email?token=sample-token',
    preheader: 'Confirm your email address to see and manage bookings made as a guest.',
  },
  'supplier-created-booking-confirmation': {
    bookingTypeLabel: 'Booked directly with the supplier',
    preheader: 'Booking confirmed with Sample Experiences Ltd - $150.00 recorded as collected',
  },
  'supplier-booking-recorded': {
    bookingTypeLabel: 'Recorded by the supplier',
    preheader: '$385.00 booking value, $150.00 recorded as collected, $235.00 still to collect',
  },
  // Cancellation previews. The shared sample describes a paid, refunded
  // booking; each variant overrides the money facts so the copy under review
  // matches the branch it represents.
  'customer-cancelled-unpaid': {
    refundStatusLabel: 'No payment was taken',
    refundAmountLabel: '$0.00',
    hasRefund: false,
    paymentStatusLabel: 'Pending',
  },
  'customer-cancelled-non-refundable': {
    refundStatusLabel: 'No refund is due',
    refundAmountLabel: '$0.00',
    hasRefund: false,
    cancellationPolicyText: 'All sales are final. This experience is non-refundable.',
  },
  'customer-cancelled-no-refund': {
    refundStatusLabel: 'No refund is due',
    refundAmountLabel: '$0.00',
    hasRefund: false,
    cancelledAtLabel: '4 Nov 2026, 08:01 GMT',
  },
  'supplier-customer-cancelled-free': { payoutAmountLabel: '$0.00' },
  'supplier-customer-cancelled-unpaid': {
    payoutAmountLabel: '$0.00',
    refundAmountLabel: '$0.00',
  },
  'supplier-customer-cancelled-non-refundable': {
    payoutAmountLabel: '$0.00',
    refundAmountLabel: '$0.00',
    cancellationPolicyText: 'All sales are final. This experience is non-refundable.',
  },
  'supplier-customer-cancelled-late': {
    payoutAmountLabel: '$0.00',
    refundAmountLabel: '$0.00',
    cancelledAtLabel: '4 Nov 2026, 08:01 GMT',
  },
  'supplier-platform-cancelled': { payoutAmountLabel: '$0.00' },
  'supplier-payment-action-required': {
    paymentFailureReason: 'The saved card was declined. We retried the charge automatically and it still failed.',
    preheader: 'The card could not be charged — please contact the customer to complete payment.',
  },

  // Sprint 1 conversion emails. Same fabricated booking, different intent.
  'checkout-abandoned': {
    preheader: 'Your seats for Accra Flying Dress Experience were released',
  },
  'wishlist-price-drop': {
    preheader: 'Accra Flying Dress Experience is now $68.00, down from $85.00',
  },
  'waitlist-open': {
    preheader: 'Accra Flying Dress Experience has availability on Wed, 4 Nov 2026',
  },
  // Refund-request previews: the shared sample describes a cancellation
  // refund, so override the money facts for these two.
  'supplier-refund-requested': {
    refundAmountLabel: '$151.22',
    chargeLabel: '$120.98',
  },
  'supplier-refund-decision': {
    refundAmountLabel: '$151.22',
    chargeLabel: '$120.98',
    reversedChargeLabel: '$120.98',
    approved: true,
    rejected: false,
    failed: false,
    chargeApplied: true,
    hadCharge: true,
    bookingStatusLabel: 'Completed',
    bookingStatusTone: 'success',
    refundKindLabel: 'Full booking refund',
    balanceAfterLabel: '$2,728.84',
    reasonLabel: 'Service quality fell short',
    operatedLabel: 'Yes',
    attendedLabel: 'No',
    filedAtLabel: '5 November 2026',
    decisionBadge: 'Approved',
    decisionTone: 'success',
    decisionTitle: 'Refund approved',
    decisionBody:
      'Hello Sample Experiences Ltd, we approved refund request <strong>SR-20261102-4F2A</strong>. $151.22 has been returned to the traveller, and $120.98 is now on your balance.',
    chargeTitle: 'Netted off your next payout',
    chargeBody:
      '$120.98 appears in your charges and settles against your next payout or invoice. It is never taken from your bank account.',
    decisionNote: '',
    supplierBookingUrl: 'https://supplier.travioghana.com/bookings?bookingId=b1',
    refundRequestUrl: 'https://supplier.travioghana.com/finance?tab=refunds&refundRequestId=r1',
    chargesUrl: 'https://supplier.travioghana.com/finance?tab=payouts',
  },
};

function renderTemplateDoc(key) {
  const file = path.join(GENERATED_DIR, `${key}.html`);
  if (!fs.existsSync(file)) {
    const err = new Error(`Unknown template key: ${key}`);
    err.knownKeys = listTemplateKeys();
    throw err;
  }
  return render(fs.readFileSync(file, 'utf8'), {
    ...SHELL,
    ...SAMPLE,
    ...(SAMPLE_OVERRIDES[key] || {}),
  });
}

/**
 * Standalone gallery page embedding each preview in an iframe. `srcFor` /
 * `linkFor` let the caller point the iframes at per-file URLs (dev) or at the
 * token-gated admin endpoint; `changed` controls the "updated" badges.
 */
function buildGallery(keys, options = {}) {
  const srcFor = options.srcFor || ((key) => `./${key}-preview.html`);
  const linkFor = options.linkFor || ((key) => `./${key}-preview.html`);
  const changed = options.changed || CHANGED;

  const byGroup = new Map();
  for (const key of keys) {
    const group = groupFor(key);
    if (!byGroup.has(group)) byGroup.set(group, []);
    byGroup.get(group).push(key);
  }

  const order = ['Customer', 'Supplier', 'Admin', 'Team', 'Chat', 'Other'];
  const sections = order
    .filter((label) => byGroup.has(label))
    .map((label) => {
      const cards = byGroup
        .get(label)
        .map((key) => {
          const isChanged = changed.has(key);
          const href = linkFor(key);
          return `
        <section class="card${isChanged ? ' changed' : ''}" id="${escapeHtml(key)}">
          <header>
            <div>
              <h3>${escapeHtml(titleize(key))}${isChanged ? ' <span class="badge">updated</span>' : ''}</h3>
              <code>${escapeHtml(key)}</code>
            </div>
            ${href ? `<a class="open" href="${escapeHtml(href)}" target="_blank" rel="noopener">Open &#8599;</a>` : ''}
          </header>
          <iframe src="${escapeHtml(srcFor(key))}" loading="lazy" title="${escapeHtml(key)}"></iframe>
        </section>`;
        })
        .join('\n');

      return `
      <h2 class="group">${escapeHtml(label)} <span class="count">${byGroup.get(label).length}</span></h2>
      <div class="grid">${cards}
      </div>`;
    })
    .join('\n');

  const updatedCount = [...changed].filter((k) => keys.includes(k)).length;
  const pageTitle = options.title || 'Transactional email gallery';
  const lede =
    options.lede ||
    `${keys.length} templates rendered with sample data. ${updatedCount} updated in the current change set.`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(pageTitle)}</title>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px;
      font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background: #f3f4f6;
      color: #111827;
    }
    h1 { font-size: 22px; margin: 0 0 4px; }
    .lede { margin: 0 0 24px; color: #4b5563; }
    h2.group {
      font-size: 14px;
      text-transform: uppercase;
      letter-spacing: .08em;
      color: #6b7280;
      margin: 32px 0 12px;
      padding-bottom: 8px;
      border-bottom: 1px solid #e5e7eb;
    }
    .count {
      display: inline-block;
      margin-left: 6px;
      padding: 1px 8px;
      border-radius: 999px;
      background: #e5e7eb;
      color: #374151;
      font-size: 12px;
      letter-spacing: 0;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(460px, 1fr));
      gap: 20px;
    }
    .card {
      background: #fff;
      border: 1px solid #e5e7eb;
      border-radius: 12px;
      overflow: hidden;
      box-shadow: 0 1px 2px rgba(0,0,0,.04);
      display: flex;
      flex-direction: column;
    }
    .card.changed { border-color: #6366f1; box-shadow: 0 0 0 2px rgba(99,102,241,.15); }
    .card header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 12px 16px;
      border-bottom: 1px solid #eef0f3;
      background: #fafafa;
    }
    .card h3 { font-size: 14px; margin: 0 0 2px; }
    .card code { font-size: 11px; color: #6b7280; }
    .badge {
      display: inline-block;
      margin-left: 4px;
      padding: 1px 7px;
      border-radius: 999px;
      background: #e0e7ff;
      color: #4338ca;
      font-size: 10px;
      text-transform: uppercase;
      letter-spacing: .04em;
      vertical-align: middle;
    }
    .open {
      flex-shrink: 0;
      text-decoration: none;
      font-size: 12px;
      color: #4338ca;
      border: 1px solid #c7d2fe;
      border-radius: 8px;
      padding: 5px 10px;
    }
    .open:hover { background: #eef2ff; }
    iframe {
      width: 100%;
      height: 720px;
      border: 0;
      background: #f9fafb;
      display: block;
    }
    @media (prefers-color-scheme: dark) {
      body { background: #0b1120; color: #e5e7eb; }
      .lede { color: #9ca3af; }
      h2.group { color: #9ca3af; border-color: #1f2937; }
      .count { background: #1f2937; color: #d1d5db; }
      .card { background: #111827; border-color: #1f2937; }
      .card header { background: #0f172a; border-color: #1f2937; }
      .card code { color: #9ca3af; }
      .open { color: #a5b4fc; border-color: #3730a3; }
      .open:hover { background: #1e1b4b; }
      iframe { background: #030712; }
    }
  </style>
</head>
<body>
  <h1>${escapeHtml(pageTitle)}</h1>
  <p class="lede">${escapeHtml(lede)}</p>
${sections}
</body>
</html>
`;
}

// ────────────────────────────────────────────────────────────────────────────
// Signed, short-lived gallery links
//
// The gallery is an admin tool, but it has to open in a plain browser (an
// <img>/<a> click, no Bearer header). So the mint endpoint (admin-authenticated)
// issues a `<expMs>.<hmac-sha256>` token with a short TTL; every read endpoint
// verifies it. Mirrors the cancellation-choice token pattern.
// ────────────────────────────────────────────────────────────────────────────

const PREVIEW_TOKEN_NAMESPACE = 'email-previews';
const DEFAULT_PREVIEW_TTL_MS = 15 * 60 * 1000;

function previewSecret() {
  return process.env.EMAIL_PREVIEW_TOKEN_SECRET || process.env.JWT_SECRET || '';
}

function previewTtlMs() {
  const raw = Number(process.env.EMAIL_PREVIEW_TTL_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_PREVIEW_TTL_MS;
}

/** Mint a signed gallery token. Returns null when no secret is configured. */
function signPreviewToken(ttlMs = previewTtlMs()) {
  const secret = previewSecret();
  if (!secret) return null;
  const expMs = Date.now() + ttlMs;
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${PREVIEW_TOKEN_NAMESPACE}.${expMs}`)
    .digest('base64url');
  return `${expMs}.${sig}`;
}

/** Verify a signed gallery token. Returns { expiresAt } or null. */
function verifyPreviewToken(token) {
  const secret = previewSecret();
  if (!secret || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [expRaw, sig] = parts;
  const expMs = parseInt(expRaw, 10);
  if (!Number.isFinite(expMs) || expMs < Date.now()) return null;

  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${PREVIEW_TOKEN_NAMESPACE}.${expMs}`)
    .digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  return { expiresAt: new Date(expMs) };
}

module.exports = {
  GENERATED_DIR,
  SHELL,
  SAMPLE,
  CHANGED,
  groupFor,
  titleize,
  escapeHtml,
  listTemplateKeys,
  renderTemplateDoc,
  buildGallery,
  signPreviewToken,
  verifyPreviewToken,
  previewTtlMs,
};
