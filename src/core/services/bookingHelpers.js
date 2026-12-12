/**
 * Booking Helpers - Production Ready
 * Utility functions for booking management
 * 
 * @author Tour Platform Team
 * @version 1.0.0
 */

const prisma = require('./prismaClient');
const getConfig = require('./getConfig');

/**
 * Generate unique booking number
 */
/**
 * Booking references are a per-prefix per-year sequence.
 *
 * `tx` is optional and preferred inside an outer transaction: the counter
 * increment then belongs to that transaction, so a rolled-back booking does
 * not burn a number — and, more importantly, calling `prisma.$transaction`
 * from inside an interactive transaction opens a SECOND connection, which is
 * exactly the nested-transaction hazard this codebase must not introduce.
 */
async function generateBookingNumber(prefix = 'TRA', tx = null) {
  const year = new Date().getFullYear();
  const timestamp = Date.now().toString().slice(-8);

  const bump = async (client) => client.bookingCounter.upsert({
    where: { prefix_year: { prefix, year } },
    create: { prefix, year, count: 1 },
    update: { count: { increment: 1 } },
  });

  const counter = tx
    ? (await bump(tx)).count
    : (await prisma.$transaction(async (t) => (await bump(t)).count));

  return `${prefix}-${timestamp}-${year}-${String(counter).padStart(2, '0')}`;
}

/**
 * Validate traveler information
 */
