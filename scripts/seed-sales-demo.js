/* eslint-disable no-console */
/**
 * Demo data for the sales app. Everything it creates is identifiable by the
 * `seed-` agent uids and the `SEED-DEMO-` booking numbers, so
 * `clear-sales-demo.js` can remove it without touching real rows.
 *
 *   node scripts/seed-sales-demo.js
 *
 * Bookings are created as simulated records, so no real booking is touched and
 * no real reference becomes unavailable to the desk.
 */
require('dotenv').config();

const prisma = require('../src/core/services/prismaClient');

const AGENTS = [
  { uid: 'seed-1', name: 'Ama Mensah' },
  { uid: 'seed-2', name: 'Kojo Owusu' },
  { uid: 'seed-3', name: 'Efua Boateng' },
  { uid: 'seed-4', name: 'Yaw Antwi' },
  { uid: 'seed-5', name: 'Akosua Danso' },
];

const CUSTOMERS = [
  'Rosemarie Cecogo',
  'Daniel Appiah',
  'Sarah Mitchell',
  'Kofi Asante',
  'Lena Hoffmann',
  'Michael Tan',
  'Abena Osei',
  'James Carter',
  'Nadia Rahman',
  'Peter Mensah',
  'Chloe Dubois',
  'Ibrahim Musa',
  'Grace Addo',
  'Tom Becker',
  'Linda Park',
  'Samuel Tetteh',
];

/** status/payment/refund combinations exercise every commission state. */
const SHAPES = [
  { status: 'COMPLETED', payment: 'SUCCEEDED', refundStatus: null, refund: 0 },
  { status: 'CONFIRMED', payment: 'SUCCEEDED', refundStatus: null, refund: 0 },
  { status: 'COMPLETED', payment: 'SUCCEEDED', refundStatus: null, refund: 0 },
  { status: 'REFUNDED', payment: 'REFUNDED', refundStatus: 'SUCCEEDED', refund: 1 },
  { status: 'REFUNDED', payment: 'REFUNDED', refundStatus: 'SUCCEEDED', refund: 0.5 },
  { status: 'CANCELLED', payment: 'SUCCEEDED', refundStatus: 'PENDING', refund: 1 },
  { status: 'CONFIRMED', payment: 'PENDING', refundStatus: null, refund: 0 },
  { status: 'NO_SHOW', payment: 'SUCCEEDED', refundStatus: null, refund: 0 },
  { status: 'COMPLETED', payment: 'SUCCEEDED', refundStatus: null, refund: 0 },
];

function daysAgo(n) {
  const date = new Date();
  date.setDate(date.getDate() - n);
  date.setHours(10, 0, 0, 0);
  return date;
}

function dateOnly(date) {
  return new Date(`${date.toISOString().slice(0, 10)}T00:00:00.000Z`);
}

async function main() {
  const tour = await prisma.tour.findFirst({
    where: { status: 'ACTIVE' },
    select: { id: true, title: true },
    orderBy: { createdAt: 'desc' },
  });
  if (!tour) throw new Error('No active tour to attach demo bookings to.');

  // Idempotent: clear previous demo rows first.
  await prisma.sale.deleteMany({ where: { agentUid: { startsWith: 'seed-' } } });
  await prisma.commissionPayout.deleteMany({ where: { agentUid: { startsWith: 'seed-' } } });
  await prisma.booking.deleteMany({ where: { bookingNumber: { startsWith: 'SEED-DEMO-' } } });

  const plan = [];
  for (let i = 0; i < 18; i += 1) {
    const agent = AGENTS[i % AGENTS.length];
    const shape = SHAPES[i % SHAPES.length];
    const amount = 45 + ((i * 37) % 380);
    const commissionRate = i % 7 === 6 ? null : [0.03, 0.05, 0.06, 0.08][i % 4];
    plan.push({
      i,
      agent,
      shape,
      amount,
      commissionRate,
      customer: CUSTOMERS[i % CUSTOMERS.length],
      daysAgo: 3 + i * 3,
      voided: i === 15,
      link: i % 3 === 0 ? `https://buy.stripe.com/test_demo_${i}` : null,
    });
  }

  for (const row of plan) {
    const createdAt = daysAgo(row.daysAgo);
    const bookingNumber = `SEED-DEMO-${String(row.i + 1).padStart(3, '0')}`;
    const refundAmount =
      row.shape.refund === 0
        ? null
        : (row.amount * row.shape.refund).toFixed(2);
    const paid = ['SUCCEEDED', 'REFUNDED'].includes(row.shape.payment);
    const commission =
      row.commissionRate == null
        ? null
        : Number((row.amount * row.commissionRate).toFixed(2));

    const booking = await prisma.booking.create({
      data: {
        bookingNumber,
        tourId: tour.id,
        travelers: [{ name: row.customer, ageGroup: 'ADULT' }],
        travelDate: daysAgo(row.daysAgo - 14),
        subtotal: row.amount,
        grossAmount: row.amount,
        currency: 'USD',
        commissionRate: 0.15,
        platformCommission: Number((row.amount * 0.15).toFixed(2)),
        supplierPayout: Number((row.amount * 0.85).toFixed(2)),
        status: row.shape.status,
        paymentStatus: row.shape.payment,
        paymentProvider: 'STRIPE',
        paidAt: paid ? createdAt : null,
        source: row.i % 2 === 0 ? 'EXPEDITION' : 'GHANA',
        origin: 'MARKETPLACE',
        isSimulated: true,
        leadTravelerName: row.customer,
        cancellationReason: row.shape.status === 'CANCELLED' ? 'CUSTOMER_REQUESTED' : null,
        cancelledAt: row.shape.status === 'CANCELLED' ? createdAt : null,
        refundStatus: row.shape.refundStatus,
        refundAmount,
        createdAt,
        updatedAt: createdAt,
      },
    });

    await prisma.sale.create({
      data: {
        bookingId: booking.id,
        agentUid: row.agent.uid,
        agentName: row.agent.name,
        recordedByUid: row.agent.uid,
        bookingNumber,
        bookingSource: row.i % 2 === 0 ? 'EXPEDITION' : 'GHANA',
        customerName: row.customer,
        tourTitle: tour.title,
        tourType: 'Day tour',
        bookingDate: dateOnly(createdAt),
        activityDate: dateOnly(daysAgo(row.daysAgo - 14)),
        amountUsd: row.amount,
        bookingAmountUsd: row.amount,
        bookingCurrency: 'USD',
        paymentLink: row.link,
        paymentLinkSource: row.link ? 'MANUAL' : null,
        paymentLinkSentAt: row.link ? createdAt : null,
        commissionRate: row.commissionRate,
        commissionBaseUsd: row.commissionRate == null ? null : row.amount,
        commissionAmount: commission,
        commissionSetByUid: row.commissionRate == null ? null : 'seed-manager',
        commissionSetAt: row.commissionRate == null ? null : createdAt,
        status: row.voided ? 'VOIDED' : 'ACTIVE',
        voidedAt: row.voided ? createdAt : null,
        voidedByUid: row.voided ? 'seed-manager' : null,
        voidReason: row.voided ? 'Demo void' : null,
        createdAt,
        updatedAt: createdAt,
      },
    });
  }

  await prisma.commissionPayout.create({
    data: {
      agentUid: 'seed-2',
      agentName: 'Kojo Owusu',
      amount: '1.50',
      note: 'Demo payout',
      paidByUid: 'seed-manager',
      breakdown: { demo: true },
    },
  });

  console.log(`Seeded ${plan.length} demo sales for ${AGENTS.length} agents.`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
