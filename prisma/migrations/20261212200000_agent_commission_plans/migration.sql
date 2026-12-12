-- Per-agent commission plan assignment. The plan tiers themselves are fixed
-- code constants (src/core/services/commissionPlans.js), not table rows.

CREATE TABLE "AgentCommissionPlan" (
    "id" TEXT NOT NULL,
    "agentUid" TEXT NOT NULL,
    "planKey" TEXT NOT NULL,
    "updatedByUid" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AgentCommissionPlan_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AgentCommissionPlan_agentUid_key" ON "AgentCommissionPlan"("agentUid");

-- Provenance for the commission frozen on a sale.
ALTER TABLE "Sale" ADD COLUMN "commissionSource" TEXT;
ALTER TABLE "Sale" ADD COLUMN "commissionTierLabel" TEXT;