function validateTravelerInfo(travelers, opts = {}) {
  const errors = [];

  if (!travelers || typeof travelers !== 'object') {
    errors.push('Traveler information is required');
    return { isValid: false, errors, totalTravelers: 0 };
  }

  const { travelerCount } = require('./availabilityCore');
  const totalTravelers = travelerCount(travelers);
  if (totalTravelers === 0) {
    errors.push('At least one traveler is required');
  }

  if (!travelers.phoneNumber) {
    errors.push('A valid phone number (WhatsApp) is required for contact');
  } else {
    const { validatePhone } = require('./phoneValidation');
    const result = validatePhone(travelers.phoneNumber);
    if (!result.isValid) {
      errors.push('A valid phone number is required. Use international format (e.g., +12025551234)');
    }
  }

  // Location is required for address-based pickup flows. Area-based pickup
  // (Expedition storefront) validates location via resolvePickupSelection
  // instead, so callers can skip this check with { requireLocation: false }.
  if (opts.requireLocation !== false && (!travelers.location || travelers.location.trim().length < 3)) {
    errors.push('Your location (city/country) is required');
  }

  return {
    isValid: errors.length === 0,
    errors,
    totalTravelers
  };
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function isValidEmail(email) {
  return typeof email === 'string' && EMAIL_REGEX.test(email.trim());
}

/**
 * Calculate booking totals including taxes and fees
 */
async function calculateBookingTotals(subtotal, currency = 'USD', promoCode = null) {
  let total = subtotal;
  let taxes = 0;
  let fees = 0;
  let discount = 0;
  
  // Calculate taxes (simplified - in production, use tax service)
  const taxRates = {
    'USD': 0.08, // 8% for US
    'EUR': 0.20, // 20% VAT for EU
    'GBP': 0.20, // 20% VAT for UK
    'CAD': 0.13, // 13% HST for Canada
  };
  
  const taxRate = taxRates[currency] || 0;
  taxes = subtotal * taxRate;
  
  // Calculate platform fees from system config
  fees = parseFloat(await getConfig('commission.platform_fee', '2.50'));
  
  // Apply promo code discount (simplified)
  if (promoCode) {
    // In production, validate promo code against database
    discount = subtotal * 0.10; // 10% discount example
  }
  
  total = subtotal + taxes + fees - discount;
  
  return {
    subtotal: Math.round(subtotal * 100) / 100,
    taxes: Math.round(taxes * 100) / 100,
    fees: Math.round(fees * 100) / 100,
    discount: Math.round(discount * 100) / 100,
    total: Math.round(total * 100) / 100,
    currency
  };
}

/**
 * Check booking conflicts for supplier
 */
async function checkBookingConflicts(supplierId, travelDate, selectedTime, excludeBookingId = null) {
  try {
    const where = {
      tour: {
        supplierId
      },
      travelDate: new Date(travelDate),
      status: {
        in: ['PENDING', 'CONFIRMED']
      }
    };
    
    if (selectedTime) {
      where.selectedTime = selectedTime;
    }
    
    if (excludeBookingId) {
      where.id = {
        not: excludeBookingId
      };
    }
    
    const conflictingBookings = await prisma.booking.findMany({
      where,
      include: {
        tour: {
          select: {
            title: true
          }
        },
        customer: {
          select: {
            name: true,
            email: true
          }
        }
      }
    });
    
    return {
      hasConflicts: conflictingBookings.length > 0,
      conflicts: conflictingBookings
    };
  } catch (error) {
    console.error('❌ Check booking conflicts failed:', error);
    return { hasConflicts: false, conflicts: [] };
  }
}

/**
 * Get booking statistics for date range
 */
async function getBookingStats(supplierId = null, startDate, endDate) {
  try {
    const where = {
      travelDate: {
        gte: new Date(startDate),
        lte: new Date(endDate)
      }
    };
    
    if (supplierId) {
      where.tour = {
        supplierId
      };
    }
    
    const [
      totalBookings,
      bookingsByStatus,
      revenueStats,
      dailyBookings
    ] = await Promise.all([
      prisma.booking.count({ where }),
      
      prisma.booking.groupBy({
        by: ['status'],
        where,
        _count: true
      }),
      
      prisma.booking.aggregate({
        where: {
          ...where,
          status: 'CONFIRMED'
        },
        _sum: {
          grossAmount: true,
          supplierPayout: true,
          platformCommission: true
        },
        _avg: {
          grossAmount: true
        }
      }),
      
      prisma.$queryRaw`
        SELECT 
          DATE("selectedDate") as date,
          COUNT(*) as bookings,
          SUM(CASE WHEN status = 'CONFIRMED' THEN "total" ELSE 0 END) as revenue
        FROM "Booking" b
        ${supplierId ? `JOIN "Tour" t ON b."tourId" = t.id` : ''}
        WHERE b."selectedDate" >= ${new Date(startDate)}
          AND b."selectedDate" <= ${new Date(endDate)}
          ${supplierId ? `AND t."supplierId" = ${supplierId}` : ''}
        GROUP BY DATE("selectedDate")
        ORDER BY date
      `
    ]);
    
    return {
      totalBookings,
      bookingsByStatus,
      revenue: {
        total: revenueStats._sum.grossAmount || 0,
        supplierPayout: revenueStats._sum.supplierPayout || 0,
        commission: revenueStats._sum.platformCommission || 0,
        average: revenueStats._avg.grossAmount || 0
      },
      dailyTrend: dailyBookings
    };
  } catch (error) {
    console.error('❌ Get booking stats failed:', error);
    throw error;
  }
}

/**
 * Generate booking confirmation data
 */
function generateBookingConfirmation(booking, tour, customer) {
  return {
    bookingNumber: booking.bookingNumber,
    customer: {
      name: customer.name,
      email: customer.email
    },
    tour: {
      title: tour.title,
      supplier: tour.supplier.name,
      photos: tour.photos
    },
    schedule: {
      date: booking.travelDate,
      time: booking.selectedTime
    },
    travelers: booking.travelers,
    pricing: {
      subtotal: booking.subtotal,
      taxes: booking.taxes,
      fees: booking.fees,
      total: booking.grossAmount,
      currency: booking.currency
    },
    specialRequests: booking.specialRequests,
    status: booking.status,
    createdAt: booking.createdAt
  };
}

/**
 * Normalize a JSON blob (Prisma Json can arrive as object or string).
 */
function normalizeBlob(value) {
  if (value == null) return null;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return null; }
  }
  return value;
}

