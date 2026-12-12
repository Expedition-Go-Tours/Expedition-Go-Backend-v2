/**
 * Booking Controller - Production Ready
 * Handles tour bookings, payments, and booking management
 * 
 * Features:
 * - Tour booking with Stripe integration
 * - Cart functionality
 * - Booking management and cancellations
 * - Commission calculations
 * - Real-time notifications via WebSocket
 * 
 * @author Tour Platform Team
 * @version 1.0.0
 */

const prisma = require('../services/prismaClient');
const catchAsync = require('../services/catchAsync');
const AppError = require('../services/appError');
const { createPaymentIntent, createRefund, calculateCommission, getStripe, ensureStripeCustomer } = require('../services/stripeHelpers');
const { refundBookingPayment } = require('../services/payments');
const { resolveAllowedClientUrl } = require('../services/clientOrigin');
const { generateBookingNumber, validateTravelerInfo, evaluateCancellationPolicy } = require('../services/bookingHelpers');
const { checkTourAvailability, calculateTourPrice } = require('../services/tourHelpers');
const { Prisma } = require('@prisma/client');
const { scopeBooking, scopeBookings, can } = require('../services/supplierFieldAccess');
const { evaluateBookingAvailability, resolveSlotCutoffHours, cutoffLabel, getTourTimezone, zonedDateKey, zonedTimeToUtc, toDateKey, travelerCount, parseBlob, cutoffAnchorUtc } = require('../services/availabilityCore');
const { syncOfferSeats } = require('../services/offerSeats');
const { enqueueNotification, enqueueEmail, enqueueEvent } = require('../services/queue');
const { notifyAdminBookingCancelled } = require('../services/bookingCancelledNotice');
const { resolvePickupSelection, pickupStatus, isPickupIncomplete } = require('../services/geoUtils');
const { pickupChange } = require('../services/pickupChange');
const getConfig = require('../services/getConfig');
const { detachBookingFromActiveRequests } = require('../services/financeHelpers');
const { detachBookingFromInvoices } = require('../services/invoiceService');
const { generatePrintableTicketHtml } = require('../services/emailService');
const { logActivity } = require('../services/auditLogger');
const logger = require('../services/logger');
const { sanitizeBookingPaymentInternals } = require('../services/sanitizeBookings');
const supplierContact = require('../services/supplierContact');
const { cancelBySupplier, cancelBatchBySupplier, applyCustomerChoice, CHOICE_WINDOW_HOURS, cancellationClosedForActivity } = require('../services/supplierCancellation');
const { verifyChoiceToken, withChoiceToken } = require('../services/cancellationReasons');
const { findConflictingBooking, resolveCheckoutConflict } = require('../services/bookingConflict');

// ================================
// CART MANAGEMENT
// ================================

/**
 * Add tour to cart
 */
exports.addToCart = catchAsync(async (req, res, next) => {
  const customerId = req.user.id;
  const {
    tourId,
    travelDate,
    selectedTime,
    travelers,
    promoCode
  } = req.body;

  // Validate tour exists and is bookable
  const tour = await prisma.tour.findFirst({
    where: {
      id: tourId,
      status: 'ACTIVE',
      supplier: {
        supplierProfile: {
          status: 'ACTIVE'
        }
      }
    },
    include: {
      schedulesAndPricing: true
    }
  });

  if (!tour) {
    return next(new AppError('Tour not found or not available for booking', 404));
  }

  // Fail fast: the date (+ slot) must be bookable and have room for this party
  // before it can ever sit in the cart.
  const availability = await checkTourAvailability(tourId, travelDate, { selectedTime, travelers });
  if (!availability.available) {
    return next(new AppError(availability.reason || 'Tour is not available on the selected date', 400));
  }

  // Calculate pricing based on tour's pricing model (includes special offers)
  const pricingCalculation = await calculateTourPrice(tour, travelers, travelDate, selectedTime || null, null, customerId, promoCode || null)
    .catch(() => ({ success: false, error: 'Unable to calculate pricing' }));
  
  if (!pricingCalculation.success) {
    return next(new AppError(pricingCalculation.error, 400));
  }

  const discount = pricingCalculation.discount || 0;
  const appliedOffer = pricingCalculation.appliedOffer || null;

  // Set cart expiration (2 hours from now)
  const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000);
  const normalizedTime = selectedTime || '';

  // Create or update cart item
  const cartItem = await prisma.cartItem.upsert({
    where: {
      customerId_tourId_selectedDate_selectedTime: {
        customerId,
        tourId,
        selectedDate: new Date(travelDate),
        selectedTime: normalizedTime
      }
    },
    update: {
      travelers,
      subtotal: pricingCalculation.subtotal,
      total: pricingCalculation.total,
      discounts: discount,
      appliedOfferId: appliedOffer?.id || null,
      expiresAt
    },
    create: {
      customerId,
      tourId,
      selectedDate: new Date(travelDate),
      selectedTime: normalizedTime,
      travelers,
      subtotal: pricingCalculation.subtotal,
      total: pricingCalculation.total,
      currency: pricingCalculation.currency,
      discounts: discount,
      appliedOfferId: appliedOffer?.id || null,
      expiresAt
    },
    include: {
      tour: {
        select: {
          id: true,
          title: true,
          photos: true,
          supplier: {
            select: {
              name: true
            }
          }
        }
      }
    }
  });

  res.status(201).json({
    status: 'success',
    data: { cartItem }
  });

  enqueueEvent({ name: 'cart.added', userId: customerId, req, resource: 'Tour', resourceId: tourId, properties: { total: pricingCalculation.total, currency: pricingCalculation.currency, travelers } });
});

/**
 * Get user's cart
 */
exports.getCart = catchAsync(async (req, res, next) => {
  const customerId = req.user.id;

  // Remove expired items first
  await prisma.cartItem.deleteMany({
    where: {
      customerId,
      expiresAt: {
        lt: new Date()
      }
    }
  });

  // Get current cart items
  const cartItems = await prisma.cartItem.findMany({
    where: { customerId },
    include: {
      tour: {
        select: {
          id: true,
          title: true,
          photos: true,
          supplier: {
            select: {
              name: true
            }
          }
        }
      }
    },
    orderBy: { createdAt: 'desc' }
  });

  // Calculate cart totals
  const cartTotal = cartItems.reduce((sum, item) => sum + parseFloat(item.total), 0);
  const itemCount = cartItems.length;

  res.status(200).json({
    status: 'success',
    data: {
      cartItems,
      summary: {
        itemCount,
        cartTotal,
        currency: cartItems[0]?.currency || 'USD'
      }
    }
  });
});

/**
 * Remove item from cart
 */
exports.removeFromCart = catchAsync(async (req, res, next) => {
  const { id } = req.params;
  const customerId = req.user.id;

  const deletedItem = await prisma.cartItem.deleteMany({
    where: {
      id,
      customerId
    }
  });

  if (deletedItem.count === 0) {
    return next(new AppError('Cart item not found', 404));
  }

  enqueueEvent({ name: 'cart.removed', userId: customerId, req, resource: 'CartItem', resourceId: id });

  res.status(204).json({
    status: 'success',
    data: null
  });
});

/**
 * Clear entire cart
 */
exports.clearCart = catchAsync(async (req, res, next) => {
  const customerId = req.user.id;

  await prisma.cartItem.deleteMany({
    where: { customerId }
  });

  enqueueEvent({ name: 'cart.cleared', userId: customerId, req, resource: 'Cart' });

  res.status(204).json({
    status: 'success',
    data: null
  });
});

// ================================
// BOOKING PROCESS
// ================================

/**
 * Create booking from cart or direct booking
 */
