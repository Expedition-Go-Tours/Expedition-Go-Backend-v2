const express = require('express');
const { ipKeyGenerator } = require('express-rate-limit');

const { createLimiter } = require('../middleware/dynamicRateLimiter');
const { requireSalesActor } = require('../middleware/salesServiceAuth');
const salesController = require('../src/core/domain/salesController');

const salesDisputesController = require('../src/core/domain/salesDisputesController');

const router = express.Router();

// The sales desk is a handful of people; this bound stops a leaked token from
// hammering the booking lookup. Normal use stays far below it.
//
// Keyed on the authenticated staff member (requireSalesActor runs first), not
// the IP: every request from the Sales app comes from Vercel's shared egress
// pool, so an IP budget throttled every user together. One user's leaked token
// is still bounded.
const salesLimiter = createLimiter({
  name: 'internalSales',
  defaultMax: 600,
  defaultWindowMs: 15 * 60 * 1000,
  message: 'Too many sales requests, please try again later.',
  keyGenerator: (req) =>
    req.salesActor?.uid
      ? `sales:${req.salesActor.uid}`
      : `sales:ip:${ipKeyGenerator(req.ip || 'unknown')}`,
});

// Every route is machine-to-machine: the app signs a short-lived JWT and the
// actor is taken from that token, never from a caller-supplied header.
router.use(requireSalesActor, salesLimiter);

router.get('/bookings/:reference', salesController.verifyBooking);

router.get('/commission/overview', salesController.commissionOverview);
router.get('/agents/:agentUid/commission', salesController.agentCommission);
router.get('/agents/:agentUid/commission-plan', salesController.getAgentCommissionPlan);
router.put('/agents/:agentUid/commission-plan', salesController.setAgentCommissionPlan);
router.get('/agents/:agentUid/work-schedule', salesController.getAgentWorkSchedule);
router.put('/agents/:agentUid/work-schedule', salesController.setAgentWorkSchedule);
router.get('/commission-plans', salesController.listCommissionPlans);
router.post('/agents/:agentUid/payouts', salesController.createPayout);
router.post('/payouts/:id/reverse', salesController.reversePayout);
router.get('/deductions', salesController.listDeductions);
router.post('/agents/:agentUid/deductions', salesController.createDeduction);
router.patch('/deductions/:id', salesController.updateDeduction);
router.post('/deductions/:id/reverse', salesController.reverseDeduction);

router.get('/sales', salesController.listSales);
router.post('/sales', salesController.createSale);
router.get('/stripe-links/verify', salesController.verifyStripeLink);
router.post('/stripe-links/verify', salesController.verifyStripeLink);
router.get('/sales/count', salesController.countSales);
router.get('/sales/:id', salesController.getSale);
router.post('/sales/:id/void', salesController.voidSale);
router.post('/sales/:id/approve', salesController.approveSale);
router.post('/sales/:id/commission-decision', salesController.setCommissionDecision);
router.post('/sales/:id/restore', salesController.restoreSale);
router.post('/sales/:id/resync', salesController.resyncSale);
router.post('/sales/:id/waive-deduction', salesController.waiveDeduction);
router.patch('/sales/:id/commission', salesController.setCommission);

router.get('/reports/summary', salesController.summary);

// Sale ownership disputes (stolen/wrong-agent claims).
router.get('/disputes', salesDisputesController.listDisputes);
router.post('/disputes', salesDisputesController.createDispute);
router.get('/disputes/:id', salesDisputesController.getDispute);
router.post('/disputes/:id/review', salesDisputesController.reviewDispute);
router.post('/disputes/:id/resolve', salesDisputesController.resolveDispute);
router.post('/disputes/:id/dismiss', salesDisputesController.dismissDispute);
router.post('/disputes/:id/withdraw', salesDisputesController.withdrawDispute);

module.exports = router;