/**
 * Resolve the concrete activity start time for a booking. When a time slot is
 * stored we anchor the clock to that wall-clock time (UTC by default, matching
 * how the booking advance-cutoff compares today).
 */
function activityStart(booking) {
  const date = new Date(booking && booking.travelDate);
  if (!Number.isFinite(date.getTime())) return null;
  let startMs = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  const time = booking && booking.selectedTime;
  if (typeof time === 'string' && /^\d{1,2}:\d{2}/.test(time)) {
    const [h, m] = time.split(':').map((n) => parseInt(n, 10) || 0);
    startMs += (h * 60 + m) * 60 * 1000;
  }
  return new Date(startMs);
}

/**
 * Modification cutoff (hours before the activity start) for a booking.
 * Defaults to the tour's cancellation window, then 24h.
 */
function modificationCutoffHours(booking, tour) {
  const bt = normalizeBlob(tour && tour.bookingAndTickets) || {};
  if (Number.isFinite(bt.modificationCutoffHours)) return Math.max(0, Number(bt.modificationCutoffHours));
  const cancel = bt.cancellationPolicy && typeof bt.cancellationPolicy === 'object' ? bt.cancellationPolicy : null;
  if (cancel && Number.isFinite(cancel.cancellationWindowHours)) return Math.max(0, Number(cancel.cancellationWindowHours));
  return 24;
}

/**
 * Legacy shape kept for backward compatibility / older callers. Prefer
 * evaluateModifyPolicy (richer result) in new code.
 */
function canModifyBooking(booking, tour) {
  const evalResult = evaluateModifyPolicy(booking, tour);
  if (!evalResult.allowed && ['COMPLETED', 'CANCELLED', 'REFUNDED', 'NO_SHOW'].includes(booking && booking.status)) {
    return { canModify: false, reason: 'Booking cannot be modified in current status' };
  }
  return {
    canModify: evalResult.allowed,
    reason: evalResult.allowed ? null : evalResult.reason,
  };
}

/**
 * Evaluate whether a customer booking can be modified (party size / date /
 * time). Mirrors the cancellation window by default (24h), is time-slot aware,
 * and locks out terminal states plus all-sales-final / changes-disabled tours.
 *
 * Returns { allowed, reason?, cutoffHours, deadline?, allSalesFinal? }.
 */
function evaluateModifyPolicy(booking, tour, now = new Date()) {
  const status = booking && booking.status;
  if (!['PENDING', 'CONFIRMED'].includes(status) || ['COMPLETED', 'CANCELLED', 'REFUNDED', 'NO_SHOW'].includes(status)) {
    return { allowed: false, reason: 'Booking cannot be modified in current status', cutoffHours: 0, deadline: null };
  }
  // PENDING is only editable when it is an uncharged reserve-now-pay-later
  // reservation; pay-now bookings are materialized straight to CONFIRMED.
  if (status === 'PENDING' && booking.paymentTiming !== 'later') {
    return { allowed: false, reason: 'Booking is awaiting payment and cannot be modified yet', cutoffHours: 0, deadline: null };
  }

  const bt = normalizeBlob(tour && tour.bookingAndTickets) || {};
  const cancel = bt.cancellationPolicy && typeof bt.cancellationPolicy === 'object' ? bt.cancellationPolicy : null;
  const type = (cancel && cancel.type) || bt.cancellationType || 'standard';

  if (type === 'all_sales_final') {
    return { allowed: false, reason: 'Changes are not available for this booking', cutoffHours: 0, deadline: null, allSalesFinal: true };
  }
  if (bt.changesAllowed === false) {
    return { allowed: false, reason: 'Changes are not available for this tour', cutoffHours: 0, deadline: null };
  }

  const start = activityStart(booking);
  if (!start) {
    return { allowed: false, reason: 'Unable to determine the activity start time', cutoffHours: 0, deadline: null };
  }

  const cutoffHours = modificationCutoffHours(booking, tour);
  const hoursUntil = (start - new Date(now)) / (60 * 60 * 1000);
  const deadline = new Date(start.getTime() - cutoffHours * 60 * 60 * 1000);

  if (!Number.isFinite(hoursUntil) || hoursUntil < cutoffHours) {
    return {
      allowed: false,
      reason: `Modifications are not allowed within ${cutoffHours} hour${cutoffHours === 1 ? '' : 's'} of the activity start`,
      cutoffHours,
      deadline,
    };
  }

  return { allowed: true, reason: null, cutoffHours, deadline };
}

