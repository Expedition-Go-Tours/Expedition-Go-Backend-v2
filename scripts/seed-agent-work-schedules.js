/* eslint-disable no-console */
/**
 * Seed the weekly working hours for the current client relations agents.
 *
 *   node scripts/seed-agent-work-schedules.js
 *
 * Idempotent (upsert by agentUid). Times are local wall-clock in Africa/Accra.
 * A sale recorded inside these hours records normally; outside them it is
 * still accepted but waits for manager approval.
 */
require('dotenv').config();

const prisma = require('../src/core/services/prismaClient');

const TIMEZONE = 'Africa/Accra';

const SCHEDULES = [
  {
    uid: 'lvyi5Ea3FGfSk92GgOaDRhQ3OIN2',
    name: 'Florence Acheampong',
    days: {
      mon: [{ start: '15:15', end: '21:30' }],
      tue: [],
      wed: [{ start: '15:15', end: '21:30' }],
      thu: [{ start: '09:00', end: '21:30' }],
      fri: [],
      sat: [],
      sun: [{ start: '06:00', end: '21:00' }],
    },
  },
  {
    uid: 'B1kLH2BcfXcnvGa5BSgiNVsRcl53',
    name: 'Francisca Isabella Sagoe',
    days: {
      mon: [{ start: '08:00', end: '15:15' }],
      tue: [{ start: '08:00', end: '16:30' }],
      wed: [{ start: '08:00', end: '15:15' }],
      thu: [],
      fri: [{ start: '08:00', end: '16:30' }],
      sat: [{ start: '08:00', end: '16:30' }],
      sun: [],
    },
  },
  {
    uid: 'lZF3FyKt1qQTCJxr4gJxYA9j0xD3',
    name: 'Emmanuella Lovelace Ayansu',
    days: {
      mon: [{ start: '04:30', end: '08:00' }],
      tue: [
        { start: '04:30', end: '08:00' },
        { start: '16:30', end: '22:00' },
      ],
      wed: [{ start: '04:30', end: '08:00' }],
      thu: [{ start: '04:30', end: '09:00' }],
      fri: [
        { start: '04:30', end: '08:00' },
        { start: '16:30', end: '22:00' },
      ],
      sat: [
        { start: '04:30', end: '08:00' },
        { start: '16:30', end: '22:00' },
      ],
      sun: [],
    },
  },
];

async function main() {
  for (const agent of SCHEDULES) {
    const schedule = await prisma.agentWorkSchedule.upsert({
      where: { agentUid: agent.uid },
      update: { enabled: true, timezone: TIMEZONE, days: agent.days },
      create: {
        agentUid: agent.uid,
        enabled: true,
        timezone: TIMEZONE,
        days: agent.days,
      },
    });
    const shifts = Object.values(agent.days).reduce((sum, ranges) => sum + ranges.length, 0);
    console.log(
      `seeded ${agent.name} (${agent.uid}): enabled=${schedule.enabled} tz=${schedule.timezone} shifts=${shifts}`,
    );
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