exports.createBooking = catchAsync(async (req, res, next) => {
  const customerId = req.user.id;
  const {
    tourId,
    travelDate,
    selectedTime,
    travelers,
    specialRequests,
    paymentMethodId,
    useCart = false,
    promoCode,
    pickup,
    paymentTiming = 'now',
  } = req.body;

  if (paymentTiming !== 'now' && paymentTiming !== 'later') {
    return next(new AppError("paymentTiming must be 'now' or 'later'", 400));
  }

  // The legacy cart storefront predates sellable options and has no per-cart
  // option storage. Reject an optionId explicitly instead of silently pricing
  // the wrong (default) option — these tours should be booked through the
  // Expedition / Ghana storefronts until the legacy flow is migrated.
  if (req.body.optionId) {
    return next(new AppError('Selecting a tour option is not supported on this storefront yet', 400));
  }

  // Validate traveler contact info
  const travelerValidation = validateTravelerInfo(travelers);
  if (!travelerValidation.isValid) {
    return next(new AppError(`Traveler information: ${travelerValidation.errors.join(', ')}`, 400));
  }

  let bookingItems = [];

  if (useCart) {
    // Book all items in cart
    const cartItems = await prisma.cartItem.findMany({
      where: {
        customerId,
        expiresAt: { gt: new Date() }
      },
      include: {
        tour: {
          include: {
            supplier: {
              include: {
                supplierProfile: true
              }
            }
          }
        }
      }
    });

    if (cartItems.length === 0) {
      return next(new AppError('Cart is empty or expired', 400));
    }

    // Recheck availability for each cart item
    for (const item of cartItems) {
      const availability = await checkTourAvailability(
        item.tourId,
        item.selectedDate.toISOString().split('T')[0],
        { selectedTime: item.selectedTime || null, travelers: item.travelers }
      );
      if (!availability.available) {
        return next(new AppError(
          `"${item.tour.title}" is no longer available on ${item.selectedDate.toISOString().split('T')[0]}${item.selectedTime ? ` at ${item.selectedTime}` : ''} (${availability.reason || 'no availability'})`,
          400
        ));
      }
    }

    // Recompute pricing server-side for every cart item. The cart `total` is a
    // snapshot taken at add-to-cart time; the amount a customer actually pays
    // must reflect the tour's current pricing at checkout, so a price change
    // after the item was added is honored and a stale/garbage snapshot can
    // never be charged.
    const recomputedItems = [];
    for (const item of cartItems) {
      const pricing = await calculateTourPrice(
        item.tour,
        item.travelers,
        item.selectedDate.toISOString().split('T')[0],
        item.selectedTime || null,
        null,
        customerId,
        promoCode || null
      ).catch(() => ({ success: false, error: 'Unable to calculate pricing' }));

      if (!pricing.success) {
        return next(new AppError(`"${item.tour.title}": ${pricing.error}`, 400));
      }
      if (!Number.isFinite(pricing.subtotal) || !Number.isFinite(pricing.total) || pricing.total <= 0) {
        return next(new AppError(`"${item.tour.title}" has invalid pricing`, 400));
      }

      recomputedItems.push({
        tourId: item.tourId,
        tour: item.tour,
        travelDate: item.selectedDate,
        selectedTime: item.selectedTime,
        travelers: item.travelers,
        subtotal: pricing.subtotal,
        total: pricing.total,
        currency: pricing.currency,
        discounts: pricing.discount || 0,
        appliedOfferId: pricing.appliedOffer?.id || item.appliedOfferId || null,
        offerName: pricing.appliedOffer?.name || null,
        offerPromoCode: pricing.appliedOffer?.promoCode || null,
        offerDiscountType: pricing.appliedOffer?.discountType || null,
        offerDiscountPct: pricing.appliedOffer?.discountPercentage || null,
        offerDiscountFix: pricing.appliedOffer?.fixedDiscountValue || null,
      });
    }
    bookingItems = recomputedItems;
  } else {
    // Direct booking
    const tour = await prisma.tour.findFirst({
      where: {
        id: tourId,
        status: 'ACTIVE'
      },
      include: {
        supplier: {
          include: {
            supplierProfile: true
          }
        }
      }
    });

    if (!tour) {
      return next(new AppError('Tour not found or not available', 404));
    }

    const pricingCalculation = await calculateTourPrice(tour, travelers, travelDate, selectedTime || null, null, customerId, promoCode || null)
      .catch(() => ({ success: false, error: 'Unable to calculate pricing' }));
    
    if (!pricingCalculation.success) {
      return next(new AppError(pricingCalculation.error, 400));
    }

    const discount = pricingCalculation.discount || 0;
    const appliedOffer = pricingCalculation.appliedOffer || null;

    // Check availability for the selected date (+ slot), enforcing capacity for this party
    const availability = await checkTourAvailability(tourId, travelDate, { selectedTime, travelers });
    if (!availability.available) {
      return next(new AppError(availability.reason || 'Tour is not available on the selected date', 400));
    }

    bookingItems = [{
      tourId: tour.id,
      tour,
      travelDate: new Date(travelDate),
      selectedTime: selectedTime || null,
      travelers,
      subtotal: pricingCalculation.subtotal,
      total: pricingCalculation.total,
      currency: pricingCalculation.currency,
      discounts: discount,
      appliedOfferId: appliedOffer?.id || null,
      offerName: appliedOffer?.name || null,
      offerPromoCode: appliedOffer?.promoCode || null,
      offerDiscountType: appliedOffer?.discountType || null,
      offerDiscountPct: appliedOffer?.discountPercentage || null,
      offerDiscountFix: appliedOffer?.fixedDiscountValue || null,
    }];
  }

  // Validate pickup selection (direct bookings only — cart items cannot carry
  // a per-item pickup selection). The snapshot is re-validated against the
  // tour's current pickup config so a stale/garbage payload can never be
  // charged.
  let pickupSnapshot = null;
  if (pickup) {
    if (useCart) {
      return next(new AppError('Pickup selection is only supported for direct bookings', 400));
    }
    const pickupConfig = parseBlob(bookingItems[0]?.tour?.bookingAndTickets) || {};
    const pickupResult = resolvePickupSelection(pickup, pickupConfig);
    if (!pickupResult.ok) {
      return next(new AppError(pickupResult.error, 400));
    }
    pickupSnapshot = pickupResult.pickup;
  }

  // Validate all suppliers are active
  for (const item of bookingItems) {
    if (item.tour.supplier.supplierProfile.status !== 'ACTIVE') {
      return next(new AppError(`Supplier for tour "${item.tour.title}" is not active`, 400));
    }
  }

  // Validate booking rules from system config (fetched in parallel)
  const [minAdvanceHours, maxAdvanceDays, systemMaxTravelers] = await Promise.all([
    getConfig('booking.min_advance_hours', '24').then(v => parseInt(v)),
    getConfig('booking.max_advance_days', '365').then(v => parseInt(v)),
    getConfig('booking.max_travelers', '50').then(v => parseInt(v)),
  ]);
  const now = new Date();

  for (const item of bookingItems) {
    // Per-tour advance cutoff (bookingAndTickets.minAdvanceBookingHours) wins
    // over the system default. When a slot is booked and the tour uses per-slot
    // cutoffs, the clock starts at the slot time instead of midnight.
    const parsedBt = typeof item.tour.bookingAndTickets === 'string'
      ? (() => { try { return JSON.parse(item.tour.bookingAndTickets); } catch { return null; } })()
      : item.tour.bookingAndTickets;
    const parsedSchedule = parseBlob(item.tour.schedulesAndPricing);
    const perSlotCutoff = !!parsedBt?.perSlotCutoff;
    // Builder writes cutoffMinutes (minutes); resolveSlotCutoffHours handles
    // per-slot overrides (keyed by slot start time), legacy
    // minAdvanceBookingHours rows and the system default.
    const effectiveCutoff = resolveSlotCutoffHours(parsedBt, item.selectedTime, minAdvanceHours);
    const tourTz = getTourTimezone(parsedBt);

    const dateAt = new Date(item.travelDate);
    let startAt;
    if (item.selectedTime && perSlotCutoff) {
      // Anchor the activity start to the slot's local wall clock in the tour's
      // timezone (default UTC keeps current behavior). This remains the clock
      // for the max-advance and pay-later rules.
      const localDate = zonedDateKey(toDateKey(dateAt), tourTz);
      startAt = zonedTimeToUtc(`${localDate} ${item.selectedTime}`, tourTz);
    } else {
      startAt = new Date(Date.UTC(dateAt.getUTCFullYear(), dateAt.getUTCMonth(), dateAt.getUTCDate()));
    }

    // Booking cut-off clock: slot start for fixed-time tours, operating-window
    // end for opening-hours tours (matches the supplier builder).
    const cutoffAnchorAt = cutoffAnchorUtc(parsedSchedule, parsedBt, dateAt, item.selectedTime || null);
    const hoursUntilTour = (startAt - now) / (1000 * 60 * 60);
    const hoursUntilCutoff = (cutoffAnchorAt - now) / (1000 * 60 * 60);
    const daysUntilTour = hoursUntilTour / 24;

    if (hoursUntilCutoff < effectiveCutoff) {
      return next(new AppError(
        `Bookings must be made at least ${cutoffLabel(effectiveCutoff)} before the tour start time`,
        400
      ));
    }

    if (daysUntilTour > maxAdvanceDays) {
      return next(new AppError(
        `Bookings can only be made up to ${maxAdvanceDays} days in advance`,
        400
      ));
    }

    // Reserve-now-pay-later depends on the pay-later sweep charging the card
    // before the activity (default 24h) — a reservation closer than the pay-later
    // minimum lead time could never be auto-charged in time. Pay-now bookings
    // are unaffected.
    require('../services/payLaterLeadTime').assertPayLaterLeadTime({ paymentTiming, startAt });

    const totalTravelers = travelerCount(item.travelers);
    if (totalTravelers > systemMaxTravelers) {
      return next(new AppError(
        `Total travelers (${totalTravelers}) exceeds the maximum of ${systemMaxTravelers} per booking`,
        400
      ));
    }
  }

  // Calculate total amount for Stripe — guard against NaN/zero so a malformed
  // price can never reach the payment provider.
  const totalAmount = bookingItems.reduce((sum, item) => sum + item.total, 0);
  if (!Number.isFinite(totalAmount) || totalAmount <= 0) {
    return next(new AppError('Booking total must be greater than 0', 400));
  }

  // Dedup: prevent duplicate charges/bookings when a client retries the same
  // tour + date (+ slot) that already has an active booking for this customer
  // or for the same contact email (covers a paid guest booking). Runs BEFORE
  // the PaymentIntent is created so a double-tap can never charge twice.
  for (const item of bookingItems) {
    const existing = await findConflictingBooking({
      customerId,
      emails: [req.user?.email],
      tourId: item.tourId,
      travelDate: item.travelDate,
      selectedTime: item.selectedTime || null,
    });
    if (existing) {
      const conflict = await resolveCheckoutConflict({
        existing,
        user: req.user,
        emails: [req.user?.email],
      });
      return next(new AppError(conflict.message, 409, {
        code: 'BOOKING_ALREADY_EXISTS',
        reasonCode: 'BOOKING_ALREADY_EXISTS',
        details: {
          bookingId: existing.id,
          bookingNumber: existing.bookingNumber,
          claimed: Boolean(conflict.claimed),
        },
      }));
    }
  }

  // Create Stripe PaymentIntent FIRST (outside DB transaction — avoids holding connection open during network I/O)
  // A client-supplied idempotency key wins; otherwise createPaymentIntent
  // derives one from the final request body (unique per distinct charge, so a
  // retry that gained a Stripe customer can never collide with the earlier
  // customer-less request).
  const idempotencyKey = req.headers['idempotency-key'];
  // Attach a Stripe customer if one exists or can be created lazily; `null`
  // means "charge without a customer" (PaymentIntents don't require one).
  const stripeCustomerId = await ensureStripeCustomer(req.user);
  let paymentIntent;
  try {
    paymentIntent = await createPaymentIntent({
      amount: Math.round(totalAmount * 100),
      currency: bookingItems[0].currency,
      customerId: stripeCustomerId,
      paymentMethodId,
      idempotencyKey,
      clientUrl: resolveAllowedClientUrl(req),
      user: req.user,
      metadata: {
        customerId,
        bookingIds: 'placeholder'
      }
    });
  } catch (err) {
    return next(new AppError(`Payment failed: ${err.message}`, 400));
  }

  // Create bookings in transaction (short — DB only, no network I/O)
  const result = await prisma.$transaction(async (tx) => {
    // 1. Lock tour rows with FOR UPDATE to prevent race conditions.
    //    Sorted ids keep lock ordering consistent and avoid deadlocks between
    //    multi-tour carts. Every write path (both checkouts + override writes)
    //    takes the tour lock first, which serializes all capacity decisions.
    const sortedTourIds = [...new Set(bookingItems.map((i) => i.tourId))].sort();
    for (const id of sortedTourIds) {
      const [lockedTour] = await tx.$queryRawUnsafe(
        `SELECT id FROM "Tour" WHERE id = $1 FOR UPDATE`,
        id
      );
      if (!lockedTour) {
        throw new Error(`Tour ${id} not found`);
      }
    }

    // 2. Check capacity atomically for each item (shared availability core:
    //    traveler-based sum incl. PENDING, TourDateOverride, closed days,
    //    per-slot capacity and per-group cap).
    for (const item of bookingItems) {
      const dateKey = item.travelDate instanceof Date
        ? item.travelDate.toISOString().split('T')[0]
        : String(item.travelDate).slice(0, 10);
      const evalResult = await evaluateBookingAvailability(tx, item.tour, dateKey, item.selectedTime || null, item.travelers);
      if (!evalResult.ok) {
        throw new Error(evalResult.reason);
      }
    }

    const bookings = [];

    for (const item of bookingItems) {
      const bookingNumber = await generateBookingNumber();
      const commission = await calculateCommission(item.total);
      
      const booking = await tx.booking.create({
        data: {
          bookingNumber,
          customerId,
          clientOrigin: resolveAllowedClientUrl(req),
          tourId: item.tourId,
          travelDate: item.travelDate,
          selectedTime: item.selectedTime,
          travelers: item.travelers,
          subtotal: item.subtotal,
          grossAmount: item.total,
          discounts: item.discounts || 0,
          currency: item.currency,
          commissionRate: commission.rate,
          platformCommission: commission.amount,
          supplierPayout: commission.supplierPayout,
          specialRequests,
          ...(pickupSnapshot && { pickup: pickupSnapshot }),
          stripePaymentIntentId: paymentIntent.id,
          paymentStatus: 'PROCESSING',
          paymentTiming,
          ...(item.appliedOfferId && { appliedOfferId: item.appliedOfferId }),
          offerName: item.offerName || null,
          offerPromoCode: item.offerPromoCode || null,
          offerDiscountType: item.offerDiscountType || null,
          offerDiscountPct: item.offerDiscountPct || null,
          offerDiscountFix: item.offerDiscountFix || null,
          status: 'PENDING'
        },
        include: {
          tour: {
            select: {
              title: true,
              supplier: {
                select: {
                  id: true,
                  name: true
                }
              }
            }
          }
        }
      });

      bookings.push(booking);
    }

    // Clear cart if used
    if (useCart) {
      await tx.cartItem.deleteMany({
        where: { customerId }
      });
    }

    return { bookings, paymentIntent };
  }).catch(async (err) => {
    // Transaction failed — refund the PaymentIntent since card was already charged
    try {
      await createRefund(paymentIntent.id);
      console.log(` Auto-refunded PaymentIntent ${paymentIntent.id} after failed booking transaction`);
    } catch (refundErr) {
      console.error(` Failed to auto-refund PaymentIntent ${paymentIntent.id}:`, refundErr.message);
    }
    throw err; // Re-throw so catchAsync handles it
  });

  // Update Stripe PaymentIntent metadata with real booking IDs (fire-and-forget).
  // Wrapped defensively so a missing/failing getStripe() (e.g. the helper not
  // being available in some runtime contexts) never fails the booking request.
  try {
    getStripe().paymentIntents.update(paymentIntent.id, {
      metadata: {
        customerId,
        bookingIds: result.bookings.map(b => b.id).join(',')
      }
    }).catch(err => {
      console.error(` Failed to update PaymentIntent metadata for ${paymentIntent.id}:`, err.message);
    });
  } catch (err) {
    console.error(` Failed to update PaymentIntent metadata for ${paymentIntent.id}:`, err.message);
  }

  // Send notifications through the queue (async)
  for (const booking of result.bookings) {
    enqueueNotification({
      userId: booking.tour.supplier.id,
      type: 'BOOKING_CONFIRMED',
      title: 'New Booking Received',
      message: `You have a new booking for "${booking.tour.title}"`,
      data: { bookingId: booking.id }
    }).catch((err) => console.error('[Notification] enqueueNotification (booking supplier) failed:', err.message));
  }

  // Emit analytics events for every created booking (via queue)
  for (const booking of result.bookings) {
    enqueueEvent({
      name: 'booking.initiated',
      userId: customerId,
      req,
      resource: 'Booking',
      resourceId: booking.id,
      properties: {
        tourId: booking.tourId,
        tourTitle: booking.tour.title,
        total: parseFloat(booking.grossAmount),
        currency: booking.currency,
        supplierPayout: parseFloat(booking.supplierPayout),
        commissionAmount: parseFloat(booking.platformCommission),
        travelerCount: travelerCount(booking.travelers),
        status: booking.status,
      },
    });

    logActivity({
      userId: customerId,
      action: 'booking.created',
      resource: 'Booking',
      resourceId: booking.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      metadata: {
        tourId: booking.tourId,
        tourTitle: booking.tour.title,
        total: parseFloat(booking.grossAmount),
        currency: booking.currency,
        status: booking.status,
      },
    });
  }

  res.status(201).json({
    status: 'success',
    data: {
      bookings: result.bookings,
      paymentIntent: {
        id: result.paymentIntent.id,
        clientSecret: result.paymentIntent.client_secret,
        status: result.paymentIntent.status
      }
    }
  });
});