/**
 * The `modify` block every customer-facing booking detail carries.
 *
 * It lives here, next to the policy it renders, because Travio Ghana's brand
 * handler built its own response and quietly left this field out — so the
 * storefront's "Edit trip" button, which only appears when `modify.allowed` is
 * true, was hidden for every booking on that brand. The API accepted changes
 * the whole time; the customer just had no way to ask for one.
 *
 * @param {object} booking row with `tour` included (policy reads bookingAndTickets)
 * @returns {Promise<{allowed: boolean, reason: string|null, cutoffHours: number|null,
 *   deadline: string|null, pendingPayment: object|null}>}
 */
async function customerModifyState(booking) {
  const policy = evaluateModifyPolicy(booking, booking.tour);

  // A parked change is one awaiting a top-up payment. BookingChange may not
  // exist on very old databases, hence the guard; a missing table must not
  // take the whole booking detail down.
  let pendingPayment = null;
  try {
    if (prisma.bookingChange) {
      pendingPayment = await prisma.bookingChange.findFirst({
        where: { bookingId: booking.id, status: 'PENDING_PAYMENT' },
        select: {
          id: true,
          delta: true,
          expiresAt: true,
          createdAt: true,
          paymentIntentId: true,
        },
        orderBy: { createdAt: 'desc' },
      });
    }
  } catch { pendingPayment = null; }

  return {
    allowed: policy.allowed,
    reason: policy.reason,
    cutoffHours: policy.cutoffHours != null ? policy.cutoffHours : null,
    deadline: policy.deadline ? policy.deadline.toISOString() : null,
    pendingPayment: pendingPayment
      ? {
          changeId: pendingPayment.id,
          amount: pendingPayment.delta != null ? Number(pendingPayment.delta) : null,
          expiresAt: pendingPayment.expiresAt ? pendingPayment.expiresAt.toISOString() : null,
          createdAt: pendingPayment.createdAt.toISOString(),
        }
      : null,
  };
}

/**
 * Evaluate a booking against its tour's cancellation policy.
 * Single source of truth for cancellation eligibility and refund amounts.
 *
 * - all_sales_final: cancellation allowed, but never refunded
 * - standard/custom: allowed outside cancellationWindowHours, refunded by refundPercentage
 * - A cancellationWindowHours of 0 is valid (window is open); it must not fall back to 24
 *
 * The returned object is additive: existing callers read `allowed`,
 * `refundAmount`, `refundPercentage`, `reason` and `windowHours`, while the
 * cancellation-email layer also reads `deadline`, `isLate`, `refundEligible`
 * and `policyType`. Lateness is derived from the deadline comparison only —
 * never from whether a refund happened to succeed.
 */
