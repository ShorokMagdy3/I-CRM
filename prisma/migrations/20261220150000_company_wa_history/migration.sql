-- CreateTable
CREATE TABLE "CompanyWaHistoryChat" (
    "id" TEXT NOT NULL,
    "numberId" TEXT NOT NULL,
    "jid" TEXT NOT NULL,
    "phone" TEXT,
    "name" TEXT,
    "lastMessageAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CompanyWaHistoryChat_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CompanyWaHistoryMessage" (
    "id" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "waMessageId" TEXT NOT NULL,
    "fromMe" BOOLEAN NOT NULL,
    "type" TEXT NOT NULL,
    "content" TEXT,
    "caption" TEXT,
    "timestamp" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CompanyWaHistoryMessage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CompanyWaHistoryChat_numberId_lastMessageAt_idx" ON "CompanyWaHistoryChat"("numberId", "lastMessageAt");

-- CreateIndex
CREATE UNIQUE INDEX "CompanyWaHistoryChat_numberId_jid_key" ON "CompanyWaHistoryChat"("numberId", "jid");

-- CreateIndex
CREATE INDEX "CompanyWaHistoryMessage_chatId_timestamp_idx" ON "CompanyWaHistoryMessage"("chatId", "timestamp");

-- CreateIndex
CREATE UNIQUE INDEX "CompanyWaHistoryMessage_chatId_waMessageId_key" ON "CompanyWaHistoryMessage"("chatId", "waMessageId");

-- AddForeignKey
ALTER TABLE "CompanyWaHistoryChat" ADD CONSTRAINT "CompanyWaHistoryChat_numberId_fkey" FOREIGN KEY ("numberId") REFERENCES "CompanyWaNumber"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CompanyWaHistoryMessage" ADD CONSTRAINT "CompanyWaHistoryMessage_chatId_fkey" FOREIGN KEY ("chatId") REFERENCES "CompanyWaHistoryChat"("id") ON DELETE CASCADE ON UPDATE CASCADE;

