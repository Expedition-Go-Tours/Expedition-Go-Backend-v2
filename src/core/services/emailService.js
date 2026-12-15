/**
 * Email Service — Resend + locally compiled templates.
 *
 * Every transactional email renders a compiled HTML document from
 * sendgrid-templates/generated/<key>.html using utils/emailRenderer.js and is
 * delivered through Resend (raw HTML — no cloud template sync required).
 *
 * The template keys mirror scripts/buildEmailTemplates.js so the send layer
 * and the templates can never drift apart. Legacy helpers (sendEmail,
 * sendBookingConfirmationEmail, ...) remain exported so queue workers,
 * controllers and tests keep working unchanged.
 *
 * @author Tour Platform Team
 * @version 2.0.0
 */

const fs = require('fs');
const path = require('path');
const { Resend } = require('resend');
const prisma = require('./prismaClient');
const { displayCancellationReason } = require('./cancellationReasons');
const getConfig = require('./getConfig');
const { render } = require('./emailRenderer');
const fmt = require('./emailFormatting');
const { resolveCancellationOutcome } = require('./cancellationOutcome');
const emailUrls = require('../../../config/emailUrls');
const { resolveRecipients } = require('./notificationRecipientService');
const { payLaterChargeAt } = require('./payLaterCharge');

const GENERATED_DIR = path.join(__dirname, '..', '..', '..', 'sendgrid-templates', 'generated');

// The renderer performs plain substitution (no escaping), so any value that
// can contain user/provider text must be escaped before it reaches a template.
function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Lazy Resend client: only initialized when RESEND_API_KEY is present so tests
// and CI can require this module without a configured provider.
let resendClient = null;
let resendWarned = false;

function getResend() {
  if (!process.env.RESEND_API_KEY) {
    if (!resendWarned) {
      console.error('[Email] CRITICAL: RESEND_API_KEY is not set in environment variables');
      resendWarned = true;
    }
    return null;
  }
  if (!resendClient) resendClient = new Resend(process.env.RESEND_API_KEY);
  return resendClient;
}

// ---------------------------------------------------------------------------
// Brand-aware shell values (resolved once per brand per process)
//
// Every brand's email identity lives in config/brands.js (`email` block). The
// DB/env config remains the fallback for the default brand so existing
// deployments keep rendering exactly as before.
// ---------------------------------------------------------------------------
const { getBrandEmail, getBrand, BRANDS, DEFAULT_BRAND, resolveBrandKey } = require('../../../config/brands');
const { cheapestRetailPrice } = require('./tourHelpers');

const shellCache = new Map();
const shellPromises = new Map();

// Fallbacks when a brand has no accent configured (matches the legacy look).
const DEFAULT_ACCENT = '#00A669';
const DEFAULT_ACCENT_DARK = '#007A4D';
const DEFAULT_ACCENT_SOFT = '#E6F6F0';

async function resolveShellVars(brandKey) {
  const brand = getBrandEmail(brandKey);
  try {
    const [cfgBrandName, cfgSupport, cfgLogo] = await Promise.all([
      getConfig('platform.name'),
      getConfig('email.support_email'),
      getConfig('email.logo_url'),
    ]);
    return {
      brandName: brand.brandName || cfgBrandName || 'Travio Africa',
      supportEmail: brand.supportEmail || cfgSupport || process.env.SUPPORT_EMAIL || 'support@travioafrica.com',
      logoUrl: brand.logoUrl || cfgLogo || process.env.LOGO_URL || '',
      poweredByLabel: brand.poweredByLabel || '',
      // Brand-aware accent so a Ghana invite looks Ghana-green, Africa its own.
      accentColor: brand.accentColor || DEFAULT_ACCENT,
      accentDark: brand.accentDark || DEFAULT_ACCENT_DARK,
      accentSoft: brand.accentSoft || DEFAULT_ACCENT_SOFT,
      year: new Date().getFullYear(),
    };
  } catch {
    return {
      brandName: brand.brandName || 'Travio Africa',
      supportEmail: brand.supportEmail || process.env.SUPPORT_EMAIL || 'support@travioafrica.com',
      logoUrl: brand.logoUrl || process.env.LOGO_URL || '',
      poweredByLabel: brand.poweredByLabel || '',
      accentColor: brand.accentColor || DEFAULT_ACCENT,
      accentDark: brand.accentDark || DEFAULT_ACCENT_DARK,
      accentSoft: brand.accentSoft || DEFAULT_ACCENT_SOFT,
      year: new Date().getFullYear(),
    };
  }
}

async function getShellVars(brandKey = null) {
  const cacheKey = brandKey || '__default__';
  if (shellCache.has(cacheKey)) return shellCache.get(cacheKey);
  if (shellPromises.has(cacheKey)) return shellPromises.get(cacheKey);

  const p = resolveShellVars(brandKey).then((vars) => {
    shellCache.set(cacheKey, vars);
    shellPromises.delete(cacheKey);
    return vars;
  });
  shellPromises.set(cacheKey, p);
  return p;
}

// ---------------------------------------------------------------------------
// Template loading + rendering
// ---------------------------------------------------------------------------
const templateCache = new Map();

function loadTemplate(key) {
  if (templateCache.has(key)) return templateCache.get(key);
  const file = path.join(GENERATED_DIR, `${key}.html`);
  if (!fs.existsSync(file)) return null;
  const html = fs.readFileSync(file, 'utf-8');
  templateCache.set(key, html);
  return html;
}

/**
 * Render a compiled template against `data` and inject shell vars.
 * Unknown vars render as '' — safe against missing optional fields.
 */
async function renderTemplate(key, data = {}, opts = {}) {
  const source = loadTemplate(key);
  if (source === null) throw new Error(`[Email] Template not found: ${key}`);
  const shell = await getShellVars(opts.brandKey || data.brandKey || null);
  const merged = {
    ...shell,
    preheader: opts.preheader || data.preheader || '',
    ...data,
  };
  return render(source, merged);
}

/**
 * Resolve the From: header for a brand. `EMAIL_FROM` (env) still wins when set,
 * so ops can override without a deploy; otherwise the brand registry's
 * `email.from` is used (falling back to Travio Africa).
 */
function parseFrom(brandKey = null) {
  const brand = getBrandEmail(brandKey);
  // Per-brand env override (EMAIL_FROM_GHANA / _EXPEDITION). The legacy
  // EMAIL_FROM stays the Africa/default override so existing config is honoured.
  const suffix = brand.key && brand.key !== 'africa' ? `_${brand.key.toUpperCase()}` : '';
  const envFrom = process.env[`EMAIL_FROM${suffix}`] || (suffix ? null : process.env.EMAIL_FROM);
  const fromRaw = envFrom || brand.from || '';
  const match = fromRaw.match(/^(.*?)\s*<([^>]+)>$/);
  return {
    from: fromRaw || 'Travio Africa <notifications@travioafrica.com>',
    email: match ? match[2].trim() : fromRaw || 'notifications@travioafrica.com',
    name: match ? match[1].trim() : 'Travio Africa',
  };
}

function normalizeAttachments(attachments = []) {
  return attachments
    .filter((a) => a && (a.content || a.path))
    .map((a) => ({
      filename: a.filename || 'attachment',
      content: a.content || a.path,
    }));
}

/**
 * Core delivery — render a compiled template and send via Resend.
 */
/**
 * Normalise a Resend tag list. Accepts [{ name, value }] and drops incomplete
 * entries so a malformed tag can never fail the send.
 */
function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  return tags
    .filter((t) => t && t.name != null && t.value != null)
    .slice(0, 50)
    .map((t) => ({ name: String(t.name), value: String(t.value) }));
}

async function sendHtml({ to, subject, html, text = '', attachments = [], replyTo, inReplyTo, brandKey = null, fromName = null, tags, tagsByRecipient, unsubscribeUrl }) {
  // Multi-recipient fan-out: one provider call per address so each send carries
  // its own id/tags (per-recipient bounce tracking) and recipients never see
  // each other's addresses. A failure on one address never blocks the others.
  if (Array.isArray(to)) {
    const results = await Promise.allSettled(
      to.map((addr) => sendHtml({
        to: addr, subject, html, text, attachments, replyTo, inReplyTo, brandKey, fromName,
        tags: (tagsByRecipient && tagsByRecipient[addr]) || tags,
        unsubscribeUrl,
      })),
    );
    results.forEach((r, i) => {
      if (r.status === 'rejected') {
        console.error(`[Email] Fan-out failed to ${to[i]}: ${r.reason?.message || r.reason}`);
      }
    });
    return { success: results.some((r) => r.status === 'fulfilled'), results };
  }

  const client = getResend();

  if (!client) {
    console.error(`[Email] Skipped send (no RESEND_API_KEY) to ${to}: ${subject}`);
    return { success: false, reason: 'no-provider', html };
  }

  try {
    const fromInfo = parseFrom(brandKey);
    // Optional display-name override (guest relay forwarders). The address
    // stays on the brand's verified sender; only the human label changes.
    const safeFromName = fromName
      ? String(fromName).replace(/[\r\n<>"]/g, ' ').trim().slice(0, 120)
      : '';
    const fromAddress = safeFromName ? `${safeFromName} <${fromInfo.email}>` : fromInfo.from;
    // Brand-scoped Reply-To, mirroring parseFrom's EMAIL_FROM pattern:
    // EMAIL_REPLY_TO_<BRAND> wins per brand, the legacy EMAIL_REPLY_TO stays
    // the default (TravioAfrica) override, and every other brand falls back
    // to its own support inbox instead of inheriting the default's override.
    const replyBrand = getBrandEmail(brandKey);
    const replySuffix = replyBrand.key && replyBrand.key !== 'africa' ? `_${replyBrand.key.toUpperCase()}` : '';
    const envReplyTo = process.env[`EMAIL_REPLY_TO${replySuffix}`] || (replySuffix ? null : process.env.EMAIL_REPLY_TO);
    const replyToValue = replyTo || envReplyTo || replyBrand.supportEmail || null;
    const extraHeaders = {};
    if (replyToValue) extraHeaders['Reply-To'] = replyToValue;
    if (inReplyTo) extraHeaders['In-Reply-To'] = inReplyTo;
    if (unsubscribeUrl) extraHeaders['List-Unsubscribe'] = `<${unsubscribeUrl}>`;
    const tagList = normalizeTags(tags);

    // Use Resend's REST API directly for plain sends. The SDK version of this
    // request silently drops Reply-To/headers (verified against delivered raw
    // MIME) — and reply-by-email depends on that header. The SDK path is kept
    // only for attachment sends and under test.
    const useREST = attachments.length === 0 && !process.env.JEST_WORKER_ID && process.env.NODE_ENV !== 'test';
    if (useREST) {
      const payload = {
        from: fromAddress,
        to,
        subject,
        html,
        ...(text ? { text } : {}),
        ...(replyToValue ? { reply_to: replyToValue } : {}),
        ...(Object.keys(extraHeaders).length ? { headers: extraHeaders } : {}),
        ...(tagList.length ? { tags: tagList } : {}),
      };
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body?.message || `Resend send failed (${response.status})`);
      console.log(`[Email] Sent to ${to}: ${subject}`);
      return { success: true, messageId: body?.id, html };
    }

    const { data: result, error } = await client.emails.send({
      from: fromAddress,
      to,
      subject,
      html,
      ...(text ? { text } : {}),
      ...(replyToValue ? { reply_to: replyToValue } : {}),
      ...(Object.keys(extraHeaders).length ? { headers: extraHeaders } : {}),
      ...(tagList.length ? { tags: tagList } : {}),
      ...(attachments.length ? { attachments: normalizeAttachments(attachments) } : {}),
    });

    if (error) throw new Error(error.message);

    console.log(`[Email] Sent to ${to}: ${subject}`);
    return { success: true, messageId: result?.id, html };
  } catch (error) {
    console.error(`[Email] Failed to send to ${to}: ${subject}`, error.message);
    throw new Error(`Failed to send email: ${error.message}`);
  }
}

/**
 * Supplier-facing templates render `{{customerEmail}}` (booking notification,
 * reserve-now-pay-later, contact-updated). They must show the guest's RELAY
 * address, never the real inbox: a supplier emailing that relay reaches the
 * guest — and the reply lands in the app thread, which is where the platform
 * keeps its archive. Customer-facing keys keep the real address (it is the
 * recipient's own), and admin keys keep it because support needs it.
 */
async function withSupplierContactData(data) {
  try {
    const supplierContact = require('./supplierContact');
    const address = await supplierContact.contactAddressForBooking({
      id: data.bookingId,
      customerId: data.customerId,
      guestId: data.guestId,
      origin: data.origin,
      guestEmail: data.guestEmail,
      bookingNumber: data.bookingNumber,
      brand: data.brandKey,
      tour: { supplierId: data.supplierId, title: data.tourTitle },
    });
    // No relay mintable: blank the fields rather than fall back to the real
    // inbox. The template then shows the name only.
    return {
      ...data,
      customerEmail: address || '',
      leadTravelerEmail: address || '',
    };
  } catch {
    return { ...data, customerEmail: '', leadTravelerEmail: '' };
  }
}

async function sendRendered({ to, subject, key, data = {}, attachments = [], opts = {}, tags, tagsByRecipient, unsubscribeUrl, recipient }) {
  const brandKey = opts.brandKey || data.brandKey || null;
  // Only when the RECIPIENT is the supplier (see supplierRecipientList). A
  // customer-facing template keeps the customer's own address.
  if (recipient === 'supplier') {
    data = await withSupplierContactData(data);
    // A supplier replying to a booking notification should reach the guest
    // through the relay, not the platform support inbox. Both relay kinds are
    // addresses the inbound handler already knows how to route.
    if (!opts.replyTo && /^[cg]-[0-9a-f]{16}@/i.test(String(data.customerEmail || ''))) {
      opts = { ...opts, replyTo: data.customerEmail };
    }
  }
  const html = await renderTemplate(key, data, { ...opts, brandKey });
  return sendHtml({
    to, subject, html, text: opts.text || '', attachments,
    replyTo: opts.replyTo, inReplyTo: opts.inReplyTo, brandKey,
    tags: tags || opts.tags,
    tagsByRecipient: tagsByRecipient || opts.tagsByRecipient,
    unsubscribeUrl: unsubscribeUrl || opts.unsubscribeUrl,
  });
}

/**
 * Generic send — accepts a template key (compiled) or a legacy template name.
 * Legacy names without a compiled document fall back to inline generation so
 * account/status emails (team invites, supplier status, notifications) keep
 * working without cloud templates.
 */
async function sendEmail({ to, subject, template, data = {}, attachments = [], opts = {}, tags, tagsByRecipient, unsubscribeUrl }) {
  if (template && loadTemplate(template)) {
    return sendRendered({ to, subject, key: template, data, attachments, opts, tags, tagsByRecipient, unsubscribeUrl });
  }
  // Legacy / inline path
  const content = generateEmailContent(template, data);
  if (content && content.html) {
    // brandKey resolves from opts first, then the payload — mirrors
    // renderTemplate so a queued email carrying data.brandKey renders (and
    // sends From:) with the same identity as a direct call with opts.
    const brandKey = opts?.brandKey || data?.brandKey || null;
    const shell = await getShellVars(brandKey);
    const merged = { ...shell, year: shell.year, ...data };
    let html = content.html;
    for (const [k, v] of Object.entries(merged)) {
      html = html.split(`{{${k}}}`).join(v == null ? '' : String(v));
    }
    return sendHtml({
      to, subject, html, text: content.text || '', attachments,
      replyTo: opts?.replyTo, inReplyTo: opts?.inReplyTo, brandKey,
      tags: tags || opts?.tags,
      tagsByRecipient: tagsByRecipient || opts?.tagsByRecipient,
      unsubscribeUrl: unsubscribeUrl || opts?.unsubscribeUrl,
    });
  }
  throw new Error(`[Email] No template or inline generator for: ${template}`);
}

/**
 * Resolve the audience for a supplier email.
 *
 * Returns { to, tagsByRecipient } ready to spread into sendRendered/sendEmail.
 * `supplierOrId` may be a supplier object (with `id`) or a supplier/user id.
 * When no id is available it degrades to the single supplier email, matching
 * the pre-existing behaviour.
 */
async function supplierRecipientList(supplierOrId, category) {
  const supplierId = typeof supplierOrId === 'string' ? supplierOrId : supplierOrId?.id;
  if (!supplierId) {
    const email = typeof supplierOrId === 'object' ? supplierOrId?.email : null;
    const normalized = email ? String(email).trim().toLowerCase() : null;
    return { to: normalized ? [normalized] : [], tagsByRecipient: {}, recipient: 'supplier' };
  }
  const recipients = await resolveRecipients(supplierId, category);
  const tagsByRecipient = {};
  for (const r of recipients) {
    if (r.recipientId) {
      tagsByRecipient[r.email] = [{ name: 'notification_recipient', value: r.recipientId }];
    }
  }
  // `recipient: 'supplier'` is the mask switch in sendRendered: it is the
  // RECIPIENT that decides whether the customer's address may render, not the
  // template's name — `sendSupplierChangedBookingEmail` goes to the customer
  // and must show them their own address.
  return { to: recipients.map((r) => r.email), tagsByRecipient, recipient: 'supplier' };
}

/**
 * Double opt-in confirmation for an additional supplier notification address.
 * Sent directly to the address (never through supplierRecipientList).
 */
async function sendNotificationRecipientVerificationEmail({ to, supplierName, verifyUrl, types, expiresInDays = 7, brandKey = null }) {
  const name = supplierName || 'this supplier';
  return sendEmail({
    to,
    subject: `Confirm your email to receive ${name} notifications`,
    template: 'notification-recipient-verify',
    opts: { brandKey },
    data: {
      supplierName: name,
      confirmUrl: verifyUrl,
      types: Array.isArray(types) ? types : [],
      expiresInDays,
      recipientEmail: to,
    },
  });
}

// ---------------------------------------------------------------------------
// Booking context resolution + shared data assembly
// ---------------------------------------------------------------------------
const BOOKING_CONTEXT_INCLUDE = {
  customer: { select: { id: true, name: true, email: true, phone: true, photoURL: true } },
  // Supplier-created bookings address a walk-in guest who has no account.
  // Without this include their confirmation has no recipient at all.
  guest: { select: { id: true, name: true, email: true, phone: true } },
  tour: {
    select: {
      id: true,
      title: true,
      slug: true,
      description: true,
      photos: true,
      coverPhoto: true,
      productContent: true,
      bookingAndTickets: true,
      categorization: true,
      durationMinutes: true,
      supplier: { select: { id: true, name: true, email: true, phone: true } },
    },
  },
};

/**
 * Resolve a booking to include customer + tour + supplier. Accepts either an
 * already-enriched booking (queue workers pass includes) or a plain object /
 * id — missing relations are fetched.
 */
async function resolveBookingContext(bookingOrId) {
  let booking = typeof bookingOrId === 'string' ? { id: bookingOrId } : bookingOrId;
  if (typeof bookingOrId === 'string' || !booking.customer || !booking.tour) {
    booking = await prisma.booking.findUnique({
      where: { id: booking.id },
      include: BOOKING_CONTEXT_INCLUDE,
    });
  }
  if (!booking) throw new Error(`Booking not found: ${bookingOrId?.id ?? bookingOrId}`);
  return booking;
}

function paymentStatusLabel(status) {
  const map = {
    PENDING: 'Pending',
    PROCESSING: 'Processing',
    SUCCEEDED: 'Paid',
    FAILED: 'Failed',
    CANCELLED: 'Cancelled',
    REFUNDED: 'Refunded',
  };
  return map[status] || 'Pending';
}

/**
 * Resolve which brand's email identity an email should use.
 *
 * Priority (first signal that maps to a known brand wins):
 *   - explicit brandKey
 *   - booking.source        (GHANA / EXPEDITION / TRAVIO_AFRICA)
 *   - supplier / user roles (ghana / travioafrica)
 *   - conversation.brand    (chat)
 * Falls back to the default brand (Africa) so nothing ever renders unbranded.
 */
function resolveEmailBrand({ brandKey, booking, supplier, user, conversation } = {}) {
  if (brandKey) return resolveBrandKey(brandKey);

  const fromSource = booking && booking.source;
  if (fromSource) {
    const hit = Object.values(BRANDS).find((b) => b.source === fromSource);
    if (hit) return hit.key;
  }

  const rec = supplier && supplier.supplier ? supplier.supplier : supplier;
  const roles = (user && user.roles) || (rec && rec.roles) || (conversation && conversation.brand ? [] : null);
  if (Array.isArray(roles)) {
    // Suppliers enabled on the Expedition sub-store carry both `ghana` and
    // `expedition` — Ghana wins so supplier mail keeps the Travio Ghana
    // supplier-dashboard identity. Expedition-only users (storefront
    // customers / ops) resolve to the Expedition brand instead of the default.
    if (roles.includes('ghana')) return 'ghana';
    if (roles.includes('travioafrica')) return 'africa';
    if (roles.includes('expedition')) return 'expedition';
  }

  if (conversation && conversation.brand) return resolveBrandKey(conversation.brand);

  return DEFAULT_BRAND;
}

/**
 * Customer profile picture for contact-card avatars.
 *
 * Google OAuth sign-in stores the avatar in `User.photoURL` as a size-capped
 * googleusercontent URL (`…=s96-c`). The contact card renders at 46px, so ask
 * Google for a larger square to keep it sharp on retina mail clients. Anything
 * not hosted on googleusercontent (self-hosted avatars) passes through.
 */
function profileAvatarUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return '';
  const u = url.trim();
  if (!u.includes('googleusercontent.com')) return u;
  return u.replace(/=s\d+(?:-c)?(?=$|[?&])/, '=s192-c');
}

