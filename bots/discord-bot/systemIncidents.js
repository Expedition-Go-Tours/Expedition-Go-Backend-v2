/**
 * System-error incident interactions for the ops bot.
 *
 * The card is posted by the API (as this bot, via systemErrorCard) so a
 * webhook cannot own it. This module handles the buttons/modals and keeps the
 * same card updated:
 *
 *   Claim    — anyone with the dev role (or an admin) becomes the owner.
 *   Resolve  — only the owner or an admin; asks for a one-line cause.
 *   Ignore   — admins only; silences the incident for 7 days.
 *   Reassign — admins only; hands ownership to another member.
 *
 * Manual-only by design: nothing resolves itself. A recurrence reopens the row
 * and the original card, keeping the previous owner for context.
 */

const {
  claim,
  release,
  resolve,
  ignore,
  reopen,
  get,
} = require('../../src/core/services/systemErrorWorkflow');
const { upsertCard, archiveThread } = require('../../src/core/services/systemErrorCard');
const prisma = require('../../src/core/services/prismaClient');

const SWEEP_INTERVAL_MS = 30 * 1000;

function memberHas(member, roleId) {
  if (!member || !roleId) return false;
  if (member.id === member.guild.ownerId) return true;
  return member.roles.cache.has(roleId);
}

function permissions(member, config) {
  const admin = memberHas(member, config.adminRoleId);
  const dev = admin || memberHas(member, config.devRoleId);
  return { admin, dev };
}

function actorOf(interaction, admin) {
  return {
    discordId: interaction.user.id,
    name: interaction.member?.displayName || interaction.user.username || interaction.user.id,
    admin,
  };
}

async function editCard(id) {
  const incident = await get(id);
  if (incident) await upsertCard(incident);
  return incident;
}

async function handleIncidentButton(interaction, config) {
  const [kind, action, id] = String(interaction.customId || '').split(':');
  if (kind !== 'inc' || !id) return false;

  const member = interaction.member || (await interaction.guild.members.fetch(interaction.user.id).catch(() => null));
  const { admin, dev } = permissions(member, config);

  if (action === 'claim') {
    if (!dev) {
      await interaction.reply({ content: 'You need the dev role to claim an incident.', ephemeral: true });
      return true;
    }
    await interaction.deferReply({ ephemeral: true });
    const result = await claim(id, actorOf(interaction, admin));
    if (!result.ok) {
      const who = result.claimedByName ? ` — currently claimed by ${result.claimedByName}` : '';
      await interaction.editReply(`Could not claim: ${result.reason}${who}.`);
      return true;
    }
    await editCard(id);
    await interaction.editReply(
      result.incident.claimedByDiscordId === interaction.user.id
        ? 'Claimed. You are the owner; resolve it or reassign when someone else takes over.'
        : 'Updated.',
    );
    return true;
  }

  if (action === 'resolve') {
    const incident = await get(id);
    if (!incident) {
      await interaction.reply({ content: 'Incident not found.', ephemeral: true });
      return true;
    }
    const isOwner = incident.claimedByDiscordId === interaction.user.id;
    if (!admin && !isOwner) {
      const who = incident.claimedByName ? `Claimed by ${incident.claimedByName}.` : 'No one has claimed it yet.';
      await interaction.reply({
        content: `${who} ${admin ? '' : 'Only the owner or an admin can resolve it.'}`.trim(),
        ephemeral: true,
      });
      return true;
    }

    const { ModalBuilder, TextInputBuilder, TextInputStyle, ActionRowBuilder } = require('discord.js');
    const modal = new ModalBuilder()
      .setCustomId(`inc:resolve-modal:${id}`)
      .setTitle('Resolve incident');
    const note = new TextInputBuilder()
      .setCustomId('resolution')
      .setLabel('What fixed it? (one line)')
      .setStyle(TextInputStyle.Short)
      .setMaxLength(500)
      .setRequired(false);
    modal.addComponents(new ActionRowBuilder().addComponents(note));
    await interaction.showModal(modal);
    return true;
  }

  if (action === 'ignore') {
    if (!admin) {
      await interaction.reply({ content: 'Only an admin can ignore an incident.', ephemeral: true });
      return true;
    }
    await interaction.deferReply({ ephemeral: true });
    const result = await ignore(id, actorOf(interaction, true));
    if (!result.ok) {
      await interaction.editReply(`Could not ignore: ${result.reason}.`);
      return true;
    }
    await editCard(id);
    await archiveThread(result.incident, true);
    await interaction.editReply('Ignored for 7 days. It reopens by itself if it happens again.');
    return true;
  }

  // Legacy callback from before the workflow existed: acknowledge only.
  if (action === 'ack') {
    await interaction.reply({ content: 'This card is from an older incident. Use Claim / Resolve.', ephemeral: true });
    return true;
  }

  return false;
}

