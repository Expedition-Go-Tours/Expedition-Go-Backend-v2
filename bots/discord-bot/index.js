// Load env FIRST — modules required below (e.g. discordNotifier via
// incidentMonitor) read process.env at require-time.
require('dotenv').config();

const { Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder, EmbedBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, ActionRowBuilder } = require('discord.js');
const { execSync } = require('child_process');
const { Client: Pg } = require('pg');
const { callMimo } = require('../../src/core/services/mimoClient');
const { answerQuestion } = require('./queryAgent');
const { startIncidentMonitor } = require('./incidentMonitor');
const { startSystemIncidentMonitor, handleIncidentButton, handleIncidentModal, handleIncidentSelect } = require('./systemIncidents');
const { buildDigestMessage } = require('../../scripts/dailyDigest');

const TOKEN = process.env.DISCORD_BOT_TOKEN;
const GUILD_ID = process.env.DISCORD_GUILD_ID;
const ADMIN_ROLE_ID = process.env.DISCORD_ADMIN_ROLE_ID;
// Anyone with this role can claim an incident. Admins can always claim,
// resolve, ignore and reassign. Unset falls back to admins only.
const DEV_ROLE_ID = process.env.DISCORD_DEV_ROLE_ID || '';
const API_URL = process.env.API_URL || 'http://127.0.0.1:5000';
const BACKUP_DIR = process.env.BACKUP_DIR || '/var/backups/travio';
const AI_CHANNEL_ID = process.env.DISCORD_AI_CHANNEL_ID || null;
const PUBLIC_API_URL = process.env.PUBLIC_API_URL || 'https://apiv1.travioafrica.com/health';
const INCIDENTS_WEBHOOK = process.env.DISCORD_WEBHOOK_INCIDENTS || null;

const pg = new Pg({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 8000 });

// Connect pg eagerly so /ask and /chat don't hang on first query
pg.connect().catch((e) => console.warn('[bot] pg connect failed (will retry on first query):', e.message));

