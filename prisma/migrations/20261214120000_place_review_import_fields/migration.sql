-- Imported place review collection provenance.
--
-- The November/December review PDFs carry paraphrased published reviews
-- (attributed to Tripadvisor / Google Maps) plus AI-written sample entries.
-- Samples stay in the table for admin/staging reference but are never public
-- and never counted in the attraction rating aggregate. A highlight is the
-- selected account featured for a place.
CREATE TYPE "PlaceReviewExternalSource" AS ENUM ('TRIPADVISOR', 'GOOGLE_MAPS');

ALTER TABLE "place_reviews"
  ADD COLUMN "externalSource" "PlaceReviewExternalSource",
  ADD COLUMN "externalKey" TEXT,
  ADD COLUMN "externalPublishedOn" TIMESTAMP(3),
  ADD COLUMN "isSample" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "isHighlight" BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX "place_reviews_externalKey_key" ON "place_reviews"("externalKey");
CREATE INDEX "place_reviews_attractionId_isHighlight_idx" ON "place_reviews"("attractionId", "isHighlight");
