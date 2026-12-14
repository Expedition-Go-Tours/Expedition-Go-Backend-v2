-- Sales can be recorded straight from a manual Stripe payment link when the
-- booking is not in the booking system. bookingId becomes nullable and the
-- Stripe snapshot lives on the sale.

ALTER TABLE "Sale" ALTER COLUMN "bookingId" DROP NOT NULL;

ALTER TABLE "Sale" ADD COLUMN "stripePaymentLinkId" TEXT;
ALTER TABLE "Sale" ADD COLUMN "stripePaymentIntentId" TEXT;
ALTER TABLE "Sale" ADD COLUMN "stripePaymentStatus" TEXT;
ALTER TABLE "Sale" ADD COLUMN "stripeAmountUsd" DECIMAL(10,2);
ALTER TABLE "Sale" ADD COLUMN "stripePaidAt" TIMESTAMP(3);
ALTER TABLE "Sale" ADD COLUMN "stripeCheckedAt" TIMESTAMP(3);
ALTER TABLE "Sale" ADD COLUMN "stripeDescription" TEXT;
ALTER TABLE "Sale" ADD COLUMN "customerEmail" TEXT;

CREATE UNIQUE INDEX "Sale_stripePaymentLinkId_key" ON "Sale"("stripePaymentLinkId");
CREATE UNIQUE INDEX "Sale_stripePaymentIntentId_key" ON "Sale"("stripePaymentIntentId");
