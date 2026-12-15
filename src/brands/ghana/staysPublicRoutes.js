const express = require('express');
const { protect } = require('../../../middleware/authMiddleware');
const validate = require('../../../middleware/validate');
const { createBookingSchema } = require('../../core/services/staysValidation');
const controller = require('./staysPublicController');

const router = express.Router();

// Public browse / availability / quote.
router.get('/', controller.listStays);
router.post('/quote', controller.quote);

// Saved stays. Registered before the dynamic property route so `/wishlist`
// can never be read as a property slug.
router.get('/wishlist', protect, controller.listWishlist);
router.post('/wishlist/:propertyId', protect, controller.addWishlist);
router.delete('/wishlist/:propertyId', protect, controller.removeWishlist);

// Authenticated customer booking area.
router.get('/bookings', protect, controller.listMyBookings);
router.post('/bookings', protect, validate(createBookingSchema), controller.createBooking);
router.get('/bookings/:id', protect, controller.getBooking);
router.post('/bookings/:id/payment-intent', protect, controller.createPaymentIntent);
router.post('/bookings/:id/paypal-order', protect, controller.createPaypalOrder);
router.post('/bookings/:id/paypal-capture', protect, controller.capturePaypal);
router.post('/bookings/:id/cancel', protect, controller.cancelBooking);
router.get('/reviews/mine', protect, controller.listMyReviews);
router.post('/bookings/:id/review', protect, controller.createBookingReview);

// Pay-later link resolution; authentication + ownership checked in controller.
router.get('/payments/:token', protect, controller.getPaymentByToken);

// Keep the dynamic property route last.
router.get('/:slug/availability-calendar', controller.getAvailabilityCalendar);
router.get('/:slug/availability', controller.getAvailability);
router.get('/:slug', controller.getStay);

module.exports = router;
