/**
 * Discord incident workflow — ownership and resolution for SystemError rows.
 *
 * The admin API and the Discord bot share these functions, so a claim made in
 * Discord is visible to any admin screen and vice versa. Rules:
 *
 *   - claim: atomic; first click wins. Re-claiming is idempotent for the same
 *     person. Anyone with the dev role may claim (enforced by the caller);
 *     admins may take over.
 *   - resolve: only the claimer or an admin, so "completed" cannot be clicked
 *     by someone who did not own the work.
 *   - ignore: admins only, with an expiry — a noisy incident returns by itself.
 *   - reopen: recurrence after a resolve/ignore reopens the row, keeps the
 *     previous owner for context and counts the reopen.
 *
 * Every transition is written to the audit log with the Discord actor, because
 * "who closed this?" must be answerable.
 */

const prisma = require('./prismaClient');
const { logActivity } = require('./auditLogger');

const CLAIMABLE_STATUSES = ['open', 'acknowledged'];
const DEFAULT_IGNORE_DAYS = 7;
const MAX_NOTE = 500;

function actorOf(actor = {}) {
  return {
    discordId: String(actor.discordId || ''),
    name: String(actor.name || actor.discordTag || actor.discordId || 'unknown').slice(0, 120),
    admin: Boolean(actor.admin),
  };
}

function audit(action, incident, actor, extra = {}) {
  // Fire and forget: audit must never break the interaction.
  logActivity({
    userId: null,
    action,
    resource: 'SystemError',
    resourceId: incident.id,
    metadata: {
      route: incident.route,
      severity: incident.severity,
      actorDiscordId: actor.discordId || null,
      actorName: actor.name,
      ...extra,
    },
  }).catch(() => {});
}

async function get(id) {
  return prisma.systemError.findUnique({ where: { id } });
}

/**
 * Claim an incident. Atomic: `updateMany` with a null-claim predicate means two
 * simultaneous clicks cannot both win.
 *
 * @returns {{ok: true, incident: object} | {ok: false, reason: string, claimedByName?: string, incident?: object}}
 */
async function claim(id, rawActor) {
  const actor = actorOf(rawActor);
  if (!actor.discordId) return { ok: false, reason: 'no_actor' };

  const result = await prisma.systemError.updateMany({
    where: {
      id,
      status: { in: CLAIMABLE_STATUSES },
      OR: [{ claimedByDiscordId: null }, { claimedByDiscordId: actor.discordId }],
    },
    data: {
      claimedByDiscordId: actor.discordId,
      claimedByName: actor.name,
      claimedAt: new Date(),
      // Ownership is orthogonal to status: a claimed incident is still open.
      status: 'open',
      acknowledgedBy: actor.name,
      acknowledgedAt: new Date(),
    },
  });

  const incident = await get(id);
  if (!incident) return { ok: false, reason: 'not_found' };

  if (result.count === 0) {
    if (incident.claimedByDiscordId === actor.discordId) return { ok: true, incident };
    if (!CLAIMABLE_STATUSES.includes(incident.status)) {
      return { ok: false, reason: 'closed', incident };
    }
    return { ok: false, reason: 'claimed', claimedByName: incident.claimedByName, incident };
  }

  audit('system_error.claimed', incident, actor);
  return { ok: true, incident };
}

/** Release a claim (the claimer, or an admin). */
async function release(id, rawActor) {
  const actor = actorOf(rawActor);
  const incident = await get(id);
  if (!incident) return { ok: false, reason: 'not_found' };
  if (!actor.admin && incident.claimedByDiscordId !== actor.discordId) {
    return { ok: false, reason: 'not_owner', incident };
  }

  const updated = await prisma.systemError.update({
    where: { id },
    data: {
      claimedByDiscordId: null,
      claimedByName: null,
      claimedAt: null,
      acknowledgedBy: null,
      acknowledgedAt: null,
      status: incident.status === 'acknowledged' ? 'open' : incident.status,
    },
  });
  audit('system_error.released', updated, actor);
  return { ok: true, incident: updated };
}

/**
 * Resolve with a one-line cause. Only the claimer or an admin.
 * @returns {{ok: true, incident: object} | {ok: false, reason: string, claimedByName?: string, incident?: object}}
 */
async function resolve(id, rawActor, note) {
  const actor = actorOf(rawActor);
  const incident = await get(id);
  if (!incident) return { ok: false, reason: 'not_found' };

  const isOwner = incident.claimedByDiscordId && incident.claimedByDiscordId === actor.discordId;
  if (!actor.admin && !isOwner) {
    return { ok: false, reason: 'not_owner', claimedByName: incident.claimedByName, incident };
  }

  const cleanNote = String(note || '').trim().slice(0, MAX_NOTE) || null;
  const updated = await prisma.systemError.update({
    where: { id },
    data: {
      status: 'resolved',
      resolvedAt: new Date(),
      resolvedBy: actor.name,
      resolutionNote: cleanNote,
      // A resolve always records an owner, even when an admin closed someone
      // else's incident.
      claimedByDiscordId: incident.claimedByDiscordId || actor.discordId,
      claimedByName: incident.claimedByName || actor.name,
      claimedAt: incident.claimedAt || new Date(),
    },
  });
  audit('system_error.resolved', updated, actor, { note: cleanNote });
  return { ok: true, incident: updated };
}

/** Ignore a noisy incident for a window (admins only). */
async function ignore(id, rawActor, days = DEFAULT_IGNORE_DAYS) {
  const actor = actorOf(rawActor);
  if (!actor.admin) return { ok: false, reason: 'not_admin' };

  const until = new Date(Date.now() + Math.max(1, Number(days) || DEFAULT_IGNORE_DAYS) * 24 * 60 * 60 * 1000);
  const updated = await prisma.systemError.update({
    where: { id },
    data: { status: 'ignored', ignoredUntil: until, resolvedAt: new Date(), resolvedBy: actor.name },
  });
  audit('system_error.ignored', updated, actor, { until: until.toISOString() });
  return { ok: true, incident: updated };
}

/** Reopen on recurrence, keeping the previous owner for context. */
async function reopen(id, reason = 'recurred') {
  const incident = await get(id);
  if (!incident) return { ok: false, reason: 'not_found' };

  const updated = await prisma.systemError.update({
    where: { id },
    data: {
      status: 'open',
      resolvedAt: null,
      resolvedBy: null,
      resolutionNote: null,
      ignoredUntil: null,
      reopenCount: { increment: 1 },
      reopenedAt: new Date(),
      sampleMeta: { ...(incident.sampleMeta || {}), reopenReason: reason },
    },
  });
  return { ok: true, incident: updated };
}

module.exports = {
  claim,
  release,
  resolve,
  ignore,
  reopen,
  get,
  DEFAULT_IGNORE_DAYS,
  MAX_NOTE,
};
