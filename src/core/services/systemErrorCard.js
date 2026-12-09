/**
 * Discord card for a SystemError incident.
 *
 * Posted by the BOT (not a webhook) so it can be edited and threaded: a
 * webhook message can only be edited by that webhook, which is why the old
 * acknowledge button could not persist anything. The card is stored on the row
 * (`discordChannelId`, `discordMessageId`, `discordThreadId`) so both the API
 * and the bot can update the same message after a claim, resolve or recurrence.
 *
 * The API posts on first occurrence; the bot adopts any open incident that has
 * no card yet (sweep) and edits on every interaction.
 */

const prisma = require('./prismaClient');

const API = 'https://discord.com/api/v10';
const TOKEN = process.env.DISCORD_BOT_TOKEN;
const CHANNEL_ID = process.env.DISCORD_INCIDENTS_CHANNEL_ID || null;

const MAX_THREAD_NAME = 90;

function isConfigured() {
  return Boolean(TOKEN && CHANNEL_ID);
}

function discordFetch(path, options = {}) {
  return fetch(`${API}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bot ${TOKEN}`,
      ...(options.headers || {}),
    },
  });
}

function relative(iso) {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return '—';
  const mins = Math.max(0, Math.round((Date.now() - then) / 60000));
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function statusLine(incident) {
  if (incident.status === 'resolved') {
    return `✅ Resolved${incident.resolvedBy ? ` by ${incident.resolvedBy}` : ''}${
      incident.resolutionNote ? ` — ${incident.resolutionNote}` : ''
    }`;
  }
  if (incident.status === 'ignored') {
    return `🔇 Ignored${incident.ignoredUntil ? ` until ${new Date(incident.ignoredUntil).toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''}`;
  }
  if (incident.claimedByName) return `🟠 Claimed by ${incident.claimedByName}`;
  return '🔴 Unclaimed';
}

/**
 * A one-line reading of the stored error message, for the classes of 500 that
 * are not the endpoint's fault.
 *
 * Without this the card leads with the Prisma error CLASS
 * ("PrismaClientKnownRequestError"), which reads like a code bug. The most
 * common one by far is a dropped database connection — a Postgres restart
 * during a package upgrade took the API out for 50 seconds on 2026-12-09 and
 * the card said nothing about it.
 *
 * @returns {{field: string, value: string}|null}
 */
function operatorHint(incident) {
  const msg = String(incident.message || '');
  if (/Can't reach database server|Server has closed the connection|P1001|P1017|ECONNREFUSED.*5432|connection .*terminated/i.test(msg)) {
    return {
      field: 'Likely cause',
      value:
        'Database connection lost — normally a Postgres restart (package upgrade, OOM kill or manual restart), not a bug in this endpoint. ' +
        'Check `journalctl -u postgresql --since "10 min ago"` and `/var/log/apt/history.log`.',
    };
  }
  return null;
}

function buildCard(incident) {
  const critical = incident.severity === 'critical';
  const resolved = incident.status === 'resolved';
  const ignored = incident.status === 'ignored';
  const colour = resolved ? 0x2ecc71 : ignored ? 0x95a5a6 : critical ? 0xff4444 : 0xffa500;
  const hint = operatorHint(incident);

  const fields = [
    { name: 'Endpoint', value: `\`${incident.route}\``, inline: false },
    { name: 'HTTP', value: String(incident.statusCode), inline: true },
    { name: 'Area', value: incident.domain, inline: true },
    { name: 'Severity', value: incident.severity, inline: true },
    { name: 'Occurrences', value: String(incident.count), inline: true },
    { name: 'First seen', value: relative(incident.firstSeenAt), inline: true },
    { name: 'Last seen', value: relative(incident.lastSeenAt), inline: true },
    { name: 'Owner', value: incident.claimedByName || 'Unclaimed', inline: true },
    { name: 'Status', value: statusLine(incident), inline: false },
  ];
  if (hint) fields.push({ name: hint.field, value: hint.value, inline: false });
  if (incident.reopenCount > 0) {
    fields.push({ name: 'Reopened', value: `${incident.reopenCount}×`, inline: true });
  }
  if (resolved && incident.resolutionNote) {
    fields.push({ name: 'Resolution', value: incident.resolutionNote, inline: false });
  }

  const embed = {
    title: `${resolved ? '✅' : ignored ? '🔇' : critical ? '🔴' : '🟠'} ${incident.name} · ${incident.domain}`,
    description: `${incident.route} returned HTTP ${incident.statusCode}.`,
    color: colour,
    fields,
    footer: { text: `Incident ${incident.id}` },
    timestamp: new Date().toISOString(),
  };

  const components = [];
  if (!resolved && !ignored) {
    components.push({
      type: 1,
      components: [
        { type: 2, style: 1, label: incident.claimedByName ? 'Take over' : 'Claim', custom_id: `inc:claim:${incident.id}` },
        { type: 2, style: 3, label: 'Resolve', custom_id: `inc:resolve:${incident.id}` },
        { type: 2, style: 2, label: 'Ignore 7d', custom_id: `inc:ignore:${incident.id}` },
      ],
    });
    components.push({
      type: 1,
      components: [
        {
          type: 5,
          custom_id: `inc:reassign:${incident.id}`,
          placeholder: 'Reassign to a dev…',
        },
      ],
    });
  }

  return { embeds: [embed], components };
}

