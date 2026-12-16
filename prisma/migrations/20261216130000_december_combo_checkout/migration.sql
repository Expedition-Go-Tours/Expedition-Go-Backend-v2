-- Multi-tour combo checkout (December Deals).
-- A CheckoutGroup covers several per-tour CheckoutDraft holds settled by one
-- PaymentIntent; each materialized Booking links back via comboGroupId.

-- CreateTable
CREATE TABLE "CheckoutGroup" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'GHANA',
    "customerId" TEXT,
    "guestName" TEXT,
    "guestEmail" TEXT,
    "guestPhone" TEXT,
    "tier" TEXT,
    "pickup" JSONB,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "subtotal" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "discounts" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "comboDiscount" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "total" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'HOLDING',
    "paymentProvider" "PaymentProvider" NOT NULL DEFAULT 'STRIPE',
    "stripePaymentIntentId" TEXT,
    "leadTraveler" JSONB,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CheckoutGroup_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CheckoutGroup_stripePaymentIntentId_key" ON "CheckoutGroup"("stripePaymentIntentId");

-- CreateIndex
CREATE INDEX "CheckoutGroup_customerId_idx" ON "CheckoutGroup"("customerId");

-- CreateIndex
CREATE INDEX "CheckoutGroup_status_expiresAt_idx" ON "CheckoutGroup"("status", "expiresAt");

-- CreateIndex
CREATE INDEX "CheckoutGroup_guestEmail_idx" ON "CheckoutGroup"("guestEmail");

-- AddForeignKey
ALTER TABLE "CheckoutGroup" ADD CONSTRAINT "CheckoutGroup_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AlterTable
ALTER TABLE "CheckoutDraft" ADD COLUMN "groupId" TEXT;

-- CreateIndex
CREATE INDEX "CheckoutDraft_groupId_idx" ON "CheckoutDraft"("groupId");

-- AddForeignKey
ALTER TABLE "CheckoutDraft" ADD CONSTRAINT "CheckoutDraft_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "CheckoutGroup"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AlterTable
ALTER TABLE "Booking" ADD COLUMN "comboGroupId" TEXT,
ADD COLUMN "comboDiscount" DECIMAL(10,2) NOT NULL DEFAULT 0;

-- CreateIndex
CREATE INDEX "Booking_comboGroupId_idx" ON "Booking"("comboGroupId");

-- AddForeignKey
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_comboGroupId_fkey" FOREIGN KEY ("comboGroupId") REFERENCES "CheckoutGroup"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AlterTable
ALTER TABLE "GuestAccess" ADD COLUMN "groupId" TEXT;

-- CreateIndex
CREATE INDEX "GuestAccess_groupId_idx" ON "GuestAccess"("groupId");
