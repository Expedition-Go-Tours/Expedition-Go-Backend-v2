-- CreateTable
CREATE TABLE "AttractionVisitInfo" (
    "id" TEXT NOT NULL,
    "attractionId" TEXT NOT NULL,
    "phone" TEXT,
    "alternativePhone" TEXT,
    "email" TEXT,
    "website" TEXT,
    "address" TEXT,
    "postalCode" TEXT,
    "googleMapsUrl" TEXT,
    "hours" TEXT,
    "alternativeHours" TEXT,
    "hoursAdvisory" TEXT,
    "hoursStatus" TEXT,
    "facebook" TEXT,
    "instagram" TEXT,
    "tiktok" TEXT,
    "youtube" TEXT,
    "x" TEXT,
    "linkedin" TEXT,
    "background" TEXT,
    "visitorNotes" TEXT,
    "accessNote" TEXT,
    "bookingNotes" TEXT,
    "tripadvisorRating" DOUBLE PRECISION,
    "tripadvisorReviewCount" INTEGER,
    "curatedId" TEXT,
    "directoryCheckedOn" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AttractionVisitInfo_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AttractionVisitInfo_attractionId_key" ON "AttractionVisitInfo"("attractionId");

-- CreateIndex
CREATE INDEX "AttractionVisitInfo_curatedId_idx" ON "AttractionVisitInfo"("curatedId");

-- AddForeignKey
ALTER TABLE "AttractionVisitInfo" ADD CONSTRAINT "AttractionVisitInfo_attractionId_fkey" FOREIGN KEY ("attractionId") REFERENCES "Attraction"("id") ON DELETE CASCADE ON UPDATE CASCADE;
