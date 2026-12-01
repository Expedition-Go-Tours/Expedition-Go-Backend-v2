-- Sales ledger for the Expedition Sales app (sale.expeditiongotours.com).
--
-- One row per booking credited to a receptionist. `bookingId` is unique: the
-- duplicate guarantee lives in the database, not in application logic. The
-- booking remains the source of truth for customer/tour/dates/money; the
-- commission columns are manager-set and frozen when applied.

-- CreateEnum
CREATE TYPE "SaleStatus" AS ENUM ('ACTIVE', 'VOIDED');

-- CreateEnum
CREATE TYPE "SaleLinkSource" AS ENUM ('BOOKING_SYSTEM', 'MANUAL');

-- CreateTable
CREATE TABLE "Sale" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "agentUid" TEXT NOT NULL,
    "agentName" TEXT NOT NULL,
    "recordedByUid" TEXT NOT NULL,
    "bookingNumber" TEXT NOT NULL,
    "bookingSource" TEXT NOT NULL,
    "customerName" TEXT NOT NULL,
    "tourTitle" TEXT NOT NULL,
    "tourType" TEXT NOT NULL,
    "bookingDate" DATE NOT NULL,
    "activityDate" DATE NOT NULL,
    "amountUsd" DECIMAL(10,2) NOT NULL,
    "bookingAmountUsd" DECIMAL(10,2) NOT NULL,
    "bookingCurrency" TEXT NOT NULL DEFAULT 'USD',
    "paymentLink" TEXT,
    "paymentLinkSource" "SaleLinkSource",
    "paymentLinkSentAt" TIMESTAMP(3),
    "commissionRate" DECIMAL(5,4),
    "commissionBaseUsd" DECIMAL(10,2),
    "commissionAmount" DECIMAL(10,2),
    "commissionSetByUid" TEXT,
    "commissionSetAt" TIMESTAMP(3),
    "commissionNeedsReview" BOOLEAN NOT NULL DEFAULT false,
    "status" "SaleStatus" NOT NULL DEFAULT 'ACTIVE',
    "voidedAt" TIMESTAMP(3),
    "voidedByUid" TEXT,
    "voidReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Sale_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Sale_bookingId_key" ON "Sale"("bookingId");

-- CreateIndex
CREATE INDEX "Sale_agentUid_bookingDate_idx" ON "Sale"("agentUid", "bookingDate");

-- CreateIndex
CREATE INDEX "Sale_status_bookingDate_idx" ON "Sale"("status", "bookingDate");

-- AddForeignKey
ALTER TABLE "Sale" ADD CONSTRAINT "Sale_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