/**
 * Get user's bookings
 */
exports.getMyBookings = catchAsync(async (req, res, next) => {
  const customerId = req.user.id;
  const { status, page = 1, limit = 10 } = req.query;

  const where = { customerId, isSimulated: false };
  if (status) {
    where.status = status;
  }

  const skip = (parseInt(page) - 1) * parseInt(limit);

  const [bookings, totalCount] = await Promise.all([
    prisma.booking.findMany({
      where,
      include: {
        tour: {
          select: {
            id: true,
            title: true,
            photos: true,
            supplier: {
              select: {
                name: true,
                photoURL: true
              }
            }
          }
        }
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: parseInt(limit)
    }),
    prisma.booking.count({ where })
  ]);

  const totalPages = Math.ceil(totalCount / parseInt(limit));

  res.status(200).json({
    status: 'success',
    data: {
      bookings: sanitizeBookingPaymentInternals(bookings.map(withChoiceToken)),
      pagination: {
        currentPage: parseInt(page),
        totalPages,
        totalCount,
        limit: parseInt(limit)
      }
    }
  });
});

/**
 * Get single booking details
 */
exports.getBooking = catchAsync(async (req, res, next) => {
  const { id } = req.params;
  const customerId = req.user.id;

  const booking = await prisma.booking.findFirst({
    where: {
      id,
      customerId
    },
    include: {
      tour: {
        include: {
          supplier: {
            select: {
              id: true,
              name: true,
              photoURL: true,
              phone: true,
              email: true
            }
          }
        }
      },
      review: true
    }
  });

  if (!booking) {
    return next(new AppError('Booking not found', 404));
  }

  res.status(200).json({
    status: 'success',
    data: { booking: sanitizeBookingPaymentInternals(withChoiceToken(booking)) }
  });
});

/**
 * Get printable ticket HTML page
 */
exports.getBookingTicket = catchAsync(async (req, res, next) => {
  const { id } = req.params;

  const booking = await prisma.booking.findUnique({
    where: { id },
    include: {
      customer: { select: { name: true, email: true } },
      tour: {
        select: {
          title: true,
          description: true,
          photos: true,
          productContent: true,
          bookingAndTickets: true,
          supplier: { select: { name: true, email: true, phone: true } }
        }
      }
    }
  });

  if (!booking) {
    return next(new AppError('Booking not found', 404));
  }

  const product = booking.tour.productContent || {};
  const ticketData = booking.tour.bookingAndTickets || {};

  const html = generatePrintableTicketHtml({
    bookingNumber: booking.bookingNumber,
    status: booking.status,
    // A guest booking has no account: the lead traveller is who the ticket is
    // for, and the ticket must still print without one.
    customerName: booking.customer?.name || booking.leadTravelerName || 'Guest',
    tourTitle: booking.tour.title,
    tourDescription: booking.tour.description,
    travelDate: booking.travelDate,
    selectedTime: booking.selectedTime,
    travelers: booking.travelers,
    total: booking.grossAmount,
    currency: booking.currency,
    subtotal: booking.subtotal,
    taxes: booking.taxes,
    meetingPoint: ticketData.meetingPoint || null,
    pickup: booking.pickup || null,
    checkInProcess: ticketData.checkInProcess || null,
    cancellationPolicy: ticketData.cancellationPolicy || null,
    included: product.included || [],
    whatToBring: product.whatToBring || [],
    highlights: product.highlights || [],
    restrictions: product.restrictions || null,
    supplierName: booking.tour.supplier.name,
    supportEmail: process.env.SUPPORT_EMAIL
  });

  res.type('html').send(html);
});

/**
 * GET /bookings/:id/cancellation-quote
 * Read-only preview of what cancelling now would mean for this booking:
 * policy outcome, refund amount, and a customer-facing message. Lets the
 * storefront show exact terms BEFORE the customer commits to cancelling.
 */
exports.getCancellationQuote = catchAsync(async (req, res, next) => {
  const booking = await prisma.booking.findFirst({
    where: { id: req.params.id, customerId: req.user.id },
    include: { tour: { select: { title: true, bookingAndTickets: { select: { cancellationPolicy: true } } } } },
  });
  if (!booking) return next(new AppError('Booking not found', 404));

  const cancellableStatuses = ['PENDING', 'CONFIRMED'];
  if (!cancellableStatuses.includes(booking.status)) {
    return res.status(200).json({
      status: 'success',
      data: {
        quote: {
          canCancel: false,
          allowed: false,
          refundAmount: 0,
          refundPercentage: 0,
          reason: `This booking is ${booking.status.toLowerCase()} and can no longer be cancelled`,
          windowHours: null,
        },
      },
    });
  }

  if (booking.payoutStatus === 'PAID') {
    return res.status(200).json({
      status: 'success',
      data: {
        quote: {
          canCancel: false,
          allowed: false,
          refundAmount: 0,
          refundPercentage: 0,
          reason: 'This booking has already been settled — contact support to request a refund',
          windowHours: null,
        },
      },
    });
  }

  const check = evaluateCancellationPolicy(booking, booking.tour);

  res.status(200).json({
    status: 'success',
    data: {
      quote: {
        canCancel: check.allowed,
        allowed: check.allowed,
        refundAmount: check.refundAmount,
        refundPercentage: check.refundPercentage,
        reason: check.reason,
        windowHours: check.windowHours,
      },
    },
  });
});

/**
 * Cancel booking
 */
exports.cancelBooking = catchAsync(async (req, res, next) => {
  const { id } = req.params;
  const { reason } = req.body;
  const customerId = req.user.id;

  const booking = await prisma.booking.findFirst({
    where: {
      id,
      customerId,
      status: { in: ['PENDING', 'CONFIRMED'] }
    },
    include: {
      tour: {
        include: {
          supplier: true
        }
      }
    }
  });

  if (!booking) {
    return next(new AppError('Booking not found or cannot be cancelled', 404));
  }

  // Settled bookings have left the platform's hands — refunds go through
  // support, not self-service.
  if (booking.payoutStatus === 'PAID') {
    return next(new AppError('This booking has already been settled — contact support to request a refund', 400));
  }

  // Check cancellation policy
  const cancellationCheck = evaluateCancellationPolicy(booking, booking.tour);
  if (!cancellationCheck.allowed) {
    return next(new AppError(cancellationCheck.reason, 400));
  }

  const needsRefund = booking.paymentStatus === 'SUCCEEDED' && cancellationCheck.refundAmount > 0;

  // Process cancellation in transaction — Stripe refund happens AFTER commit
  // so a slow/failing Stripe call doesn't hold the DB connection open.
  const result = await prisma.$transaction(async (tx) => {
    // Update booking status
    const updatedBooking = await tx.booking.update({
      where: { id },
      data: {
        status: 'CANCELLED',
        cancellationReason: reason,
        cancelledAt: new Date(),
        payoutStatus: 'CANCELLED',
        // Customer-initiated: structured so the supplier's cancellation rate
        // can never be hit by a customer's own cancel (origin drives the flag).
        cancellationOrigin: 'CUSTOMER',
        cancellationCategory: 'CUSTOMER_REQUESTED',
        cancellationCode: 'CUSTOMER_REQUESTED_CANCEL',
        countsTowardRate: false,
        refundStatus: needsRefund ? 'PENDING' : 'NOT_APPLICABLE',
      }
    });

    // Close any payout that was queued when the payment succeeded — a
    // cancelled booking must never pay the supplier, paid or not.
    await tx.payout.updateMany({
      where: { bookingId: id, status: 'PENDING' },
      data: { status: 'CANCELLED', processedAt: new Date() },
    });

    // Finance v2: detach from any active payout request so the supplier's
    // pending request total no longer includes this booking.
    await detachBookingFromActiveRequests(tx, id);

    // Finance v3: detach from any unpaid invoice and rebalance it — a
    // cancelled booking must never be paid out through an invoice.
    await detachBookingFromInvoices(tx, id);

    // Recompute the offer's sold seats now this booking is cancelled — see
    // offerSeats.js. Delta arithmetic here released seats for bookings that
    // were never paid for, driving the counter negative.
    await syncOfferSeats(booking.appliedOfferId, tx);

    return updatedBooking;
  });

  // Attempt Stripe refund OUTSIDE the transaction. Only mark REFUNDED on success.
  let refundSucceeded = false;
  if (needsRefund) {
    try {
      const refundAmountCents = Math.round(parseFloat(cancellationCheck.refundAmount) * 100);
      await refundBookingPayment(booking, refundAmountCents);
      refundSucceeded = true;
      await prisma.booking.update({
        where: { id },
        data: {
          paymentStatus: 'REFUNDED',
          refundAmount: cancellationCheck.refundAmount,
          refundedAt: new Date(),
          refundStatus: 'SUCCEEDED',
        }
      });
    } catch (refundErr) {
      console.error(` Stripe refund failed for booking ${id}:`, refundErr.message);
      // Booking is already CANCELLED but paymentStatus stays SUCCEEDED so
      // the refund can be retried manually from the admin dashboard —
      // refundStatus FAILED records the attempt honestly + alerts admin.
      await prisma.booking.update({
        where: { id },
        data: { refundStatus: 'FAILED' },
      }).catch(() => {});
      const { notifyAdmin } = require('../services/adminNotificationService');
      notifyAdmin({
        type: 'REFUND_NEEDS_ATTENTION',
        title: 'Customer-cancel refund failed',
        message: `Refund for booking ${booking.bookingNumber} failed at Stripe and needs a manual retry.`,
        data: { bookingId: booking.id },
      }).catch(() => {});
    }
  }

  // Send cancellation email + notifications through the queue. The explicit
  // context keeps lateness/refund/payout consistency across both recipients.
  enqueueEmail({
    type: 'booking-cancellation',
    bookingId: booking.id,
    data: {
      cancelledBy: 'CUSTOMER',
      cancelledAt: result.cancelledAt,
      refundAmount: needsRefund ? cancellationCheck.refundAmount : 0,
      refundSucceeded: needsRefund ? refundSucceeded : undefined,
      refundStatus: needsRefund ? (refundSucceeded ? 'SUCCEEDED' : 'FAILED') : 'NOT_APPLICABLE',
    },
  }).catch((err) => console.error('[Email] Booking cancellation email failed:', err.message));

  enqueueNotification({
    userId: booking.tour.supplier.id,
    type: 'BOOKING_CANCELLED',
    title: 'Booking Cancelled',
    message: `Booking for "${booking.tour.title}" has been cancelled`,
    data: { bookingId: booking.id }
  }).catch((err) => console.error('[Notification] enqueueNotification failed:', err.message));

  notifyAdminBookingCancelled(booking, {
    origin: 'CUSTOMER',
    code: 'CUSTOMER_REQUESTED_CANCEL',
    reason: reason || null,
    refundStatus: needsRefund ? (refundSucceeded ? 'SUCCEEDED' : 'FAILED') : 'NOT_APPLICABLE',
    refundAmount: needsRefund ? cancellationCheck.refundAmount : 0,
  }).catch((err) => console.error('[Notification] admin cancellation notice failed:', err.message));

  // Log activity (fire-and-forget)
  logActivity({
    userId: customerId,
    action: 'booking.cancelled',
    resource: 'Booking',
    resourceId: booking.id,
    metadata: { reason, refundAmount: refundSucceeded ? cancellationCheck.refundAmount : 0, refundSucceeded }
  }).catch((err) => logger.warn('[booking] logActivity failed:', err?.message));

  enqueueEvent({
    name: 'booking.cancelled',
    userId: customerId,
    req,
    resource: 'Booking',
    resourceId: booking.id,
    properties: { reason, refundAmount: cancellationCheck.refundAmount, tourId: booking.tourId, total: parseFloat(booking.grossAmount) },
  });

  res.status(200).json({
    status: 'success',
    data: { booking: result }
  });
});

// ================================
// SUPPLIER BOOKING MANAGEMENT
// ================================

/**
 * Get supplier's bookings
 */
exports.getSupplierBookings = catchAsync(async (req, res, next) => {
  const supplierId = req.supplierId;
  const { status, tourId, customerId, page = 1, limit = 10 } = req.query;

  // Verify supplier status
  const supplierProfile = await prisma.supplierProfile.findUnique({
    where: { userId: supplierId }
  });
  if (!supplierProfile || supplierProfile.status !== 'ACTIVE') {
    return next(new AppError('Access denied', 403));
  }

  const where = {
    tour: {
      supplierId
    },
    isSimulated: false
  };

  if (status) where.status = status;
  if (tourId) where.tourId = tourId;
  if (customerId) where.customerId = customerId;

  const skip = (parseInt(page) - 1) * parseInt(limit);

  const [bookings, totalCount, aggregates] = await Promise.all([
    prisma.booking.findMany({
      where,
      include: {
        customer: {
          select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            photoURL: true
          }
        },
        tour: {
          select: {
            id: true,
            title: true,
            photos: true,
            bookingAndTickets: true,
          }
        },
        appliedOffer: {
          select: {
            id: true,
            name: true,
            offerType: true,
            discountType: true,
            discountPercentage: true,
            fixedDiscountValue: true,
            promoCode: true,
          }
        }
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: parseInt(limit)
    }),
    prisma.booking.count({ where }),
    prisma.booking.aggregate({
      where,
      _sum: { grossAmount: true, supplierPayout: true, platformCommission: true },
    }),
  ]);

  const totalPages = Math.ceil(totalCount / parseInt(limit));

  // Open cancellation requests (admin-approval gate) ride along as chips.
  const { pendingRequestsForBookingIds } = require('../services/cancellationRequestService');
  const pendingMap = await pendingRequestsForBookingIds(bookings.map((b) => b.id));

  const summary = {
    totalRevenue: Number(aggregates._sum.grossAmount || 0),
    totalSupplierPayout: Number(aggregates._sum.supplierPayout || 0),
    totalCommission: Number(aggregates._sum.platformCommission || 0),
  };
  if (!can(req, 'bookings.revenue.view') && !can(req, 'earnings.view')) {
    delete summary.totalRevenue;
    delete summary.totalSupplierPayout;
    delete summary.totalCommission;
  }

  res.status(200).json({
    status: 'success',
    data: {
      bookings: scopeBookings(req, sanitizeBookingPaymentInternals(
        bookings.map((b) => ({ ...b, pendingCancellation: pendingMap.get(b.id) || null })),
      )),
      summary,
      pagination: {
        currentPage: parseInt(page),
        totalPages,
        totalCount,
        limit: parseInt(limit)
      }
    }
  });
});

/**
 * Optional safety cap on the pickup-planner range fetch. A supplier's pickup
 * bookings inside any sane date window are far below this; the cap only exists
 * so a pathological range cannot exhaust memory.
 */
const MAX_PICKUP_PLANNER_ROWS = 2000;

/**
 * Normalize the canonical pickup address object sent by the supplier
 * dashboard. Returns null when the payload carries no usable location.
 * Coordinates are only kept as a pair.
 */
function normalizePickupAddress(value) {
  if (value === null) return null;
  if (!value || typeof value !== 'object') return null;
  const name = typeof value.name === 'string' ? value.name.trim().slice(0, 500) : '';
  const address = typeof value.address === 'string' ? value.address.trim().slice(0, 500) : '';
  const rawLat = value.lat == null ? null : Number(value.lat);
  const rawLng = value.lng == null ? null : Number(value.lng);
  const hasPair = Number.isFinite(rawLat) && Number.isFinite(rawLng)
    && rawLat >= -90 && rawLat <= 90 && rawLng >= -180 && rawLng <= 180;
  if (!name && !address && !hasPair) return null;
  return {
    name,
    address,
    lat: hasPair ? rawLat : null,
    lng: hasPair ? rawLng : null,
  };
}

/** True when a pickup snapshot contains some form of location. */
function hasPickupLocation(pickup) {
  if (!pickup || typeof pickup !== 'object') return false;
  const address = pickup.address && typeof pickup.address === 'object' ? pickup.address : null;
  return !!(
    pickup.areaName ||
    pickup.locationName ||
    pickup.place ||
    address?.name ||
    address?.address ||
    (Number.isFinite(address?.lat) && Number.isFinite(address?.lng)) ||
    (Number.isFinite(pickup.lat) && Number.isFinite(pickup.lng))
  );
}

/**
 * Get supplier's upcoming bookings that carry a pickup selection
 * (GetYourGuide-style pickup planner).
 */
exports.getPickupPlanner = catchAsync(async (req, res, next) => {
  const supplierId = req.supplierId;
  const { from, to, status, page = 1, limit = 50, tourId, pickupState = 'all', pickedUp, q } = req.query;

  if (status && !['PENDING', 'CONFIRMED', 'COMPLETED', 'CANCELLED', 'NO_SHOW', 'REFUNDED'].includes(status)) {
    return next(new AppError('Invalid booking status', 400));
  }
  if (!['all', 'deferred', 'incomplete', 'confirmed'].includes(String(pickupState || 'all').toLowerCase())) {
    return next(new AppError('Invalid pickup state', 400));
  }

  // Verify supplier status
  const supplierProfile = await prisma.supplierProfile.findUnique({
    where: { userId: supplierId }
  });
  if (!supplierProfile || supplierProfile.status !== 'ACTIVE') {
    return next(new AppError('Access denied', 403));
  }

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const fromDate = from ? new Date(from) : today;
  const toDate = to
    ? new Date(to)
    : new Date(today.getTime() + 7 * 24 * 60 * 60 * 1000);

  if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime()) || fromDate > toDate) {
    return next(new AppError('Invalid date range', 400));
  }

  const where = {
    tour: { supplierId },
    isSimulated: false,
    // Only bookings with a stored pickup snapshot (JSON column is DB NULL otherwise).
    pickup: { not: Prisma.DbNull },
    travelDate: { gte: fromDate, lte: toDate },
    // A cancelled/refunded booking is not a stop on the run. The dashboard can
    // still ask for them explicitly via ?status=CANCELLED.
    ...(status ? { status } : { status: { notIn: ['CANCELLED', 'REFUNDED'] } }),
    ...(tourId ? { tourId } : {}),
  };

  // The pickup state lives inside a JSON snapshot, so it cannot be pushed into
  // SQL cleanly. A supplier's pickup window holds at most a few hundred rows,
  // so we load the range, derive state, then filter / sort / paginate here —
  // which keeps the counts and the pagination exact.
  const rows = await prisma.booking.findMany({
    where,
    include: {
      customer: {
        select: {
          id: true,
          name: true,
          email: true,
          phone: true,
          photoURL: true
        }
      },
      // A walk-in booked by the supplier has no customer account at all — the
      // name the driver needs lives on the guest relation.
      guest: {
        select: {
          name: true,
          email: true,
          phone: true
        }
      },
      tour: {
        select: {
          id: true,
          title: true,
          photos: true,
          // Pickup zones / points so the supplier dashboard's edit modal can
          // show and re-confirm the exact zone/location the customer chose.
          bookingAndTickets: true
        }
      }
    },
    orderBy: [{ travelDate: 'asc' }, { selectedTime: 'asc' }],
    take: MAX_PICKUP_PLANNER_ROWS + 1
  });

  // Derived state is the single source of truth — the dashboard never
  // re-infers it from field presence.
  const enriched = rows.slice(0, MAX_PICKUP_PLANNER_ROWS).map((b) => {
    const p = b.pickup && typeof b.pickup === 'object' ? b.pickup : null;
    const status = pickupStatus(p);
    const incomplete = isPickupIncomplete(p);
    const state = status === 'deferred' ? 'deferred' : incomplete ? 'incomplete' : 'confirmed';
    return {
      ...sanitizeBookingPaymentInternals(b),
      pickupStatus: status,
      pickupDeferred: !!(p && (p.pickupLater || p.skipValidation || status === 'deferred')),
      isIncomplete: incomplete,
      pickupState: state,
    };
  });

  // Counts across the whole range (before the state filter) so the KPI strip
  // and filter chips reflect the range, not just the current page.
  const counts = {
    all: enriched.length,
    deferred: enriched.filter((b) => b.pickupState === 'deferred').length,
    incomplete: enriched.filter((b) => b.pickupState === 'incomplete').length,
    confirmed: enriched.filter((b) => b.pickupState === 'confirmed').length,
    pickedUp: enriched.filter((b) => !!b.pickedUpAt).length,
  };

  let filtered = enriched;
  const stateFilter = String(pickupState || 'all').toLowerCase();
  if (stateFilter !== 'all') {
    filtered = filtered.filter((b) => b.pickupState === stateFilter);
  }
  if (pickedUp === 'true') filtered = filtered.filter((b) => !!b.pickedUpAt);
  else if (pickedUp === 'false') filtered = filtered.filter((b) => !b.pickedUpAt);

  // Range-wide search. Previously the search box filtered only the current
  // page, so a customer on page 2 looked "missing" while the page was filtered.
  const search = typeof q === 'string' ? q.trim().toLowerCase().slice(0, 100) : '';
  if (search) {
    const fields = (b) => [
      b.customer?.name,
      b.customer?.phone,
      b.customer?.email,
      // The person actually travelling — the name the driver looks for. It
      // differs from the account holder on a gift or group booking, and it is
      // the only name a supplier-created walk-in has.
      b.leadTravelerName,
      b.leadTravelerPhone,
      b.leadTravelerEmail,
      b.guest?.name,
      b.guest?.phone,
      b.guest?.email,
      b.bookingNumber,
      b.tour?.title,
      b.pickup?.address?.name,
      b.pickup?.address?.address,
      b.pickup?.place,
      b.pickup?.areaName,
      b.pickup?.locationName,
      b.travelers?.location,
    ];
    filtered = filtered.filter((b) =>
      fields(b).some((value) => String(value || '').toLowerCase().includes(search))
    );
  }

  // The supplier's drag-to-reorder stop order within a day wins; otherwise the
  // pickup time decides.
  const sorted = [...filtered].sort((a, b) => {
    const dayA = a.travelDate ? new Date(a.travelDate).getTime() : 0;
    const dayB = b.travelDate ? new Date(b.travelDate).getTime() : 0;
    if (dayA !== dayB) return dayA - dayB;
    const orderA = a.pickupOrder == null ? Number.POSITIVE_INFINITY : a.pickupOrder;
    const orderB = b.pickupOrder == null ? Number.POSITIVE_INFINITY : b.pickupOrder;
    if (orderA !== orderB) return orderA - orderB;
    return String(a.selectedTime || '').localeCompare(String(b.selectedTime || ''));
  });

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const pageSize = Math.max(1, Math.min(200, parseInt(limit, 10) || 50));
  const totalCount = sorted.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const bookings = sorted.slice((pageNum - 1) * pageSize, pageNum * pageSize);

  // Masking happens at the response boundary, AFTER the search above — the
  // supplier can still search by the customer's email, but the rows they get
  // back carry the relay address (see services/supplierContact). The driver
  // needs the phone and the name; not the guest's inbox.
  const contacts = await supplierContact.contactAddressesForBookings(bookings, supplierId);
  const maskedBookings = bookings.map((b) => {
    const next = scopeBooking(req, supplierContact.withSupplierContact(b, contacts.get(b.id) || null), {
      contactPermission: 'pickup.contact.view',
    });
    return next;
  });

  res.status(200).json({
    status: 'success',
    data: {
      bookings: maskedBookings,
      counts,
      // If the range holds more rows than the safety cap, the client warns
      // before exporting instead of silently producing a partial manifest.
      truncated: rows.length > MAX_PICKUP_PLANNER_ROWS,
      pagination: {
        currentPage: pageNum,
        totalPages,
        totalCount,
        limit: pageSize
      }
    }
  });
});

