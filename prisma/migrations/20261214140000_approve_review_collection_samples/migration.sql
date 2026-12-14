-- The owner wants imported sample entries shown and counted like every other
-- review (clearly labelled `isSample` for the UI), so existing sample rows
-- move from ARCHIVED to APPROVED for both collections.
UPDATE "place_reviews"
SET "status" = 'APPROVED', "updatedAt" = NOW()
WHERE "source" = 'IMPORTED' AND "isSample" = true AND "status" = 'ARCHIVED';

UPDATE "restaurant_venue_reviews"
SET "status" = 'APPROVED', "updatedAt" = NOW()
WHERE "source" = 'IMPORTED' AND "isSample" = true AND "status" = 'ARCHIVED';