function evaluateCancellationPolicy(booking, tour, cancellationDate = new Date()) {
  const bookingDate = new Date(booking.travelDate);
  const hoursUntilBooking = (bookingDate - cancellationDate) / (1000 * 60 * 60);
  const validTravelDate = Number.isFinite(bookingDate.getTime());

  const policy = tour?.bookingAndTickets?.cancellationPolicy;

  if (!policy) {
    // Default policy: full refund if more than 24 hours
    const windowHours = 24;
    const eligible = Number.isFinite(hoursUntilBooking) && hoursUntilBooking >= windowHours;
    return {
      allowed: eligible,
      refundAmount: eligible ? parseFloat(booking.grossAmount) : 0,
      refundPercentage: eligible ? 100 : 0,
      reason: eligible ? 'Full refund (24+ hours notice)' : 'No refund (less than 24 hours)',
      windowHours,
      policyType: 'standard',
      deadline: validTravelDate ? new Date(bookingDate.getTime() - windowHours * 60 * 60 * 1000) : null,
      isLate: Number.isFinite(hoursUntilBooking) && hoursUntilBooking < windowHours,
      refundEligible: eligible,
    };
  }

  const type = policy.type || 'standard';
  const windowHours = Number.isFinite(policy.cancellationWindowHours) ? policy.cancellationWindowHours : 24;
  const refundPercentage = Number.isFinite(policy.refundPercentage) ? policy.refundPercentage : 100;
  const deadline = validTravelDate ? new Date(bookingDate.getTime() - windowHours * 60 * 60 * 1000) : null;

  if (type === 'all_sales_final') {
    return {
      allowed: true,
      refundAmount: 0,
      refundPercentage: 0,
      reason: 'No refund - all sales final',
      windowHours: 0,
      policyType: 'all_sales_final',
      deadline: null,
      isLate: false,
      refundEligible: false,
    };
  }

  if (!Number.isFinite(hoursUntilBooking) || hoursUntilBooking < windowHours) {
    return {
      allowed: false,
      refundAmount: 0,
      refundPercentage: 0,
      reason: `Cancellation not allowed within ${windowHours} hours of tour`,
      windowHours,
      policyType: type,
      deadline,
      isLate: true,
      refundEligible: false,
    };
  }

  const refundAmount = Math.round(parseFloat(booking.grossAmount) * (refundPercentage / 100) * 100) / 100;
  return {
    allowed: true,
    refundAmount,
    refundPercentage,
    reason: refundPercentage >= 100 ? 'Full refund available' : `Partial refund (${refundPercentage}%) available`,
    windowHours,
    policyType: type,
    deadline,
    isLate: false,
    refundEligible: refundPercentage > 0,
  };
}

/**
 * Calculate refund amount based on cancellation policy
 */
function calculateRefundAmount(booking, tour, cancellationDate = new Date()) {
  const { refundAmount, refundPercentage, reason } = evaluateCancellationPolicy(booking, tour, cancellationDate);
  return { refundAmount, refundPercentage, reason };
}

/**
 * Get upcoming bookings for reminders
 */
async function getUpcomingBookings(hoursAhead = 24) {
  try {
    const reminderTime = new Date();
    reminderTime.setHours(reminderTime.getHours() + hoursAhead);
    
    const bookings = await prisma.booking.findMany({
      where: {
        status: 'CONFIRMED',
        travelDate: {
          gte: new Date(),
          lte: reminderTime
        }
      },
      include: {
        customer: {
          select: {
            id: true,
            name: true,
            email: true,
            phone: true
          }
        },
        tour: {
          select: {
            title: true,
            supplier: {
              select: {
                name: true,
                phone: true,
                email: true
              }
            }
          }
        }
      }
    });
    
    return bookings;
  } catch (error) {
    console.error('❌ Get upcoming bookings failed:', error);
    return [];
  }
}

module.exports = {
  generateBookingNumber,
  validateTravelerInfo,
  isValidEmail,
  calculateBookingTotals,
  checkBookingConflicts,
  getBookingStats,
  generateBookingConfirmation,
  canModifyBooking,
  evaluateModifyPolicy,
  customerModifyState,
  modificationCutoffHours,
  activityStart,
  evaluateCancellationPolicy,
  calculateRefundAmount,
  getUpcomingBookings
};