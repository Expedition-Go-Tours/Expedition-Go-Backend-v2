-- `spotsSold` is now recomputed from the bookings on every sale, cancel and
-- change (see src/core/services/offerSeats.js), so both the recount and the
-- nightly reconcile filter Booking by appliedOfferId. There was no index on
-- that column at all: cheap today at 237 bookings, a sequential scan on every
-- confirmation once the offers are actually used.
CREATE INDEX IF NOT EXISTS "Booking_appliedOfferId_idx"
  ON "Booking" ("appliedOfferId");