/**
 * Persist the supplier's stop order for one service day.
 * Body: { date: 'YYYY-MM-DD', order: [bookingId, ...] } — index becomes the
 * stop position, so the planner can list the run in the order it is driven.
 *
 * Reorder is a full-day operation. The old endpoint accepted any subset and
 * wrote 0..n-1, so dragging one row while a search/filter was active reset the
 * hidden rows to the same positions and corrupted the route. The dashboard
 * now fetches the complete day first; the server rejects partial orders so a
 * stale client can never silently reshuffle the run.
 */
exports.reorderPickupStops = catchAsync(async (req, res, next) => {
  const supplierId = req.supplierId;
  const { date, order } = req.body || {};

  if (!date || !Array.isArray(order) || order.length === 0) {
    return next(new AppError('date and a non-empty order array are required', 400));
  }
  if (new Set(order).size !== order.length) {
    return next(new AppError('order must not contain duplicate booking ids', 400));
  }

  const dayStart = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(dayStart.getTime())) {
    return next(new AppError('Invalid date', 400));
  }
  const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000 - 1);

  const dayBookings = await prisma.booking.findMany({
    where: {
      tour: { supplierId },
      isSimulated: false,
      pickup: { not: Prisma.DbNull },
      status: { notIn: ['CANCELLED', 'REFUNDED'] },
      travelDate: { gte: dayStart, lte: dayEnd },
    },
    select: { id: true },
  });

  const dayIds = new Set(dayBookings.map((b) => b.id));
  const submitted = new Set(order);
  const sameSize = dayIds.size === submitted.size;
  const sameMembers = sameSize && [...dayIds].every((id) => submitted.has(id));
  if (!sameMembers) {
    return next(new AppError(
      'Reorder must include every stop for the day. Refresh the planner and try again.',
      400
    ));
  }

  await prisma.$transaction(
    order.map((bookingId, index) =>
      prisma.booking.update({ where: { id: bookingId }, data: { pickupOrder: index } })
    )
  );

  logActivity({
    userId: supplierId,
    action: 'booking.pickup_reordered',
    resource: 'Booking',
    resourceId: order[0],
    metadata: { date, count: order.length },
  }).catch((err) => logger.warn('[booking] logActivity failed:', err?.message));

  res.status(200).json({ status: 'success', data: { order } });
});

