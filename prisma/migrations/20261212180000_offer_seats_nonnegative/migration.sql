-- A seat count can never be negative: seats are only ever added for money
-- taken, and the count is now recomputed from the bookings rather than nudged
-- by a delta. Nothing legitimate can produce a negative here.
--
-- It exists to make the next regression loud. The column reached -5 across
-- three offers precisely because nothing failed when it happened: each of the
-- nine writers adjusted its own delta and no one ever read the result. Now a
-- writer that reintroduces delta arithmetic (or a script that decrements)
-- fails its transaction instead of drifting quietly for months.
--
-- Safe to add because the recount has already repaired every offer; see
-- src/core/services/offerSeatReconcile.js and scripts/backfill-offer-seats.cjs.
ALTER TABLE "SpecialOffer"
  ADD CONSTRAINT "SpecialOffer_spotsSold_nonnegative" CHECK ("spotsSold" >= 0);