/**
 * Wide hero image behind a media-header banner.
 *
 * Sizing lives in emailFormatting (emailPhotoUrl + HERO_TRANSFORM): the
 * same crop/quality/format rules back every photo surface, and the
 * non-Cloudinary passthrough means a Firebase-hosted cover is still emitted
 * (just at full size). Quotes are stripped because this is interpolated into
 * url('…') inside a style attribute.
 */
function heroImageUrl(tour) {
  const raw = (tour && (tour.coverPhoto || (Array.isArray(tour.photos) ? tour.photos[0] : ''))) || '';
  if (typeof raw !== 'string' || !raw.trim()) return '';
  return fmt.emailPhotoUrl(raw.trim().replace(/['"]/g, ''), fmt.HERO_TRANSFORM);
}

/**
 * Shared booking data used by every booking-scoped template.
 * Callers can override any field afterwards.
 */
async function buildBookingBase(booking, opts = {}) {
  const brandKey = resolveEmailBrand({ brandKey: opts.brandKey, booking, supplier: booking && booking.tour && booking.tour.supplier });
  const shell = await getShellVars(brandKey);
  const customer = booking.customer || {};
  const tour = booking.tour || {};
  const supplier = tour.supplier || {};
  const travelers = fmt.formatTravelers(booking.travelers);
  const pickup = fmt.getPickupInfo(booking, tour);
  const currency = booking.currency || 'USD';

  // Lead traveler (entered on the storefront) is available to templates as
  // separate fields, but confirmation emails are still sent to (and address)
  // the booking-owner account — see customerEmail/customerName below.
  const leadName = booking.leadTravelerName || '';
  const leadEmail = booking.leadTravelerEmail || '';
  const leadPhone = booking.leadTravelerPhone || '';

  // Supplier-facing templates name the person the supplier will actually meet
  // (the lead traveller). When a booking was placed by someone else — a parent
  // or agent — show who booked as a secondary line, not as "Customer" with the
  // traveller's phone underneath (which reads as two different people).
  const accountName = (customer.name || '').trim();
  const leadTrimmed = leadName.trim();
  const bookedByDifferent =
    Boolean(accountName && leadTrimmed) &&
    accountName.toLowerCase() !== leadTrimmed.toLowerCase();

  const paidNow = booking.paymentTiming !== 'later';
  const amountPaid =
    booking.paymentStatus === 'SUCCEEDED' || booking.paymentStatus === 'REFUNDED'
      ? Number(booking.grossAmount)
      : paidNow
        ? Number(booking.grossAmount)
        : 0;

  // Customer links point at the storefront the booking was made on.
  const clientOrigin = emailUrls.bookingClientOrigin(booking);

  const base = {
    // Which brand identity this email renders as. Read by renderTemplate /
    // sendRendered (opts.brandKey wins) so callers don't have to thread it.
    brandKey,
    // Exposed on the data as well as the shell: some call sites build a subject
    // (or plain-text body) before renderTemplate injects the shell vars, and a
    // missing name there silently fell back to "Travio Africa".
    brandName: shell.brandName,
    supportEmail: shell.supportEmail,
    logoUrl: shell.logoUrl,
    poweredByLabel: shell.poweredByLabel || '',
    // identity — account holder (the recipient / addressee of emails)
    //
    // A guest booking has no `customer` row at all: the lead traveller IS the
    // contact, so falling back to them keeps `to:` addressable and the
    // greeting correct instead of blanking to '' and silently dropping mail.
    customerName: customer.name || leadName || 'Guest',
    customerEmail: customer.email || leadEmail || '',
    customerPhone: fmt.travelerPhone(booking.travelers) || customer.phone || '',
    customerLocation: fmt.travelerLocation(booking.travelers) || customer.location || '',
    // Contact-card avatar: the customer's Google profile photo when they
    // signed up with Google, else an initials circle.
    customerAvatarUrl: profileAvatarUrl(customer.photoURL),
    customerInitials: initialsOf(customer.name),
    // Lead traveler (the person going on the trip) — for templates that want it
    leadTravelerName: leadName || customer.name || 'Guest',
    leadTravelerEmail: leadEmail || customer.email || '',
    leadTravelerPhone: leadPhone || fmt.travelerPhone(booking.travelers) || customer.phone || '',
    // Initials for the lead-traveller contact card (the lead has no photo, so
    // its card always uses this fallback circle).
    leadTravelerInitials: initialsOf(leadName || customer.name),
    // Truthy when the booking account and the lead traveller are different
    // people, so supplier templates can add a "Booked by" line.
    bookedByDifferent,
    supplierName: supplier.name || '',
    supplierContact: supplier.phone || supplier.email || '',
    brandSubtext: `by ${shell.brandName}`,

    // booking
    bookingNumber: booking.bookingNumber,
    // Ids the supplier-facing templates use to resolve the guest's RELAY
    // address (see sendRendered): the real email must not render there.
    bookingId: booking.id,
    customerId: customer.id || booking.customerId || '',
    // Guest-checkout identity. The supplier-facing mask needs these to mint a
    // booking-scoped guest relay when there is no customer account.
    guestId: booking.guestId || '',
    origin: booking.origin || '',
    // Real guest inbox: read by the mask server-side only, never rendered.
    guestEmail: leadEmail || (booking.guest && booking.guest.email) || '',
    // The supplier id is what lets sendRendered resolve the guest's RELAY
    // address for supplier-facing templates. Omitting it made every supplier
    // email blank the contact line: contactAddressForBooking returns null
    // immediately when it has no supplier id.
    supplierId: supplier.id || tour.supplierId || '',
    tourId: tour.id || booking.tourId || '',
    tourTitle: tour.title || '',
    tourDescription: tour.description || '',
    // Wide banner image for media-header templates; '' degrades to the navy
    // gradient (see mediaHeader's imageVar branch).
    tourImageUrl: heroImageUrl(tour),
    bookedAtLabel: fmt.formatCompactDate(booking.createdAt),
    dateLabel: fmt.formatLongDate(booking.travelDate),
    timeLabel: fmt.formatTime(booking.selectedTime),
    durationLabel: fmt.getDurationLabel(tour),
    travelersLabel: travelers.label,
    languageLabel: fmt.getLanguageLabel(tour),
    bookingTypeLabel: fmt.getBookingTypeLabel(tour, booking),
    specialRequirements: booking.specialRequests || '',

    // pickup / meeting
    pickupIncludedLabel: pickup.pickupIncluded ? 'Yes' : 'No',
    pickupRequiredLabel: pickup.pickupLater ? 'Yes — pending' : (pickup.pickupIncluded ? 'Yes' : 'No'),
    pickupLater: !!pickup.pickupLater,
    pickupLocation: pickup.pickupLocation,
    pickupTime: pickup.pickupTime,
    pickupInstructions: pickup.pickupInstructions,
    meetingPoint: pickup.meetingPoint,
    meetingTime: pickup.meetingTime,
    locationLabel: pickup.locationLabel,
    directionsUrl: emailUrls.getDirections(pickup.locationLabel || pickup.meetingPoint) || '',

    // money
    currency,
    totalLabel: fmt.formatCurrency(booking.grossAmount, currency),
    subtotalLabel: fmt.formatCurrency(booking.subtotal, currency),
    taxesLabel: fmt.formatCurrency(booking.taxes, currency),
    amountPaidLabel: fmt.formatCurrency(amountPaid, currency),
    amountPaidTodayLabel: fmt.formatCurrency(paidNow ? amountPaid : 0, currency),
    scheduledPaymentLabel: fmt.formatCurrency(paidNow ? 0 : Number(booking.grossAmount), currency),
    paymentStatusLabel: paymentStatusLabel(booking.paymentStatus),
    // Card on file (pay-later). Empty for pay-now and unfilled rows, which
    // makes the templates' `if: '{{paymentMethodLabel}}'` hide the row.
    paymentMethodLabel: fmt.formatPaymentMethodLabel({
      brand: booking.paymentMethodBrand,
      last4: booking.paymentMethodLast4,
    }),
    commissionLabel: fmt.formatCurrency(booking.platformCommission, currency),
    payoutAmountLabel: fmt.formatCurrency(booking.supplierPayout, currency),

    // cancellation — the last moment a free cancellation can be made, or ''
    // when the policy is non-refundable. Lets a confirmation show the exact
    // deadline rather than only the policy prose.
    cancelDeadlineLabel: fmt.formatDateTime(fmt.getCancelDeadline(booking, tour)),

    // customer URLs — point at the storefront the booking was made on
    tourUrl: emailUrls.viewTour(tour.id, tour.slug, clientOrigin),
    bookingUrl: emailUrls.viewBooking(booking.id, clientOrigin, booking),
    voucherUrl: emailUrls.downloadVoucher(booking.id, clientOrigin, booking),
    manageUrl: emailUrls.manageBooking(booking.id, clientOrigin, booking),
    // Guest-only account nudge. `claim=1` tells the confirmation page the
    // visitor arrived from "Create an account", so it leads with the
    // save-to-account card. Empty for account bookings and legacy storefronts,
    // which makes the template's {{#if guestClaimUrl}} block disappear.
    guestClaimUrl: (() => {
      const access = emailUrls.guestBookingAccessUrl(booking, clientOrigin);
      return access ? `${access}&claim=1` : '';
    })(),
    managePaymentUrl: emailUrls.managePaymentMethod(booking.id, clientOrigin),
    pickupUrl: emailUrls.addPickupLocation(booking.id, clientOrigin),
    reviewUrl: emailUrls.writeReview(booking.id, clientOrigin, tour.slug, tour.id),
    refundUrl: emailUrls.viewRefund(booking.id, clientOrigin),
    cancellationUrl: emailUrls.viewCancellation(booking.id, clientOrigin),
    browseUrl: emailUrls.browseExperiences(clientOrigin),
    supportUrl: emailUrls.contactSupport(clientOrigin),

    // supplier URLs — brand-aware so Ghana/Expedition bookings point at the
    // Ghana dashboard instead of always falling through to TravioAfrica.
    // The supplier dashboard's BookingsPage reads ?bookingId=<id> from the
    // URL to pre-select a booking (it has no /bookings/:id route).
    supplierBookingUrl: `${emailUrls.dashboardBaseForBrand(brandKey)}/bookings?bookingId=${encodeURIComponent(booking.id)}`,
    supplierPayoutUrl: `${emailUrls.dashboardBaseForBrand(brandKey)}/finance`,
    dashboardUrl: `${emailUrls.dashboardBaseForBrand(brandKey)}/`,
  };

  return base;
}

/** Currency declared by a tour's pricing blob (defaults to USD). */
function tourCurrency(blob) {
  try {
    const sp = typeof blob === 'string' ? JSON.parse(blob) : blob;
    return (sp && sp.pricingSchedules && sp.pricingSchedules.currency) || 'USD';
  } catch {
    return 'USD';
  }
}

/**
 * "Similar activities" recommendations for a confirmation email — up to `limit`
 * live experiences sharing the booked tour's destination city/region, ranked by
 * the combined rating and review count the storefront trusts, excluding the
 * booked tour itself. Scoped to the brand's own listing table so a customer is
 * never recommended a tour their storefront does not sell.
 *
 * Returns [] on any failure (or when the tour has no resolvable place) so a
 * recommendation lookup can never break a transactional send.
 */
async function buildSimilarTours(tour, brandKey, origin, limit = 3) {
  if (!tour || !tour.id) return [];
  const listingModel = getBrand(brandKey)?.listingModel;
  if (!listingModel) return [];

  try {
    const current = await prisma.tour.findUnique({
      where: { id: tour.id },
      select: { destinationCity: true, city: true, region: true },
    });
    const place = (current && (current.destinationCity || current.city)) || null;
    const region = (current && current.region) || null;

    const tourWhere = { status: 'ACTIVE', id: { not: tour.id } };
    if (place) {
      tourWhere.OR = [{ destinationCity: place }, { city: place }];
    } else if (region) {
      tourWhere.region = region;
    } else {
      return [];
    }

    const records = await prisma[listingModel].findMany({
      where: { isActive: true, tour: tourWhere },
      // Combined (in-app + external) stats drive ranking; PostgreSQL sorts
      // NULLs first on DESC, so force nulls last like the storefront does.
      orderBy: [
        { tour: { combinedRating: { sort: 'desc', nulls: 'last' } } },
        { tour: { combinedReviewCount: 'desc' } },
      ],
      take: Math.max(1, Math.min(limit, 6)),
      include: {
        tour: {
          select: {
            id: true,
            title: true,
            slug: true,
            coverPhoto: true,
            photos: true,
            city: true,
            region: true,
            country: true,
            averageRating: true,
            reviewCount: true,
            combinedRating: true,
            combinedReviewCount: true,
            schedulesAndPricing: true,
          },
        },
      },
    });

    return records
      .map((r) => {
        const t = r.tour || {};
        const rating = t.combinedRating != null
          ? Number(t.combinedRating)
          : (t.averageRating != null ? Number(t.averageRating) : null);
        const reviews = t.combinedReviewCount > 0 ? t.combinedReviewCount : (t.reviewCount || 0);
        const price = cheapestRetailPrice(t.schedulesAndPricing);
        return {
          url: emailUrls.viewTour(t.id, t.slug, origin),
          // Cards render at 120x120; the raw cover is an unoptimized upload
          // (up to ~4MB), so request the card's box instead — see CARD_TRANSFORM.
          imageUrl: fmt.emailPhotoUrl(
            t.coverPhoto || (Array.isArray(t.photos) && t.photos[0]) || '',
            fmt.CARD_TRANSFORM,
          ),
          title: t.title || '',
          place: t.city || t.region || '',
          hasRating: rating != null && reviews > 0,
          ratingLabel: rating != null ? rating.toFixed(1) : '',
          reviewCountLabel: reviews > 0 ? `${reviews} ${reviews === 1 ? 'review' : 'reviews'}` : '',
          hasPrice: price != null,
          priceLabel: price != null ? fmt.formatCurrency(price, tourCurrency(t.schedulesAndPricing)) : '',
        };
      })
      .filter((t) => t.title && t.url);
  } catch (err) {
    console.error('[Email] similar tours lookup failed:', err.message);
    return [];
  }
}

// ---------------------------------------------------------------------------
// Customer emails
// ---------------------------------------------------------------------------

/**
 * Human-readable cancellation policy for a tour, with a sensible default.
 * Shared by the customer booking emails so the wording can never disagree
 * between the pay-now and reserve-later confirmations.
 */
function cancellationPolicyTextFor(tour) {
  const policy = (tour && tour.bookingAndTickets && tour.bookingAndTickets.cancellationPolicy) || null;
  const text =
    (typeof policy === 'object' && policy && policy.text) ||
    (typeof policy === 'string' && policy) ||
    '';
  if (text) return text;
  // A non-refundable policy with no explicit wording must not fall through to
  // the free-cancellation default, which would contradict the email copy. Both
  // all_sales_final and an explicit 0% refund share that meaning.
  if (policy && typeof policy === 'object' && (policy.type === 'all_sales_final' || policy.refundPercentage === 0)) {
    return 'All sales are final. This experience is non-refundable.';
  }
  return 'Free cancellation up to 24 hours before your experience.';
}

async function sendBookingConfirmedEmail(booking) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const data = {
    ...base,
    cancellationPolicyText: cancellationPolicyTextFor(b.tour),
    // Recommendation rail — best-effort, never blocks the confirmation send.
    similarTours: await buildSimilarTours(b.tour, base.brandKey, emailUrls.bookingClientOrigin(b)),
  };
  return sendRendered({
    to: base.customerEmail,
    subject: `Booking Confirmed — ${base.tourTitle} (Ref: ${base.bookingNumber})`,
    key: 'booking-confirmed',
    data,
    opts: {
      preheader: `Everything you need for ${base.tourTitle} is inside: your date, the meeting point and your voucher.`,
    },
  });
}

/**
 * Money facts for an offline (supplier-created) booking.
 *
 * `BookingCollection` is the authority for money the supplier reports as in
 * hand. `paymentStatus` is about the PLATFORM's processor and stays PENDING
 * here, so it must never be used to describe what the guest paid. Everything
 * is read fresh from the committed rows, which keeps this email and the
 * commission ledger in agreement.
 */
async function offlineMoneyContext(b) {
  const currency = b.currency || 'USD';
  const total = Number(b.grossAmount || 0);
  const aggregate = await prisma.bookingCollection.aggregate({
    // Only rows that still stand. A correction reverses the original and
    // writes a replacement, so summing every row would count the corrected
    // amount twice. Refund rows are negative and stay RECORDED: they are net
    // money the supplier no longer holds, which is what "collected" means.
    where: { bookingId: b.id, status: 'RECORDED' },
    _sum: { amount: true },
  });
  const collected = Number(aggregate?._sum?.amount || 0);
  const balance = Math.max(0, total - collected);
  const rate = Number(b.commissionRate || 0);
  return {
    collectedLabel: fmt.formatCurrency(collected, currency),
    balanceLabel: fmt.formatCurrency(balance, currency),
    commissionRateLabel: `${Math.round(rate * 10000) / 100}%`,
    offlineCollected: collected,
    offlineBalance: balance,
  };
}

/**
 * The person a supplier-created booking is FOR: the walk-in guest when there
 * is one, otherwise the account holder. Never invented, never email-matched.
 */
function guestIdentity(b) {
  const guest = b.guest || {};
  const customer = b.customer || {};
  const name = guest.name || b.leadTravelerName || customer.name || 'Guest';
  const email = String(guest.email || customer.email || '').trim();
  const phone = guest.phone || b.leadTravelerPhone || customer.phone || '';
  return { name, email, phone, initials: initialsOf(name) };
}

/**
 * The guest's confirmation for a booking the SUPPLIER recorded and (usually)
 * collected offline. Mirrors the marketplace `booking-confirmed` layout and
 * copy, with one deliberate difference: the payment block never says the
 * guest paid the platform. Money is "recorded as collected" by the supplier,
 * and the remainder is shown as still due to the supplier.
 */
async function sendSupplierCreatedBookingEmail(booking) {
  const b = await resolveBookingContext(booking);
  const identity = guestIdentity(b);
  const to = identity.email;
  // No address on the booking: send nothing rather than guess or relay.
  if (!to) return null;

  const base = await buildBookingBase(b);
  const money = await offlineMoneyContext(b);
  const supplier = b.tour?.supplier || {};
  const supplierName = supplier.name || 'your tour provider';
  const hasContact = Boolean(supplier.email || supplier.phone);
  const supplierContactUrl = supplier.email
    ? `mailto:${supplier.email}`
    : supplier.phone
      ? `tel:${supplier.phone}`
      : base.supportUrl;

  const data = {
    ...base,
    // Address the person the booking is for, not the (possibly absent) account.
    customerName: identity.name,
    customerEmail: to,
    customerPhone: identity.phone || base.customerPhone,
    customerInitials: identity.initials,
    leadTravelerName: b.leadTravelerName || identity.name,
    leadTravelerEmail: b.leadTravelerEmail || to,
    leadTravelerPhone: b.leadTravelerPhone || identity.phone,
    leadTravelerInitials: identity.initials,
    bookingTypeLabel: 'Booked directly with the supplier',
    supplierContactUrl,
    supplierContactLabel: hasContact ? 'Contact the supplier' : 'Contact support',
    ...money,
    similarTours: await buildSimilarTours(b.tour, base.brandKey, emailUrls.bookingClientOrigin(b)),
    paidDirectlyNote: `${supplierName} collects payment directly. ${base.brandName} has not taken any payment for this booking.`,
  };

  return sendRendered({
    to,
    subject: `Booking confirmed with ${supplierName} (Ref: ${b.bookingNumber})`,
    key: 'supplier-created-booking-confirmation',
    data,
    opts: {
      preheader: `${base.tourTitle} - ${base.dateLabel}. Total ${base.totalLabel}, ${money.balanceLabel} still due to ${supplierName}.`,
    },
  });
}

async function sendReserveLaterConfirmedEmail(booking) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  // The card is charged at payLaterChargeAt(travelDate), i.e. T-24h, NOT on the
  // activity date. Surface both so the customer can tell them apart, and reuse
  // the same cancellation policy wording as the pay-now confirmation.
  const chargeAt = payLaterChargeAt(b.travelDate);
  const data = {
    ...base,
    chargeDateLabel: chargeAt ? fmt.formatLongDate(chargeAt) : '',
    experienceDateLabel: base.dateLabel,
    cancellationPolicyText: cancellationPolicyTextFor(b.tour),
  };
  return sendRendered({
    to: base.customerEmail,
    subject: `Your booking is confirmed: payment scheduled (Ref: ${base.bookingNumber})`,
    key: 'reserve-later-confirmed',
    data,
    opts: {
      preheader: `Your booking is reserved. We will charge your card on ${data.chargeDateLabel} and email you before then.`,
    },
  });
}

async function sendPaymentReminderEmail(booking, { paymentDate, paymentAmount } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  // Same charge moment the sweep uses. An explicit `paymentDate` extra still
  // wins when a caller supplies one (e.g. a rescheduled charge).
  const chargeAt = paymentDate || payLaterChargeAt(b.travelDate) || b.travelDate;
  const data = {
    ...base,
    paymentAmountLabel: fmt.formatCurrency(paymentAmount ?? b.grossAmount, b.currency),
    chargeDateLabel: fmt.formatLongDate(chargeAt),
    experienceDateLabel: base.dateLabel,
  };
  return sendRendered({
    to: base.customerEmail,
    subject: 'Upcoming payment for your booking',
    key: 'payment-reminder',
    data,
    opts: {
      preheader: `We will collect ${data.paymentAmountLabel} on ${data.chargeDateLabel} for ${base.tourTitle}.`,
    },
  });
}

async function sendPaymentSuccessfulEmail(booking, { paymentReference, amount } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const paid = Number(amount ?? b.grossAmount);
  const outstanding = Math.max(0, Number(b.grossAmount) - paid);
  const data = {
    ...base,
    paymentReference: paymentReference || b.bookingNumber || '',
    paymentAmountLabel: fmt.formatCurrency(paid, b.currency),
    outstandingBalanceLabel: fmt.formatCurrency(outstanding, b.currency),
  };
  return sendRendered({
    to: base.customerEmail,
    subject: `Payment received — ${base.tourTitle} (Ref: ${base.bookingNumber})`,
    key: 'payment-successful',
    data,
  });
}

async function sendPayLaterChargedEmail(booking, { paymentReference, chargedAt } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const data = {
    ...base,
    amountChargedLabel: base.totalLabel,
    paymentReference: paymentReference || b.bookingNumber || '',
    chargedAtLabel: fmt.formatLongDate(chargedAt || b.paidAt || new Date()),
    paymentStatusLabel: 'Paid',
  };
  return sendRendered({
    to: base.customerEmail,
    subject: `Your reservation is confirmed — payment collected (Ref: ${base.bookingNumber})`,
    key: 'pay-later-charged',
    data,
  });
}

// Manual-confirmation tours: payment landed but the booking is NOT confirmed
// yet — the supplier must accept it first. The customer is told payment was
// received and confirmation is pending.
async function sendAwaitingConfirmationEmail(booking, { paymentReference, paidAt } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const data = {
    ...base,
    amountPaidLabel: base.totalLabel,
    paymentReference: paymentReference || b.bookingNumber || '',
    paidAtLabel: fmt.formatLongDate(paidAt || b.paidAt || new Date()),
    paymentStatusLabel: 'Paid',
  };
  return sendRendered({
    to: base.customerEmail,
    subject: `Payment received — awaiting confirmation (Ref: ${base.bookingNumber})`,
    key: 'awaiting-confirmation',
    data,
  });
}

async function sendPaymentUnsuccessfulEmail(booking, { deadline, amount, failureReason } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const data = {
    ...base,
    paymentAmountLabel: fmt.formatCurrency(amount ?? b.grossAmount, b.currency),
    deadlineLabel: fmt.formatLongDate(deadline || b.travelDate),
    failureReason: failureReason ? escapeHtml(failureReason) : '',
  };
  return sendRendered({
    to: base.customerEmail,
    subject: 'Action required: We couldn\u2019t process your payment',
    key: 'payment-unsuccessful',
    data,
  });
}

/**
 * Direct hosted-checkout link for an unpaid pay-later reservation.
 *
 * The URL lives on the BookingPaymentAttempt row and is only read here. Job
 * payloads carry the attempt id, never the hosted URL, so queue logs and admin
 * tooling cannot accidentally leak it to a supplier-facing surface.
 */
async function sendPaymentLinkEmail(booking, { paymentLinkAttemptId, amount, expiresAt } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  if (!paymentLinkAttemptId) throw new Error('paymentLinkAttemptId is required');
  const attempt = await prisma.bookingPaymentAttempt.findUnique({
    where: { id: paymentLinkAttemptId },
    select: { checkoutUrl: true, expiresAt: true, amount: true, currency: true, status: true },
  });
  if (!attempt?.checkoutUrl) throw new Error('Payment link attempt has no hosted URL');
  if (attempt.status !== 'ACTIVE') {
    throw new Error('Payment link is no longer active');
  }
  if (attempt.expiresAt && new Date(attempt.expiresAt).getTime() <= Date.now()) {
    throw new Error('Payment link has expired');
  }
  // The booking may have settled, been cancelled, or otherwise terminalized
  // while this job sat in the queue. A queued email is never authorization to
  // send a stale payment link.
  if (b.paymentStatus !== 'PENDING' || !['PENDING', 'CONFIRMED'].includes(b.status)) {
    throw new Error('Booking no longer needs a payment link');
  }
  const expires = expiresAt ? new Date(expiresAt) : attempt.expiresAt;
  const paymentAmount = amount != null
    ? Number(amount)
    : attempt.amount != null
      ? Number(attempt.amount)
      : Number(b.grossAmount);
  const data = {
    ...base,
    paymentAmountLabel: fmt.formatCurrency(
      Number.isFinite(paymentAmount) ? paymentAmount : 0,
      b.currency || attempt.currency || 'USD',
    ),
    expiresAtLabel: expires ? fmt.formatDateTime(expires) : '',
    paymentLinkUrl: attempt.checkoutUrl,
  };
  return sendRendered({
    to: base.customerEmail,
    subject: `Complete your payment for ${base.tourTitle}`,
    key: 'payment-link',
    data,
    opts: {
      preheader: `Your reservation is not paid yet. Complete payment securely by ${data.expiresAtLabel}.`,
      brandKey: base.brandKey,
    },
  });
}

async function sendCustomerBookingChangedEmail(booking, { changes = [], previousTotal, adjustment, newTotal } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const currency = b.currency || 'USD';
  const data = {
    ...base,
    changes,
    previousTotalLabel: fmt.formatCurrency(previousTotal ?? b.grossAmount, currency),
    adjustmentLabel: fmt.formatCurrency(adjustment ?? 0, currency),
    newTotalLabel: fmt.formatCurrency(newTotal ?? b.grossAmount, currency),
    paymentStatusLabel: paymentStatusLabel(b.paymentStatus),
  };
  return sendRendered({
    to: base.customerEmail,
    subject: 'Your booking has been updated',
    key: 'customer-booking-changed',
    data,
  });
}

async function sendPickupDetailsUpdatedEmail(booking, { previousPickupLocation = '' } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const data = {
    ...base,
    previousPickupLocation,
  };
  return sendRendered({
    to: base.customerEmail,
    subject: `Your pickup information has been updated (Ref: ${base.bookingNumber})`,
    key: 'pickup-details-updated',
    data,
  });
}

async function sendPickupLocationRequiredEmail(booking, { deadline } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const data = {
    ...base,
    deadlineLabel: fmt.formatLongDate(deadline || b.travelDate),
  };
  return sendRendered({
    to: base.customerEmail,
    subject: 'Action required: Add your pickup location',
    key: 'pickup-location-required',
    data,
  });
}

async function sendBookingReminderEmail(booking, { items = [] } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const ticket = b.tour?.bookingAndTickets || {};
  const product = b.tour?.productContent || {};
  const reminderItems =
    items.length > 0
      ? items
      : [
          ...(product.whatToBring || []).slice(0, 5),
          ...(ticket.checkInProcess ? [`Check-in: ${ticket.checkInProcess}`] : []),
        ];
  const data = {
    ...base,
    items: reminderItems,
    supplierContact: b.tour?.supplier?.phone || b.tour?.supplier?.email || '',
  };
  return sendRendered({
    to: base.customerEmail,
    subject: `Reminder: ${base.tourTitle} on ${fmt.formatShortDate(b.travelDate)}`,
    key: 'booking-reminder',
    data,
  });
}

/**
 * Cancellation emails all read from one outcome object so the customer and the
 * supplier copy can never disagree about lateness, refunds or payout.
 */
function normalizeCancellationOptions(options) {
  // Legacy call style: sendBookingCancellationEmail(booking, refundAmount).
  if (typeof options === 'number' || typeof options === 'string') {
    const amount = Number(options);
    return {
      refundAmount: Number.isFinite(amount) ? amount : 0,
      refundSucceeded: Number(amount) > 0,
    };
  }
  return options && typeof options === 'object' ? options : {};
}

/**
 * Data shared by every cancellation template. The outcome decides the labels;
 * the template only decides the layout.
 */
function cancellationEmailData(base, b, outcome) {
  const currency = b.currency || 'USD';
  const deadline = outcome.deadline || fmt.getCancelDeadline(b, b.tour || {});
  const refundStatusLabel = {
    succeeded: 'Refund issued',
    pending: 'Refund in progress',
    failed: 'Refund could not be completed automatically',
    none: outcome.unpaid ? 'No payment was taken' : 'No refund is due',
  }[outcome.refundState] || 'Refund in progress';
  const refundTimeline = {
    succeeded: 'It is on its way back to your original payment method. Most banks show it within 3\u20135 business days.',
    pending: 'We are processing it now. Most refunds arrive within 3\u20135 business days, and we will email you when it is complete.',
    failed: 'Our team has been alerted and will retry it. You do not need to do anything.',
    none: '',
  }[outcome.refundState] || '';

  return {
    ...base,
    cancellationPolicyText: cancellationPolicyTextFor(b.tour),
    cancelledAtLabel: fmt.formatDateTime(outcome.cancelledAt),
    cancellationDeadlineLabel: deadline ? fmt.formatDateTime(deadline) : '',
    cancellationReason: displayCancellationReason(b) || '',
    refundAmountLabel: fmt.formatCurrency(outcome.refundAmount || 0, currency),
    refundStatusLabel,
    refundTimeline,
    refundDestinationNote: outcome.unpaid
      ? 'No payment was taken, so there is nothing to refund.'
      : 'Back to your original payment method.',
    refundIssued: outcome.refundState === 'succeeded',
    refundPending: outcome.refundState === 'pending',
    refundFailed: outcome.refundState === 'failed',
    hasRefund: !outcome.unpaid && (outcome.refundAmount || 0) > 0,
    // A cancelled booking never pays the supplier — never format the stale
    // payout value still sitting on the row.
    payoutAmountLabel: fmt.formatCurrency(0, currency),
  };
}

/**
 * Send the customer cancellation email. With no `key` the outcome chooses the
 * template; the named wrappers below pin a template for legacy queue jobs.
 */
async function sendCustomerCancellation(booking, { key, subject, options = {} } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const outcome = resolveCancellationOutcome(b, b.tour || {}, normalizeCancellationOptions(options));
  const data = cancellationEmailData(base, b, outcome);
  return sendRendered({
    to: base.customerEmail,
    subject: subject || outcome.customerSubject,
    key: key || outcome.customerTemplateKey,
    data,
  });
}

async function sendCustomerCancelledFullRefundEmail(booking, options = {}) {
  return sendCustomerCancellation(booking, {
    key: 'customer-cancelled-full-refund',
    options,
  });
}

async function sendCustomerCancelledUnpaidEmail(booking, options = {}) {
  return sendCustomerCancellation(booking, {
    key: 'customer-cancelled-unpaid',
    options,
  });
}

async function sendCustomerCancelledNonRefundableEmail(booking, options = {}) {
  return sendCustomerCancellation(booking, {
    key: 'customer-cancelled-non-refundable',
    options,
  });
}

async function sendCustomerCancelledNoRefundEmail(booking, options = {}) {
  return sendCustomerCancellation(booking, {
    key: 'customer-cancelled-no-refund',
    options,
  });
}

async function sendRefundProcessingEmail(booking, { refundReference } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const data = {
    ...base,
    refundAmountLabel: fmt.formatCurrency(b.refundAmount ?? b.grossAmount, b.currency),
    refundReference: refundReference || '',
  };
  return sendRendered({
    to: base.customerEmail,
    subject: 'Your refund is being processed',
    key: 'refund-processing',
    data,
  });
}

async function sendRefundCompletedEmail(booking, { refundReference, refundedAt, refundAmount } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const data = {
    ...base,
    // The booking row carries the CUMULATIVE refunded amount. A partial refund
    // on a previously part-refunded booking must quote what this email is
    // about, so callers pass the executed amount when they know it.
    refundAmountLabel: fmt.formatCurrency(
      refundAmount != null ? refundAmount : (b.refundAmount ?? b.grossAmount),
      b.currency,
    ),
    refundReference: refundReference || '',
    refundedAtLabel: fmt.formatDateTime(refundedAt || b.refundedAt || new Date()),
  };
  return sendRendered({
    to: base.customerEmail,
    subject: 'Your refund has been issued',
    key: 'refund-completed',
    data,
  });
}

/**
 * Customer-facing: a refund has been REQUESTED for their booking but not
 * decided. No money has moved, and the copy must not imply it will.
 *
 * Sent when a supplier files a request, so the traveller is not surprised by a
 * refund (or by its absence) later. The decision email follows — approved
 * (`refund-completed`) or declined (`customer-refund-declined`).
 */
async function sendCustomerRefundRequestedEmail(requestId) {
  const request = await loadRefundRequestForEmail(requestId);
  if (!request) return null;

  const b = await resolveBookingContext(request.bookingId);
  const base = await buildBookingBase(b);
  if (!base.customerEmail) return null;

  const preview = request.preview || {};
  const currency = preview.currency || b.currency || 'USD';
  const origin = emailUrls.bookingClientOrigin(b);

  return sendRendered({
    to: base.customerEmail,
    subject: `We’re reviewing a refund for ${b.bookingNumber}`,
    key: 'customer-refund-requested',
    data: {
      ...base,
      refundAmountLabel: fmt.formatCurrency(preview.proposed ?? 0, currency),
      manageUrl: emailUrls.manageBooking(b.id, origin, b),
    },
    opts: {
      brandKey: base.brandKey,
      preheader: `A refund request for ${b.tour?.title || 'your booking'} is being reviewed`,
    },
  });
}

/**
 * Customer-facing: the review finished and the refund was not approved. Sends
 * only after a request email, so the traveller is never left waiting on a
 * decision they were told about. The supplier's internal decision note is not
 * included.
 */
async function sendCustomerRefundDeclinedEmail(requestId) {
  const request = await loadRefundRequestForEmail(requestId);
  if (!request) return null;

  const b = await resolveBookingContext(request.bookingId);
  const base = await buildBookingBase(b);
  if (!base.customerEmail) return null;

  const origin = emailUrls.bookingClientOrigin(b);
  return sendRendered({
    to: base.customerEmail,
    subject: `Refund review update — ${b.bookingNumber}`,
    key: 'customer-refund-declined',
    data: {
      ...base,
      manageUrl: emailUrls.manageBooking(b.id, origin, b),
    },
    opts: {
      brandKey: base.brandKey,
      preheader: 'The refund requested for your booking was not approved',
    },
  });
}

async function sendSupplierChangedBookingEmail(booking, { changes = [], changeReason, needsAcceptance = false } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const origin = emailUrls.bookingClientOrigin(b);
  const data = {
    ...base,
    changes,
    changeReason: changeReason || '',
    needsAcceptance,
    acceptUrl: emailUrls.manageBooking(b.id, origin, b),
    rescheduleUrl: emailUrls.manageBooking(b.id, origin, b),
    cancelUrl: emailUrls.viewCancellation(b.id, origin, b),
  };
  return sendRendered({
    to: base.customerEmail,
    subject: 'Important update to your booking',
    key: 'supplier-changed-booking',
    data,
  });
}

async function sendSupplierCancelledBookingEmail(booking, { reason, refundAmount, cancelledAt } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const origin = emailUrls.bookingClientOrigin(b);

  // The booking was cancelled by the supplier/platform, so lateness is never
  // applicable — resolveCancellationOutcome forces it off for this origin.
  const outcome = resolveCancellationOutcome(b, b.tour || {}, {
    cancelledBy: b.cancellationOrigin || 'SUPPLIER',
    cancelledAt,
    refundAmount,
  });
  const data = cancellationEmailData(base, b, outcome);

  // Supplier-caused cancels open the reschedule-or-refund window.
  const openChoice =
    b.status === 'CANCELLED' &&
    b.cancellationOrigin === 'SUPPLIER' &&
    b.cancellationChoiceDeadline &&
    !b.customerChoice;

  return sendRendered({
    to: base.customerEmail,
    subject: outcome.customerSubject,
    key: 'supplier-cancelled-booking',
    data: {
      ...data,
      cancellationReason: reason || displayCancellationReason(b) || '',
      ...(openChoice
        ? {
            choiceUrl: emailUrls.cancellationChoice(
              require('./cancellationReasons').signChoiceToken(b.id, b.cancellationChoiceDeadline),
              origin
            ),
            choiceDeadlineLabel: fmt.formatDateTime(b.cancellationChoiceDeadline),
          }
        : {}),
    },
  });
}

/**
 * To the SUPPLIER: the 25%-of-retail cancellation fee created by an
 * operational cancel, and the reminder that it nets off their next payout.
 */
async function sendSupplierCancellationFeeEmail(booking, { feeAmount } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const supplier = b.tour?.supplier || {};
  const fee = feeAmount ?? (b.cancellationFee != null ? Number(b.cancellationFee) : 0);
  const feePct = process.env.SUPPLIER_CANCELLATION_FEE_PCT || '25';
  const data = {
    ...base,
    feeAmountLabel: fmt.formatCurrency(fee, b.currency),
    feePctLabel: `${feePct}%`,
    grossAmountLabel: fmt.formatCurrency(b.grossAmount, b.currency),
    refundAmountLabel: fmt.formatCurrency(b.refundAmount ?? b.grossAmount, b.currency),
    payoutsUrl: `${emailUrls.dashboardBaseForBrand(base.brandKey)}/earnings`,
    reasonLabel: displayCancellationReason(b) || '',
  };
  return sendRendered({
    to: supplier.email,
    recipient: 'supplier',
    subject: `Cancellation fee applied — booking ${b.bookingNumber}`,
    key: 'supplier-cancellation-fee',
    data,
  });
}

/**
 * The three customer review touches. Same template and CTA everywhere — the
 * subject, preheader and copy escalate instead (see reviewRequest in
 * scripts/buildEmailTemplates.js for the matching conditional blocks).
 */
const REVIEW_REQUEST_VARIANTS = {
  initial: {
    subject: () => 'How was your experience?',
    preheader: (tour) => `Tell us how ${tour} went. It takes about a minute.`,
  },
  reminder1: {
    subject: (tour) => `How was ${tour}?`,
    preheader: () => 'Honest or glowing, both help the next traveller decide.',
  },
  reminder2: {
    subject: (tour) => `Last call: review ${tour}`,
    preheader: () => 'One tap and it is done. Then we will not ask again.',
  },
};

async function sendReviewRequestEmail(booking, emailData = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const origin = emailUrls.bookingClientOrigin(b);
  const reviewUrl = emailUrls.writeReview(b.id, origin, b.tour?.slug, b.tour?.id);
  // Star taps deep-link to the same review form with the rating preselected,
  // so the click from the inbox lands on a half-filled form (see
  // ReviewExperiencePage's ?rating= support on both storefronts).
  const ratingUrl = (n) => `${reviewUrl}${reviewUrl.includes('?') ? '&' : '?'}rating=${n}`;
  const variant = REVIEW_REQUEST_VARIANTS[emailData.variant] ? emailData.variant : 'initial';
  const tourLabel = base.tourTitle || 'your trip';
  const data = {
    ...base,
    reviewUrl,
    rating1Url: ratingUrl(1),
    rating2Url: ratingUrl(2),
    rating3Url: ratingUrl(3),
    rating4Url: ratingUrl(4),
    rating5Url: ratingUrl(5),
    browseUrl: emailUrls.browseExperiences(origin),
    isInitial: variant === 'initial',
    isReminder1: variant === 'reminder1',
    isReminder2: variant === 'reminder2',
  };
  return sendRendered({
    to: base.customerEmail,
    subject: REVIEW_REQUEST_VARIANTS[variant].subject(tourLabel),
    key: 'review-request',
    data,
    opts: {
      preheader: REVIEW_REQUEST_VARIANTS[variant].preheader(tourLabel),
    },
  });
}

// ────────────────────────────────────────────────────────────────────────────
// Sprint 1 conversion emails.
//
// Recovery, price-drop and waitlist mail. Each one is a transactional
// follow-up tied to an action the traveller took, so the copy states what
// actually happened (a hold was released, a price changed, a date reopened)
// and never implies a price is being held for anyone.
// ────────────────────────────────────────────────────────────────────────────

/**
 * Photo for a tour-derived email: the cover, else the first photo, else none.
 */
function tourPhotoUrl(tour) {
  if (!tour) return '';
  return tour.coverPhoto || (Array.isArray(tour.photos) && tour.photos[0]) || '';
}

/**
 * Which storefront base a non-booking email should deep-link into.
 *
 * The traveller may never have booked before, so there is no `clientOrigin`
 * to read. Their most recent booking is the best available signal; new users
 * default to Ghana, the storefront this work shipped for.
 */
async function brandForUser(userId, fallback = 'ghana') {
  if (!userId) return fallback;
  try {
    const latest = await prisma.booking.findFirst({
      where: { customerId: userId },
      orderBy: { createdAt: 'desc' },
      select: { source: true },
    });
    if (!latest?.source) return fallback;
    const { BRANDS } = require('../../../config/brands');
    const hit = Object.values(BRANDS).find((b) => b.source === latest.source);
    return hit ? hit.key : fallback;
  } catch {
    return fallback;
  }
}

/**
 * The hold was released because checkout was never completed. Sent once per
 * draft (guarded by CheckoutDraft.abandonedNotifiedAt, set by the sweep) and
 * always after the release, never before.
 */
async function sendCheckoutRecoveryEmail(draft) {
  // Brand first: the shell vars depend on it, and the draft's frozen payload
  // carries the storefront source it was minted on.
  const { BRANDS } = require('../../../config/brands');
  const source = (draft.payload && draft.payload._source) || 'EXPEDITION';
  const brandKey = (Object.values(BRANDS).find((b) => b.source === source) || BRANDS.expedition).key;
  const shell = await getShellVars(brandKey);

  const tour = await prisma.tour.findUnique({
    where: { id: draft.tourId },
    select: {
      id: true,
      slug: true,
      title: true,
      city: true,
      country: true,
      coverPhoto: true,
      photos: true,
    },
  });
  if (!tour) return null;

  const payload = draft.payload || {};
  const pricing = draft.pricing || {};
  const origin = payload._clientOrigin
    ? normalizeOriginForLink(payload._clientOrigin)
    : emailUrls.customerBaseForBrand(brandKey);
  const customerName = draft.customer?.name || draft.guestName || 'there';
  const currency = draft.currency || pricing.currency || 'USD';
  const resumeUrl = emailUrls.viewTour(tour.id, tour.slug, origin);

  const data = {
    brandKey,
    customerName,
    tourTitle: tour.title,
    tourImageUrl: tourPhotoUrl(tour),
    locationLabel: [tour.city, tour.country].filter(Boolean).join(', '),
    dateLabel: fmt.formatShortDate(draft.travelDate),
    timeLabel: draft.selectedTime || '',
    travelersLabel: fmt.formatTravelers(payload.travelers) || '1 traveller',
    totalLabel: fmt.formatCurrency(pricing.total ?? 0, currency),
    resumeUrl,
    supportUrl: origin,
    supportEmail: shell.supportEmail,
  };

  return sendRendered({
    to: draft.guestEmail || draft.customer?.email,
    subject: `Your seats for ${tour.title} were released`,
    key: 'checkout-abandoned',
    data,
    opts: {
      brandKey,
      preheader: `The checkout for ${tour.title} was not completed, so the seats on ${data.dateLabel} were released.`,
    },
  });
}

/**
 * A saved experience got cheaper than the price the traveller saw when they
 * saved it. The baseline is WishlistItem.priceAtSave, written server-side at
 * save time, so this can only fire on a real drop.
 */
async function sendWishlistPriceDropEmail({ userId, tour, oldPrice, newPrice, currency }) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, name: true, email: true },
  });
  if (!user?.email) return null;

  const brandKey = await brandForUser(userId);
  const shell = await getShellVars(brandKey);
  const origin = emailUrls.customerBaseForBrand(brandKey);
  const savings = Math.max(0, Number(oldPrice) - Number(newPrice));

  const data = {
    brandKey,
    customerName: user.name || 'there',
    tourTitle: tour.title,
    tourImageUrl: tourPhotoUrl(tour),
    locationLabel: [tour.city, tour.country].filter(Boolean).join(', '),
    placeLabel: [tour.city, tour.country].filter(Boolean).join(', '),
    oldPriceLabel: fmt.formatCurrency(oldPrice, currency),
    newPriceLabel: fmt.formatCurrency(newPrice, currency),
    savingsLabel: fmt.formatCurrency(savings, currency),
    tourUrl: emailUrls.viewTour(tour.id, tour.slug, origin),
    supportUrl: origin,
    supportEmail: shell.supportEmail,
  };

  return sendRendered({
    to: user.email,
    subject: `${tour.title} dropped to ${data.newPriceLabel}`,
    key: 'wishlist-price-drop',
    data,
    opts: { brandKey, preheader: data.preheader || `${tour.title} is now ${data.newPriceLabel}, down from ${data.oldPriceLabel}.` },
  });
}