/**
 * Update a booking's pickup details (suppliers only) and notify the customer.
 *
 * The customer app and the pickup-update email render `pickup.address`; the
 * supplier dashboard now sends that object as `pickupAddress` when it moves
 * the point. Flat lat/lng remain accepted for callers that predate the field,
 * and are mirrored into `address` so every surface shows one location.
 */
exports.updateBookingPickup = catchAsync(async (req, res, next) => {
  const supplierId = req.supplierId;
  const { id } = req.params;
  const {
    pickupTime,
    pickupPlace,
    instructions,
    locationName,
    areaName,
    lat,
    lng,
    pickupAddress,
    pickedUp,
  } = req.body;

  const booking = await prisma.booking.findFirst({
    where: { id, tour: { supplierId } }
    // Scalar fields include paymentTiming/paymentStatus, which decide whether
    // the pickup email may be sent before payment.
  });

  if (!booking) {
    return next(new AppError('Booking not found or access denied', 404));
  }

  // A cancelled/completed/no-show booking is history, not an editable stop.
  if (['CANCELLED', 'REFUNDED', 'COMPLETED', 'NO_SHOW'].includes(booking.status)) {
    return next(new AppError('This booking can no longer be edited', 400));
  }

  const parsedPickup = typeof booking.pickup === 'string'
    ? (() => { try { return JSON.parse(booking.pickup); } catch { return null; } })()
    : booking.pickup;
  const current = parsedPickup && typeof parsedPickup === 'object' ? parsedPickup : {};
  const currentAddress = current.address && typeof current.address === 'object'
    ? current.address
    : null;

  const pickupFieldsProvided = [
    pickupTime, pickupPlace, instructions, locationName, areaName, lat, lng, pickupAddress,
  ].some((value) => value !== undefined);

  const data = {};
  if (pickupFieldsProvided) {
    const nextAddress = pickupAddress !== undefined
      ? normalizePickupAddress(pickupAddress)
      : currentAddress;

    const currentLat = current.lat == null || current.lat === '' ? null : Number(current.lat);
    const currentLng = current.lng == null || current.lng === '' ? null : Number(current.lng);
    let nextLat = Number.isFinite(currentLat) ? currentLat : null;
    let nextLng = Number.isFinite(currentLng) ? currentLng : null;
    if (pickupAddress !== undefined) {
      nextLat = nextAddress?.lat ?? null;
      nextLng = nextAddress?.lng ?? null;
    } else if (lat !== undefined || lng !== undefined) {
      if (lat !== undefined) nextLat = lat === null ? null : Number(lat);
      if (lng !== undefined) nextLng = lng === null ? null : Number(lng);
    }

    // A legacy caller that only sends top-level lat/lng used to update a pin
    // the customer app/email never read (`pickup.address` stayed stale). Mirror
    // the new point into the existing address object so every surface agrees.
    const mirroredAddress =
      pickupAddress === undefined && currentAddress && (lat !== undefined || lng !== undefined)
        ? { ...currentAddress, lat: nextLat, lng: nextLng }
        : null;

    const updatedPickup = {
      ...current,
      ...(pickupTime !== undefined ? { time: String(pickupTime).trim() } : {}),
      ...(pickupPlace !== undefined ? { place: String(pickupPlace).trim() } : {}),
      ...(instructions !== undefined ? { instructions: String(instructions).trim() } : {}),
      ...(locationName !== undefined ? { locationName: String(locationName).trim() } : {}),
      ...(areaName !== undefined ? { areaName: String(areaName).trim() } : {}),
      ...(pickupAddress !== undefined ? { address: nextAddress } : {}),
      ...(mirroredAddress ? { address: mirroredAddress } : {}),
      ...(pickupAddress !== undefined || lat !== undefined || lng !== undefined
        ? { lat: nextLat, lng: nextLng }
        : {}),
      // Moving the point without replacement context must not leave the old
      // hotel/zone label behind: the card would show the new street next to
      // "Kempinski Hotel", and the email would name the old landmark.
      ...(pickupAddress !== undefined && pickupPlace === undefined ? { place: '' } : {}),
      ...(pickupAddress !== undefined && areaName === undefined ? { areaName: '' } : {}),
      ...(pickupAddress !== undefined && locationName === undefined ? { locationName: '' } : {}),
      updatedBy: req.user.id,
      updatedAt: new Date().toISOString(),
    };

    // Only a real location confirms the pickup. Editing instructions alone on
    // a deferred booking used to write `pickupLater: false` + `status:
    // 'confirmed'` and silently turned "customer will arrange later" into a
    // confirmed pickup with no address.
    if (hasPickupLocation(updatedPickup)) {
      updatedPickup.pickupLater = false;
      delete updatedPickup.skipValidation;
    }
    updatedPickup.status = pickupStatus(updatedPickup);
    data.pickup = updatedPickup;
  }

  // Marking a stop picked up (or un-marking it) is a run action, not a pickup
  // detail change, so it never emails/notifies the customer.
  if (pickedUp !== undefined) {
    data.pickedUpAt = pickedUp ? new Date() : null;
  }

  if (Object.keys(data).length === 0) {
    return next(new AppError('No pickup changes provided', 400));
  }

  const updatedBooking = await prisma.booking.update({ where: { id }, data });

  // Notify the customer (in-app + email) only when the pickup details actually
  // changed. `pickupFieldsProvided` merely says the supplier sent a form; it
  // said nothing about whether anything moved, so re-saving identical details
  // mailed a "Your pickup details have been updated" notice whose previous and
  // new rows were the same value.
  const pickupChangeResult = data.pickup ? pickupChange(current, data.pickup) : null;
  let pickupNotification = null;
  if (pickupChangeResult) {
    const changed = !!pickupChangeResult.changed;
    const unpaidReservation = booking.paymentTiming === 'later' && booking.paymentStatus !== 'SUCCEEDED';
    const emailSuppressedReason = changed && unpaidReservation ? 'AWAITING_PAYMENT' : null;

    if (changed) {
      enqueueNotification({
        userId: booking.customerId,
        type: 'PICKUP_UPDATED',
        title: 'Pickup details updated',
        message: 'Your pickup details have been updated by the supplier. Please check your booking.',
        data: { bookingId: booking.id, pickup: true }
      }).catch((err) => console.error('[Notification] enqueueNotification (pickup update) failed:', err.message));

      // Reserve-now-pay-later bookings: suppress pickup-update emails until
      // payment succeeds. The customer's charge-time confirmation email
      // (pay-later-charged) renders the latest pickup once charged, so the
      // update merges into the single confirmation email.
      if (!unpaidReservation) {
        enqueueEmail({
          type: 'pickup-details-updated',
          bookingId: booking.id,
          data: { previousPickupLocation: pickupChangeResult.previousPickupLocation },
        })
        .catch((err) => console.error('[Email] pickup-details-updated failed:', err.message));
      }
    }

    // The dashboard uses these flags instead of promising "customer notified"
    // after a no-op save or an email that was deliberately held for payment.
    pickupNotification = {
      changed,
      inAppQueued: changed,
      emailQueued: changed && !unpaidReservation,
      emailSuppressedReason,
    };
  }

  logActivity({
    userId: supplierId,
    action: 'booking.pickup_updated',
    resource: 'Booking',
    resourceId: id,
    metadata: { hadPickup: !!booking.pickup, pickedUp: pickedUp !== undefined ? !!pickedUp : undefined }
  }).catch((err) => logger.warn('[booking] logActivity failed:', err?.message));

  res.status(200).json({
    status: 'success',
    data: { booking: updatedBooking, pickupNotification }
  });
});

