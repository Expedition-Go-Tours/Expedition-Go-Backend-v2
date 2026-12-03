-- CreateTable
CREATE TABLE "PlaceWishlistItem" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "placeId" TEXT NOT NULL,
    "addedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlaceWishlistItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PlaceWishlistItem_userId_placeId_key" ON "PlaceWishlistItem"("userId", "placeId");

-- CreateIndex
CREATE INDEX "PlaceWishlistItem_userId_addedAt_idx" ON "PlaceWishlistItem"("userId", "addedAt");

-- CreateIndex
CREATE INDEX "PlaceWishlistItem_placeId_idx" ON "PlaceWishlistItem"("placeId");

-- AddForeignKey
ALTER TABLE "PlaceWishlistItem" ADD CONSTRAINT "PlaceWishlistItem_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlaceWishlistItem" ADD CONSTRAINT "PlaceWishlistItem_placeId_fkey" FOREIGN KEY ("placeId") REFERENCES "Attraction"("id") ON DELETE CASCADE ON UPDATE CASCADE;
