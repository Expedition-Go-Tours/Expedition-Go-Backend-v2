-- Special-offer snapshot on bookings and redemption ledger for capacity and
-- per-guest limits. Pricing itself stays in StayProperty.data JSON.
ALTER TABLE "StayBooking" ADD COLUMN IF NOT EXISTS "appliedOffers" JSONB;

CREATE TABLE IF NOT EXISTS "StayOfferRedemption" (
    "id" TEXT NOT NULL,
    "stayOfferId" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    "guestKey" TEXT,
    "discountAmount" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "releasedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StayOfferRedemption_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "StayOfferRedemption_stayOfferId_bookingId_key"
    ON "StayOfferRedemption"("stayOfferId", "bookingId");
CREATE INDEX IF NOT EXISTS "StayOfferRedemption_stayOfferId_active_idx"
    ON "StayOfferRedemption"("stayOfferId", "active");
CREATE INDEX IF NOT EXISTS "StayOfferRedemption_guestKey_active_idx"
    ON "StayOfferRedemption"("guestKey", "active");
CREATE INDEX IF NOT EXISTS "StayOfferRedemption_bookingId_idx"
    ON "StayOfferRedemption"("bookingId");

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'StayOfferRedemption_stayOfferId_fkey'
    ) THEN
        ALTER TABLE "StayOfferRedemption"
            ADD CONSTRAINT "StayOfferRedemption_stayOfferId_fkey"
            FOREIGN KEY ("stayOfferId") REFERENCES "StayOffer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'StayOfferRedemption_bookingId_fkey'
    ) THEN
        ALTER TABLE "StayOfferRedemption"
            ADD CONSTRAINT "StayOfferRedemption_bookingId_fkey"
            FOREIGN KEY ("bookingId") REFERENCES "StayBooking"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;