/**
 * Update booking status (suppliers only)
 */
exports.updateBookingStatus = catchAsync(async (req, res, next) => {
  const { id } = req.params;
  const { status, supplierNotes, reason } = req.body;
  const supplierId = req.supplierId;

  const booking = await prisma.booking.findFirst({
    where: {
      id,
      tour: {
        supplierId
      }
    },
    include: {
      customer: true,
      tour: true
    }
  });

  if (!booking) {
    return next(new AppError('Booking not found or access denied', 404));
  }

  // ── Notes-only update ──
  // Saving "customer arrives at 9am, needs a child seat" must not require a
  // status transition (and the schema refuses an entirely empty write). No
  // customer notification: nothing about the booking changed for them.
  if (!status) {
    const notesOnly = await prisma.booking.update({
      where: { id },
      data: { supplierNotes, updatedAt: new Date() },
    });

    logActivity({
      userId: supplierId,
      action: 'booking.notes_updated',
      resource: 'Booking',
      resourceId: id,
      metadata: { cleared: supplierNotes === '' },
    }).catch((err) => logger.warn('[booking] logActivity failed:', err?.message));

    return res.status(200).json({ status: 'success', data: { booking: notesOnly } });
  }

  const VALID_TRANSITIONS = {
    PENDING:   ['CONFIRMED', 'CANCELLED'],
    CONFIRMED: ['COMPLETED', 'CANCELLED', 'NO_SHOW'],
    COMPLETED: [],
    CANCELLED: ['REFUNDED'],
    REFUNDED:  [],
    NO_SHOW:   [],
  };

  const allowed = VALID_TRANSITIONS[booking.status] || [];
  if (!allowed.includes(status)) {
    return next(new AppError(
      `Cannot transition booking from ${booking.status} to ${status}. Allowed: ${allowed.join(', ') || 'none'}`,
      400
    ));
  }

  // ── Guard: reject PENDING→CONFIRMED when activity date has passed ──
  if (booking.status === 'PENDING' && status === 'CONFIRMED') {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    if (new Date(booking.travelDate) < today) {
      return next(new AppError('Cannot confirm a booking with a past activity date. Cancel this booking instead.', 400));
    }
  }

  // ── Supplier-initiated cancellation (GetYourGuide-style structured flow) ──
  // All money rules live in supplierCancellation.cancelBySupplier:
  // mandatory structured reason + T&C ack (zod rejects anything else at the
  // route), ALWAYS-full refund for supplier-caused cancels, 25% fee for
  // operational reasons, and the customer's 48h reschedule-or-refund window.
  if (status === 'CANCELLED') {
    // From 00:00 on the activity day a supplier cannot cancel: the trip is
    // due to run, and a supplier-caused cancellation refunds the customer in
    // full. Marking completed/no-show is the correct post-activity action.
    if (cancellationClosedForActivity(booking)) {
      return next(new AppError(
        'Cancellation is closed on the day of the activity. Mark the booking completed or no-show instead.',
        400,
      ));
    }

    // Admin-approval gate: park the request instead of executing — nothing
    // on the booking/money/customer side runs until an admin approves.
    const { requiresApproval, createCancellationRequest } =
      require('../services/cancellationRequestService');
    if (requiresApproval()) {
      const created = await createCancellationRequest({ booking, payload: req.body, supplierId, req });
      return res.status(200).json({ status: 'success', data: created });
    }

    const result = await cancelBySupplier({
      booking,
      payload: req.body,
      supplierId,
      req,
    });

    // supplierNotes are written by the wizard too — persist them alongside.
    if (supplierNotes !== undefined && supplierNotes !== null) {
      result.booking = await prisma.booking.update({
        where: { id },
        data: { supplierNotes, updatedAt: new Date() },
      });
    }

    return res.status(200).json({
      status: 'success',
      data: {
        booking: result.booking,
        cancellation: {
          refundStatus: result.refundStatus,
          refundAmount: result.refundAmount,
          refundExecuted: result.refundExecuted,
          fee: result.fee,
          countsTowardRate: result.countsTowardRate,
          choiceDeadline: result.choiceDeadline ? result.choiceDeadline.toISOString() : null,
        },
      },
    });
  }

  // ── Non-cancellation status transitions ──
  const updatedBooking = await prisma.booking.update({
    where: { id },
    data: {
      status,
      supplierNotes,
      updatedAt: new Date()
    }
  });

  // A pending cancellation request cannot survive a conflicting transition.
  if (!['PENDING', 'PROCESSING', 'CONFIRMED'].includes(status)) {
    const { supersedePendingRequests } = require('../services/cancellationRequestService');
    await supersedePendingRequests(id, `Booking moved to ${status}`);
  }

  // Send notification to customer
  const statusMessages = {
    CONFIRMED: 'Your booking has been confirmed',
    COMPLETED: 'Your tour has been completed',
    NO_SHOW: 'Marked as no-show'
  };

  if (statusMessages[status]) {
    enqueueNotification({
      userId: booking.customerId,
      type: 'BOOKING_CONFIRMED',
      title: 'Booking Update',
      message: statusMessages[status],
      data: { bookingId: booking.id }
    }).catch((err) => console.error('[Notification] enqueueNotification (booking update) failed:', err.message));
  }

  // Completed + paid → nudge the customer to write a review (legacy/Travio flow).
  if (status === 'COMPLETED') {
    const { notifyBookingCompleted } = require('../services/reviewRequestNotify');
    const tour = booking.tourId
      ? await prisma.tour.findUnique({
          where: { id: booking.tourId },
          select: { id: true, slug: true, title: true },
        })
      : null;
    notifyBookingCompleted({ ...booking, tour }, tour);
  }

  // Manual-confirmation flow: when a supplier accepts a previously-awaiting
  // (paid PENDING) booking, the customer receives the confirmation email.
  if (status === 'CONFIRMED' && booking.status === 'PENDING' && booking.paymentStatus === 'SUCCEEDED') {
    enqueueEmail({ type: 'booking-confirmed', bookingId: booking.id })
      .catch((err) => console.error('[Email] booking-confirmed (manual accept) failed:', err.message));
  }

  // Log activity (fire-and-forget)
  logActivity({
    userId: supplierId,
    action: 'booking.status_updated',
    resource: 'Booking',
    resourceId: booking.id,
    metadata: { oldStatus: booking.status, newStatus: status }
  }).catch((err) => logger.warn('[booking] logActivity failed:', err?.message));

  enqueueEvent({
    name: `booking.status_${status.toLowerCase()}`,
    userId: supplierId,
    req,
    resource: 'Booking',
    resourceId: booking.id,
    properties: { oldStatus: booking.status, newStatus: status, tourId: booking.tourId },
  });

  res.status(200).json({
    status: 'success',
    data: { booking: updatedBooking }
  });
});

