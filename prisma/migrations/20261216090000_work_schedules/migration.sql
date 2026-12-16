-- Working hours per agent (weekly schedule, split shifts allowed) and the
-- reason a sale required manager approval (e.g. recorded outside hours).
ALTER TABLE "Sale" ADD COLUMN "approvalReason" TEXT;

CREATE TABLE "AgentWorkSchedule" (
    "id" TEXT NOT NULL,
    "agentUid" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "timezone" TEXT NOT NULL DEFAULT 'Africa/Accra',
    "days" JSONB NOT NULL,
    "updatedByUid" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AgentWorkSchedule_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AgentWorkSchedule_agentUid_key" ON "AgentWorkSchedule"("agentUid");
