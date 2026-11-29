-- The PayPal top-up order id is recorded when the change is parked; the
-- capture id only exists once the customer pays. Cancellation refunds need the
-- capture id to refund the extra amount alongside the primary booking charge.
ALTER TABLE "BookingChange" ADD COLUMN "paypalCaptureId" TEXT;

CREATE UNIQUE INDEX "BookingChange_paypalCaptureId_key" ON "BookingChange"("paypalCaptureId");
