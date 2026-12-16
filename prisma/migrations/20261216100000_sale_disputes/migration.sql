-- Sale ownership disputes: an agent claims a booking/Stripe/cash sale was
-- recorded under the wrong person. Managers review and resolve/reassign.
CREATE TABLE "SaleDispute" (
    "id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "reasonCode" TEXT NOT NULL,
    "reasonDetails" TEXT NOT NULL,
    "evidenceNote" TEXT,

    "submittedByUid" TEXT NOT NULL,
    "submittedByName" TEXT NOT NULL,
    "submittedByEmail" TEXT,

    "bookingNumber" TEXT,
    "bookingId" TEXT,
    "bookingSource" TEXT,
    "bookingSnapshot" JSONB,

    "stripePaymentLink" TEXT,
    "stripeLinkId" TEXT,
    "stripePaymentIntentId" TEXT,
    "stripeAmountUsd" DECIMAL(10,2),
    "stripeCurrency" TEXT,
    "stripeCustomerName" TEXT,
    "stripeCustomerEmail" TEXT,
    "stripeStatus" TEXT,

    "cashCustomerName" TEXT,
    "cashTourTitle" TEXT,
    "cashAmountUsd" DECIMAL(10,2),
    "cashSaleDate" TIMESTAMP(3),
    "cashParticipants" INTEGER,
    "cashNote" TEXT,

    "existingSaleId" TEXT,
    "existingSaleAgentUid" TEXT,
    "existingSaleAgentName" TEXT,
    "matchedAt" TIMESTAMP(3),

    "resolutionType" TEXT,
    "resolutionNote" TEXT,
    "resolvedByUid" TEXT,
    "resolvedByName" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "reassignedSaleId" TEXT,
    "withdrawnAt" TIMESTAMP(3),

    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SaleDispute_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "SaleDispute_submittedByUid_createdAt_idx" ON "SaleDispute"("submittedByUid", "createdAt");
CREATE INDEX "SaleDispute_status_createdAt_idx" ON "SaleDispute"("status", "createdAt");
CREATE INDEX "SaleDispute_bookingNumber_idx" ON "SaleDispute"("bookingNumber");
CREATE INDEX "SaleDispute_stripePaymentIntentId_idx" ON "SaleDispute"("stripePaymentIntentId");
CREATE INDEX "SaleDispute_stripeLinkId_idx" ON "SaleDispute"("stripeLinkId");
CREATE INDEX "SaleDispute_existingSaleId_idx" ON "SaleDispute"("existingSaleId");
