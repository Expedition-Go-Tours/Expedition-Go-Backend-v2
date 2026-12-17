-- Manager-entered agent commission deductions (mistake/adjustment ledger).
-- POSTED deductions reduce available commission balance; REVERSED rows remain as history.

CREATE TABLE "AgentCommissionDeduction" (
    "id" TEXT NOT NULL,
    "agentUid" TEXT NOT NULL,
    "agentName" TEXT NOT NULL,
    "amountUsd" DECIMAL(10,2) NOT NULL,
    "reason" TEXT NOT NULL,
    "note" TEXT,
    "status" TEXT NOT NULL DEFAULT 'POSTED',
    "idempotencyKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdByUid" TEXT NOT NULL,
    "createdByName" TEXT,
    "reversedAt" TIMESTAMP(3),
    "reversedByUid" TEXT,
    "reversedByName" TEXT,
    "reversalReason" TEXT,

    CONSTRAINT "AgentCommissionDeduction_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AgentCommissionDeduction_idempotencyKey_key" ON "AgentCommissionDeduction"("idempotencyKey");
CREATE INDEX "AgentCommissionDeduction_agentUid_createdAt_idx" ON "AgentCommissionDeduction"("agentUid", "createdAt");
CREATE INDEX "AgentCommissionDeduction_agentUid_status_idx" ON "AgentCommissionDeduction"("agentUid", "status");
CREATE INDEX "AgentCommissionDeduction_status_idx" ON "AgentCommissionDeduction"("status");
