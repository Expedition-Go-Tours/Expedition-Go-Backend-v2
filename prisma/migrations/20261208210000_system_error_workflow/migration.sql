-- Discord incident workflow: ownership, resolution note, ignore window and the
-- bot-owned card/thread ids. All additive; existing incidents keep status.
ALTER TABLE "SystemError"
ADD COLUMN     "claimedByDiscordId" TEXT,
ADD COLUMN     "claimedByName" TEXT,
ADD COLUMN     "claimedAt" TIMESTAMP(3),
ADD COLUMN     "resolutionNote" TEXT,
ADD COLUMN     "ignoredUntil" TIMESTAMP(3),
ADD COLUMN     "discordChannelId" TEXT,
ADD COLUMN     "discordMessageId" TEXT,
ADD COLUMN     "discordThreadId" TEXT,
ADD COLUMN     "reopenCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "reopenedAt" TIMESTAMP(3);

CREATE INDEX "SystemError_status_ignoredUntil_idx" ON "SystemError"("status", "ignoredUntil");
