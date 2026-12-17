const { z } = require('zod');
const { isValidPhoneNumber } = require('libphonenumber-js');

// Non-numeric metadata keys allowed inside the travelers object (they are never
// counted toward capacity or pricing). Everything else must be a traveler count.
const TRAVELER_META_KEYS = new Set(['phoneNumber', 'location', 'details']);

/** Sum every numeric traveler-count key in the travelers object. */
function sumTravelerCounts(travelers) {
  if (!travelers || typeof travelers !== 'object') return 0;
  let total = 0;
  for (const [key, value] of Object.entries(travelers)) {
    if (TRAVELER_META_KEYS.has(key)) continue;
    if (typeof value === 'number' && Number.isInteger(value) && value > 0) total += value;
  }
  return total;
}

const travelerSchema = z.object({
  adults: z.number().int().min(0).max(50).default(0),
  children: z.number().int().min(0).max(50).default(0),
  infants: z.number().int().min(0).max(50).default(0),
}).passthrough().superRefine((val, ctx) => {
  // Any additional category keys (seniors, students, youth, …) must be valid
  // non-negative integer counts, and the total must be at least 1.
  for (const [key, value] of Object.entries(val)) {
    if (TRAVELER_META_KEYS.has(key)) continue;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 50) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [key],
        message: `Traveler count for "${key}" must be a non-negative integer up to 50`,
      });
    }
  }
  if (sumTravelerCounts(val) < 1) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [],
      message: 'At least one traveler is required',
    });
  }
});

