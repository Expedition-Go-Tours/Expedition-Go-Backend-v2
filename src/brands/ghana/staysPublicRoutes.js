const express = require('express');
const { protect } = require('../../../middleware/authMiddleware');
const validate = require('../../../middleware/validate');
const { createBookingSchema } = require('../../core/services/staysValidation');
const controller = require('./staysPublicController');

const router = express.Router();

// Public browse / availability / quote.
router.get('/', controller.listStays);
router.post('/quote', controller.quote);

// Authenticated customer booking area.
router.get('/bookings', protect, controller.listMyBookings);
router.post('/bookings', protect, validate(createBookingSchema), controller.createBooking);
router.get('/bookings/:id', protect, controller.getBooking);
router.post('/bookings/:id/payment-intent', protect, controller.createPaymentIntent);
router.post('/bookings/:id/paypal-order', protect, controller.createPaypalOrder);
router.post('/bookings/:id/paypal-capture', protect, controller.capturePaypal);
router.post('/bookings/:id/cancel', protect, controller.cancelBooking);

// Pay-later link resolution; authentication + ownership checked in controller.
router.get('/payments/:token', protect, controller.getPaymentByToken);

// Keep the dynamic property route last.
router.get('/:slug/availability', controller.getAvailability);
router.get('/:slug', controller.getStay);

module.exports = router;
