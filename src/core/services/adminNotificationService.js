const prisma = require('./prismaClient');
const { getIO } = require('./dataChangeEmitter');
const { notifyDiscord, sendViaBot } = require('./discordNotifier');
const channelEmbeds = require('./channelEmbeds');
const { isGhanaSupplier } = require('./supplierCountry');

const { getBrand } = require('../../../config/brands');

const GHANA_ROLE = getBrand('ghana').role;

/**
 * Types that get mirrored to Discord. Types with richer explicit embeds
 * elsewhere (NEW_SUPPLIER_APPLICATION, PAYOUT_NEEDS_APPROVAL, PAYOUT_*)
 * are excluded to avoid duplicates.
 */
const DISCORD_MAP = {
  PAYMENT_COLLECTED:         { channel: 'incidents', color: 0x00c853 },
  PAYMENT_COLLECTION_FAILED: { channel: 'incidents', color: 0xff4444 },
  REVIEW_NEEDS_MODERATION:   { channel: 'sales',    color: 0xffa500 },
  DOCUMENT_EXPIRING:         { channel: 'verification', color: 0xffaa00 },
  DOCUMENT_EXPIRED:          { channel: 'verification', color: 0xff4444 },
  TOUR_SUBMITTED_FOR_REVIEW: { channel: 'verification', color: 0x3498db },
  SUPPLIER_STATUS_CHANGE:    { channel: 'verification', color: 0x3498db },
  SYSTEM_ALERT:              { channel: 'incidents', color: 0xff4444 },
  // Admin-approval gate: new supplier cancellation requests and their
  // decisions land in #incidents so ops sees them without opening the admin.
  SUPPLIER_CANCELLATION_REQUEST: { channel: 'incidents', color: 0xffa500 },
  SUPPLIER_CANCELLATION_DECIDED:  { channel: 'incidents', color: 0x00c853 },
  // BOOKING_CANCELLED is deliberately absent. The customer-cancel and pay-later
  // paths already post a richer cancellation embed to #sales/#incidents, so a
  // generic mirror would double-post every cancellation; the bell is the
  // durable record and the channel keeps its human-readable card.
  // Places + restaurant moderation mirrors (previously bell-only).
  PLACE_REVIEW_NEEDS_MODERATION:      { channel: 'sales', color: 0xffa500 },
  PLACE_REVIEW_REPORTED:              { channel: 'incidents', color: 0xffa500 },
  RESTAURANT_REVIEW_NEEDS_MODERATION: { channel: 'sales', color: 0xffa500 },
  RESTAURANT_REVIEW_REPORTED:         { channel: 'incidents', color: 0xffa500 },
  RESTAURANT_PHOTOS_NEED_MODERATION:  { channel: 'verification', color: 0xffaa00 },
  RESTAURANT_REVIEW_RESPONSE_PENDING: { channel: 'verification', color: 0xffaa00 },
};

// Human-friendly field labels for common keys, in display order.
const FIELD_LABELS = {
  supplierName: 'Supplier',
  supplierId: 'Supplier ID',
  documentType: 'Document',
  documentName: 'Document',
  expiresAt: 'Expires',
  daysLeft: 'Days left',
  tourTitle: 'Tour',
  tourId: 'Tour ID',
  status: 'Status',
  fromStatus: 'From',
  toStatus: 'To',
  reviewerName: 'Reviewer',
  decidedByName: 'Decided By',
  message: 'Message',
  // System-error incident fields (errorIncidentService → SYSTEM_ALERT).
  errorId: 'Incident',
  domain: 'Area',
  severity: 'Severity',
  route: 'Endpoint',
  statusCode: 'HTTP',
  name: 'Error type',
  count: 'Occurrences',
};

