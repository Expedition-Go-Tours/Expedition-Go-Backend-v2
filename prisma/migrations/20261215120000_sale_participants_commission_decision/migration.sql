-- Participants on a cash sale (there is no booking to carry the count).
ALTER TABLE "Sale" ADD COLUMN "participants" INTEGER;

-- One manager decision on a sale's commission: the sale never earns
-- (INELIGIBLE) or the earned commission is withdrawn (FORFEITED). Null means
-- no decision; the reason is optional.
ALTER TABLE "Sale" ADD COLUMN "commissionDecision" TEXT;
ALTER TABLE "Sale" ADD COLUMN "commissionDecisionReason" TEXT;
ALTER TABLE "Sale" ADD COLUMN "commissionDecisionByUid" TEXT;
ALTER TABLE "Sale" ADD COLUMN "commissionDecisionAt" TIMESTAMP(3);

-- Legacy forfeited rows become FORFEITED decisions.
UPDATE "Sale"
SET "commissionDecision" = 'FORFEITED',
    "commissionDecisionReason" = "commissionForfeitedReason",
    "commissionDecisionByUid" = "commissionForfeitedByUid",
    "commissionDecisionAt" = "commissionForfeitedAt"
WHERE "commissionForfeited" = true;
