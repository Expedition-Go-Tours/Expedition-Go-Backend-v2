#!/usr/bin/env node
/**
 * Add (or show) the notification categories a supplier team role subscribes to.
 *
 * A custom role's `notificationCategories` is the filter that decides which
 * notifications reach its members' bells: `fanOutToTeamMembers` copies an
 * operational notification to every accepted member whose role covers its
 * category. A role that ticks "bookings" and "cancellations" but not
 * "payments" therefore never sees a declined card — which is exactly how a
 * customer-service team came to miss payment-failure alerts while still
 * receiving cancellations.
 *
 * This is tenant configuration, not schema, so it is a script rather than a
 * migration: it changes what one business chose to subscribe to, and should be
 * re-runnable without a deploy.
 *
 * Usage:
 *   node scripts/grant-team-role-category.cjs \
 *     --supplier ops@example.com --role secretary --add payments     # dry run
 *   node scripts/grant-team-role-category.cjs \
 *     --supplier ops@example.com --role secretary --add payments --apply
 *
 * `--role` matches the slug first, then the name (case-insensitive).
 * Exit codes: 0 ok, 1 bad arguments / unknown role / unknown category.
 */

require('dotenv').config({ path: './.env' });

const prisma = require('../src/core/services/prismaClient');
const { NOTIFICATION_CATEGORY_KEYS } = require('../config/permissions');

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? null : process.argv[i + 1];
}

const APPLY = process.argv.includes('--apply');
const supplierEmail = (arg('supplier') || '').trim().toLowerCase();
const roleName = (arg('role') || '').trim();
const add = (arg('add') || '').split(',').map((s) => s.trim()).filter(Boolean);

function fail(message) {
  console.error(message);
  process.exit(1);
}

async function main() {
  if (!supplierEmail) fail('Missing --supplier <email>.');
  if (!roleName) fail('Missing --role <slug-or-name>.');
  if (add.length === 0) fail('Missing --add <category[,category]>.');
  const unknown = add.filter((c) => !NOTIFICATION_CATEGORY_KEYS.includes(c));
  if (unknown.length > 0) {
    fail(`Unknown categor${unknown.length === 1 ? 'y' : 'ies'}: ${unknown.join(', ')}.
Valid: ${NOTIFICATION_CATEGORY_KEYS.join(', ')}`);
  }

  const supplier = await prisma.user.findUnique({
    where: { email: supplierEmail },
    select: { id: true, email: true, name: true },
  });
  if (!supplier) fail(`No user with email ${supplierEmail}.`);

  const roles = await prisma.teamRole.findMany({
    where: { supplierId: supplier.id, isArchived: false },
    select: { id: true, name: true, slug: true, notificationCategories: true, members: { select: { memberId: true } } },
  });
  const role = roles.find((r) => r.slug === roleName)
    || roles.find((r) => r.name.toLowerCase() === roleName.toLowerCase());
  if (!role) {
    fail(`No active role "${roleName}" for ${supplier.email}. Have: ${roles.map((r) => r.slug || r.name).join(', ') || '(none)'}`);
  }

  const before = role.notificationCategories || [];
  const after = [...new Set([...before, ...add])];
  const added = after.filter((c) => !before.includes(c));

  console.log(`Supplier : ${supplier.name || '—'} <${supplier.email}>`);
  console.log(`Role     : ${role.name} (${role.slug}) — ${role.members.length} member(s)`);
  console.log(`Before   : ${before.length ? before.join(', ') : '(none — receives every category)'}`);
  console.log(`After    : ${after.join(', ')}`);

  if (before.length === 0) {
    console.log('\nNote: an empty list already means "no filter", so this role was receiving');
    console.log('every category. Setting a non-empty list will NARROW what it receives.');
  }

  if (added.length === 0) {
    console.log('\nNothing to add — already subscribed.');
    return;
  }

  if (!APPLY) {
    console.log('\nDry run. Re-run with --apply to write.');
    return;
  }

  await prisma.teamRole.update({
    where: { id: role.id },
    data: { notificationCategories: after },
  });
  console.log(`\nUpdated. Added: ${added.join(', ')}`);
}

main()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
