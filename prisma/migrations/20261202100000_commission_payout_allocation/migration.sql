-- Allocate payouts to the sales they cover, record payment method/period, make
-- reversals explicit, and let a manager forfeit commission on a cancelled or
-- no-show sale without a refund.
ALTER TABLE "Sale"
  ADD COLUMN "commissionForfeited" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "commissionForfeitedByUid" TEXT,
  ADD COLUMN "commissionForfeitedAt" TIMESTAMP(3),
  ADD COLUMN "commissionForfeitedReason" TEXT,
  ADD COLUMN "commissionPaidUsd" DECIMAL(10,2) NOT NULL DEFAULT 0;

ALTER TABLE "CommissionPayout"
  ADD COLUMN "method" TEXT,
  ADD COLUMN "reference" TEXT,
  ADD COLUMN "periodFrom" DATE,
  ADD COLUMN "periodTo" DATE,
  ADD COLUMN "status" TEXT NOT NULL DEFAULT 'POSTED',
  ADD COLUMN "idempotencyKey" TEXT,
  ADD COLUMN "reversedAt" TIMESTAMP(3),
  ADD COLUMN "reversedByUid" TEXT,
  ADD COLUMN "reversalReason" TEXT;

CREATE UNIQUE INDEX "CommissionPayout_idempotencyKey_key"
  ON "CommissionPayout"("idempotencyKey");

CREATE TABLE "CommissionPayoutLine" (
  "id" TEXT NOT NULL,
  "payoutId" TEXT NOT NULL,
  "saleId" TEXT NOT NULL,
  "amount" DECIMAL(10,2) NOT NULL,
  "note" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "CommissionPayoutLine_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CommissionPayoutLine_payoutId_saleId_key"
  ON "CommissionPayoutLine"("payoutId", "saleId");
CREATE INDEX "CommissionPayoutLine_saleId_idx"
  ON "CommissionPayoutLine"("saleId");

ALTER TABLE "CommissionPayoutLine"
  ADD CONSTRAINT "CommissionPayoutLine_payoutId_fkey"
  FOREIGN KEY ("payoutId") REFERENCES "CommissionPayout"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CommissionPayoutLine"
  ADD CONSTRAINT "CommissionPayoutLine_saleId_fkey"
  FOREIGN KEY ("saleId") REFERENCES "Sale"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