function formatFields(data) {
  // A decision carries both the actor's id and name. Showing both produces a
  // "Decided By: <cuid>" field next to the human name, so drop the id when the
  // name is available.
  const source = { ...(data || {}) };
  if (source.decidedByName && source.decidedBy) delete source.decidedBy;
  const entries = Object.entries(source).filter(([, v]) => v !== undefined && v !== null && v !== '');
  if (!entries.length) return [];
  // Sort by preferred label order, then alphabetical.
  const order = Object.keys(FIELD_LABELS);
  entries.sort((a, b) => {
    const ai = order.indexOf(a[0]);
    const bi = order.indexOf(b[0]);
    return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi) || a[0].localeCompare(b[0]);
  });
  return entries.map(([k, v]) => {
    let display;
    if (v != null && typeof v === 'object' && !Array.isArray(v) && v.count != null && Array.isArray(v.sections)) {
      // Changes summary: { count, sections: [{ section, changes, paths }] }
      const sectionNames = v.sections.map(s => s.section).join(', ');
      display = `${v.count} change${v.count === 1 ? '' : 's'} across ${sectionNames}`;
    } else if (Array.isArray(v)) {
      display = v.length ? v.join(', ') : '—';
    } else {
      display = String(v ?? '—');
    }
    return {
      name: FIELD_LABELS[k] || k.replace(/([A-Z])/g, ' $1').replace(/^./, (s) => s.toUpperCase()),
      value: display.slice(0, 1024),
      inline: true,
    };
  });
}

function mirrorToDiscord(type, title, message, data) {
  const cfg = DISCORD_MAP[type];
  if (!cfg) return;

  // Dedicated rich embeds with buttons for actionable notifications
  if (type === 'TOUR_SUBMITTED_FOR_REVIEW') {
    // A brand-new tour is a submission, not an update. Pick the matching embed
    // so new tours aren't announced as "updates" with an empty Changes field.
    const { content, opts } = data?.isResubmission
      ? channelEmbeds.verificationTourUpdateSubmitted({
          tourTitle: data?.tourTitle,
          tourId: data?.tourId,
          supplierName: data?.supplierName,
          changesSummary: data?.changesSummary,
          changes: data?.changes,
          isResubmission: true,
        })
      : channelEmbeds.verificationTourSubmitted({
          tourTitle: data?.tourTitle,
          tourId: data?.tourId,
          supplierName: data?.supplierName,
        });
    const payload = {};
    if (opts.title || (opts.fields && opts.fields.length)) {
      payload.embeds = [{
        title: opts.title || 'TravioAfrica',
        description: content,
        color: opts.color || 0x5865f2,
        fields: opts.fields || [],
        timestamp: new Date().toISOString(),
      }];
    } else {
      payload.content = content;
    }
    if (opts.components && opts.components.length) payload.components = opts.components;
    return sendViaBot(cfg.channel, payload).catch(() => {});
  }

  notifyDiscord(cfg.channel, message, {
    title,
    color: cfg.color,
    fields: formatFields(data),
    // Key system errors by incident id so two different failures that share a
    // title still each fire their own alert (never collapsed by cooldown).
    cooldownKey: data?.errorId || data?.supplierId || data?.tourId || data?.payoutRequestId || data?.disputeId || title,
  }).catch(() => {});
}

async function notifyAdmin({ type, title, message, data = {}, storefront = null, mirrorDiscord = true }) {
  // Backstop: a supplier↔customer thread is private to those two parties. No
  // call site may put it in the admin bell, whatever it passes.
  if (type === 'NEW_MESSAGE' && data?.conversationType === 'SUPPLIER_CUSTOMER') {
    return { success: true, skipped: 'supplier-customer-chat' };
  }
  try {
    // Auto-detect storefront from supplier if not explicitly provided
    let resolvedStorefront = storefront;
    if (!resolvedStorefront && data?.supplierId) {
      try {
        const user = await prisma.user.findUnique({
          where: { id: data.supplierId },
          select: { roles: true },
        });
        if (user?.roles?.includes(GHANA_ROLE)) resolvedStorefront = 'ghana';
      } catch (_) { /* best-effort, don't fail notification */ }
    }
    if (!resolvedStorefront && data?.bookingId) {
      try {
        const booking = await prisma.booking.findUnique({
          where: { id: data.bookingId },
          select: { tour: { select: { supplier: { select: { roles: true } } } } },
        });
        if (booking?.tour?.supplier?.roles?.includes(GHANA_ROLE)) resolvedStorefront = 'ghana';
      } catch (_) { /* best-effort */ }
    }
    if (!resolvedStorefront && data?.source === 'ghana') {
      resolvedStorefront = 'ghana';
    }
    // Chat notifications carry only a conversationId, so none of the signals
    // above match and the storefront would default to null (i.e. "not Ghana" →
    // the Africa inbox). Resolve it from the conversation's brand instead;
    // Expedition conversations are branded 'ghana'.
    if (!resolvedStorefront && data?.conversationId) {
      try {
        const conv = await prisma.conversation.findUnique({
          where: { id: data.conversationId },
          select: { brand: true },
        });
        if (conv?.brand === 'ghana') resolvedStorefront = 'ghana';
      } catch (_) { /* best-effort */ }
    }

    const notification = await prisma.adminNotification.create({
      data: { type, title, message, data, storefront: resolvedStorefront },
    });

    const io = getIO();
    if (io) {
      io.to('admin-room').emit('admin-notification', {
        id: notification.id,
        type,
        title,
        message,
        data,
        acknowledged: false,
        createdAt: notification.createdAt,
      });
    }

    // mirrorDiscord:false is the escape hatch for call sites that post their own
    // richer embed (e.g. the pay-later sweep): the admin bell still records the
    // event, but #incidents doesn't get a generic mirror alongside the rich one.
    if (mirrorDiscord !== false) mirrorToDiscord(type, title, message, data);

    return { success: true, id: notification.id };
  } catch (error) {
    console.error('[AdminNotification] Error:', error.message);
    return { success: false, error: error.message };
  }
}

