-- CreateEnum
CREATE TYPE "PlaceReviewSource" AS ENUM ('TRAVIO_VERIFIED', 'TRAVIO_COMMUNITY', 'IMPORTED');

-- CreateEnum
CREATE TYPE "PlaceReviewProof" AS ENUM ('BOOKING', 'QR_RECEIPT', 'EMAIL_INVITE');

-- AlterTable
ALTER TABLE "Attraction" ADD COLUMN     "lastReviewAt" TIMESTAMP(3),
ADD COLUMN     "ratingSum" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "reviewAvgRating" DOUBLE PRECISION,
ADD COLUMN     "reviewCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "reviewDistribution" JSONB,
ADD COLUMN     "verifiedReviewCount" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "place_reviews" (
    "id" TEXT NOT NULL,
    "attractionId" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "rating" INTEGER NOT NULL,
    "sceneryRating" INTEGER,
    "historyRating" INTEGER,
    "valueRating" INTEGER,
    "title" TEXT,
    "body" TEXT,
    "photos" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "companions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "source" "PlaceReviewSource" NOT NULL DEFAULT 'TRAVIO_COMMUNITY',
    "proofMethod" "PlaceReviewProof",
    "proofRef" TEXT,
    "visitedAt" TIMESTAMP(3),
    "visitKey" TEXT NOT NULL,
    "status" "ReviewStatus" NOT NULL DEFAULT 'PENDING',
    "moderatedBy" TEXT,
    "moderatedAt" TIMESTAMP(3),
    "flagReason" TEXT,
    "helpfulCount" INTEGER NOT NULL DEFAULT 0,
    "reportCount" INTEGER NOT NULL DEFAULT 0,
    "ipHash" TEXT,
    "userAgentHash" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "place_reviews_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "place_review_reports" (
    "id" TEXT NOT NULL,
    "reviewId" TEXT NOT NULL,
    "reporterUserId" TEXT,
    "reporterRole" TEXT NOT NULL DEFAULT 'CUSTOMER',
    "reason" TEXT NOT NULL,
    "detail" TEXT,
    "status" "RestaurantReviewReportStatus" NOT NULL DEFAULT 'OPEN',
    "classification" "RestaurantReviewReportClass",
    "reviewedBy" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "place_review_reports_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "place_reviews_proofRef_key" ON "place_reviews"("proofRef");
CREATE INDEX "place_reviews_attractionId_status_createdAt_id_idx" ON "place_reviews"("attractionId", "status", "createdAt" DESC, "id");
CREATE INDEX "place_reviews_attractionId_status_rating_idx" ON "place_reviews"("attractionId", "status", "rating");
CREATE INDEX "place_reviews_status_createdAt_idx" ON "place_reviews"("status", "createdAt");
CREATE INDEX "place_reviews_authorId_createdAt_idx" ON "place_reviews"("authorId", "createdAt");
CREATE UNIQUE INDEX "place_reviews_attractionId_authorId_visitKey_key" ON "place_reviews"("attractionId", "authorId", "visitKey");
CREATE INDEX "place_review_reports_reviewId_status_idx" ON "place_review_reports"("reviewId", "status");
CREATE INDEX "place_review_reports_status_createdAt_idx" ON "place_review_reports"("status", "createdAt");

-- AddForeignKey
ALTER TABLE "place_reviews" ADD CONSTRAINT "place_reviews_attractionId_fkey" FOREIGN KEY ("attractionId") REFERENCES "Attraction"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "place_reviews" ADD CONSTRAINT "place_reviews_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "place_review_reports" ADD CONSTRAINT "place_review_reports_reviewId_fkey" FOREIGN KEY ("reviewId") REFERENCES "place_reviews"("id") ON DELETE CASCADE ON UPDATE CASCADE;
