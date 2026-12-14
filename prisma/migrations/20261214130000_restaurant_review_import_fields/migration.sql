-- Imported restaurant review collection provenance.
--
-- The restaurant review/guest-comment/highlight PDFs carry saved guest
-- excerpts (attributed to Tripadvisor / Google Maps) plus generated sample
-- entries. Samples stay in the table for admin/staging reference but are
-- never public and never counted in the venue rating aggregate. A highlight is
-- the selected entry featured for a restaurant. `rating` becomes nullable for
-- the one saved guest comment that carried no score.
CREATE TYPE "RestaurantReviewExternalSource" AS ENUM ('TRIPADVISOR', 'GOOGLE_MAPS');

ALTER TABLE "restaurant_venue_reviews"
  ALTER COLUMN "rating" DROP NOT NULL,
  ADD COLUMN "externalSource" "RestaurantReviewExternalSource",
  ADD COLUMN "externalKey" TEXT,
  ADD COLUMN "isSample" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "isHighlight" BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX "restaurant_venue_reviews_externalKey_key" ON "restaurant_venue_reviews"("externalKey");
CREATE INDEX "restaurant_venue_reviews_venueId_isHighlight_idx" ON "restaurant_venue_reviews"("venueId", "isHighlight");
