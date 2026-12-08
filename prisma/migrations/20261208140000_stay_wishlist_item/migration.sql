-- Saved stays wishlist: one row per (user, property), separate from the
-- platform tour/restaurant/place wishlist. Cascade cleanup keeps account and
-- property deletion safe; addedAt gives stable newest-first ordering.

-- CreateTable
CREATE TABLE "StayWishlistItem" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    "addedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StayWishlistItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "StayWishlistItem_userId_propertyId_key" ON "StayWishlistItem"("userId", "propertyId");

-- CreateIndex
CREATE INDEX "StayWishlistItem_userId_addedAt_idx" ON "StayWishlistItem"("userId", "addedAt");

-- CreateIndex
CREATE INDEX "StayWishlistItem_propertyId_idx" ON "StayWishlistItem"("propertyId");

-- AddForeignKey
ALTER TABLE "StayWishlistItem" ADD CONSTRAINT "StayWishlistItem_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StayWishlistItem" ADD CONSTRAINT "StayWishlistItem_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "StayProperty"("id") ON DELETE CASCADE ON UPDATE CASCADE;