/**
 * A sold-out date on the waitlist reopened. The email says plainly that no
 * seat is being held — availability is live and first come, first served.
 */
async function sendWaitlistOpenEmail({ entry, tour, dateLabel, currency }) {
  const user = entry.userId
    ? await prisma.user.findUnique({ where: { id: entry.userId }, select: { name: true, email: true } })
    : null;
  const to = user?.email || entry.email;
  if (!to) return null;

  const brandKey = await brandForUser(entry.userId || null);
  const shell = await getShellVars(brandKey);
  const origin = emailUrls.customerBaseForBrand(brandKey);
  const price = tour?.schedulesAndPricing
    ? (await require('./tourHelpers').cheapestRetailPrice(tour.schedulesAndPricing))
    : null;

  const data = {
    brandKey,
    customerName: user?.name || 'there',
    tourTitle: tour.title,
    tourImageUrl: tourPhotoUrl(tour),
    dateLabel,
    priceLabel: price != null ? fmt.formatCurrency(price, currency || 'USD') : '',
    tourUrl: emailUrls.viewTour(tour.id, tour.slug, origin),
    supportUrl: origin,
    supportEmail: shell.supportEmail,
  };

  return sendRendered({
    to,
    subject: `Seats opened for ${tour.title} on ${dateLabel}`,
    key: 'waitlist-open',
    data,
    opts: { brandKey, preheader: `${tour.title} has availability on ${dateLabel} again.` },
  });
}