const travelerWithDetailsSchema = travelerSchema.extend({
  phoneNumber: z.string().superRefine((val, ctx) => {
    if (!isValidPhoneNumber(val)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Invalid phone number "${val}". Use international format (e.g., +12025551234)`,
      });
    }
  }),
  location: z.string().min(3).max(200).optional(),
  details: z
    .array(
      z.object({
        name: z.string().min(1).max(100).optional(),
        ageGroup: z.string().max(50).optional(),
        specialRequests: z.string().max(500).optional(),
      }),
    )
    .max(50)
    .optional(),
});

const getToursSchema = z.object({
  body: z.any().optional(),
  query: z.object({
    page: z.coerce.number().int().min(1).default(1).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(12).optional(),
    search: z.string().max(200).optional(),
    category: z.string().max(100).optional(),
    city: z.string().max(100).optional(),
    country: z.string().max(100).optional(),
    minPrice: z.coerce.number().min(0).optional(),
    maxPrice: z.coerce.number().min(0).optional(),
    sortBy: z.enum(['price_asc', 'price_desc', 'rating', 'newest', 'popular', 'views']).optional(),
  }).passthrough(),
  params: z.object({}).optional(),
});

const contactSchema = z.object({
  body: z.object({
    name: z.string().min(1).max(100),
    email: z.string().email().max(255),
    phone: z.string()
      .refine((val) => !val || isValidPhoneNumber(val), 'Invalid phone number')
      .optional(),
    subject: z.string().max(200).optional(),
    message: z.string().min(10).max(5000),
  }),
  query: z.any().optional(),
  params: z.object({}).optional(),
});

const trackClickSchema = z.object({
  body: z.object({
    event: z.string().min(1).max(100),
    target: z.string().min(1).max(500),
    tourId: z.string().max(100).optional(),
    metadata: z.any().optional(),
  }),
  query: z.any().optional(),
  params: z.object({}).optional(),
});

const calculateCheckoutSchema = z.object({
  body: z.object({
    tourId: z.string().min(1).max(100),
    travelDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD format').optional(),
    selectedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD format').optional(),
    travelers: travelerSchema,
    promoCode: z.string().max(50).optional(),
    selectedTime: z.string().max(50).optional(),
  }).passthrough().superRefine((val, ctx) => {
    if (!val.travelDate && val.selectedDate) {
      val.travelDate = val.selectedDate;
    }
    if (!val.travelDate) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['travelDate'], message: 'travelDate is required (YYYY-MM-DD)' });
    }
  }),
  query: z.any().optional(),
  params: z.object({}).optional(),
});

const confirmBookingSchema = z.object({
  body: z.object({
    tourId: z.string().min(1).max(100),
    travelDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD format').optional(),
    selectedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD format').optional(),
    travelers: travelerWithDetailsSchema,
    // Required for reserve-now-pay-later (card captured for auto-charge).
    // Pay-now uses Stripe's hosted Checkout page and does not send a card.
    paymentMethodId: z.string().min(1).max(100).optional(),
    paymentTiming: z.enum(['now', 'later']).optional(),
    specialRequests: z.string().max(1000).optional(),
    selectedTime: z.string().max(50).optional(),
    pickup: z.union([
      // Pickup later — customer will confirm location after booking
      z.object({ skipValidation: z.literal(true) }),
      // Has address or named area
      z.object({
        mode: z.enum(['area', 'address']).optional(),
        areaName: z.string().max(200).optional(),
        address: z.object({
          name: z.string().max(500).optional(),
          address: z.string().max(500).optional(),
          lat: z.number().nullable().optional(),
          lng: z.number().nullable().optional(),
        }).optional(),
        skipValidation: z.boolean().optional(),
      }),
    ]).optional(),
    leadTraveler: z.object({
      name: z.string().max(200).optional(),
      email: z.string().email().max(255).optional(),
      phone: z.string().max(50).optional(),
    }).optional(),
    promoCode: z.string().max(50).optional(),
  }).passthrough().superRefine((val, ctx) => {
    if (!val.travelDate && val.selectedDate) {
      val.travelDate = val.selectedDate;
    }
    if (!val.travelDate) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['travelDate'], message: 'travelDate is required (YYYY-MM-DD)' });
    }
  }),
  query: z.any().optional(),
  params: z.object({}).optional(),
});

// Single object (not a union) so a confirmed out-of-zone address keeps its
// `address`/`areaName` fields when `skipValidation` is true. The controller
// rejects a pickup-later-only selection for every pickup-enabled tour.
const comboPickupSchema = z.object({
  mode: z.enum(['area', 'address']).optional(),
  areaName: z.string().max(200).optional(),
  locationName: z.string().max(200).optional(),
  address: z.object({
    name: z.string().max(500).optional(),
    address: z.string().max(500).optional(),
    lat: z.number().nullable().optional(),
    lng: z.number().nullable().optional(),
  }).optional(),
  skipValidation: z.boolean().optional(),
});

const comboItemBase = {
  tourId: z.string().min(1).max(100),
  travelDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD format').optional(),
  selectedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD format').optional(),
  selectedTime: z.string().max(50).optional(),
  optionId: z.string().max(100).optional(),
};

const normalizeComboItemDate = (val, ctx) => {
  if (!val.travelDate && val.selectedDate) val.travelDate = val.selectedDate;
  if (!val.travelDate) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['travelDate'], message: 'travelDate is required (YYYY-MM-DD)' });
  }
};

const calculateComboCheckoutSchema = z.object({
  body: z.object({
    items: z.array(
      z.object({
        ...comboItemBase,
        travelers: travelerSchema,
      }).passthrough().superRefine(normalizeComboItemDate),
    ).min(2).max(4),
  }).passthrough(),
  query: z.any().optional(),
  params: z.object({}).optional(),
});

const confirmComboBookingSchema = z.object({
  body: z.object({
    items: z.array(
      z.object({
        ...comboItemBase,
        travelers: travelerWithDetailsSchema,
      }).passthrough().superRefine(normalizeComboItemDate),
    ).min(2).max(4),
    pickup: comboPickupSchema.optional(),
    paymentProvider: z.enum(['stripe', 'paypal']).optional(),
    leadTraveler: z.object({
      name: z.string().max(200).optional(),
      email: z.string().email().max(255).optional(),
      phone: z.string().max(50).optional(),
    }).optional(),
    specialRequests: z.string().max(1000).optional(),
    gaClientId: z.string().max(128).optional(),
    gaSessionId: z.string().max(32).optional(),
    analyticsConsent: z.boolean().optional(),
  }).passthrough(),
  query: z.any().optional(),
  params: z.object({}).optional(),
});

const tourIdParamSchema = z.object({
  body: z.any().optional(),
  query: z.any().optional(),
  params: z.object({
    tourId: z.string().min(1).max(100),
  }),
});

const searchToursSchema = z.object({
  body: z.any().optional(),
  query: z.object({
    q: z.string().min(2).max(200),
    category: z.string().max(100).optional(),
    city: z.string().max(100).optional(),
    country: z.string().max(100).optional(),
    page: z.coerce.number().int().min(1).default(1).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20).optional(),
  }).passthrough(),
  params: z.object({}).optional(),
});

const getAdminToursSchema = z.object({
  body: z.any().optional(),
  query: z.object({
    page: z.coerce.number().int().min(1).default(1).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20).optional(),
    isActive: z.enum(['true', 'false']).optional(),
  }).passthrough(),
  params: z.object({}).optional(),
});

const addTourSchema = z.object({
  body: z.object({
    tourId: z.string().min(1).max(100),
    displayOrder: z.number().int().min(0).default(0).optional(),
    isFeatured: z.boolean().default(false).optional(),
  }),
  query: z.any().optional(),
  params: z.object({}).optional(),
});

const updateTourSchema = z.object({
  body: z.object({
    displayOrder: z.number().int().min(0).optional(),
    isFeatured: z.boolean().optional(),
    isActive: z.boolean().optional(),
  }).refine((data) => data.displayOrder !== undefined || data.isFeatured !== undefined || data.isActive !== undefined, {
    message: 'At least one of displayOrder, isFeatured, or isActive must be provided',
  }),
  query: z.any().optional(),
  params: z.object({
    id: z.string().min(1).max(100),
  }),
});

const removeTourSchema = z.object({
  body: z.any().optional(),
  query: z.any().optional(),
  params: z.object({
    id: z.string().min(1).max(100),
  }),
});

const refreshCacheSchema = z.object({
  body: z.any().optional(),
  query: z.any().optional(),
  params: z.object({
    tourId: z.string().max(100).optional(),
  }),
});

const subscribeSchema = z.object({
  body: z.object({
    email: z.string().email().max(255),
    name: z.string().max(100).optional(),
  }),
  query: z.any().optional(),
  params: z.object({}).optional(),
});

const availabilityCalendarSchema = z.object({
  body: z.any().optional(),
  query: z.object({
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD format'),
    endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD format'),
    // Optional sellable option — a multi-option tour's calendar is scoped to it.
    option: z.string().min(1).max(300).optional(),
  }),
  params: z.object({
    slug: z.string().min(1).max(300),
  }),
});

const slugParamSchema = z.object({
  body: z.any().optional(),
  query: z.any().optional(),
  params: z.object({
    slug: z.string().min(1).max(300),
  }),
});

const getTourReviewsSchema = z.object({
  body: z.any().optional(),
  query: z.object({
    page: z.coerce.number().int().min(1).default(1).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(10).optional(),
    sortBy: z.enum(['newest', 'highest', 'lowest']).optional(),
  }).passthrough(),
  params: z.object({
    slug: z.string().min(1).max(300),
  }),
});

const getBookingsSchema = z.object({
  body: z.any().optional(),
  query: z.object({
    page: z.coerce.number().int().min(1).default(1).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(10).optional(),
    status: z.string().optional(),
  }).passthrough(),
  params: z.object({}).optional(),
});

const bookingIdParamSchema = z.object({
  body: z.any().optional(),
  query: z.any().optional(),
  params: z.object({
    id: z.string().min(1).max(100),
  }),
});

const cancelBookingSchema = z.object({
  body: z.object({
    reason: z.string().max(500).optional(),
  }),
  query: z.any().optional(),
  params: z.object({
    id: z.string().min(1).max(100),
  }),
});

// Customer self-service pickup update — same selection shapes as checkout
// ({ skipValidation: true } for "pickup later", or { mode, areaName, address }).
const updateBookingPickupSchema = z.object({
  body: z.object({
    pickup: z.union([
      // `.strict()` matters: without it this branch also accepts
      // `{ skipValidation: true, mode, address, … }` and Zod's default
      // strip-mode silently drops the address. The storefront sends exactly
      // that shape for out-of-zone addresses, so a plain object here loses
      // the traveller's location (and the supplier never sees it).
      z.strictObject({ skipValidation: z.literal(true) }),
      z.object({
        mode: z.enum(['area', 'address']).optional(),
        areaName: z.string().max(200).optional(),
        locationName: z.string().max(200).optional(),
        address: z.object({
          name: z.string().max(500).optional(),
          address: z.string().max(500).optional(),
          lat: z.number().nullable().optional(),
          lng: z.number().nullable().optional(),
        }).optional(),
        skipValidation: z.boolean().optional(),
      }),
    ]).refine((v) => v && typeof v === 'object', { message: 'pickup is required' }),
  }),
  query: z.any().optional(),
  params: z.object({
    id: z.string().min(1).max(100),
  }),
});

/**
 * Supplier pickup-planner edit. The dashboard sends a canonical
 * `pickupAddress` object when the supplier moves the pickup point, so the
 * customer app and the pickup-update email (which both render
 * `pickup.address`) receive the same location the supplier saw. The older
 * flat `lat`/`lng` fields stay accepted for backwards compatibility.
 */
const supplierPickupAddressSchema = z
  .object({
    name: z.string().max(500).optional().default(''),
    address: z.string().max(500).optional().default(''),
    lat: z.number().min(-90).max(90).nullable().optional(),
    lng: z.number().min(-180).max(180).nullable().optional(),
  })
  .superRefine((address, ctx) => {
    const hasText = !!(address.name.trim() || address.address.trim());
    const hasPair = address.lat != null && address.lng != null;
    if (!hasText && !hasPair) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [],
        message: 'A pickup address needs a label, an address, or a coordinate pair',
      });
    }
  });

const pickupTimeSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Must be HH:MM')
  .or(z.literal(''));

const supplierUpdatePickupSchema = z.object({
  body: z
    .object({
      pickupTime: pickupTimeSchema.optional(),
      pickupPlace: z.string().max(500).optional(),
      instructions: z.string().max(2000).optional(),
      locationName: z.string().max(200).optional(),
      areaName: z.string().max(200).optional(),
      lat: z.number().min(-90).max(90).nullable().optional(),
      lng: z.number().min(-180).max(180).nullable().optional(),
      pickupAddress: supplierPickupAddressSchema.nullable().optional(),
      pickedUp: z.boolean().optional(),
    })
    .strict()
    .superRefine((body, ctx) => {
      if ((body.lat == null) !== (body.lng == null)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['lat'],
          message: 'lat and lng must be provided together',
        });
      }
      if (body.pickupAddress && (body.pickupAddress.lat == null) !== (body.pickupAddress.lng == null)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['pickupAddress'],
          message: 'pickupAddress lat and lng must be provided together',
        });
      }
      if (Object.keys(body).length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [],
          message: 'No pickup changes provided',
        });
      }
    }),
  query: z.any().optional(),
  params: z.object({
    id: z.string().min(1).max(100),
  }),
});

/** Reorder is a full-day operation: partial orders corrupt the stop index. */
const pickupReorderSchema = z.object({
  body: z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD'),
    order: z.array(z.string().min(1).max(100)).min(1).max(2000),
  }),
  query: z.any().optional(),
  params: z.any().optional(),
});

// Customer self-service "modify booking" — change party size / date / time.
// Travelers carries the desired traveller-count categories (merged over the
// existing mix server-side); travelDate is a YYYY-MM-DD string.
const modifyChangeFields = z.object({
  travelDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  selectedTime: z.string().max(10).nullable().optional(),
  travelers: z.record(z.number().int().min(0).max(50)).optional(),
});

const modifyBookingQuoteSchema = z.object({
  body: modifyChangeFields,
  query: z.any().optional(),
  params: z.object({ id: z.string().min(1).max(100) }),
});

const modifyBookingSchema = z.object({
  body: modifyChangeFields.refine(
    (v) => v.travelDate !== undefined || v.selectedTime !== undefined || v.travelers !== undefined,
    { message: 'Provide at least one change: travelDate, selectedTime or travelers' }
  ),
  query: z.any().optional(),
  params: z.object({ id: z.string().min(1).max(100) }),
});

const discardModifySchema = z.object({
  body: z.any().optional(),
  query: z.any().optional(),
  params: z.object({
    id: z.string().min(1).max(100),
    changeId: z.string().min(1).max(100),
  }),
});

const capturePaypalTopUpSchema = z.object({
  body: z.object({
    orderId: z.string().min(1).max(100),
  }),
  query: z.any().optional(),
  params: z.object({ id: z.string().min(1).max(100) }),
});

const createReviewSchema = z.object({
  body: z.object({
    bookingId: z.string().min(1).max(100),
    rating: z.number().int().min(1).max(5),
    title: z.string().min(1).max(200).optional(),
    comment: z.string().min(10).max(5000),
  }),
  query: z.any().optional(),
  params: z.object({}).optional(),
});

const getSupplierBookingsSchema = z.object({
  body: z.any().optional(),
  query: z.object({
    page: z.coerce.number().int().min(1).default(1).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(10).optional(),
    status: z.string().optional(),
  }).passthrough(),
  params: z.object({}).optional(),
});

const updateBookingStatusSchema = z.object({
  body: z.object({
    status: z.enum(['CONFIRMED', 'COMPLETED', 'CANCELLED', 'NO_SHOW']),
    reason: z.string().max(500).optional(),
  }),
  query: z.any().optional(),
  params: z.object({
    id: z.string().min(1).max(100),
  }),
});

const analyticsOverviewSchema = z.object({
  body: z.any().optional(),
  query: z.object({
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD format').optional(),
    endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD format').optional(),
  }).passthrough(),
  params: z.object({}).optional(),
});

const analyticsRevenueTrendSchema = z.object({
  body: z.any().optional(),
  query: z.object({
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD format').optional(),
    endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD format').optional(),
    granularity: z.enum(['day', 'week', 'month']).optional(),
  }).passthrough(),
  params: z.object({}).optional(),
});

const analyticsFunnelSchema = z.object({
  body: z.any().optional(),
  query: z.object({
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD format').optional(),
    endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD format').optional(),
  }).passthrough(),
  params: z.object({}).optional(),
});

/**
 * Supplier and Tour primary keys are Prisma `cuid()`s, not UUIDs — every model
 * in schema.prisma that this route touches defaults to `cuid()`. Validating
 * them as `z.string().uuid()` rejected every real request with
 * `params.supplierId: Invalid UUID`, so the public supplier rail never
 * resolved. Both storefronts therefore had a dead "tours by this supplier"
 * section: TravioGhana 404 (the route was never registered on that brand) and
 * Expedition 400 (the validator rejected the id).
 *
 * A cuid is 25 chars of lowercase alphanumerics, conventionally starting with
 * `c`. Accepting that shape — plus a UUID, for any id that predates the switch —
 * validates the real thing while still rejecting path junk.
 */
const cuidOrUuid = z
  .string()
  .max(64)
  .refine((v) => /^[a-z][a-z0-9]{7,63}$/i.test(v) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v), {
    message: 'Invalid id',
  });

const supplierToursSchema = z.object({
  body: z.any().optional(),
  query: z.object({
    exclude: cuidOrUuid.optional(),
    limit: z.coerce.number().int().min(1).max(20).default(8).optional(),
  }).passthrough(),
  params: z.object({
    supplierId: cuidOrUuid,
  }),
});

module.exports = {
  getToursSchema,
  contactSchema,
  trackClickSchema,
  calculateCheckoutSchema,
  confirmBookingSchema,
  calculateComboCheckoutSchema,
  confirmComboBookingSchema,
  tourIdParamSchema,
  searchToursSchema,
  getAdminToursSchema,
  addTourSchema,
  updateTourSchema,
  removeTourSchema,
  refreshCacheSchema,
  subscribeSchema,
  availabilityCalendarSchema,
  slugParamSchema,
  getTourReviewsSchema,
  getBookingsSchema,
  bookingIdParamSchema,
  cancelBookingSchema,
  updateBookingPickupSchema,
  supplierUpdatePickupSchema,
  pickupReorderSchema,
  modifyBookingQuoteSchema,
  modifyBookingSchema,
  discardModifySchema,
  capturePaypalTopUpSchema,
  createReviewSchema,
  getSupplierBookingsSchema,
  updateBookingStatusSchema,
  analyticsOverviewSchema,
  analyticsRevenueTrendSchema,
  analyticsFunnelSchema,
  supplierToursSchema,
};
