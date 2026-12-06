/**
 * System error incident recording — one row per incident, deduped by key.
 *
 * Called fire-and-forget from the global error handler (never allowed to throw
 * into the response). On first occurrence — and again if an incident reopens
 * after being resolved/ignored — it creates an AdminNotification (which also
 * mirrors to the Discord #incidents channel) so ops sees a money-path failure
 * immediately instead of only in the audit log.
 */

const prisma = require('./prismaClient');
const { notifyAdmin } = require('./adminNotificationService');

const INCIDENT_DATA_KEYS = ['domain', 'severity', 'name', 'route', 'statusCode', 'count', 'errorId'];

function notificationData(incident, errorId) {
  return {
    errorId,
    domain: incident.domain,
    severity: incident.severity,
    route: incident.route,
    statusCode: incident.statusCode,
    name: incident.name,
    count: incident.count,
  };
}

async function notifyForIncident(incident, errorId) {
  try {
    await notifyAdmin({
      type: 'SYSTEM_ALERT',
      title: incident.title,
      message: incident.messagePlain,
      data: notificationData(incident, errorId),
      storefront: incident.storefront || null,
    });
  } catch (err) {
    console.error('[ErrorIncident] notifyAdmin failed:', err.message);
  }
}

/**
 * Record one 5xx failure. Returns true if a notification was fired (new or
 * reopened incident) so tests can assert exactly-once behaviour.
 */
async function recordError(incident) {
  if (!incident || !incident.key) return false;

  try {
    const existing = await prisma.systemError.findUnique({ where: { key: incident.key } });

    if (!existing) {
      const created = await prisma.systemError.create({
        data: {
          key: incident.key,
          domain: incident.domain,
          severity: incident.severity,
          name: incident.name,
          message: incident.message,
          route: incident.route,
          statusCode: incident.statusCode,
          count: 1,
          sampleMeta: { storefront: incident.storefront || null },
        },
      });
      await notifyForIncident({ ...incident, count: 1 }, created.id);
      return true;
    }

    const reopened = existing.status === 'resolved' || existing.status === 'ignored';
    await prisma.systemError.update({
      where: { id: existing.id },
      data: {
        count: { increment: 1 },
        lastSeenAt: new Date(),
        sampleMeta: { storefront: incident.storefront || null },
        ...(reopened
          ? { status: 'open', resolvedBy: null, resolvedAt: null, acknowledgedBy: null, acknowledgedAt: null }
          : {}),
      },
    });

    if (reopened) {
      await notifyForIncident({ ...incident, count: existing.count + 1 }, existing.id);
      return true;
    }

    return false;
  } catch (err) {
    // Observability must never take down the request path or crash the process.
    console.error('[ErrorIncident] recordError failed:', err.message);
    return false;
  }
}

module.exports = { recordError, notificationData, INCIDENT_DATA_KEYS };
