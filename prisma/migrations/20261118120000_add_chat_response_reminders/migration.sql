CREATE TABLE "ChatResponseReminder" (
    "id" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "customerMessageAt" TIMESTAMP(3) NOT NULL,
    "stage" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ChatResponseReminder_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ChatResponseReminder_chatId_customerMessageAt_stage_key"
    ON "ChatResponseReminder"("chatId", "customerMessageAt", "stage");
CREATE INDEX "ChatResponseReminder_createdAt_idx" ON "ChatResponseReminder"("createdAt");

ALTER TABLE "ChatResponseReminder"
    ADD CONSTRAINT "ChatResponseReminder_chatId_fkey"
    FOREIGN KEY ("chatId") REFERENCES "Chat"("id") ON DELETE CASCADE ON UPDATE CASCADE;
