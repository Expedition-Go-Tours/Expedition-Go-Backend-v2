-- Marketplace Stays checkout: public slug/revision, separate payments/refunds,
-- and cancellation metadata. Tour Booking payments remain untouched.

ALTER TABLE "StayProperty"
  ADD COLUMN "slug" TEXT,
  ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX "StayProperty_slug_key" ON "StayProperty"("slug");

ALTER TABLE "StayBooking"
  ADD COLUMN "paymentTiming" TEXT NOT NULL DEFAULT 'now',
  ADD COLUMN "paymentDueAt" TIMESTAMP(3),
  ADD COLUMN "holdExpiresAt" TIMESTAMP(3),
  ADD COLUMN "cancellationPolicy" JSONB,
  ADD COLUMN "cancelledAt" TIMESTAMP(3),
  ADD COLUMN "cancelledBy" TEXT,
  ADD COLUMN "refundStatus" TEXT,
  ADD COLUMN "refundedAt" TIMESTAMP(3);

CREATE INDEX "StayBooking_paymentStatus_holdExpiresAt_idx"
  ON "StayBooking"("paymentStatus", "holdExpiresAt");

CREATE TABLE "StayPayment" (
  "id" TEXT NOT NULL,
  "stayBookingId" TEXT NOT NULL,
  "provider" TEXT NOT NULL,
  "purpose" TEXT NOT NULL DEFAULT 'BOOKING',
  "currency" TEXT NOT NULL DEFAULT 'USD',
  "amount" DECIMAL(10,2) NOT NULL,
  "sourceAmountGhs" DECIMAL(10,2),
  "fxRate" DECIMAL(10,4),
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "stripePaymentIntentId" TEXT,
  "stripeCheckoutSessionId" TEXT,
  "paypalOrderId" TEXT,
  "paypalCaptureId" TEXT,
  "paymentLinkToken" TEXT,
  "paymentDueAt" TIMESTAMP(3),
  "paidAt" TIMESTAMP(3),
  "failureCode" TEXT,
  "idempotencyKey" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "StayPayment_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "StayPayment_stayBookingId_key" ON "StayPayment"("stayBookingId");
CREATE UNIQUE INDEX "StayPayment_stripePaymentIntentId_key" ON "StayPayment"("stripePaymentIntentId");
CREATE UNIQUE INDEX "StayPayment_stripeCheckoutSessionId_key" ON "StayPayment"("stripeCheckoutSessionId");
CREATE UNIQUE INDEX "StayPayment_paypalOrderId_key" ON "StayPayment"("paypalOrderId");
CREATE UNIQUE INDEX "StayPayment_paypalCaptureId_key" ON "StayPayment"("paypalCaptureId");
CREATE UNIQUE INDEX "StayPayment_paymentLinkToken_key" ON "StayPayment"("paymentLinkToken");
CREATE UNIQUE INDEX "StayPayment_idempotencyKey_key" ON "StayPayment"("idempotencyKey");
CREATE INDEX "StayPayment_status_idx" ON "StayPayment"("status");
CREATE INDEX "StayPayment_paymentDueAt_idx" ON "StayPayment"("paymentDueAt");

CREATE TABLE "StayRefund" (
  "id" TEXT NOT NULL,
  "stayBookingId" TEXT NOT NULL,
  "stayPaymentId" TEXT,
  "provider" TEXT NOT NULL,
  "amount" DECIMAL(10,2) NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'USD',
  "reason" TEXT,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "providerRefundId" TEXT,
  "idempotencyKey" TEXT,
  "requestedBy" TEXT,
  "completedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "StayRefund_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "StayRefund_idempotencyKey_key" ON "StayRefund"("idempotencyKey");
CREATE INDEX "StayRefund_stayBookingId_idx" ON "StayRefund"("stayBookingId");
CREATE INDEX "StayRefund_stayPaymentId_idx" ON "StayRefund"("stayPaymentId");
CREATE INDEX "StayRefund_status_idx" ON "StayRefund"("status");

ALTER TABLE "StayPayment"
  ADD CONSTRAINT "StayPayment_stayBookingId_fkey"
  FOREIGN KEY ("stayBookingId") REFERENCES "StayBooking"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "StayRefund"
  ADD CONSTRAINT "StayRefund_stayBookingId_fkey"
  FOREIGN KEY ("stayBookingId") REFERENCES "StayBooking"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "StayRefund"
  ADD CONSTRAINT "StayRefund_stayPaymentId_fkey"
  FOREIGN KEY ("stayPaymentId") REFERENCES "StayPayment"("id") ON DELETE SET NULL ON UPDATE CASCADE;
