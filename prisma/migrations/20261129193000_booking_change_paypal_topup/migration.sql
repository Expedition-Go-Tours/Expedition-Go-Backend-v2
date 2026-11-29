-- PayPal can now settle a booking-change top-up as well as a checkout draft.
-- The Stripe path already stores its PaymentIntent id on the same row; this is
-- the PayPal order id used by the browser return and the capture webhook.
ALTER TABLE "BookingChange" ADD COLUMN "paypalOrderId" TEXT;

CREATE UNIQUE INDEX "BookingChange_paypalOrderId_key" ON "BookingChange"("paypalOrderId");
