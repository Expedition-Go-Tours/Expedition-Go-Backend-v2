-- Review-queue support: review assets belong to the Places workspace without
-- being attached to an invented Attraction row.
ALTER TABLE "PlaceMedia" ALTER COLUMN "attractionId" DROP NOT NULL;

ALTER TABLE "PlaceMedia"
  ADD COLUMN "datasetPlace" TEXT,
  ADD COLUMN "datasetGroup" TEXT,
  ADD COLUMN "mappingStatus" TEXT NOT NULL DEFAULT 'matched',
  ADD COLUMN "mappingNotes" TEXT;

CREATE INDEX "PlaceMedia_mappingStatus_idx" ON "PlaceMedia"("mappingStatus");
CREATE INDEX "PlaceMedia_datasetPlace_idx" ON "PlaceMedia"("datasetPlace");
