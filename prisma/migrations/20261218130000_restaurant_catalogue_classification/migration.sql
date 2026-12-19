-- Official TravioGhana restaurant catalogue classification
-- (Listing Group, Primary Category, Venue Type).
ALTER TABLE "restaurant_venues"
ADD COLUMN "listingGroup" TEXT,
ADD COLUMN "primaryCategory" TEXT,
ADD COLUMN "venueType" TEXT;

CREATE INDEX "restaurant_venues_listingGroup_idx" ON "restaurant_venues"("listingGroup");