function normalizeOriginForLink(raw) {
  try {
    const { normalizeOrigin } = require('./clientOrigin');
    return normalizeOrigin(String(raw)) || emailUrls.customerBaseForBrand('ghana');
  } catch {
    return emailUrls.customerBaseForBrand('ghana');
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Supplier refund requests.
// ────────────────────────────────────────────────────────────────────────────

const SUPPLIER_BASE = (process.env.GHANA_SUPPLIER_DASHBOARD_URL || 'https://supplier.travioghana.com').replace(/\/+$/, '');

async function loadRefundRequestForEmail(requestId) {
  const request = await prisma.supplierRefundRequest.findUnique({
    where: { id: requestId },
    include: {
      supplier: { select: { id: true, name: true, email: true } },
      booking: {
        include: {
          tour: { select: { id: true, title: true, slug: true } },
          customer: { select: { id: true, name: true, email: true } },
        },
      },
    },
  });
  if (!request) return null;
  return request;
}

function refundReasonLabel(code) {
  try {
    const { REFUND_REASONS } = require('./supplierRefundRequest');
    const hit = REFUND_REASONS.find((r) => r.code === code);
    return hit ? hit.label : String(code || '');
  } catch {
    return String(code || '');
  }
}

/** Ops alert: a supplier filed a refund request and it needs a decision. */
async function sendSupplierRefundRequestedEmail(requestId) {
  const request = await loadRefundRequestForEmail(requestId);
  if (!request) return null;

  const b = await resolveBookingContext(request.bookingId);
  const base = await buildBookingBase(b);
  const preview = request.preview || {};
  const currency = preview.currency || b.currency || 'USD';

  const targets = String(process.env.ADMIN_OPS_EMAIL || process.env.SUPPORT_EMAIL || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (targets.length === 0) return null;

  const data = {
    ...base,
    requestNumber: request.requestNumber,
    supplierName: request.supplier?.name || base.supplierName || 'Supplier',
    refundAmountLabel: fmt.formatCurrency(preview.proposed ?? 0, currency),
    chargeLabel: fmt.formatCurrency(preview.charge ?? 0, currency),
    reasonLabel: refundReasonLabel(request.payload?.reasonCode),
    operatedLabel: request.payload?.operated ? 'Yes' : 'No',
    attendedLabel: request.payload?.attended ? 'Yes' : 'No',
    note: request.payload?.note || '',
    adminUrl: `${emailUrls.adminBaseForBrand('ghana')}/refund-requests?request=${encodeURIComponent(request.id)}`,
  };

  return sendRendered({
    to: targets.join(','),
    subject: `Refund request ${request.requestNumber} — ${b.tour?.title || 'booking'}`,
    key: 'supplier-refund-requested',
    data,
    opts: { brandKey: base.brandKey, preheader: `${request.supplier?.name || 'A supplier'} asked to refund ${data.refundAmountLabel}` },
  });
}

/** The supplier's decision notice — approved, declined or provider-failed. */
async function sendSupplierRefundDecisionEmail(requestId) {
  const request = await loadRefundRequestForEmail(requestId);
  if (!request) return null;

  const b = await resolveBookingContext(request.bookingId);
  const base = await buildBookingBase(b);
  const preview = request.preview || {};
  const currency = preview.currency || b.currency || 'USD';
  const approved = request.status === 'COMPLETED';
  const failed = request.status === 'FAILED';
  const rejected = !approved && !failed;

  const charge = Number(preview.charge) || 0;
  const chargeApplied = approved && charge > 0;
  const hadCharge = charge > 0;
  const refundAmountLabel = fmt.formatCurrency(preview.proposed ?? request.refundedAmount ?? 0, currency);
  const chargeLabel = fmt.formatCurrency(charge, currency);
  const supplierName = base.supplierName || 'there';

  // Available balance after the charge landed — it is an OPEN supplierCharge by
  // now, so the same predicate the finance page uses answers this. The email
  // still sends without it (the figure is reassurance, not the decision).
  let balanceAfterLabel = '—';
  try {
    const { openBalance } = require('./supplierRefundRequest');
    const balance = await openBalance(request.supplierId, currency);
    if (balance && Number.isFinite(balance.available)) {
      balanceAfterLabel = fmt.formatCurrency(balance.available, currency);
    }
  } catch (err) {
    console.warn('[Email] supplier refund balance failed:', err.message);
  }

  const statusMeta = {
    COMPLETED: { label: 'Completed', tone: 'success' },
    REFUNDED: { label: 'Refunded', tone: 'neutral' },
    NO_SHOW: { label: 'No-show', tone: 'warning' },
    CANCELLED: { label: 'Cancelled', tone: 'neutral' },
    CONFIRMED: { label: 'Confirmed', tone: 'success' },
    PENDING: { label: 'Pending', tone: 'warning' },
  }[String(b.status || '').toUpperCase()] || { label: 'Booking', tone: 'neutral' };

  const data = {
    ...base,
    requestNumber: request.requestNumber,
    approved,
    rejected,
    failed,
    chargeApplied,
    hadCharge,
    bookingStatusLabel: statusMeta.label,
    bookingStatusTone: statusMeta.tone,
    refundKindLabel: preview.isFull ? 'Full booking refund' : 'Partial refund',
    refundAmountLabel,
    chargeLabel,
    reversedChargeLabel: chargeLabel,
    balanceAfterLabel,
    reasonLabel: refundReasonLabel(request.payload?.reasonCode),
    operatedLabel: request.payload?.operated ? 'Yes' : 'No',
    attendedLabel: request.payload?.attended ? 'Yes' : 'No',
    filedAtLabel: fmt.formatLongDate(request.createdAt),
    decisionNote: request.decisionNote || '',
    supplierBookingUrl: `${SUPPLIER_BASE}/bookings?bookingId=${encodeURIComponent(request.bookingId)}`,
    // The decision lives on the Refunds tab, where the supplier can see the
    // request, its status and the balance effect. That is the primary CTA.
    refundRequestUrl: `${SUPPLIER_BASE}/finance?tab=refunds&refundRequestId=${encodeURIComponent(request.id)}`,
    // Platform charges are listed on the payouts tab; /finance alone opens
    // Earnings, where the charge the email is talking about is not visible.
    chargesUrl: `${SUPPLIER_BASE}/finance?tab=payouts`,
  };

  if (approved) {
    data.decisionBadge = 'Approved';
    data.decisionTone = 'success';
    data.decisionTitle = 'Refund approved';
    data.decisionBody = chargeApplied
      ? `Hello ${supplierName}, we approved refund request <strong>${request.requestNumber}</strong>. ${refundAmountLabel} has been returned to the traveller, and ${chargeLabel} is now on your balance.`
      : `Hello ${supplierName}, we approved refund request <strong>${request.requestNumber}</strong>. ${refundAmountLabel} has been returned to the traveller. Nothing is charged to you.`;
    data.chargeTitle = chargeApplied ? 'Netted off your next payout' : 'No charge to your balance';
    data.chargeBody = chargeApplied
      ? `${chargeLabel} appears in your charges and settles against your next payout or invoice. It is never taken from your bank account.`
      : 'This booking had not been paid out to you yet, so the refund comes out of the platform balance and there is nothing to recover.';
  } else if (failed) {
    data.decisionBadge = 'Update';
    data.decisionTone = 'warning';
    data.decisionTitle = 'We couldn’t complete this refund';
    data.decisionBody = `Hello ${supplierName}, the ${refundAmountLabel} refund for request <strong>${request.requestNumber}</strong> did not go through with our payment provider. ${
      charge > 0
        ? `The ${chargeLabel} charge raised on approval has been reversed in full.`
        : 'Nothing was charged to your balance.'
    } Our team is reissuing the traveller’s refund by hand — nothing is needed from you.`;
    data.chargeTitle = 'Charge reversed';
    data.chargeBody = charge > 0
      ? `The ${chargeLabel} charge is no longer owed and will not appear on your next payout.`
      : 'Your balance never carried a charge for this refund.';
  } else {
    data.decisionBadge = 'Declined';
    data.decisionTone = 'danger';
    data.decisionTitle = 'Refund request declined';
    data.decisionBody = `Hello ${supplierName}, after reviewing request <strong>${request.requestNumber}</strong> we decided not to approve this refund. No money was refunded and nothing was charged to your balance.`;
    data.chargeTitle = 'Your balance is unchanged';
    data.chargeBody = 'Nothing was refunded and nothing was charged.';
  }

  // Owner plus every verified notification address that opted into payments.
  const audience = await supplierRecipientList(request.supplierId, 'payments');
  const to = audience.to.length
    ? audience.to
    : (request.supplier?.email ? [request.supplier.email] : []);
  if (!to.length) return null;

  return sendRendered({
    to,
    tagsByRecipient: audience.tagsByRecipient,
    recipient: 'supplier',
    subject: approved
      ? `Refund approved — ${refundAmountLabel} for ${b.bookingNumber}`
      : failed
        ? `Refund update — ${b.bookingNumber}`
        : `Refund request declined — ${request.requestNumber}`,
    key: 'supplier-refund-decision',
    data,
    opts: {
      brandKey: base.brandKey,
      preheader: approved
        ? `${refundAmountLabel} refunded to the traveller`
        : failed
          ? 'The refund did not go through; your charge is reversed'
          : 'The reason is included in this email',
    },
  });
}

/**
 * Notifies the customer (by email) that an operator replied to their review.
 * Booking worker include carries `review` (id/supplierResponse/…); the CTA goes
 * to the tour page's reviews anchor so the customer sees the public reply.
 */async function sendSupplierResponseEmail(booking) {
  const b = await resolveBookingContext(booking);
  const review = b.review || {};
  const tourTitle = b.tour?.title || 'your trip';
  const origin = emailUrls.bookingClientOrigin(b);
  const slug = b.tour?.slug || b.tour?.id || '';
  const tourUrl = `${origin}/tour/${encodeURIComponent(slug)}#reviews`;
  const reply = (review.supplierResponse || '').trim();
  const brandKey = resolveEmailBrand({ booking: b, supplier: b.tour?.supplier });

  return sendEmail({
    to: b.customer?.email,
    subject: `An operator responded to your review of "${tourTitle}"`,
    template: 'generic-notification',
    opts: { brandKey },
    data: {
      header: `The operator responded to your review of "${tourTitle}"`,
      message: reply
        ? `"${reply}"`
        : 'An operator responded to your review. See their response on the tour page.',
      buttonUrl: tourUrl,
      buttonText: 'See the response',
      userName: b.customer?.name,
    },
  });
}

// ---------------------------------------------------------------------------
// Supplier emails
// ---------------------------------------------------------------------------

async function sendSupplierNewBookingEmail(booking) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const supplier = b.tour?.supplier || {};
  const data = {
    ...base,
    supplierName: supplier.name || 'Supplier',
    customerEmail: base.customerEmail,
    customerPhone: base.customerPhone,
    totalLabel: base.totalLabel,
    commissionLabel: base.commissionLabel,
    payoutAmountLabel: base.payoutAmountLabel,
  };
  return sendRendered({
    ...await supplierRecipientList(supplier, "bookings"),
    subject: `New confirmed booking — ${base.tourTitle} (Ref: ${base.bookingNumber})`,
    key: 'supplier-new-booking',
    data,
  });
}

/**
 * The supplier's own record of a booking they created offline.
 *
 * Unlike `supplier-new-booking`, this must NOT show a platform "payout" or a
 * platform commission of $0: the supplier already holds the money and the
 * commission is charged on collections through the ledger. It shows what the
 * guest owes, what has been recorded as collected, and the frozen commission
 * rate that applies to future collections.
 *
 * The guest contact entered by the supplier is not masked here: they typed
 * those details themselves for this booking, so relaying them to their own
 * inbox would hide information they already own. An account holder's address
 * is different — that is platform data, so it still goes through the relay
 * (see the `recipient` switch at the send call).
 */
async function sendSupplierBookingRecordedEmail(booking) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const money = await offlineMoneyContext(b);
  const identity = guestIdentity(b);
  const supplier = b.tour?.supplier || {};
  const rateApplies = (b.commissionPolicy || 'APPLY') === 'APPLY' && Number(b.commissionRate) > 0;

  const data = {
    ...base,
    ...money,
    customerName: identity.name,
    customerEmail: identity.email,
    customerPhone: identity.phone,
    customerInitials: identity.initials,
    leadTravelerName: b.leadTravelerName || identity.name,
    leadTravelerEmail: b.leadTravelerEmail || identity.email,
    leadTravelerPhone: b.leadTravelerPhone || identity.phone,
    leadTravelerInitials: identity.initials,
    bookingTypeLabel: 'Recorded by the supplier',
    commissionNote: rateApplies
      ? `Commission of ${money.commissionRateLabel} applies to money you record as collected. It is settled from your ${base.brandName} earnings, never added to the guest's price.`
      : 'Commission is waived on this booking.',
  };

  const audience = await supplierRecipientList(supplier, 'bookings');
  // Drop the relay mask on purpose: the supplier entered these guest details
  // for their own booking, so masking them would hide information they own.
  delete audience.recipient;
  // No resolvable inbox: send nothing rather than hand Resend an empty "to".
  if (!audience.to || audience.to.length === 0) return null;

  return sendRendered({
    ...audience,
    // A walk-in guest's details were typed by the supplier for this booking,
    // so they are shown as entered. A registered account holder's address is
    // platform data, so that case keeps the relay mask like every other
    // supplier email.
    recipient: b.guest ? undefined : 'supplier',
    subject: `Booking recorded - ${base.tourTitle} (Ref: ${b.bookingNumber})`,
    key: 'supplier-booking-recorded',
    data,
    opts: {
      preheader: `${base.totalLabel} booking value, ${money.collectedLabel} recorded as collected, ${money.balanceLabel} still to collect.`,
    },
  });
}

/**
 * Supplier: an activity was just marked complete, so hand the operator the
 * guest's review link to forward (WhatsApp, SMS, email). The link is the same
 * storefront `/review/<slug>` URL the customer's own review-request email uses,
 * shown as visible, copyable text plus a matching CTA button. Sent once, when
 * the booking transitions to COMPLETED (auto-sweep or manual supplier action).
 *
 * The recipient is the guest, addressed by name: prefer the lead traveller (the
 * person who went on the trip), fall back to the booking account holder, then a
 * neutral "your guest" so the copy never names a nameless placeholder.
 */
async function sendSupplierReviewInviteEmail(booking, emailData = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const supplier = b.tour?.supplier || {};
  const isNudge = emailData.variant === 'nudge';
  const guestName = base.leadTravelerName && base.leadTravelerName !== 'Guest'
    ? base.leadTravelerName
    : 'your guest';
  const refSuffix = base.bookingNumber ? ` (Ref: ${base.bookingNumber})` : '';
  // Email clients cannot write to the clipboard. Ghana and Expedition share the
  // Ghana supplier dashboard, which hosts a public copy page that can; link
  // there so the supplier gets a real one-tap copy. Other brands keep the
  // selectable-link block instead of being sent to a cross-brand page.
  const ghanaDashboard = base.brandKey === 'ghana' || base.brandKey === 'expedition';
  const reviewShareUrl = ghanaDashboard
    ? `${emailUrls.dashboardBaseForBrand(base.brandKey)}/share/review-link?${new URLSearchParams({
        url: base.reviewUrl,
        guest: guestName,
        tour: base.tourTitle || '',
      }).toString()}`
    : '';
  const data = {
    ...base,
    guestName,
    reviewShareUrl,
    isNudge,
    preheader: isNudge
      ? `${guestName} has not left a review yet. One message from you is often all it takes.`
      : `Your activity is marked as completed. Share the review link with ${guestName}.`,
  };
  return sendRendered({
    ...await supplierRecipientList(supplier, "reviews"),
    subject: isNudge
      ? `No review yet from ${guestName}${refSuffix}`
      : `Activity completed - send ${guestName} the review link${refSuffix}`,
    key: 'supplier-review-invite',
    data,
  });
}

/**
 * Supplier: a reserve-now-pay-later reservation just landed.
 *
 * EXCEPTION to the "no transactional email until the card is charged" rule
 * (commit a3195e7): the supplier has to know a slot is being held while the card
 * is still uncharged, otherwise they cannot hold inventory or plan staffing.
 * The copy states plainly that the card has NOT been charged and names the
 * charge date, so nothing implies payment has been received; the charge itself
 * is announced by `supplier-pay-later-charged` once it settles.
 *
 * Keep this rationale in sync with the enqueue sites in src/core/storefront.js
 * (Expedition) and src/brands/ghana/controller.js (Travio Ghana).
 */
async function sendSupplierReserveLaterEmail(booking) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const supplier = b.tour?.supplier || {};
  const chargeAt = payLaterChargeAt(b.travelDate);
  const data = {
    ...base,
    supplierName: supplier.name || 'Supplier',
    tourImageUrl: heroImageUrl(b.tour),
    // Sent at creation time, so a context without createdAt still yields an
    // accurate "Reserved today".
    bookedAtLabel: fmt.formatCompactDate(b.createdAt || new Date()),
    chargeDateLabel: chargeAt ? fmt.formatLongDate(chargeAt) : '',
    cancellationPolicyText: cancellationPolicyTextFor(b.tour),
  };
  return sendRendered({
    ...await supplierRecipientList(supplier, "bookings"),
    subject: `New reservation, payment pending: ${base.tourTitle} (Ref: ${base.bookingNumber})`,
    key: 'supplier-reserve-later',
    data,
    opts: {
      preheader: `A reserve-now-pay-later slot is being held. The card has not been charged yet; we charge it on ${data.chargeDateLabel}.`,
    },
  });
}