async function handleIncidentModal(interaction) {
  const [kind, action, id] = String(interaction.customId || '').split(':');
  if (kind !== 'inc' || action !== 'resolve-modal' || !id) return false;

  const member = interaction.member || (await interaction.guild.members.fetch(interaction.user.id).catch(() => null));
  const config = interaction.client.__incidentConfig || {};
  const { admin } = permissions(member, config);
  const note = interaction.fields.getTextInputValue('resolution');
  const result = await resolve(id, actorOf(interaction, admin), note);

  if (!result.ok) {
    await interaction.reply({
      content: result.reason === 'not_owner'
        ? `Only ${result.claimedByName || 'the owner'} or an admin can resolve this.`
        : `Could not resolve: ${result.reason}.`,
      ephemeral: true,
    });
    return true;
  }

  await editCard(id);
  await archiveThread(result.incident, true);
  await interaction.reply({ content: 'Resolved. The card is updated and the thread is archived.', ephemeral: true });
  return true;
}

async function handleIncidentSelect(interaction) {
  const [kind, action, id] = String(interaction.customId || '').split(':');
  if (kind !== 'inc' || action !== 'reassign' || !id) return false;

  const member = interaction.member || (await interaction.guild.members.fetch(interaction.user.id).catch(() => null));
  const config = interaction.client.__incidentConfig || {};
  if (!permissions(member, config).admin) {
    await interaction.reply({ content: 'Only an admin can reassign an incident.', ephemeral: true });
    return true;
  }

  const target = interaction.users?.first();
  if (!target) {
    await interaction.reply({ content: 'Pick a member to reassign to.', ephemeral: true });
    return true;
  }

  const targetMember = await interaction.guild.members.fetch(target.id).catch(() => null);
  const result = await claim(id, {
    discordId: target.id,
    name: targetMember?.displayName || target.username || target.id,
    admin: false,
  });
  if (!result.ok) {
    await interaction.reply({ content: `Could not reassign: ${result.reason}.`, ephemeral: true });
    return true;
  }
  await editCard(id);
  await interaction.reply({ content: `Reassigned to <@${target.id}>.`, ephemeral: true });
  return true;
}

/** Adopt open incidents without a card, and expire ignored windows. */
async function sweep(client) {
  try {
    const missing = await prisma.systemError.findMany({
      where: { status: 'open', discordMessageId: null },
      orderBy: { lastSeenAt: 'asc' },
      take: 10,
    });
    for (const incident of missing) await upsertCard(incident);

    const expired = await prisma.systemError.findMany({
      where: { status: 'ignored', ignoredUntil: { lt: new Date() } },
      take: 20,
    });
    for (const incident of expired) {
      const { incident: row } = await reopen(incident.id, 'ignore_expired');
      if (row) await upsertCard(row);
    }
  } catch (err) {
    console.error('[incidents] sweep failed:', err.message);
  }
}

function startSystemIncidentMonitor(client, config) {
  client.__incidentConfig = config;
  // One pass at boot adopts incidents created while the bot was down.
  setTimeout(() => sweep(client), 5000).unref?.();
  const timer = setInterval(() => sweep(client), SWEEP_INTERVAL_MS);
  timer.unref?.();
  console.log('[incidents] system-error card monitor started');
  return () => clearInterval(timer);
}

module.exports = {
  handleIncidentButton,
  handleIncidentModal,
  handleIncidentSelect,
  startSystemIncidentMonitor,
  sweep,
};