function threadName(incident) {
  const raw = `${incident.domain} · ${incident.route} · ${incident.name}`;
  return raw.length > MAX_THREAD_NAME ? `${raw.slice(0, MAX_THREAD_NAME - 1)}…` : raw;
}

/** Post the card if it does not exist, otherwise edit it in place. */
async function upsertCard(incident) {
  if (!isConfigured() || !incident) return null;
  const card = buildCard(incident);

  try {
    if (incident.discordChannelId && incident.discordMessageId) {
      const res = await discordFetch(
        `/channels/${incident.discordChannelId}/messages/${incident.discordMessageId}`,
        { method: 'PATCH', body: JSON.stringify(card) },
      );
      if (res.ok) return incident.discordMessageId;
      // 404: the message was deleted by hand — fall through and repost.
      if (res.status !== 404) {
        console.error(`[systemErrorCard] edit failed HTTP ${res.status}`);
        return null;
      }
    }

    const res = await discordFetch(`/channels/${CHANNEL_ID}/messages`, {
      method: 'POST',
      body: JSON.stringify({ ...card, allowed_mentions: { parse: [] } }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.error(`[systemErrorCard] post failed HTTP ${res.status}: ${body.slice(0, 200)}`);
      return null;
    }
    const message = await res.json();

    let threadId = null;
    try {
      const threadRes = await discordFetch(`/channels/${CHANNEL_ID}/messages/${message.id}/threads`, {
        method: 'POST',
        body: JSON.stringify({ name: threadName(incident), auto_archive_duration: 1440 }),
      });
      if (threadRes.ok) threadId = (await threadRes.json()).id;
    } catch {
      // A missing thread must not stop the card from existing.
    }

    await prisma.systemError.update({
      where: { id: incident.id },
      data: { discordChannelId: CHANNEL_ID, discordMessageId: message.id, discordThreadId: threadId },
    });
    return message.id;
  } catch (err) {
    console.error('[systemErrorCard] failed:', err.message);
    return null;
  }
}

/** Lock the thread after a resolve/ignore; a recurrence reopens the row, not the thread. */
async function archiveThread(incident, archived = true) {
  if (!isConfigured() || !incident?.discordThreadId) return;
  try {
    await discordFetch(`/channels/${incident.discordThreadId}`, {
      method: 'PATCH',
      body: JSON.stringify({ archived, locked: false }),
    });
  } catch {
    // thread archiving is cosmetic
  }
}

module.exports = { buildCard, upsertCard, archiveThread, isConfigured, CHANNEL_ID };