// ================================
// HELPER FUNCTIONS
// ================================

/**
 * POST /bookings/supplier/cancel-batch — the bulk cancellation wizard.
 * One tour, one date range, one structured reason. Optionally blocks the
 * dates ("stop accepting bookings") so nobody keeps selling them.
 */
exports.cancelBookingsBatch = catchAsync(async (req, res, next) => {
  const supplierId = req.supplierId;
  const { tourId, dateFrom, dateTo, selectedTime, stopAcceptingBookings, ...payload } = req.body;
  const filters = { tourId, dateFrom, dateTo, selectedTime, stopAcceptingBookings };

  // Admin-approval gate: submit requests instead of executing. Stop-selling
  // still applies immediately (snapshot-reverted on reject/withdraw).
  const { requiresApproval, submitCancellationRequests } =
    require('../services/cancellationRequestService');
  const result = requiresApproval()
    ? await submitCancellationRequests({ supplierId, payload, filters, req })
    : await cancelBatchBySupplier({ supplierId, payload, filters, req });

  res.status(200).json({ status: 'success', data: result });
});

/**
 * GET /bookings/cancellation-reasons — the reason taxonomy the wizard
 * renders (single source of truth: backend owns the categories/codes, the
 * dashboards just display them).
 */
exports.getCancellationReasons = catchAsync(async (req, res) => {
  const { getReasonsByCategory, REASONS, SYSTEM_CODES, CATEGORIES, cancellationFeePct } =
    require('../services/cancellationReasons');

  res.status(200).json({
    status: 'success',
    data: {
      categories: Object.values(CATEGORIES),
      reasons: REASONS,
      byCategory: getReasonsByCategory(),
      systemCodes: SYSTEM_CODES,
      feePct: cancellationFeePct(),
      choiceWindowHours: CHOICE_WINDOW_HOURS,
    },
  });
});

