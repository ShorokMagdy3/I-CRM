CREATE TYPE "GroupMessageReceiptStatus" AS ENUM ('SENT', 'DELIVERED', 'READ');

ALTER TABLE "GroupMessage"
  ADD COLUMN "replyToId" TEXT;

CREATE INDEX "GroupMessage_replyToId_idx"
  ON "GroupMessage"("replyToId");

ALTER TABLE "GroupMessage"
  ADD CONSTRAINT "GroupMessage_replyToId_fkey"
  FOREIGN KEY ("replyToId") REFERENCES "GroupMessage"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "GroupMessageReceipt" (
  "id" TEXT NOT NULL,
  "messageId" TEXT NOT NULL,
  "recipientId" TEXT NOT NULL,
  "status" "GroupMessageReceiptStatus" NOT NULL DEFAULT 'SENT',
  "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "deliveredAt" TIMESTAMP(3),
  "readAt" TIMESTAMP(3),
  CONSTRAINT "GroupMessageReceipt_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "GroupMessageReceipt_messageId_recipientId_key"
  ON "GroupMessageReceipt"("messageId", "recipientId");
CREATE INDEX "GroupMessageReceipt_recipientId_status_idx"
  ON "GroupMessageReceipt"("recipientId", "status");

ALTER TABLE "GroupMessageReceipt"
  ADD CONSTRAINT "GroupMessageReceipt_messageId_fkey"
  FOREIGN KEY ("messageId") REFERENCES "GroupMessage"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "GroupMessageReceipt"
  ADD CONSTRAINT "GroupMessageReceipt_recipientId_fkey"
  FOREIGN KEY ("recipientId") REFERENCES "User"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

INSERT INTO "GroupMessageReceipt" (
  "id", "messageId", "recipientId", "status", "sentAt"
)
SELECT
  gen_random_uuid()::TEXT,
  message."id",
  member."userId",
  'SENT'::"GroupMessageReceiptStatus",
  message."createdAt"
FROM "GroupMessage" AS message
JOIN "GroupMember" AS member
  ON member."groupId" = message."groupId"
WHERE member."userId" <> message."senderId"
ON CONFLICT ("messageId", "recipientId") DO NOTHING;
