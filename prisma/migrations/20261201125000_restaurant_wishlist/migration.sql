-- Restaurant wishlist: the venue-shaped half of the traveller's one wishlist.
-- Mirrors WishlistItem — one row per (user, venue), real addedAt for ordering,
-- cascade cleanup when either side is deleted. No price baseline: restaurant
-- cards never show a price, so there is nothing to alert a drop on.

-- CreateTable
CREATE TABLE "RestaurantWishlistItem" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "addedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RestaurantWishlistItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "RestaurantWishlistItem_userId_addedAt_idx" ON "RestaurantWishlistItem"("userId", "addedAt");

-- CreateIndex
CREATE INDEX "RestaurantWishlistItem_venueId_idx" ON "RestaurantWishlistItem"("venueId");

-- CreateIndex
CREATE UNIQUE INDEX "RestaurantWishlistItem_userId_venueId_key" ON "RestaurantWishlistItem"("userId", "venueId");

-- AddForeignKey
ALTER TABLE "RestaurantWishlistItem" ADD CONSTRAINT "RestaurantWishlistItem_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RestaurantWishlistItem" ADD CONSTRAINT "RestaurantWishlistItem_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "restaurant_venues"("id") ON DELETE CASCADE ON UPDATE CASCADE;