async function sendSupplierPayLaterChargedEmail(booking, { paymentReference, chargedAt } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const supplier = b.tour?.supplier || {};
  const data = {
    ...base,
    supplierName: supplier.name || 'Supplier',
    customerEmail: base.customerEmail,
    customerPhone: base.customerPhone,
    totalLabel: base.totalLabel,
    commissionLabel: base.commissionLabel,
    payoutAmountLabel: base.payoutAmountLabel,
    paymentReference: paymentReference || b.bookingNumber || '',
    chargedAtLabel: fmt.formatLongDate(chargedAt || b.paidAt || new Date()),
  };
  return sendRendered({
    ...await supplierRecipientList(supplier, "bookings"),
    subject: `Reservation payment collected — booking confirmed (Ref: ${base.bookingNumber})`,
    key: 'supplier-pay-later-charged',
    data,
  });
}

/**
 * Supplier-safe, one-sentence explanation of WHY a pay-later charge ended up
 * needing manual payment. Kept independent of the raw Stripe error (which is
 * ops-only) — the supplier gets the plain cause, not the decline code.
 */
function supplierPaymentFailureReason(failureCode, fallback = '') {
  const reasons = {
    AUTHENTICATION_REQUIRED:
      "The customer's bank required extra verification (3D Secure), which cannot be completed automatically.",
    CARD_DECLINED:
      'The saved card was declined. We retried the charge automatically and it still failed.',
    PAYMENT_INTENT_CANCELLED:
      'The saved payment method could not be charged.',
    AUTO_CHARGE_FAILED:
      'The automatic charge failed after several attempts.',
    PAYMENT_ACTION_REQUIRED:
      'There is no valid payment method on file to charge.',
  };
  return reasons[failureCode] || (fallback ? String(fallback).trim() : reasons.PAYMENT_ACTION_REQUIRED);
}

/**
 * Supplier: a pay-later charge could not be collected automatically and the
 * customer has been asked to complete payment. This is the "outcome" email the
 * `supplier-reserve-later` template promises when the charge fails — it turns a
 * vague in-app signal into an actionable inbox item the supplier can chase.
 */
async function sendSupplierPaymentActionRequiredEmail(booking, { failureCode = 'PAYMENT_ACTION_REQUIRED', failureReason = '' } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const supplier = b.tour?.supplier || {};
  const data = {
    ...base,
    supplierName: supplier.name || 'Supplier',
    paymentFailureReason: supplierPaymentFailureReason(failureCode, failureReason),
  };
  return sendRendered({
    ...await supplierRecipientList(supplier, "bookings"),
    subject: `Payment needed: ${base.tourTitle} (Ref: ${base.bookingNumber})`,
    key: 'supplier-payment-action-required',
    data,
    opts: {
      preheader: 'The card could not be charged — please contact the customer to complete payment.',
    },
  });
}

async function sendSupplierBookingChangedEmail(booking, { changes = [], previousPayout, newPayout, payoutAdjustment } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const supplier = b.tour?.supplier || {};
  const currency = b.currency || 'USD';
  const data = {
    ...base,
    changes,
    previousPayoutLabel: fmt.formatCurrency(previousPayout ?? b.supplierPayout, currency),
    newPayoutLabel: fmt.formatCurrency(newPayout ?? b.supplierPayout, currency),
    payoutAdjustmentLabel: fmt.formatCurrency(payoutAdjustment ?? 0, currency),
  };
  return sendRendered({
    ...await supplierRecipientList(supplier, "bookings"),
    subject: 'A confirmed booking has been updated',
    key: 'supplier-booking-changed',
    data,
  });
}

async function sendSupplierContactUpdatedEmail(booking, { customerPhone, customerEmail, emergencyContact } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const supplier = b.tour?.supplier || {};
  const data = {
    ...base,
    customerPhone: customerPhone || base.customerPhone,
    customerEmail: customerEmail || base.customerEmail,
    emergencyContact: emergencyContact || '',
  };
  return sendRendered({
    ...await supplierRecipientList(supplier, "bookings"),
    subject: 'Traveller details have changed',
    key: 'supplier-customer-contact-updated',
    data,
  });
}

async function sendSupplierPickupUpdatedEmail(booking, { previousPickupLocation = '' } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const supplier = b.tour?.supplier || {};
  const data = {
    ...base,
    previousPickupLocation,
  };
  return sendRendered({
    ...await supplierRecipientList(supplier, "bookings"),
    subject: `Customer pickup location updated — ${base.leadTravelerName} (Ref: ${base.bookingNumber})`,
    key: 'supplier-pickup-updated',
    data,
  });
}

async function sendSupplierPickupRequiredEmail(booking, { deadline } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const origin = emailUrls.bookingClientOrigin(b);
  const supplier = b.tour?.supplier || {};
  const data = {
    ...base,
    deadlineLabel: fmt.formatLongDate(deadline || b.travelDate),
    pickupUrl: emailUrls.addPickupLocation(b.id, origin),
  };
  return sendRendered({
    ...await supplierRecipientList(supplier, "bookings"),
    subject: `Action required: Confirm pickup for booking ${base.bookingNumber}`,
    key: 'supplier-pickup-required',
    data,
  });
}

async function sendSupplierBookingReminderEmail(booking) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const supplier = b.tour?.supplier || {};
  const data = {
    ...base,
  };
  return sendRendered({
    ...await supplierRecipientList(supplier, "bookings"),
    subject: `Upcoming booking: ${base.tourTitle} (${fmt.formatShortDate(b.travelDate)})`,
    key: 'supplier-booking-reminder',
    data,
  });
}

/**
 * Send the supplier cancellation notice. With no `key` the outcome chooses the
 * template; the named wrappers below pin a template for legacy queue jobs.
 */
async function sendSupplierCancellation(booking, { key, subject, options = {} } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const supplier = b.tour?.supplier || {};
  const outcome = resolveCancellationOutcome(b, b.tour || {}, normalizeCancellationOptions(options));
  const data = cancellationEmailData(base, b, outcome);
  const resolvedSubject = typeof subject === 'function'
    ? subject({ data, outcome })
    : (subject || outcome.supplierSubject);
  return sendRendered({
    ...await supplierRecipientList(supplier, 'bookings'),
    subject: resolvedSubject,
    key: key || outcome.supplierTemplateKey,
    data,
  });
}

/** Router used by the cancellation flows: chooses the supplier template. */
async function sendSupplierCancellationEmail(booking, options = {}) {
  return sendSupplierCancellation(booking, {
    subject: ({ data, outcome }) => (outcome.platformCancel
      ? `Booking cancelled by ${data.brandName || 'the platform'}`
      : outcome.supplierSubject),
    options,
  });
}

async function sendSupplierCustomerCancelledFreeEmail(booking, options = {}) {
  return sendSupplierCancellation(booking, {
    key: 'supplier-customer-cancelled-free',
    subject: 'Booking cancelled — do not operate',
    options,
  });
}

async function sendSupplierCustomerCancelledUnpaidEmail(booking, options = {}) {
  return sendSupplierCancellation(booking, {
    key: 'supplier-customer-cancelled-unpaid',
    subject: 'Booking cancelled — payment not collected',
    options,
  });
}

async function sendSupplierCustomerCancelledNonRefundableEmail(booking, options = {}) {
  return sendSupplierCancellation(booking, {
    key: 'supplier-customer-cancelled-non-refundable',
    subject: 'Booking cancelled — non-refundable',
    options,
  });
}

async function sendSupplierCustomerCancelledLateEmail(booking, options = {}) {
  return sendSupplierCancellation(booking, {
    key: 'supplier-customer-cancelled-late',
    subject: 'Late customer cancellation',
    options,
  });
}

async function sendSupplierPlatformCancelledEmail(booking, { reason, compensation, cancelledAt } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const supplier = b.tour?.supplier || {};
  const outcome = resolveCancellationOutcome(b, b.tour || {}, {
    cancelledBy: 'ADMIN',
    cancelledAt,
  });
  const data = {
    ...cancellationEmailData(base, b, outcome),
    cancellationReason: reason || displayCancellationReason(b) || '',
    compensationLabel: fmt.formatCurrency(compensation ?? 0, b.currency),
  };
  return sendRendered({
    ...await supplierRecipientList(supplier, "bookings"),
    subject: `Booking cancelled by ${data.brandName || 'Travio Africa'}`,
    key: 'supplier-platform-cancelled',
    data,
  });
}

