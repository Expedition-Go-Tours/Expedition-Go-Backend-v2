-- Official 356-place catalogue classification (Listing Group, Primary Category).
-- `placeType` already exists and will carry the CSV "Place Type" for points of interest.
ALTER TABLE "Attraction"
ADD COLUMN "listingGroup" TEXT,
ADD COLUMN "primaryCategory" TEXT;

CREATE INDEX "Attraction_listingGroup_idx" ON "Attraction"("listingGroup");
