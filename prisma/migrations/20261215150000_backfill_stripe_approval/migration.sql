-- Stripe sales recorded before manager approval existed are grandfathered:
-- they were effectively approved on recording, so show them as approved.
-- New Stripe sales are created with approvalStatus = 'PENDING'.
UPDATE "Sale"
SET "approvalStatus" = 'APPROVED'
WHERE "bookingSource" = 'STRIPE' AND "approvalStatus" IS NULL;