async function sendSupplierCancellationRecordedEmail(booking, { reason } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const supplier = b.tour?.supplier || {};
  const data = {
    ...base,
    cancellationReason: reason || displayCancellationReason(b) || '',
    refundAmountLabel: fmt.formatCurrency(b.refundAmount ?? b.grossAmount, b.currency),
  };
  return sendRendered({
    ...await supplierRecipientList(supplier, "bookings"),
    subject: 'Supplier cancellation confirmed',
    key: 'supplier-cancellation-recorded',
    data,
  });
}

async function sendSupplierPayoutScheduledEmail({ booking, payout, payoutDate } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const supplier = b.tour?.supplier || {};
  const currency = b.currency || 'USD';
  const data = {
    ...base,
    payoutAmountLabel: fmt.formatCurrency(payout?.amount ?? b.supplierPayout, currency),
    payoutReference: payout?.id || payout?.reference || '',
    payoutDateLabel: fmt.formatLongDate(payoutDate || payout?.date),
    paymentDestination: payout?.methodLabel || payout?.destination || '',
    statusLabel: 'Scheduled',
  };
  return sendRendered({
    ...await supplierRecipientList(supplier, "payments"),
    subject: 'Your payout is scheduled',
    key: 'supplier-payout-scheduled',
    data,
  });
}

async function sendSupplierPayoutCompletedEmail({ booking, payout, payoutDate } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const supplier = b.tour?.supplier || {};
  const currency = b.currency || 'USD';
  const data = {
    ...base,
    payoutAmountLabel: fmt.formatCurrency(payout?.amount ?? b.supplierPayout, currency),
    payoutReference: payout?.id || payout?.reference || '',
    payoutDateLabel: fmt.formatLongDate(payoutDate || payout?.date),
    paymentDestination: payout?.methodLabel || payout?.destination || '',
    statusLabel: 'Completed',
  };
  return sendRendered({
    ...await supplierRecipientList(supplier, "payments"),
    subject: 'Your payout has been sent',
    key: 'supplier-payout-completed',
    data,
  });
}

async function sendSupplierPayoutFailedEmail({ booking, payout, reason } = {}) {
  const b = await resolveBookingContext(booking);
  const base = await buildBookingBase(b);
  const supplier = b.tour?.supplier || {};
  const currency = b.currency || 'USD';
  const data = {
    ...base,
    payoutAmountLabel: fmt.formatCurrency(payout?.amount ?? b.supplierPayout, currency),
    payoutReason: reason || payout?.failureReason || '',
  };
  return sendRendered({
    ...await supplierRecipientList(supplier, "payments"),
    subject: 'Action required: Payout unsuccessful',
    key: 'supplier-payout-failed',
    data,
  });
}

// ---------------------------------------------------------------------------
// Product submission / update review notifications
// ---------------------------------------------------------------------------

/**
 * Confirmation to the supplier after a brand-new product is submitted for
 * review. `tour` is expected to carry its `supplier` relation.
 */
async function sendSupplierProductSubmittedEmail(tour) {
  const supplier = tour?.supplier || {};
  const { to, tagsByRecipient } = await supplierRecipientList(supplier, 'systemAlerts');
  if (!to.length) return { success: false, reason: 'no-recipient' };

  const brandKey = resolveEmailBrand({ supplier });

  return sendRendered({
    to,
    tagsByRecipient,
    subject: 'Your product has been submitted for review',
    key: 'supplier-product-submitted',
    opts: { brandKey },
    data: {
      supplierName: supplier.name || 'Supplier',
      tourTitle: tour.title || 'your product',
      supplierProductsUrl: emailUrls.supplierProductsForUser(supplier),
    },
  });
}

/**
 * Confirmation to the supplier after an update to a live product is submitted
 * for review. `tour` is expected to carry its `supplier` relation.
 */
async function sendSupplierProductUpdateSubmittedEmail(tour) {
  const supplier = tour?.supplier || {};
  const { to, tagsByRecipient } = await supplierRecipientList(supplier, 'systemAlerts');
  if (!to.length) return { success: false, reason: 'no-recipient' };

  const brandKey = resolveEmailBrand({ supplier });

  return sendRendered({
    to,
    tagsByRecipient,
    subject: 'Your product update is under review',
    key: 'supplier-product-update-submitted',
    opts: { brandKey },
    data: {
      supplierName: supplier.name || 'Supplier',
      tourTitle: tour.title || 'your product',
      supplierProductUrl: emailUrls.supplierProductForUser(tour.id, supplier),
    },
  });
}

// ---------------------------------------------------------------------------
// Finance v2 — payout request + dispute emails (generic inline template)
// ---------------------------------------------------------------------------

async function sendFinancePayoutRequestEmail(eventType, request) {
  const fmtAmount = `${parseFloat(request.amount).toFixed(2)} ${request.currency}`;
  const supplier = request.supplier || {};
  const config = {
    'payout-request-submitted': {
      subject: `Payout request received — ${fmtAmount}`,
      heading: 'Payout Request Received',
      message: `We received your payout request ${request.requestNumber} for ${fmtAmount} covering ${request.bookingCount} booking(s) from the "${request.cycleLabel}" cycle. Our team will review and process it shortly.`,
    },
    'payout-request-approved': {
      subject: `Payout approved — ${fmtAmount}`,
      heading: 'Payout Approved',
      message: `Your payout request ${request.requestNumber} has been approved. The transfer of ${fmtAmount} to your registered payout method is being arranged.`,
    },
    'payout-completed': {
      subject: `Payout sent — ${fmtAmount}`,
      heading: 'Your Payout Has Been Sent',
      message: `Your payout of ${fmtAmount} (${request.requestNumber}) has been sent.${request.reference ? ` Transaction reference: ${request.reference}.` : ''} Funds typically arrive within 1–3 business days.`,
    },
  }[eventType];
  if (!config) throw new Error(`Unknown finance email event: ${eventType}`);

  const brandKey = resolveEmailBrand({ supplier });

  return sendEmail({
    ...await supplierRecipientList(supplier, "payments"),
    subject: config.subject,
    template: 'generic-notification',
    opts: { brandKey },
    data: {
      header: config.heading,
      message: config.message,
      supplierBusinessName: supplier.name || '',
    },
  });
}

/**
 * Notify a supplier their payout window is open for 24 hours, listing every
 * booking that is ready to withdraw.
 *
 * Audience is the business owner plus anyone opted into payment notifications,
 * same recipient rule as the rest of the finance mail.
 */
async function sendPayoutRequestWindowOpenEmail({ supplier = {}, bookings = [], cycleLabel, closesAt, runDay, currency } = {}) {
  const brandKey = resolveEmailBrand({ supplier });
  const cur = currency || bookings[0]?.currency || 'USD';
  const total = bookings.reduce((s, b) => s + Number(b.supplierPayout || 0), 0);
  // Brand-scoped, resolved here rather than in the caller, so the link lands on
  // the storefront this supplier actually sells on.
  const url = `${emailUrls.dashboardBaseForBrand(brandKey)}/finance`;

  return sendEmail({
    ...await supplierRecipientList(supplier, 'payments'),
    subject: `${Number(total).toFixed(2)} ${cur} ready — paid automatically on your payout date`,
    template: 'payout-request-window-open',
    opts: { brandKey },
    data: {
      supplierName: supplier.name || '',
      cycleLabel: cycleLabel || '',
      closesAt: closesAt || null,
      runDay: runDay || null,
      url,
      currency: cur,
      bookings: bookings.map((b) => ({
        bookingNumber: b.bookingNumber || b.id || '',
        tourTitle: b.tour?.title || b.tourTitle || '—',
        travelDate: b.travelDate ? new Date(b.travelDate).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : null,
        supplierPayout: b.supplierPayout,
      })),
    },
  });
}

async function sendDisputeOpenedEmail(dispute) {
  const booking = dispute.booking || {};
  const tour = booking.tour || {};
  const supplier = dispute.supplier || {};
  const brandKey = resolveEmailBrand({ supplier });
  return sendEmail({
    ...await supplierRecipientList(supplier, "bookings"),
    subject: `Refund request received - ${dispute.disputeNumber}`,
    template: 'generic-notification',
    opts: { brandKey },
    data: {
      header: 'Refund Request Submitted',
      message: `Your refund request ${dispute.disputeNumber} (reason: ${(dispute.reason || '').replace(/_/g, ' ').toLowerCase()}) for booking ${booking.bookingNumber || ''} - "${tour.title || ''}" has been submitted for review. Payouts for this booking are on hold until a decision is made. We will notify you as soon as it is resolved.`,
      supplierBusinessName: supplier.name || '',
    },
  });
}

// ---------------------------------------------------------------------------
// Legacy helpers (keep the pre-Resend API surface intact)
// ---------------------------------------------------------------------------

async function sendBookingConfirmationEmail(booking) {
  try {
    return await sendBookingConfirmedEmail(booking);
  } catch (error) {
    console.error('Booking confirmation email failed:', error);
  }
}

/**
 * Customer cancellation router.
 *
 * Accepts either an explicit context object
 * (`{ cancelledBy, cancelledAt, refundAmount, refundSucceeded, refundStatus }`)
 * or the legacy numeric refund amount. The template is chosen from the policy
 * and the clock — never from whether the refund happened to succeed.
 */
async function sendBookingCancellationEmail(booking, context = null) {
  try {
    return await sendCustomerCancellation(booking, { options: context });
  } catch (error) {
    console.error('Booking cancellation email failed:', error);
    throw error;
  }
}

async function sendSupplierStatusEmail(email, status, data = {}) {
  // Callers pass the supplier's `roles` (or an explicit `brandKey`) so the
  // shell, From: header, welcome heading and dashboard link all match the
  // supplier's brand instead of defaulting to TravioAfrica.
  const brandKey = data.brandKey
    || (Array.isArray(data.roles) ? resolveEmailBrand({ user: { roles: data.roles } }) : null);
  const brandName = getBrandEmail(brandKey).brandName;
  const dashboardUrl = emailUrls.supplierDashboardForUser({ roles: data.roles });

  const statusConfig = {
    APPROVED: { subject: 'Supplier Application Approved - Welcome!', heading: `Welcome to ${brandName}` },
    REJECTED: { subject: 'Supplier Application Update', heading: 'Application Update' },
    UNDER_REVIEW: { subject: 'Additional Information Required', heading: 'Action Required' },
    ACTIVE: { subject: 'Supplier Account Activated', heading: 'Your account is active' },
    SUSPENDED: { subject: 'Supplier Account Suspended', heading: 'Account Suspended' },
  };
  const config = statusConfig[status];
  if (!config) throw new Error(`Unknown supplier status: ${status}`);

  return sendEmail({
    to: email,
    subject: config.subject,
    template: 'generic-notification',
    opts: { brandKey },
    data: {
      ...data,
      brandKey,
      header: config.heading,
      message: data.message || `Your supplier account status has changed to ${status}.`,
      buttonText: 'Open dashboard',
      buttonUrl: dashboardUrl,
      userName: data.name || 'Supplier',
      supplierBusinessName: data.name,
      approvalDate: new Date().toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }),
      dashboardUrl,
      brandSubtext: `by ${data.brandName || brandName}`,
    },
  });
}

function reviewInitials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '';
  return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
}

function reviewStarsHtml(rating) {
  const n = Math.max(0, Math.min(5, Number(rating) || 0));
  return `${'&#9733;'.repeat(n)}${'&#9734;'.repeat(5 - n)}`;
}

/**
 * Shared data for the supplier "new review" email. Both the direct sender and
 * the notification fan-out use it so the two paths cannot drift.
 */
function buildReviewEmailData(review, supplier) {
  const tour = review.tour || {};
  const customer = review.customer || {};
  const rating = Number(review.rating) || 0;
  const rawComment = String(review.comment || review.title || '').trim();
  const reviewDateLabel = review.createdAt
    ? new Date(review.createdAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })
    : '';
  const customerName = customer.name || 'A traveller';
  const firstName = customer.name ? customerName.trim().split(/\s+/)[0] : 'the traveller';
  const tourTitle = tour.title || '';
  const subjectTitle = String(tourTitle).replace(/[\r\n]+/g, ' ');
  const reviewUrl = emailUrls.supplierReviewForUser(review.id, supplier);
  const replyUrl = emailUrls.supplierReplyReviewForUser(review.id, supplier);

  return {
    rating,
    ratingStars: reviewStarsHtml(rating),
    reviewComment: htmlEscape(rawComment).replace(/\n/g, '<br>'),
    customerName: htmlEscape(customerName),
    customerFirstName: htmlEscape(firstName),
    customerInitials: reviewInitials(customerName),
    tourTitle: htmlEscape(tourTitle),
    tourImageUrl: heroImageUrl(tour),
    reviewDateLabel,
    bookingNumber: htmlEscape(review.booking?.bookingNumber || ''),
    supplierReviewUrl: reviewUrl,
    supplierReplyUrl: replyUrl,
    dashboardUrl: emailUrls.supplierDashboardForUser(supplier),
    supplierName: htmlEscape(supplier?.name || ''),
    preheader: `${htmlEscape(customerName)} rated ${htmlEscape(subjectTitle || 'your experience')} ${rating} out of 5.`,
    // A real text part keeps text-only clients and screen readers out of the
    // logo alt text, the hero alt and the hidden preheader.
    textBody: [
      `${customerName} left a ${rating}-star review for ${subjectTitle || 'your experience'}.`,
      rawComment ? `\n"${rawComment}"` : '',
      '',
      `Read the review: ${reviewUrl}`,
      `Reply: ${replyUrl}`,
    ].filter(Boolean).join('\n'),
  };
}

async function sendReviewNotificationEmail(review) {
  let tour = review.tour;
  if (!tour) {
    tour = await prisma.tour.findUnique({
      where: { id: review.tourId },
      select: { id: true, title: true, supplierId: true, coverPhoto: true, photos: true },
    });
  } else if (!tour.coverPhoto && !(Array.isArray(tour.photos) && tour.photos.length)) {
    // Callers often pass a review with only the tour's id/title. Fetch the
    // image the header needs rather than sending a blank hero.
    const enriched = await prisma.tour.findUnique({
      where: { id: tour.id },
      select: { coverPhoto: true, photos: true },
    });
    if (enriched) tour = { ...tour, ...enriched };
  }
  if (!tour) throw new Error(`Tour ${review.tourId} not found for review ${review.id}`);

  const [supplier, customer] = await Promise.all([
    prisma.user.findUnique({ where: { id: tour.supplierId } }),
    prisma.user.findUnique({ where: { id: review.customerId } }),
  ]);
  if (!supplier) throw new Error(`Supplier ${tour.supplierId} not found for review ${review.id}`);

  const booking = review.booking
    || (review.bookingId
      ? await prisma.booking.findUnique({ where: { id: review.bookingId }, select: { bookingNumber: true } })
      : null);

  const brandKey = resolveEmailBrand({ supplier });
  const data = buildReviewEmailData({ ...review, tour, customer, booking }, supplier);

  return sendEmail({
    ...await supplierRecipientList(supplier, 'reviews'),
    subject: `New ${review.rating}-star review for ${tour.title || 'your experience'}`,
    template: 'supplier-review-received',
    opts: { brandKey, text: data.textBody },
    data,
  });
}

