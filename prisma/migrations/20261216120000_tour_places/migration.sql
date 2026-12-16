-- Canonical tour ↔ place relation for "Tours that include {place}".
CREATE TABLE "TourPlace" (
    "id" TEXT NOT NULL,
    "tourId" TEXT NOT NULL,
    "attractionId" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'VISITED',
    "source" TEXT NOT NULL DEFAULT 'BACKFILL',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TourPlace_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "TourPlace_tourId_attractionId_role_key" ON "TourPlace"("tourId", "attractionId", "role");
CREATE INDEX "TourPlace_attractionId_role_idx" ON "TourPlace"("attractionId", "role");
CREATE INDEX "TourPlace_tourId_idx" ON "TourPlace"("tourId");

ALTER TABLE "TourPlace" ADD CONSTRAINT "TourPlace_tourId_fkey" FOREIGN KEY ("tourId") REFERENCES "Tour"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "TourPlace" ADD CONSTRAINT "TourPlace_attractionId_fkey" FOREIGN KEY ("attractionId") REFERENCES "Attraction"("id") ON DELETE CASCADE ON UPDATE CASCADE;
