-- The nightly offer-seat recount alerts admins when a stored spotsSold
-- disagrees with the bookings behind it. That alert needs its own type so it
-- can be routed separately from payment and refund incidents.
ALTER TYPE "AdminNotificationType" ADD VALUE IF NOT EXISTS 'OFFER_SEATS_DRIFT';