function htmlEscape(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * New-message notification email (chat → email). Dispatched by the queue as
 * `chat-new-message`; `data` carries everything needed (no booking context).
 * The email's Reply-To is the conversation's unique inbound address so the
 * recipient can simply reply to post back into the chat.
 */
async function sendChatMessageEmail(booking, data = {}) {
  if (!data.to || !data.conversationId) throw new Error('chat-new-message requires to + conversationId');
  console.log(`[ChatEmail] to=${data.to} replyTo=${data.replyTo || '(none)'} conv=${data.conversationId}`);

  const rawSender = String(data.senderName || 'Someone');
  const senderName = htmlEscape(rawSender);
  const messagePlain = String(data.senderMessageHtml || data.content || 'New message').trim().slice(0, 2000);
  const senderMessageHtml = htmlEscape(messagePlain).replace(/\n/g, '<br/>');
  const preheader = htmlEscape((String(data.preheader || messagePlain) || 'New message').slice(0, 140));
  const subject = `New message from ${senderName}`;
  const chatUrl = data.link || emailUrls.customerChatLink({
    brandKey: data.brandKey || null,
    type: data.conversationType || null,
    conversationId: data.conversationId,
  });

  return sendEmail({
    to: data.to,
    subject,
    template: 'chat-new-message',
    data: {
      preheader,
      senderName,
      senderRoleLabel: htmlEscape(String(data.senderRoleLabel || '')),
      senderInitials: htmlEscape(String(data.senderInitials || '?')),
      ...(data.senderAvatarUrl ? { senderAvatarUrl: String(data.senderAvatarUrl) } : {}),
      senderMessageHtml,
      ...(data.attachmentThumbUrl ? { attachmentThumbUrl: String(data.attachmentThumbUrl) } : {}),
      ...(data.attachmentDocLabel ? { attachmentDocLabel: htmlEscape(String(data.attachmentDocLabel)) } : {}),
      ...(data.tourTitle ? { tourTitle: htmlEscape(String(data.tourTitle)) } : {}),
      ...(data.bookingNumber ? { bookingNumber: htmlEscape(String(data.bookingNumber)) } : {}),
      chatUrl,
      brandKey: data.brandKey || null,
    },
    opts: {
      replyTo: data.replyTo,
      ...(data.inReplyTo ? { inReplyTo: data.inReplyTo } : {}),
      text: `New message from ${rawSender}\n\n${messagePlain}\n\nReply to this email to send a reply back in the conversation.\n\n${chatUrl}`,
    },
  });
}

async function sendPayoutNotificationEmail(supplierId, payoutData) {
  const supplier = await prisma.user.findUnique({ where: { id: supplierId } });
  if (!supplier?.email) throw new Error(`Supplier ${supplierId} has no email`);

  const currency = payoutData.currency || 'USD';
  const brandKey = resolveEmailBrand({ supplier });
  return sendEmail({
    ...await supplierRecipientList(supplier, "payments"),
    subject: 'Payout Processed',
    template: 'generic-notification',
    opts: { brandKey },
    data: {
      header: 'Payout Processed',
      message: `Your payout of ${fmt.formatCurrency(payoutData.amount, currency)} has been ${payoutData.statusLabel ? payoutData.statusLabel.toLowerCase() : 'processed'}.`,
      buttonText: 'View earnings',
      buttonUrl: emailUrls.supplierEarningsForUser(supplier),
      userName: supplier.name,
      supplierName: supplier.name,
      payoutAmount: payoutData.amount,
      currency,
      payoutDate: new Date(payoutData.date).toLocaleDateString(),
      payoutId: payoutData.id,
      dashboardUrl: emailUrls.supplierEarningsForUser(supplier),
    },
  });
}

async function sendSupplierBookingNotification(booking) {
  try {
    return await sendSupplierNewBookingEmail(booking);
  } catch (error) {
    console.error('Supplier booking notification failed:', error);
  }
}

// Chip colours per team role — mirrors TEAM_ROLE_COLORS in the dashboards so
// the email and the settings page describe the same access.
const TEAM_ROLE_CHIP = {
  admin: { bg: '#F3E8FF', fg: '#6B21A8' },
  editor: { bg: '#DBEAFE', fg: '#1D4ED8' },
  finance: { bg: '#DCFCE7', fg: '#15803D' },
  support: { bg: '#FFEDD5', fg: '#C2410C' },
};

/** "EB" from "Expedition-Go Tours" — used for the inviter avatar. */
function initialsOf(name) {
  return String(name || '')
    .split(/[\s-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0].toUpperCase())
    .join('') || 'T';
}

/** Role data the invite template renders as chips + capability lines. */
function teamRoleView(roles) {
  // Custom roles are passed as { key, label, summary } objects. Built-in roles
  // are passed as strings, as they always were.
  if (Array.isArray(roles) && roles[0] && typeof roles[0] === 'object') {
    return roles.map((role) => ({
      key: role.key || role.slug || role.name,
      label: role.label || role.name || role.key || 'Custom role',
      summary: role.summary || role.description || '',
      bg: TEAM_ROLE_CHIP.editor.bg,
      fg: TEAM_ROLE_CHIP.editor.fg,
    }));
  }
  const { toRoleArray, TEAM_ROLE_LABELS, TEAM_ROLE_SUMMARIES } = require('../../../config/teamPermissions');
  const list = toRoleArray(roles);
  return list.map((role) => ({
    key: role,
    label: TEAM_ROLE_LABELS[role] || role,
    summary: TEAM_ROLE_SUMMARIES[role] || '',
    bg: (TEAM_ROLE_CHIP[role] || TEAM_ROLE_CHIP.editor).bg,
    fg: (TEAM_ROLE_CHIP[role] || TEAM_ROLE_CHIP.editor).fg,
  }));
}

/**
 * Team invitation email.
 *
 * Built for how invites are actually read: the inviter's name leads, the
 * supplier and the exact access they get are stated plainly, there is one
 * button, and the security context (expiry, who invited them, "didn't expect
 * this") is spelled out. `roles` is an array (a member can hold two).
 */
async function sendTeamInviteEmail({
  to,
  supplierName,
  roles,
  role,
  inviteUrl,
  invitedBy,
  invitedByEmail = '',
  expiresInHours = 168,
  brandKey = null,
}) {
  const roleView = teamRoleView(roles && roles.length ? roles : role);
  const roleNames = roleView.map((r) => r.label).join(' + ') || 'team member';
  const safeSupplier = htmlEscape(supplierName || 'this supplier');
  const safeInviter = htmlEscape(invitedBy || 'Your supplier');
  const safeInvitee = htmlEscape(to);
  const shell = await getShellVars(brandKey);
  const brandName = shell.brandName || 'Travio';
  const expiryLabel = expiresInHours % 24 === 0 && expiresInHours >= 24
    ? `${expiresInHours / 24} days`
    : `${expiresInHours} hours`;

  // Plain-text alternative: helps deliverability and clients that strip HTML.
  const text = [
    `${invitedBy || 'Your supplier'} invited you to join ${supplierName || 'this supplier'} on ${brandName}.`,
    '',
    `Access: ${roleNames}`,
    ...roleView.map((r) => `  - ${r.label}: ${r.summary}`),
    '',
    `Accept the invitation: ${inviteUrl}`,
    '',
    'New to Travio? You will choose your own password on the next screen.',
    'Already have an account? Sign in as usual. This link never changes an existing password.',
    '',
    `This link expires in ${expiryLabel} and only works for ${to}.`,
    "If you weren't expecting this invitation you can safely ignore it.",
    `Questions? ${shell.supportEmail}`,
  ].join('\n');

  try {
    return await sendEmail({
      to,
      subject: `${invitedBy || 'A teammate'} invited you to join ${supplierName}'s team on ${brandName}`,
      template: 'team-invite',
      opts: { brandKey, text, preheader: `${roleNames} access to ${supplierName}. You will set your own password.` },
      data: {
        supplierName: safeSupplier,
        roles: roleView,
        rolesText: htmlEscape(roleNames),
        inviterName: safeInviter,
        inviterEmail: htmlEscape(invitedByEmail),
        inviterInitials: initialsOf(invitedBy),
        inviteUrl,
        inviteeEmail: safeInvitee,
        expiresInHours,
        expiryLabel,
        brandName,
      },
    });
  } catch (error) {
    console.error('Team invite email failed:', error);
    throw error;
  }
}

async function sendTeamInviteRevokedEmail({ to, supplierName, roles, role, invitedBy, brandKey = null }) {
  const roleView = teamRoleView(roles && roles.length ? roles : role);
  try {
    return await sendEmail({
      to,
      subject: `Your invitation to join ${supplierName}'s team was revoked`,
      template: 'team-invite-revoked',
      opts: { brandKey, preheader: `The invitation to ${supplierName} is no longer active.` },
      data: {
        supplierName: htmlEscape(supplierName || 'this supplier'),
        roles: roleView,
        rolesText: htmlEscape(roleView.map((r) => r.label).join(' + ')),
        inviterName: htmlEscape(invitedBy || 'Your supplier'),
        inviteeEmail: htmlEscape(to),
      },
    });
  } catch (error) {
    console.error('Team invite revoked email failed:', error);
  }
}

// ---------------------------------------------------------------------------
// Inline template generation (legacy names without a compiled document)
// ---------------------------------------------------------------------------

function generateEmailContent(template, data) {
  const templates = {
    'generic-notification': generateGenericNotificationEmail,
    'supplier-photo-audit': generatePhotoAuditEmail,
    'payout-request-window-open': generatePayoutWindowOpenEmail,
    'notification-recipient-verify': generateNotificationRecipientVerifyEmail,
    'contact-form': generateContactFormEmail,
  };
  const fn = templates[template];
  if (!fn) return { html: '', text: '' };
  return fn(data);
}

/**
 * Contact-form submission routed to the brand support inbox. Support-facing:
 * renders the visitor's details + message inside the brand shell, so the
 * receiving team sees which storefront the enquiry came from.
 *
 * data: { subject, messageBody, name, email, phone, inquiryType }
 */
function generateContactFormEmail(data) {
  const meta = [
    ['Name', data.name],
    ['Email', data.email],
    ['Phone', data.phone && data.phone !== 'Not provided' ? data.phone : null],
    ['Inquiry', data.inquiryType],
  ].filter(([, v]) => v);
  const metaHtml = meta
    .map(
      ([k, v]) =>
        `<p style="margin:3px 0;font-size:13px;color:#64748B;font-family:'Plus Jakarta Sans',Arial,sans-serif;"><span style="color:#0F172A;font-weight:700;">${htmlEscape(k)}:</span> ${htmlEscape(v)}</p>`
    )
    .join('');

  const messageText = String(data.messageBody || data.message || '');
  const messageHtml = htmlEscape(messageText).replace(/\n/g, '<br>');
  const heading = htmlEscape(data.subject || 'New contact form message');

  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${heading}</title></head>
<body style="margin:0;padding:0;background-color:#F1F5F9;font-family:'Plus Jakarta Sans',Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#F1F5F9;padding:32px 12px;">
    <tr><td align="center">
      <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background-color:#FFFFFF;border-radius:16px;overflow:hidden;border:1px solid #E2E8F0;">
        <tr><td style="padding:24px 32px 6px 32px;text-align:center;">
          <img src="{{logoUrl}}" alt="{{brandName}}" style="max-height:44px;max-width:200px;display:block;margin:0 auto;">
        </td></tr>
        <tr><td style="padding:6px 32px 0 32px;">
          <h1 style="margin:0;font-size:18px;font-weight:800;color:#0F172A;text-align:center;">${heading}</h1>
        </td></tr>
        <tr><td style="padding:14px 32px 2px 32px;">${metaHtml}</td></tr>
        <tr><td style="padding:12px 32px 6px 32px;">
          <div style="background-color:#F8FAFC;border:1px solid #E2E8F0;border-radius:12px;padding:16px 18px;font-size:14px;line-height:1.7;color:#334155;">${messageHtml}</div>
        </td></tr>
        <tr><td style="padding:14px 32px 26px 32px;text-align:center;font-size:12px;color:#94A3B8;">
          {{year}} &copy; {{brandName}} &middot; {{supportEmail}}
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

  return { html, text: messageText };
}

/**
 * The cycle is up and the supplier has 24 hours to request a payout.
 *
 * Own generator rather than generic-notification because the generic one drops
 * the body inside a <p>, and a booking table inside a <p> is not valid HTML —
 * the parser would hoist it out and undo the styling. This one owns its own
 * markup so the list renders as drawn.
 *
 * data: { supplierName, cycleLabel, closesAt, url, currency,
 *         bookings: [{ bookingNumber, tourTitle, travelDate, supplierPayout }] }
 */
function generatePayoutWindowOpenEmail(data) {
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
  const bookings = Array.isArray(data.bookings) ? data.bookings : [];
  const currency = data.currency || 'USD';
  const money = (v) => `${Number(v || 0).toFixed(2)} ${currency}`;
  const total = bookings.reduce((s, b) => s + Number(b.supplierPayout || 0), 0);

  const rows = bookings.map((b) => `
        <tr>
          <td style="padding:10px 8px;font-size:13px;color:#0F172A;font-weight:600;border-bottom:1px solid #E2E8F0;">${esc(b.bookingNumber)}</td>
          <td style="padding:10px 8px;font-size:13px;color:#334155;border-bottom:1px solid #E2E8F0;">${esc(b.tourTitle)}</td>
          <td style="padding:10px 8px;font-size:13px;color:#64748B;border-bottom:1px solid #E2E8F0;white-space:nowrap;">${esc(b.travelDate || '—')}</td>
          <td style="padding:10px 8px;font-size:13px;color:#0F172A;font-weight:700;text-align:right;white-space:nowrap;border-bottom:1px solid #E2E8F0;">${esc(money(b.supplierPayout))}</td>
        </tr>`).join('');

    const runLabel = data.runDay
      ? new Date(data.runDay).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })
      : null;

    const heading = 'Your payout is scheduled';
    // Payment is automatic: the supplier is being told what is on its way and
    // when, not asked to do anything. Say that plainly, or the copy implies a
    // forfeiture that will never happen.
    const intro = `${esc(money(total))} from ${bookings.length} booking${bookings.length === 1 ? '' : 's'} is ready.${runLabel ? ` It is paid automatically on <strong>${esc(runLabel)}</strong>.` : ''}`;

    const table = `
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:16px 0;border-collapse:collapse;">
        <tr>
          <th align="left" style="padding:0 8px 8px;font-size:11px;font-weight:700;color:#64748B;text-transform:uppercase;letter-spacing:.06em;border-bottom:2px solid #E2E8F0;">Booking</th>
          <th align="left" style="padding:0 8px 8px;font-size:11px;font-weight:700;color:#64748B;text-transform:uppercase;letter-spacing:.06em;border-bottom:2px solid #E2E8F0;">Tour</th>
          <th align="left" style="padding:0 8px 8px;font-size:11px;font-weight:700;color:#64748B;text-transform:uppercase;letter-spacing:.06em;border-bottom:2px solid #E2E8F0;">Travel date</th>
          <th align="right" style="padding:0 8px 8px;font-size:11px;font-weight:700;color:#64748B;text-transform:uppercase;letter-spacing:.06em;border-bottom:2px solid #E2E8F0;">Supplier payout</th>
        </tr>${rows}
        <tr>
          <td colspan="3" align="right" style="padding:12px 8px 0;font-size:14px;font-weight:700;color:#001F3F;border-top:2px solid #E2E8F0;">Total ready</td>
          <td align="right" style="padding:12px 8px 0;font-size:15px;font-weight:800;color:#0E9F6E;white-space:nowrap;border-top:2px solid #E2E8F0;">${esc(money(total))}</td>
        </tr>
      </table>`;

  const buttonHtml = data.url
    ? `<tr><td align="center" style="padding:8px 40px 4px 40px;"><a href="${esc(data.url)}" style="display:inline-block;background-color:#0E9F6E;color:#ffffff;font-family:'Plus Jakarta Sans',Arial,sans-serif;font-size:15px;font-weight:700;text-decoration:none;border-radius:10px;padding:14px 34px;">View payouts</a></td></tr>`
    : '';

  const html = `<div style="font-family:'Plus Jakarta Sans',Arial,sans-serif;background:#F8FAFC;padding:32px 16px;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr><td align="center">
      <table role="presentation" width="100%" style="max-width:680px;background:#ffffff;border:1px solid #E2E8F0;border-radius:16px;" cellspacing="0" cellpadding="0" border="0">
        <tr><td style="padding:32px 32px 8px 32px;">
          <h1 style="margin:0 0 10px;font-size:26px;font-weight:800;color:#001F3F;">${heading}</h1>
          <p style="margin:0;font-size:15px;color:#334155;line-height:1.7;">${intro}</p>
          ${table}
        </td></tr>
        ${buttonHtml}
        <tr><td align="center" style="padding:12px 40px 4px 40px;"><span style="font-size:13px;color:#64748B;">Payouts are only released to a verified payout method.</span></td></tr>
        <tr><td align="center" style="padding:16px 40px 0 40px;"><span style="font-size:13px;color:#64748B;">Need help? <a href="mailto:{{supportEmail}}" style="color:#0E9F6E;">Contact support</a></span></td></tr>
      </table>
      <p style="margin:24px 0 0;text-align:center;font-size:11px;color:#94A3B8;">&copy; {{year}} {{brandName}}. All rights reserved.</p>
      </td></tr></table>
    </div>`;

  const text = `${heading}\n\n${intro.replace(/<[^>]+>/g, '')}\n\n`
    + bookings.map((b) => `${b.bookingNumber} — ${b.tourTitle} (${b.travelDate || '—'}) — ${money(b.supplierPayout)}`).join('\n')
    + `\n\nTotal ready: ${money(total)}`
    + (data.url ? `\nView payouts: ${data.url}` : '');

  return { html, text };
}

function generateGenericNotificationEmail(data) {
  const heading = data.header || data.title || 'Notification';
  const body = data.message || data.messageBody || '';

  const buttonHtml = data.buttonUrl
    ? `<tr><td align="center" style="padding:24px 40px 8px 40px;"><a href="${data.buttonUrl}" style="display:inline-block;background-color:#0E9F6E;color:#ffffff;font-family:'Plus Jakarta Sans',Arial,sans-serif;font-size:15px;font-weight:700;text-decoration:none;border-radius:10px;padding:14px 34px;">${data.buttonText || 'Open'}</a></td></tr>`
    : '';

  const secondaryLinkHtml = data.secondaryButtonUrl
    ? `<tr><td align="center" style="padding:4px 40px 12px 40px;"><a href="${data.secondaryButtonUrl}" style="font-size:13px;color:#0E9F6E;text-decoration:none;font-weight:600;font-family:'Plus Jakarta Sans',Arial,sans-serif;">${data.secondaryButtonText || 'Learn more'}</a></td></tr>`
    : '';

  const metaRows = ['supplierBusinessName', 'approvalDate', 'reviewDate']
    .filter((k) => data[k])
    .map((k) => `<p style="margin:2px 0;font-size:13px;color:#64748B;">${data[k]}</p>`)
    .join('');

  return {
    html: `<div style="font-family:'Plus Jakarta Sans',Arial,sans-serif;background:#F8FAFC;padding:32px 16px;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr><td align="center">
      <table role="presentation" width="100%" style="max-width:640px;background:#ffffff;border:1px solid #E2E8F0;border-radius:16px;" cellspacing="0" cellpadding="0" border="0">
        <tr><td align="center" style="padding:36px 40px 4px 40px;"><h1 style="margin:0 0 12px;font-size:28px;font-weight:800;color:#001F3F;text-align:center;">${heading}</h1></td></tr>
        <tr><td align="center" style="padding:0 40px 4px 40px;">${metaRows}</td></tr>
        <tr><td style="padding:16px 40px 0 40px;"><p style="margin:0;font-size:15px;color:#334155;line-height:1.7;text-align:center;">${body}</p></td></tr>
        ${buttonHtml}
        ${secondaryLinkHtml}
        <tr><td align="center" style="padding:16px 40px 0 40px;"><span style="font-size:13px;color:#64748B;">Need help? <a href="mailto:{{supportEmail}}" style="color:#0E9F6E;">Contact support</a></span></td></tr>
      </table>
      <p style="margin:24px 0 0;text-align:center;font-size:11px;color:#94A3B8;">&copy; {{year}} {{brandName}}. All rights reserved.</p>
      </td></tr></table></div>`,
    text: `${heading}\n\n${body}\n${data.buttonUrl ? `Open: ${data.buttonUrl}` : ''}\n${data.secondaryButtonUrl ? `${data.secondaryButtonText || 'More'}: ${data.secondaryButtonUrl}` : ''}`,
  };
}

/**
 * The catalogue photo audit, mailed to a supplier.
 *
 * Sent once by `scripts/notify-photo-audit.js`, not by a request path. It names
 * the tours and the exact problem, because "improve your photos" is not
 * something a supplier can act on.
 */