async function getNotifications({ page = 1, limit = 20, unacknowledgedOnly = false, where = {} }) {
  const whereClause = {
    ...where,
    ...(unacknowledgedOnly ? { acknowledged: false } : {}),
  };

  const skip = (parseInt(page) - 1) * parseInt(limit);

  const [notifications, totalCount, unacknowledgedCount] = await Promise.all([
    prisma.adminNotification.findMany({
      where: whereClause,
      orderBy: { createdAt: 'desc' },
      skip,
      take: parseInt(limit),
    }),
    prisma.adminNotification.count({ where: whereClause }),
    prisma.adminNotification.count({ where: { ...whereClause, acknowledged: false } }),
  ]);

  return {
    notifications,
    pagination: {
      currentPage: parseInt(page),
      totalPages: Math.ceil(totalCount / parseInt(limit)),
      totalCount,
      unacknowledgedCount,
      limit: parseInt(limit),
    },
  };
}

async function acknowledgeNotification(id, adminId, where = {}) {
  try {
    const result = await prisma.adminNotification.updateMany({
      // `where` carries the caller's permission + brand scope so this write
      // can only ever touch notifications the caller is allowed to read.
      where: { id, acknowledged: false, ...where },
      data: { acknowledged: true, acknowledgedAt: new Date(), acknowledgedBy: adminId },
    });
    return { success: result.count > 0 };
  } catch (error) {
    console.error('[AdminNotification] Acknowledge error:', error.message);
    return { success: false, error: error.message };
  }
}

async function acknowledgeAll(adminId, where = {}) {
  try {
    const result = await prisma.adminNotification.updateMany({
      where: { acknowledged: false, ...where },
      data: { acknowledged: true, acknowledgedAt: new Date(), acknowledgedBy: adminId },
    });
    return { success: true, count: result.count };
  } catch (error) {
    console.error('[AdminNotification] Acknowledge all error:', error.message);
    return { success: false, error: error.message };
  }
}

async function emitToRoom(room, { type, title, message, data = {} }) {
  try {
    const io = getIO();
    if (io) {
      io.to(room).emit('admin-notification', {
        type,
        title,
        message,
        data,
        createdAt: new Date().toISOString(),
      });
    }
    return { success: true };
  } catch (error) {
    console.error('[AdminNotification] emitToRoom error:', error.message);
    return { success: false, error: error.message };
  }
}

async function getStats(where = {}) {
  const [total, unacknowledged, byType, recent] = await Promise.all([
    prisma.adminNotification.count({ where }),
    prisma.adminNotification.count({ where: { ...where, acknowledged: false } }),
    prisma.adminNotification.groupBy({
      by: ['type'],
      where,
      _count: true,
      orderBy: { _count: { type: 'desc' } },
    }),
    prisma.adminNotification.findMany({
      where,
      take: 10,
      orderBy: { createdAt: 'desc' },
    }),
  ]);

  return { total, unacknowledged, byType, recent };
}

module.exports = { notifyAdmin, emitToRoom, getNotifications, acknowledgeNotification, acknowledgeAll, getStats, formatFields };
