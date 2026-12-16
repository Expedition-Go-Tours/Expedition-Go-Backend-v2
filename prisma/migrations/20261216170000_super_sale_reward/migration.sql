-- Super Sale next-tour reward.
-- One customer-specific 3% reward is issued when all four hero tours are paid
-- as a SUPER_SALE CheckoutGroup. It can be redeemed once on a non-hero tour
-- booked by the same signed-in customer email; Booking snapshots the reward
-- and discount that were applied.

-- CreateTable
CREATE TABLE "SuperSaleReward" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "customerId" TEXT,
    "sourceGroupId" TEXT NOT NULL,
    "discountPercent" INTEGER NOT NULL DEFAULT 3,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "reservedDraftId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SuperSaleReward_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SuperSaleReward_sourceGroupId_key" ON "SuperSaleReward"("sourceGroupId");

-- CreateIndex
CREATE INDEX "SuperSaleReward_email_status_idx" ON "SuperSaleReward"("email", "status");

-- CreateIndex
CREATE INDEX "SuperSaleReward_status_expiresAt_idx" ON "SuperSaleReward"("status", "expiresAt");

-- CreateIndex
CREATE INDEX "SuperSaleReward_reservedDraftId_idx" ON "SuperSaleReward"("reservedDraftId");

-- CreateIndex
CREATE INDEX "SuperSaleReward_customerId_idx" ON "SuperSaleReward"("customerId");

-- AddForeignKey
ALTER TABLE "SuperSaleReward" ADD CONSTRAINT "SuperSaleReward_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SuperSaleReward" ADD CONSTRAINT "SuperSaleReward_sourceGroupId_fkey" FOREIGN KEY ("sourceGroupId") REFERENCES "CheckoutGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterTable
ALTER TABLE "Booking" ADD COLUMN "superSaleRewardId" TEXT,
ADD COLUMN "superSaleRewardDiscount" DECIMAL(10,2) NOT NULL DEFAULT 0;

-- CreateIndex
CREATE INDEX "Booking_superSaleRewardId_idx" ON "Booking"("superSaleRewardId");

-- AddForeignKey
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_superSaleRewardId_fkey" FOREIGN KEY ("superSaleRewardId") REFERENCES "SuperSaleReward"("id") ON DELETE SET NULL ON UPDATE CASCADE;