// Lazy Redis — only connects when /queue is used
let redis = null;
function getRedis() {
  if (redis) return redis;
  try {
    const IORedis = require('ioredis');
    redis = new IORedis(process.env.REDIS_URL || 'redis://127.0.0.1:6379', {
      maxRetriesPerRequest: 3,
      connectTimeout: 5000,
      lazyConnect: true,
      enableOfflineQueue: true,
    });
    redis.connect().catch(() => {});
    return redis;
  } catch {
    return null;
  }
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

const commands = [
  new SlashCommandBuilder().setName('health').setDescription('API health (database + redis)'),
  new SlashCommandBuilder().setName('backup').setDescription('Latest PostgreSQL backup status'),
  new SlashCommandBuilder().setName('uptime').setDescription('Server uptime and load'),
  new SlashCommandBuilder().setName('disk').setDescription('Disk usage of root filesystem'),
  new SlashCommandBuilder()
    .setName('bookings')
    .setDescription('Booking summary')
    .addStringOption((o) =>
      o.setName('range').setDescription('today or week').setRequired(false)
    ),
  new SlashCommandBuilder().setName('digest').setDescription('Run the daily digest now'),
  new SlashCommandBuilder().setName('status').setDescription('Full ops status snapshot'),
  new SlashCommandBuilder()
    .setName('revenue')
    .setDescription('Revenue summary')
    .addStringOption((o) =>
      o.setName('range').setDescription('today, week, or month').setRequired(false)
    ),
  new SlashCommandBuilder()
    .setName('payouts')
    .setDescription('Pending payout requests'),
  new SlashCommandBuilder()
    .setName('disputes')
    .setDescription('Open refund requests'),
  new SlashCommandBuilder()
    .setName('signups')
    .setDescription('New user and supplier signups')
    .addStringOption((o) =>
      o.setName('range').setDescription('today or week').setRequired(false)
    ),
  new SlashCommandBuilder().setName('cert').setDescription('SSL certificate expiry'),
  new SlashCommandBuilder().setName('queue').setDescription('BullMQ queue backlog'),
  new SlashCommandBuilder()
    .setName('ask')
    .setDescription('Ask a natural-language question about the database')
    .addStringOption((o) =>
      o.setName('question').setDescription('Your question in plain English').setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName('chat')
    .setDescription('AI ops assistant — ask anything about the server or business'),
].map((c) => c.toJSON());

function sh(cmd) {
  return execSync(cmd, { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 }).trim();
}

function httpGet(url) {
  const out = sh(`curl -s -m 10 -w '\\n%{http_code}' '${url}'`).split('\n');
  const code = out.pop();
  return { code, body: out.join('\n') };
}

function latestBackup() {
  const files = sh(`ls -t ${BACKUP_DIR}/travio-*.dump 2>/dev/null`)
    .split('\n')
    .filter(Boolean);
  if (!files.length) return null;
  const file = files[0];
  const [size, mtime] = sh(`stat -c '%s %Y' '${file}'`).split(' ');
  const ageH = Math.round(Date.now() / 1000 - Number(mtime)) / 3600;
  return { file, size: Number(size), ageH: Math.round(ageH) };
}

// ── Conversation history (Redis-backed, per-user) ────────────────────
const HISTORY_TTL_SEC = 7 * 24 * 60 * 60; // 7 days
const HISTORY_MAX_TURNS = 40; // ~20 Q&A pairs

function historyKey(userId) { return `ai:conv:${userId}`; }

async function getHistory(userId) {
  const r = await getRedis()?.get(historyKey(userId));
  return r ? JSON.parse(r) : [];
}

async function pushTurn(userId, role, content) {
  const redis = getRedis();
  if (!redis) return;
  const key = historyKey(userId);
  const turns = await getHistory(userId);
  turns.push({ role, content });
  // Keep only the last HISTORY_MAX_TURNS
  while (turns.length > HISTORY_MAX_TURNS) turns.shift();
  await redis.set(key, JSON.stringify(turns), 'EX', HISTORY_TTL_SEC);
}

// ── Shared conversational engine ─────────────────────────────────────
// Used by both the dedicated channel and (optionally) /chat.
// Returns the text to reply with (plain string or embed).
const activeJobs = new Set(); // per-user concurrency lock
const ANSWER_CACHE_TTL_SEC = 60; // identical repeat questions answered from cache

// Redis-backed cache adapter for answerQuestion; null when Redis is down.
function buildAnswerCache() {
  const r = getRedis();
  if (!r) return null;
  return {
    async get(k) {
      const v = await r.get(k);
      return v || null;
    },
    async set(k, val) {
      await r.set(k, val, 'EX', ANSWER_CACHE_TTL_SEC);
    },
  };
}

async function answerConversational(prompt, userId) {
  if (activeJobs.has(userId)) {
    return { busy: true };
  }
  activeJobs.add(userId);
  const turnStart = Date.now();

  try {
    const history = await getHistory(userId);
    const historyText = history.length
      ? history.map((t) => `${t.role}: ${t.content}`).join('\n')
      : '';

    await pushTurn(userId, 'user', prompt);

    // ── Two-tier answering: fast single-SQL path first, ReAct loop as the
    //    escalation fallback, deterministic no-emoji cleanup on the result.
    const { final, sqlLogs, rowCount, cached } = await answerQuestion({
      question: prompt,
      userId,
      historyText,
      history,
      pg,
      callMimo,
      cache: buildAnswerCache(),
    });

    console.log(`[ai] ts=${new Date().toISOString()} user=${userId} question="${prompt}" sql=${JSON.stringify(sqlLogs)} rows=${rowCount} cached=${!!cached} totalMs=${Date.now() - turnStart}`);
    await pushTurn(userId, 'assistant', final);
    return { text: final.slice(0, 2000) };
  } catch (e) {
    console.error('[ai] error:', e.message);
    return { text: `AI error: ${e.message.slice(0, 500)}` };
  } finally {
    activeJobs.delete(userId);
  }
}

async function isAllowed(member) {
  if (!member) return false;
  if (member.id === member.guild.ownerId) return true;
  if (ADMIN_ROLE_ID && member.roles.cache.has(ADMIN_ROLE_ID)) return true;
  return false;
}

client.once('ready', async () => {
  console.log(`[bot] logged in as ${client.user.tag}`);
  const rest = new REST({ version: '10' }).setToken(TOKEN);
  try {
    await rest.put(Routes.applicationGuildCommands(client.user.id, GUILD_ID), { body: commands });
    console.log('[bot] slash commands registered');
  } catch (e) {
    console.error('[bot] command registration failed:', e.message);
  }

  startSystemIncidentMonitor(client, {
    adminRoleId: ADMIN_ROLE_ID,
    devRoleId: DEV_ROLE_ID,
  });

  if (INCIDENTS_WEBHOOK) {
    startIncidentMonitor({
      target: 'apiv1.travioafrica.com/health',
      env: {
        apiUrl: `${API_URL}/health`,
        publicUrl: PUBLIC_API_URL,
        databaseUrl: process.env.DATABASE_URL,
        redisUrl: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
        repoDir: process.env.REPO_DIR || '/home/deploy/Expedition-Go-Backend-v2',
        errorLog: process.env.API_ERROR_LOG || '/home/deploy/.pm2/logs/expedition-api-error.log',
        backupDir: BACKUP_DIR,
        sslHost: process.env.SSL_HOST || 'apiv1.travioafrica.com',
        sslAlertDays: process.env.SSL_ALERT_DAYS,
        oncallRoleId: process.env.DISCORD_ONCALL_ROLE_ID || '',
      },
      redis: getRedis(),
    });
  } else {
    console.warn('[bot] incident monitor disabled — DISCORD_WEBHOOK_INCIDENTS not set');
  }
});

// ── Approval handler (payouts + disputes) ──────────────────────────

async function performApproval(interaction, { type, action, id, outcome, resolution, reason }) {
  const secret = process.env.DISCORD_APPROVAL_SECRET;
  if (!secret) {
    return interaction.reply({ content: 'Bot approval secret is not configured.', ephemeral: true });
  }
  const body = { type, action, id, actorDiscordId: interaction.user.id, actorDiscordTag: interaction.user.tag };
  if (type === 'payout' && action === 'reject' && reason) body.reason = reason;
  if (type === 'dispute') {
    body.outcome = outcome;
    body.resolution = resolution;
  }
  const resp = await fetch(`${API_URL}/api/webhooks/discord/approvals`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
    body: JSON.stringify(body),
  });
  const data = await resp.json().catch(() => ({}));
  const done = resp.ok;
  let reply;
  if (done) {
    if (type === 'tour') {
      reply = `Tour update ${action === 'approve' ? 'approved' : 'rejected'} by <@${interaction.user.id}>.`;
    } else if (type === 'dispute') {
      reply = `Refund request ${id} ${outcome === 'CUSTOMER' ? 'approved' : 'denied'} by <@${interaction.user.id}>.`;
    } else {
      reply = `Payout request ${id} ${action}d by <@${interaction.user.id}>.`;
    }
    reply += (reason ? `\nReason: ${reason}` : '') + (resolution ? `\nResolution: ${resolution}` : '');
  } else {
    reply = `Action failed: ${data.message || resp.statusText}`;
  }
  if (interaction.deferred || interaction.replied) {
    await interaction.editReply({ content: reply });
  } else {
    await interaction.reply({ content: reply, ephemeral: true });
  }
  if (done) {
    await interaction.message?.edit({ components: [] }).catch(() => {});
  }
}

async function handleButton(interaction) {
  try {
    const [kind, action, id] = String(interaction.customId || '').split(':');
    if (kind !== 'pv' && kind !== 'dsp' && kind !== 'tour' && kind !== 'inc') return;

    const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
    if (!(await isAllowed(member))) {
      return interaction.reply({ content: 'You need the Admin role to approve.', ephemeral: true });
    }

    // Incident acknowledgement: claim an incident card so the team sees someone
    // owns it, and the Acknowledge button is removed from the card.
    if (kind === 'inc') {
      await interaction.deferReply({ ephemeral: true });
      await interaction.message
        ?.edit({
          content: `${interaction.message.content || ''}\n✅ Acknowledged by <@${interaction.user.id}> at ${new Date().toISOString()}`,
          components: [],
        })
        .catch(() => {});
      await interaction.editReply({ content: 'Acknowledged. The incident is now assigned to you.' });
      return;
    }

    // Tour update buttons: approve goes direct, reject needs reason modal
    if (kind === 'tour') {
      if (action === 'reject') {
        const modal = new ModalBuilder()
          .setCustomId(`tour:reject:${id}`)
          .setTitle('Reject tour update');
        const reasonInput = new TextInputBuilder()
          .setCustomId('reason')
          .setLabel('Rejection reason (shown to the supplier)')
          .setStyle(TextInputStyle.Paragraph)
          .setMaxLength(500)
          .setRequired(true);
        modal.addComponents(new ActionRowBuilder().addComponents(reasonInput));
        return interaction.showModal(modal);
      }
      await interaction.deferReply({ ephemeral: true });
      await performApproval(interaction, { type: 'tour', action, id });
      return;
    }

    // Dispute buttons: both approve and deny require a resolution modal
    if (kind === 'dsp') {
      const modal = new ModalBuilder()
        .setCustomId(`dsp:${action}:${id}`)
        .setTitle(action === 'approve' ? 'Approve refund' : 'Deny refund');
      const reasonInput = new TextInputBuilder()
        .setCustomId('resolution')
        .setLabel(action === 'approve' ? 'Refund amount & resolution note' : 'Denial reason (shown to supplier)')
        .setStyle(TextInputStyle.Paragraph)
        .setMaxLength(500)
        .setRequired(true);
      modal.addComponents(new ActionRowBuilder().addComponents(reasonInput));
      return interaction.showModal(modal);
    }

    // Payout reject: modal for reason
    if (action === 'reject') {
      const modal = new ModalBuilder()
        .setCustomId(`pv:reject:${id}`)
        .setTitle('Reject payout request');
      const reasonInput = new TextInputBuilder()
        .setCustomId('reason')
        .setLabel('Rejection reason (shown to the supplier)')
        .setStyle(TextInputStyle.Paragraph)
        .setMaxLength(500)
        .setRequired(true);
      modal.addComponents(new ActionRowBuilder().addComponents(reasonInput));
      return interaction.showModal(modal);
    }

    await interaction.deferReply({ ephemeral: true });
    await performApproval(interaction, { type: 'payout', action, id });
  } catch (e) {
    console.error('[bot] button error:', e.message);
    await interaction.reply({ content: `Error: ${e.message}`, ephemeral: true }).catch(() => {});
  }
}

async function handleModal(interaction) {
  try {
    const [kind, action, id] = String(interaction.customId || '').split(':');
    if (kind !== 'pv' && kind !== 'dsp' && kind !== 'tour') return;

    const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
    if (!(await isAllowed(member))) {
      return interaction.reply({ content: 'You need the Admin role to approve.', ephemeral: true });
    }

    const resolution = interaction.fields.getTextInputValue('resolution');

    if (kind === 'tour' && action === 'reject') {
      await interaction.deferReply({ ephemeral: true });
      await performApproval(interaction, { type: 'tour', action: 'reject', id, reason: resolution });
      return;
    }

    if (kind === 'dsp') {
      const outcome = action === 'approve' ? 'CUSTOMER' : 'SUPPLIER';
      await interaction.deferReply({ ephemeral: true });
      await performApproval(interaction, { type: 'dispute', action: 'resolve', id, outcome, resolution });
      return;
    }

    if (kind === 'pv' && action === 'reject') {
      await interaction.deferReply({ ephemeral: true });
      await performApproval(interaction, { type: 'payout', action: 'reject', id, reason: resolution });
      return;
    }
  } catch (e) {
    console.error('[bot] modal error:', e.message);
    await interaction.reply({ content: `Error: ${e.message}`, ephemeral: true }).catch(() => {});
  }
}

// ── Deterministic business-facts gates ─────────────────────────────────────
// Printed once at boot so an operator can tell from the log which fact paths
// are live in THIS process, without having to guess from a `.env` file that a
// different code path may or may not have read.
//
// This runs at module load, which is after `require('dotenv').config()` on line
// 3, so what is printed is exactly what answerQuestion will use for every
// question. The gates themselves read process.env per question (not at
// require-time), so a later edit to .env still needs a restart to show up here.
const { factsEnabled, factsCacheEnabled, factsTemplateEnabled } = require('./factRouter');
console.log(
  `[facts] enabled=${factsEnabled()} cache=${factsCacheEnabled()} template=${factsTemplateEnabled()} ` +
    '(AI_FACTS_ENABLED / AI_FACTS_CACHE_ENABLED / AI_FACTS_TEMPLATE_ENABLED)',
);

// ── Dedicated AI channel (messageCreate) ─────────────────────────────
if (AI_CHANNEL_ID) {
  console.log(`[bot] plain-text questions enabled in channel ${AI_CHANNEL_ID}`);
} else {
  // Without this the bot looks broken: it logs in fine and registers its slash
  // commands, but ignores every typed question. Make the cause obvious.
  console.warn(
    '[bot] DISCORD_AI_CHANNEL_ID is not set — plain-text questions are DISABLED. ' +
      'Set it to the channel id to enable the conversational bot.'
  );
}

if (AI_CHANNEL_ID) {
  client.on('messageCreate', async (message) => {
    // Only respond in the dedicated channel, ignore bots/self
    if (message.channel.id !== AI_CHANNEL_ID) return;
    if (message.author.bot) return;

    const member = await message.guild?.members.fetch(message.author.id).catch(() => null);
    if (!(await isAllowed(member))) {
      // Say so instead of ignoring them, so a permission problem never looks
      // like a broken bot.
      await message
        .reply('You need the Admin role (or be the server owner) to ask me questions.')
        .catch(() => {});
      return;
    }

    const prompt = message.content.trim();
    if (!prompt) return;

    try {
      // Keep the typing indicator alive — Discord hides it after ~10s.
      await message.channel.sendTyping();
      const typingTimer = setInterval(() => message.channel.sendTyping().catch(() => {}), 9000);
      const stopTyping = () => clearInterval(typingTimer);
      let reply;
      try {
        reply = await answerConversational(prompt, message.author.id);
      } finally {
        stopTyping();
      }
      if (reply.busy) {
        await message.reply('Still working on the previous question — one moment.');
        return;
      }
      await message.reply(reply.text);
    } catch (e) {
      console.error('[ai channel] error:', e.message);
      await message.reply(`AI error: ${e.message.slice(0, 500)}`).catch(() => {});
    }
  });
}

client.on('interactionCreate', async (interaction) => {
  if (interaction.isButton()) {
    // System-error cards own their own claim/resolve/ignore actions.
    if (await handleIncidentButton(interaction, { adminRoleId: ADMIN_ROLE_ID, devRoleId: DEV_ROLE_ID })) return;
    return handleButton(interaction);
  }
  if (interaction.isModalSubmit()) {
    if (await handleIncidentModal(interaction)) return;
    return handleModal(interaction);
  }
  if (interaction.isUserSelectMenu && interaction.isUserSelectMenu()) {
    if (await handleIncidentSelect(interaction)) return;
    return;
  }
  if (!interaction.isChatInputCommand()) return;
  try {
    const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
    if (!(await isAllowed(member))) {
      return interaction.reply({ content: 'You need the Admin role to use this bot.', ephemeral: true });
    }
    await interaction.deferReply();

    switch (interaction.commandName) {
      case 'health': {
        let text;
        try {
          const { code, body } = httpGet(`${API_URL}/health`);
          text =
            code === '200'
              ? `API healthy\n\`\`\`${body}\`\`\``
              : `API returned HTTP ${code}: ${body.slice(0, 500)}`;
        } catch (e) {
          text = `API unreachable: ${e.message}`;
        }
        await interaction.editReply(text);
        break;
      }

      case 'backup': {
        const b = latestBackup();
        if (!b) return interaction.editReply('No backup files found.');
        const lastLog = sh(`grep 'Backup complete' /var/log/travio-backup.log | tail -1`) || 'n/a';
        await interaction.editReply(
          `**Latest backup**\n${b.file}\nSize: ${(b.size / 1048576).toFixed(1)} MB · Age: ${b.ageH}h\nLast success: ${lastLog}`
        );
        break;
      }

      case 'uptime': {
        await interaction.editReply(`\`\`\`${sh('uptime')}\`\`\``);
        break;
      }

      case 'disk': {
        await interaction.editReply(`\`\`\`${sh('df -h / | tail -1')}\`\`\``);
        break;
      }

      case 'bookings': {
        const range = interaction.options.getString('range') || 'today';
        let sql, label;
        if (range === 'week') {
          sql = `SELECT count(*)::int, coalesce(sum("total"),0)::float FROM "Booking" WHERE "createdAt" >= now() - interval '7 days' AND "isSimulated" = false`;
          label = 'last 7 days';
        } else {
          sql = `SELECT count(*)::int, coalesce(sum("total"),0)::float FROM "Booking" WHERE "createdAt" >= date_trunc('day', now()) AND "isSimulated" = false`;
          label = 'today';
        }
        const r = await pg.query(sql).catch(() => null);
        if (!r) return interaction.editReply('Could not query bookings (DB error).');
        const count = r.rows[0].count;
        const total = r.rows[0].sum.toFixed(2);
        await interaction.editReply(`Bookings ${label}: **${count}** · Total: **${total}**`);
        break;
      }

      case 'digest': {
        try {
          const digest = await buildDigestMessage();
          const embed = new EmbedBuilder()
            .setTitle(digest.title)
            .setColor(digest.color || 0x00bcd4)
            .setDescription(digest.description)
            .addFields(digest.fields || []);
          await interaction.editReply({ embeds: [embed] });
        } catch (e) {
          console.error('[digest] error:', e.message);
          await interaction.editReply(`Digest error: ${e.message.slice(0, 500)}`);
        }
        break;
      }

      case 'status': {
        let healthText = 'unknown';
        try {
          const { code } = httpGet(`${API_URL}/health`);
          healthText = code === '200' ? 'UP (db + redis healthy)' : `DOWN (HTTP ${code})`;
        } catch {
          healthText = 'UNREACHABLE';
        }
        const b = latestBackup();
        const backupText = b
          ? `${(b.size / 1048576).toFixed(1)} MB · ${b.ageH}h old`
          : 'no backup';
        const disk = sh('df -h / | tail -1 | awk \'{print $3 " used of " $2 " (" $5 ")"}\'');
        const load = sh('cut -d\' \' -f1 /proc/loadavg');
        const uptime = sh('uptime -p').replace('up ', '');
        let bookings = 'n/a';
        const r = await pg
          .query(
            `SELECT count(*)::int FROM "Booking" WHERE "createdAt" >= date_trunc('day', now()) AND "isSimulated" = false`
          )
          .catch(() => null);
        if (r) bookings = String(r.rows[0].count);
        const embed = new EmbedBuilder()
          .setTitle('TravioAfrica Ops Status')
          .setColor(healthText.startsWith('UP') ? 0x00ff88 : 0xff5555)
          .addFields(
            { name: 'API', value: healthText, inline: true },
            { name: 'Bookings today', value: bookings, inline: true },
            { name: 'Load (1m)', value: load, inline: true },
            { name: 'Uptime', value: uptime, inline: true },
            { name: 'Latest backup', value: backupText, inline: false },
            { name: 'Disk /', value: disk, inline: false }
          );
        await interaction.editReply({ embeds: [embed] });
        break;
      }

      case 'revenue': {
        const range = interaction.options.getString('range') || 'today';
        let interval, label;
        if (range === 'month') {
          interval = "interval '30 days'";
          label = 'last 30 days';
        } else if (range === 'week') {
          interval = "interval '7 days'";
          label = 'last 7 days';
        } else {
          interval = "interval '1 day'";
          label = 'today';
        }
        const r = await pg
          .query(
            `SELECT count(*)::int as bookings,
                    coalesce(sum("grossAmount"),0)::float as revenue,
                    coalesce(sum("platformCommission"),0)::float as commission,
                    coalesce(sum("supplierPayout"),0)::float as supplier_total
             FROM "Booking"
             WHERE "createdAt" >= date_trunc('day', now()) - ${interval}
               AND "status" = 'CONFIRMED' AND "isSimulated" = false`
          )
          .catch(() => null);
        if (!r) return interaction.editReply('Could not query revenue (DB error).');
        const { bookings, revenue, commission, supplier_total } = r.rows[0];
        const embed = new EmbedBuilder()
          .setTitle(`Revenue — ${label}`)
          .setColor(0x00bcd4)
          .addFields(
            { name: 'Bookings', value: String(bookings), inline: true },
            { name: 'Revenue', value: `$${revenue.toFixed(2)}`, inline: true },
            { name: 'Commission', value: `$${commission.toFixed(2)}`, inline: true },
            { name: 'Supplier payouts', value: `$${supplier_total.toFixed(2)}`, inline: true }
          );
        await interaction.editReply({ embeds: [embed] });
        break;
      }

      case 'payouts': {
        const r = await pg
          .query(
            `SELECT count(*)::int as pending,
                    coalesce(sum(amount),0)::float as total,
                    currency
             FROM "PayoutRequest"
             WHERE status IN ('PROCESSING','APPROVED')
             GROUP BY currency`
          )
          .catch(() => null);
        if (!r || r.rows.length === 0) {
          return interaction.editReply('No pending payout requests.');
        }
        const lines = r.rows.map((row) => `${row.currency} **${row.total.toFixed(2)}** (${row.pending} requests)`);
        await interaction.editReply(`**Pending payouts**\n${lines.join('\n')}`);
        break;
      }

      case 'disputes': {
        const r = await pg
          .query(
            `SELECT d."disputeNumber", d.reason, d.status,
                    b."bookingNumber", b."grossAmount", b.currency,
                    t.title as "tourTitle"
             FROM "Dispute" d
             JOIN "Booking" b ON b.id = d."bookingId"
             JOIN "Tour" t ON t.id = b."tourId"
             WHERE d.status IN ('OPEN','UNDER_REVIEW')
             ORDER BY d."createdAt" DESC
             LIMIT 10`
          )
          .catch(() => null);
        if (!r || r.rows.length === 0) {
          return interaction.editReply('No open refund requests.');
        }
        const fields = r.rows.map((d) => ({
          name: d.disputeNumber,
          value: `${d.tourTitle} · ${d.currency} ${parseFloat(d.grossAmount).toFixed(2)} · ${d.reason.replace(/_/g, ' ')}`,
          inline: false,
        }));
        const count = await pg.query(`SELECT count(*)::int FROM "Dispute" WHERE status IN ('OPEN','UNDER_REVIEW')`).catch(() => null);
        const total = count?.rows?.[0]?.count || r.rows.length;
        const embed = new EmbedBuilder()
          .setTitle(`Open refund requests (${total})`)
          .setColor(0xffaa00)
          .addFields(fields);
        await interaction.editReply({ embeds: [embed] });
        break;
      }

      case 'signups': {
        const range = interaction.options.getString('range') || 'today';
        let interval, label;
        if (range === 'week') {
          interval = "interval '7 days'";
          label = 'last 7 days';
        } else {
          interval = "interval '1 day'";
          label = 'today';
        }
        const [users, suppliers] = await Promise.all([
          pg.query(
            `SELECT count(*)::int FROM "User" WHERE "createdAt" >= date_trunc('day', now()) - ${interval}`
          ).catch(() => null),
          pg.query(
            `SELECT count(*)::int FROM "SupplierProfile" WHERE "createdAt" >= date_trunc('day', now()) - ${interval}`
          ).catch(() => null),
        ]);
        const userCount = users?.rows?.[0]?.count ?? 'n/a';
        const supplierCount = suppliers?.rows?.[0]?.count ?? 'n/a';
        await interaction.editReply(`Signups ${label}: **${userCount}** users · **${supplierCount}** suppliers`);
        break;
      }

      case 'cert': {
        try {
          const out = sh(`echo | openssl s_client -servername apiv1.travioafrica.com -connect apiv1.travioafrica.com:443 2>/dev/null | openssl x509 -noout -dates 2>/dev/null`);
          const notAfter = out.match(/notAfter=(.+)/)?.[1];
          if (!notAfter) throw new Error('Could not parse cert dates');
          const expiry = new Date(notAfter);
          const daysLeft = Math.round((expiry.getTime() - Date.now()) / 86400000);
          const color = daysLeft > 30 ? 0x00ff88 : daysLeft > 7 ? 0xffaa00 : 0xff4444;
          const embed = new EmbedBuilder()
            .setTitle('SSL Certificate')
            .setColor(color)
            .addFields(
              { name: 'Domain', value: 'apiv1.travioafrica.com', inline: true },
              { name: 'Expires', value: expiry.toLocaleDateString(), inline: true },
              { name: 'Days left', value: String(daysLeft), inline: true }
            );
          await interaction.editReply({ embeds: [embed] });
        } catch (e) {
          await interaction.editReply(`Cert check failed: ${e.message}`);
        }
        break;
      }

      case 'queue': {
        const r = getRedis();
        if (!r) {
          await interaction.editReply('Redis not available — /queue requires REDIS_URL in bot .env');
          break;
        }
        const queues = [
          'communications-emails',
          'communications-notifications',
          'webhook-retry',
          'platform-stripe',
          'analytics-events',
          'analytics-aggregations',
          'system-cleanup',
          'content-sync',
          'homepage-precompute',
          'ai-scoring',
        ];
        const results = [];
        for (const q of queues) {
          try {
            const counts = await r.multi()
              .llen(`bull:${q}:waiting`)
              .llen(`bull:${q}:active`)
              .llen(`bull:${q}:delayed`)
              .exec();
            const waiting = counts[0][1] || 0;
            const active = counts[1][1] || 0;
            const delayed = counts[2][1] || 0;
            const total = waiting + active + delayed;
            if (total > 0) {
              results.push(`${q}: **${total}** (waiting: ${waiting}, active: ${active}, delayed: ${delayed})`);
            }
          } catch {
            // queue doesn't exist or connection issue — skip
          }
        }
        const embed = new EmbedBuilder()
          .setTitle('BullMQ Queue Backlog')
          .setColor(results.length > 0 ? 0xffaa00 : 0x00ff88)
          .setDescription(results.length > 0 ? results.join('\n') : 'All queues clear');
        await interaction.editReply({ embeds: [embed] });
        break;
      }

      case 'ask': {
        if (!process.env.MIMO_API_KEY) {
          await interaction.editReply('MIMO_API_KEY is not configured on the bot.');
          break;
        }
        const question = interaction.options.getString('question');
        const askStart = Date.now();
        try {
          const history = await getHistory(interaction.user.id);
          const historyText = history.length
            ? history.map((t) => `${t.role}: ${t.content}`).join('\n')
            : '';

          await pushTurn(interaction.user.id, 'user', question);

          const { final, sqlLogs, rowCount, cached } = await answerQuestion({
            question,
            userId: interaction.user.id,
            historyText,
            history,
            pg,
            callMimo,
            cache: buildAnswerCache(),
          });
          const embed = new EmbedBuilder()
            .setTitle('Query Result')
            .setColor(0x00bcd4)
            .setDescription(final.slice(0, 4000));
          await interaction.editReply({ embeds: [embed] });
          console.log(`[ask] ts=${new Date().toISOString()} user=${interaction.user.id} question="${question}" sql=${JSON.stringify(sqlLogs)} rows=${rowCount} cached=${!!cached} totalMs=${Date.now() - askStart}`);
          await pushTurn(interaction.user.id, 'assistant', final);
        } catch (e) {
          console.error('[ask] error:', e.message);
          await interaction.editReply(`AI error: ${e.message.slice(0, 500)}`);
        }
        break;
      }

      case 'chat': {
        if (!process.env.MIMO_API_KEY) {
          await interaction.editReply('MIMO_API_KEY is not configured on the bot.');
          break;
        }
        const prompt = interaction.options.getString('question');
        try {
          const reply = await answerConversational(prompt, interaction.user.id);
          if (reply.busy) {
            await interaction.editReply('Still working on the previous question — one moment.');
            break;
          }
          await interaction.editReply(reply.text);
        } catch (e) {
          console.error('[chat] error:', e.message);
          await interaction.editReply(`AI error: ${e.message.slice(0, 500)}`);
        }
        break;
      }
    }
  } catch (e) {
    console.error('[bot] error handling interaction:', e.message);
    await interaction.editReply({ content: `Error: ${e.message}` }).catch(() => {});
  }
});

client.login(TOKEN).catch((e) => {
  console.error('[bot] login failed:', e.message);
  process.exit(1);
});
