-- December combo checkout: PayPal as a first-class payment provider.
--
-- CheckoutGroup stores the single PayPal order id that owns the whole combo
-- payment. Booking.paypalCaptureId becomes non-unique because one PayPal
-- capture settles every booking in a combo group; capture-level reconciliation
-- rows keep their own unique constraint.
ALTER TABLE "CheckoutGroup" ADD COLUMN "paypalOrderId" TEXT;

CREATE UNIQUE INDEX "CheckoutGroup_paypalOrderId_key" ON "CheckoutGroup"("paypalOrderId");

DROP INDEX IF EXISTS "Booking_paypalCaptureId_key";

CREATE INDEX "Booking_paypalCaptureId_idx" ON "Booking"("paypalCaptureId");
