ALTER TABLE "Chat" ADD COLUMN "assignedAt" TIMESTAMP(3);

-- Start existing assigned chats' reminder clocks from deployment time.
UPDATE "Chat"
SET "assignedAt" = CURRENT_TIMESTAMP
WHERE "assignedTo" IS NOT NULL;

CREATE INDEX "Chat_assignedAt_idx" ON "Chat"("assignedAt");
