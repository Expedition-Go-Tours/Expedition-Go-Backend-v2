-- Commission ledger: the clawback flag on Sale, and the payouts actually made.
--
-- Earnings stay on Sale.commissionAmount. Deductions are derived at read time
-- from the booking's live refund state (prorated for partial refunds), so there
-- is no stale deduction row to reconcile. A payout is the only other fact the
-- ledger needs.

-- AlterTable
ALTER TABLE "Sale"
  ADD COLUMN "commissionDeductionWaived" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "commissionDeductionWaivedByUid" TEXT,
  ADD COLUMN "commissionDeductionWaivedAt" TIMESTAMP(3),
  ADD COLUMN "commissionDeductionWaivedReason" TEXT;

-- CreateTable
CREATE TABLE "CommissionPayout" (
    "id" TEXT NOT NULL,
    "agentUid" TEXT NOT NULL,
    "agentName" TEXT NOT NULL,
    "amount" DECIMAL(10,2) NOT NULL,
    "note" TEXT,
    "breakdown" JSONB,
    "paidAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "paidByUid" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CommissionPayout_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CommissionPayout_agentUid_paidAt_idx" ON "CommissionPayout"("agentUid", "paidAt");