/**
 * GET /bookings/cancellation-choice/:token (PUBLIC)
 * Storefront page preview: what the customer is deciding on (tour, date,
 * deadline, current state) before they click reschedule-or-refund.
 */
exports.getCancellationChoice = catchAsync(async (req, res, next) => {
  const parsed = verifyChoiceToken(req.params.token);
  if (!parsed) return next(new AppError('This link is invalid or has expired', 400));

  const booking = await prisma.booking.findUnique({
    where: { id: parsed.bookingId },
    include: {
      // `Tour` has no `timeZone` column — selecting one made Prisma reject the
      // whole query with a PrismaClientValidationError. Nothing below reads a
      // time zone, so the field is simply gone.
      tour: { select: { id: true, title: true, slug: true, coverPhoto: true } },
    },
  });
  if (!booking || booking.cancellationOrigin !== 'SUPPLIER') {
    return next(new AppError('This link is invalid or has expired', 400));
  }

  res.status(200).json({
    status: 'success',
    data: {
      token: req.params.token,
      bookingNumber: booking.bookingNumber,
      tourTitle: booking.tour.title,
      tourSlug: booking.tour.slug,
      coverPhoto: booking.tour.coverPhoto,
      travelDate: booking.travelDate,
      selectedTime: booking.selectedTime,
      refundAmount: booking.refundAmount != null ? Number(booking.refundAmount) : Number(booking.grossAmount),
      currency: booking.currency,
      choiceDeadline: booking.cancellationChoiceDeadline
        ? booking.cancellationChoiceDeadline.toISOString()
        : parsed.deadline.toISOString(),
      resolvedStatus: booking.status === 'CANCELLED' ? null : 'RESCHEDULED',
      customerChoice: booking.customerChoice,
      refundStatus: booking.refundStatus,
      choiceWindowHours: CHOICE_WINDOW_HOURS,
    },
  });
});

/**
 * POST /bookings/cancellation-choice (PUBLIC)
 * The customer's decision from the emailed signed link:
 *   choice = 'REFUND'      → full refund executed now
 *   choice = 'RESCHEDULE'  → booking restored on newTravelDate (availability-checked)
 */
exports.resolveCancellationChoice = catchAsync(async (req, res, next) => {
  const { token, choice, newTravelDate } = req.body || {};
  if (!token || typeof token !== 'string') return next(new AppError('token is required', 400));

  const result = await applyCustomerChoice({ token, choice, newTravelDate });

  res.status(200).json({ status: 'success', data: result });
});

module.exports = exports;