function generatePhotoAuditEmail(data) {
  const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const tours = Array.isArray(data.tours) ? data.tours : [];
  const total = Number(data.totalPhotos) || 0;

  const problemsFor = (tour) => {
    const parts = [];
    if (tour.portrait) parts.push(`${tour.portrait} portrait`);
    if (tour.tooSmall) parts.push(`${tour.tooSmall} under 1280px`);
    if (tour.soft) parts.push(`${tour.soft} under 2048px`);
    return parts.join(' &middot; ');
  };

  const rows = tours
    .map(
      (tour) => `<tr>
        <td style="padding:10px 0;border-top:1px solid #E2E8F0;font-family:'Plus Jakarta Sans',Arial,sans-serif;font-size:14px;color:#0F172A;font-weight:600;vertical-align:top;">${esc(tour.title)}</td>
        <td style="padding:10px 0 10px 12px;border-top:1px solid #E2E8F0;font-family:'Plus Jakarta Sans',Arial,sans-serif;font-size:13px;color:#64748B;text-align:right;vertical-align:top;white-space:nowrap;">${problemsFor(tour)}</td>
      </tr>`
    )
    .join('');

  const buttonHtml = data.buttonUrl
    ? `<tr><td align="center" style="padding:26px 40px 8px 40px;"><a href="${esc(data.buttonUrl)}" style="display:inline-block;background-color:#0E9F6E;color:#ffffff;font-family:'Plus Jakarta Sans',Arial,sans-serif;font-size:15px;font-weight:700;text-decoration:none;border-radius:10px;padding:14px 34px;">Open your products</a></td></tr>`
    : '';

  const text = [
    `Hello ${data.supplierName || ''},`,
    '',
    `${total} photo${total === 1 ? '' : 's'} on your listings are too small or portrait, so they are cropped and upscaled on the storefront and look soft next to everything else.`,
    '',
    'What to replace:',
    ...tours.map((tour) => `  - ${tour.title}: ${problemsFor(tour).replace(/&middot;/g, '·').replace(/&nbsp;/g, ' ')}`),
    '',
    'Landscape photos at least 2048px wide look sharp everywhere. 1280px is the minimum we accept.',
    data.buttonUrl ? `Open your products: ${data.buttonUrl}` : '',
    '',
    'Reply to this email if you need help with a specific listing.',
  ]
    .filter(Boolean)
    .join('\n');

  return {
    html: `<div style="font-family:'Plus Jakarta Sans',Arial,sans-serif;background:#F8FAFC;padding:32px 16px;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr><td align="center">
      <table role="presentation" width="100%" style="max-width:640px;background:#ffffff;border:1px solid #E2E8F0;border-radius:16px;" cellspacing="0" cellpadding="0" border="0">
        <tr><td align="center" style="padding:36px 40px 4px 40px;"><h1 style="margin:0 0 4px;font-size:26px;font-weight:800;color:#001F3F;text-align:center;">Some photos need replacing</h1></td></tr>
        <tr><td align="center" style="padding:0 40px 4px 40px;"><p style="margin:0;font-size:13px;color:#64748B;">${esc(data.supplierName || '')}</p></td></tr>
        <tr><td style="padding:18px 40px 0 40px;"><p style="margin:0;font-size:15px;color:#334155;line-height:1.7;">Hello ${esc(data.supplierName || '')}, ${total} of your tour photos are portrait or smaller than 1280px wide. The storefront crops them into a landscape tile and scales them up, so they look soft next to the rest of the catalogue &mdash; and the main photo is the one travellers see on every search card.</p></td></tr>
        <tr><td style="padding:20px 40px 0 40px;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
            <tr>
              <td style="padding:0 0 6px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#64748B;font-family:'Plus Jakarta Sans',Arial,sans-serif;">Tour</td>
              <td style="padding:0 0 6px 12px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#64748B;text-align:right;font-family:'Plus Jakarta Sans',Arial,sans-serif;">What to replace</td>
            </tr>
            ${rows}
          </table>
        </td></tr>
        <tr><td style="padding:18px 40px 0 40px;"><p style="margin:0;font-size:14px;color:#334155;line-height:1.7;">Landscape photos at least <strong>2048px</strong> wide look sharp everywhere; <strong>1280px</strong> is the minimum we accept. You can keep the same shots &mdash; just upload the originals from the camera instead of a resized copy.</p></td></tr>
        ${buttonHtml}
        <tr><td align="center" style="padding:16px 40px 0 40px;"><span style="font-size:13px;color:#64748B;">Need help? <a href="mailto:{{supportEmail}}" style="color:#0E9F6E;">Contact support</a></span></td></tr>
      </table>
      <p style="margin:24px 0 0;text-align:center;font-size:11px;color:#94A3B8;">&copy; {{year}} {{brandName}}. All rights reserved.</p>
      </td></tr></table></div>`,
    text,
  };
}

function generateNotificationRecipientVerifyEmail(data) {
  const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const types = Array.isArray(data.types) ? data.types : [];
  const typesHtml = types.length
    ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:0 0 8px">${types
        .map((t) => `<tr><td style="padding:7px 0;font-family:'Plus Jakarta Sans',Arial,sans-serif;font-size:15px;color:#334155;"><span style="display:inline-block;width:20px;color:#0E9F6E;font-weight:800;">&#10003;</span>${esc(t)}</td></tr>`)
        .join('')}</table>`
    : '';
  const confirmUrl = esc(data.confirmUrl || '#');

  return {
    html: `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light"><title>Confirm your email address</title><style>body{margin:0;background:#F1F5F9;}</style></head><body style="margin:0;background:#F1F5F9;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#F1F5F9" style="background:#F1F5F9;">
      <tr><td align="center" style="padding:40px 16px;font-family:'Plus Jakarta Sans',Arial,sans-serif;">
      <table role="presentation" width="100%" style="max-width:600px;background:#ffffff;border:1px solid #E2E8F0;border-radius:16px;overflow:hidden;" cellspacing="0" cellpadding="0" border="0">
        <tr><td align="center" style="padding:36px 40px 8px 40px;"><img src="{{logoUrl}}" alt="{{brandName}}" width="170" style="display:block;max-width:170px;height:auto;"></td></tr>
        <tr><td align="center" style="padding:16px 40px 0 40px;">
          <table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr><td align="center" style="width:56px;height:56px;background:#ECFDF5;border-radius:28px;font-size:26px;line-height:56px;color:#0E9F6E;">&#9993;</td></tr></table>
        </td></tr>
        <tr><td align="center" style="padding:18px 40px 0 40px;"><h1 style="margin:0;font-size:26px;line-height:1.25;font-weight:800;color:#0F172A;text-align:center;">Confirm your email address</h1></td></tr>
        <tr><td style="padding:14px 40px 0 40px;"><p style="margin:0;font-size:15px;line-height:1.7;color:#475569;text-align:center;">You're being added to receive <strong style="color:#0F172A;">{{brandName}}</strong> notifications for <strong style="color:#0F172A;">${esc(data.supplierName || 'this supplier')}</strong>. Confirm this address to start receiving:</p></td></tr>
        <tr><td style="padding:22px 40px 0 40px;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#F8FAFC;border:1px solid #E2E8F0;border-radius:12px;"><tr><td style="padding:18px 22px;">
            <p style="margin:0 0 6px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#64748B;font-family:'Plus Jakarta Sans',Arial,sans-serif;">Emails this address will receive</p>
            ${typesHtml}
          </td></tr></table>
        </td></tr>
        <tr><td align="center" style="padding:26px 40px 6px 40px;"><a href="${confirmUrl}" style="display:inline-block;background:#0E9F6E;color:#ffffff;font-family:'Plus Jakarta Sans',Arial,sans-serif;font-size:16px;font-weight:700;text-decoration:none;border-radius:12px;padding:15px 40px;">Confirm email address</a></td></tr>
        <tr><td style="padding:18px 40px 0 40px;"><p style="margin:0;font-size:12px;line-height:1.6;color:#64748B;text-align:center;word-break:break-all;">Button not working? Paste this link into your browser:<br><a href="${confirmUrl}" style="color:#0E9F6E;">${confirmUrl}</a></p></td></tr>
        <tr><td style="padding:22px 40px 32px 40px;"><p style="margin:0;font-size:13px;line-height:1.7;color:#64748B;text-align:center;">This link expires in ${Number(data.expiresInDays) || 7} days. If you weren't expecting this, you can safely ignore this email — nothing will be sent to ${esc(data.recipientEmail || 'this address')} unless you confirm.</p></td></tr>
        <tr><td bgcolor="#0F172A" style="padding:24px 40px;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
            <tr><td style="font-family:'Plus Jakarta Sans',Arial,sans-serif;font-size:12px;color:#94A3B8;">Questions? <a href="mailto:{{supportEmail}}" style="color:#34D399;text-decoration:none;">{{supportEmail}}</a></td><td align="right" style="font-family:'Plus Jakarta Sans',Arial,sans-serif;font-size:12px;color:#94A3B8;">{{brandName}} Team</td></tr>
            <tr><td colspan="2" style="padding-top:10px;font-family:'Plus Jakarta Sans',Arial,sans-serif;font-size:11px;color:#94A3B8;">&copy; {{year}} {{brandName}}. All rights reserved.</td></tr>
          </table>
        </td></tr>
      </table>
      </td></tr></table></body></html>`,
    text: `Confirm your email address\n\nYou're being added to receive ${data.brandName || ''} notifications for ${data.supplierName || ''}.${types.length ? `\n\nEmails this address will receive:\n${types.map((t) => `- ${t}`).join('\n')}` : ''}\n\nConfirm: ${confirmUrl}\n\nThis link expires in ${data.expiresInDays || 7} days. If you weren't expecting this, ignore this email.`,
  };
}


// ---------------------------------------------------------------------------
// Printable ticket (unchanged — used by the ticket endpoint)
// ---------------------------------------------------------------------------

function generatePrintableTicketHtml(data) {
  const ticketLabels = {
    adults: 'Adult(s)',
    children: 'Child(ren)',
    infants: 'Infant(s)',
    seniors: 'Senior(s)',
  };
  const travelers = fmt.formatTravelers(data.travelers).parts.map((part) => {
    if (ticketLabels[part.key]) return `${part.count} ${ticketLabels[part.key]}`;
    const name = part.count === 1 ? part.singular : part.plural;
    return `${part.count} ${name.charAt(0).toUpperCase()}${name.slice(1)}`;
  });

  const includedHtml = (data.included || []).map((i) => `<li>${i}</li>`).join('');

  // Prefer the customer-selected pickup snapshot; fall back to the tour's
  // static meeting point so legacy bookings keep rendering.
  const pickupDeferred = !!(data.pickup && data.pickup.pickupLater);
  const pickupLabel = data.pickup
    ? (data.pickup.place || data.pickup.areaName || data.pickup.locationName || (data.pickup.address && (data.pickup.address.name || data.pickup.address.address)) || '')
    : (data.meetingPoint && (data.meetingPoint.address || data.meetingPoint.name)) || '';
  const pickupInstructions = data.pickup
    ? (data.pickup.instructions || '')
    : (data.meetingPoint && data.meetingPoint.instructions) || '';
  const pickupTime = (data.pickup && data.pickup.time) ? data.pickup.time : '';

  const formattedDate = new Date(data.travelDate).toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });

  return `<!DOCTYPE html>
<html data-ogsc="" data-ogsb=""><head><meta charset="utf-8"><meta name="color-scheme" content="light only">
<meta name="supported-color-schemes" content="light">
<title>Ticket — ${data.bookingNumber}</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; word-break: break-word; overflow-wrap: break-word; }
  body { font-family: Arial, Helvetica, sans-serif; padding: 24px; color: #111 !important; background: #fff !important; }
  .ticket { max-width: 700px; margin: 0 auto; border: 2px solid #111; padding: 32px; background: #fff !important; }
  .header { text-align: center; border-bottom: 2px solid #111; padding-bottom: 16px; margin-bottom: 16px; }
  .ref { font-size: 30px; font-weight: 700; letter-spacing: 3px; font-family: 'Courier New', monospace; color: #111 !important; word-break: break-all; }
  .status { margin-top: 8px; font-size: 13px; color: #059669 !important; font-weight: 600; }
  .section { margin: 16px 0; }
  .stitle { font-size: 11px; text-transform: uppercase; letter-spacing: 1px; color: #666 !important; margin: 0 0 4px; }
  .svalue { font-weight: 600; font-size: 14px; margin: 0 0 8px; color: #111 !important; }
  table.rows { width: 100%; border-collapse: collapse; }
  table.rows td { padding: 6px 8px 6px 0; vertical-align: top; color: #111 !important; }
  table.rows td:last-child { padding-right: 0; }
  ul { margin: 0; padding-left: 20px; font-size: 14px; }
  li { padding: 2px 0; color: #111 !important; }
  .total-row td { border-top: 2px solid #111; font-weight: 700; font-size: 16px; color: #111 !important; }
  .footer { margin-top: 16px; padding-top: 12px; border-top: 1px solid #ddd; font-size: 11px; color: #666 !important; text-align: center; }
  [data-ogsc] body, [data-ogsb] body, [data-ogsc] .ticket, [data-ogsb] .ticket { background: #fff !important; }
  [data-ogsc] .ref, [data-ogsb] .ref, [data-ogsc] .svalue, [data-ogsb] .svalue, [data-ogsc] td, [data-ogsb] td, [data-ogsc] li, [data-ogsb] li { color: #111 !important; }
  [data-ogsc] .stitle, [data-ogsb] .stitle, [data-ogsc] .footer, [data-ogsb] .footer { color: #666 !important; }
  [data-ogsc] .status, [data-ogsb] .status { color: #059669 !important; }
  [data-ogsc] * { background-color: #ffffff !important; color: #111827 !important; }
  [data-ogsc] .status { color: #059669 !important; }
  [data-ogsc] .stitle, [data-ogsc] .footer { color: #666 !important; }
  @media print { body { padding: 0; } .ticket { border: none; } }
</style></head><body data-ogsc="" style="background:#fff !important;color:#111 !important;">
<div class="ticket">
  <div class="header">
    <img src="${data.logoUrl || process.env.LOGO_URL || 'https://firebasestorage.googleapis.com/v0/b/expedition-go-tours-domain.appspot.com/o/travio-logo.png?alt=media'}" alt="Travio Africa" style="height:44px;margin-bottom:16px;">
    <div class="ref">${data.bookingNumber}</div>
    <div class="status">${data.status === 'CONFIRMED' ? 'Confirmed' : data.status}</div>
  </div>
  <div class="section">
    <div class="stitle">Tour</div>
    <div style="font-size:18px;font-weight:700;">${data.tourTitle}</div>
    ${data.tourDescription ? `<div style="color:#666;font-size:13px;margin-top:4px;">${data.tourDescription.substring(0, 300)}</div>` : ''}
  </div>
  <table class="rows">
    <tr><td style="width:50%;"><div class="stitle">Date</div><div class="svalue">${formattedDate}</div></td>
        <td style="width:50%;"><div class="stitle">Time</div><div class="svalue">${data.selectedTime || 'Flexible'}</div></td></tr>
    <tr><td><div class="stitle">Traveler</div><div class="svalue">${data.customerName}</div></td>
        <td><div class="stitle">Participants</div><div class="svalue">${travelers.join(', ') || '1 Adult'}</div></td></tr>
  </table>
  ${data.pickup || data.meetingPoint ? `<div class="section"><div class="stitle">Pickup Point</div><div class="svalue">${pickupDeferred && !pickupLabel ? 'To be confirmed — the tour operator will confirm your pickup details' : pickupLabel}${pickupTime ? ` &mdash; ${pickupTime}` : ''}</div>${pickupInstructions ? `<div style="color:#666;font-size:13px;">${pickupInstructions}</div>` : ''}</div>` : ''}
  ${includedHtml ? `<div class="section"><div class="stitle">Includes</div><ul>${includedHtml}</ul></div>` : ''}
  ${data.restrictions ? `<div class="section"><div class="stitle">Important</div><div style="font-size:14px;">${data.restrictions}</div></div>` : ''}
  <div class="section"><div class="stitle">Cancellation Policy</div><div style="font-size:14px;">${data.cancellationPolicy || 'Free cancellation up to 24 hours before'}</div></div>
  <table class="rows" style="margin-top:12px;">
    <tr class="total-row"><td>Total Paid</td><td style="text-align:right;">${data.currency} ${data.total}</td></tr>
  </table>
  <div class="footer">Organized by ${data.supplierName} &bull; Contact: ${data.supportEmail}</div>
</div>
</body></html>`;
}

/**
 * Catalogue photo audit, sent once to a supplier whose existing listings carry
 * undersized or portrait photos.
 *
 * Only `scripts/notify-photo-audit.js` calls this. It is deliberately not a
 * request-path email: the audit fans out to Cloudinary per photo, so it belongs
 * in a batch, not in a page load.
 */
async function sendSupplierPhotoAuditEmail({ supplier, tours, brandKey = null }) {
  if (!supplier?.email || !Array.isArray(tours) || tours.length === 0) return null;

  const totalPhotos = tours.reduce((sum, tour) => sum + (Number(tour.issueCount) || 0), 0);
  if (totalPhotos === 0) return null;

  const plural = totalPhotos === 1 ? '' : 's';

  return sendEmail({
    to: supplier.email,
    subject: `${totalPhotos} tour photo${plural} to replace`,
    template: 'supplier-photo-audit',
    opts: {
      brandKey,
      preheader: `${tours.length} listing${tours.length === 1 ? '' : 's'} have photos below 1280px or in portrait.`,
    },
    data: {
      supplierName: supplier.name || 'there',
      tours,
      totalPhotos,
      buttonUrl: emailUrls.supplierProductsForUser(supplier),
    },
  });
}

module.exports = {
  // core
  sendEmail,
  sendHtml,
  renderTemplate,
  // The supplier-recipient mask (exported for tests): customer data reaching a
  // supplier's inbox is the leak this guards.
  withSupplierContactData,
  getShellVars,
  resolveEmailBrand,

  // customer
  sendBookingConfirmedEmail,
  sendSupplierCreatedBookingEmail,
  sendReserveLaterConfirmedEmail,
  sendPaymentReminderEmail,
  sendPaymentSuccessfulEmail,
  sendPayLaterChargedEmail,
  sendAwaitingConfirmationEmail,
  sendPaymentUnsuccessfulEmail,
  sendPaymentLinkEmail,
  sendCustomerBookingChangedEmail,
  sendPickupDetailsUpdatedEmail,
  sendPickupLocationRequiredEmail,
  sendBookingReminderEmail,
  sendCustomerCancelledFullRefundEmail,
  sendCustomerCancelledUnpaidEmail,
  sendCustomerCancelledNonRefundableEmail,
  sendCustomerCancelledNoRefundEmail,
  normalizeCancellationOptions,
  sendRefundProcessingEmail,
  sendRefundCompletedEmail,
  sendCustomerRefundRequestedEmail,
  sendCustomerRefundDeclinedEmail,
  sendSupplierChangedBookingEmail,
  sendSupplierCancelledBookingEmail,
  sendSupplierCancellationFeeEmail,
  sendReviewRequestEmail,
  sendCheckoutRecoveryEmail,
  sendWishlistPriceDropEmail,
  sendWaitlistOpenEmail,
  sendSupplierPhotoAuditEmail,
  sendSupplierRefundRequestedEmail,
  sendSupplierRefundDecisionEmail,
  sendSupplierResponseEmail,

  // supplier
  sendSupplierNewBookingEmail,
  sendSupplierBookingRecordedEmail,
  sendSupplierReserveLaterEmail,
  sendSupplierPayLaterChargedEmail,
  sendSupplierPaymentActionRequiredEmail,
  sendSupplierBookingChangedEmail,
  sendSupplierContactUpdatedEmail,
  sendSupplierPickupUpdatedEmail,
  sendSupplierPickupRequiredEmail,
  sendSupplierBookingReminderEmail,
  sendSupplierCustomerCancelledFreeEmail,
  sendSupplierCustomerCancelledUnpaidEmail,
  sendSupplierCustomerCancelledNonRefundableEmail,
  sendSupplierCustomerCancelledLateEmail,
  sendSupplierCancellationEmail,
  sendSupplierPlatformCancelledEmail,
  sendSupplierCancellationRecordedEmail,
  sendSupplierPayoutScheduledEmail,
  sendSupplierPayoutCompletedEmail,
  sendSupplierPayoutFailedEmail,
  sendSupplierProductSubmittedEmail,
  sendSupplierProductUpdateSubmittedEmail,
  sendSupplierReviewInviteEmail,

  // finance v2
  sendFinancePayoutRequestEmail,
  sendPayoutRequestWindowOpenEmail,
  sendDisputeOpenedEmail,

  // legacy
  sendBookingConfirmationEmail,
  sendBookingCancellationEmail,
  sendSupplierStatusEmail,
  sendReviewNotificationEmail,
  buildReviewEmailData,
  sendChatMessageEmail,
  sendPayoutNotificationEmail,
  sendSupplierBookingNotification,
  sendTeamInviteEmail,
  sendTeamInviteRevokedEmail,
  supplierRecipientList,
  sendNotificationRecipientVerificationEmail,
  generatePrintableTicketHtml,
  generateEmailContent,
};