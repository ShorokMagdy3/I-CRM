-- CreateEnum
CREATE TYPE "CompanyWaWelcomeStatus" AS ENUM ('PENDING', 'SENT', 'FAILED', 'SKIPPED');

-- CreateTable
CREATE TABLE "CompanyWaWelcome" (
    "id" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "numberId" TEXT NOT NULL,
    "assigneeId" TEXT NOT NULL,
    "status" "CompanyWaWelcomeStatus" NOT NULL DEFAULT 'PENDING',
    "messageId" TEXT,
    "error" TEXT,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CompanyWaWelcome_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CompanyWaWelcome_numberId_status_idx" ON "CompanyWaWelcome"("numberId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "CompanyWaWelcome_chatId_numberId_key" ON "CompanyWaWelcome"("chatId", "numberId");

-- AddForeignKey
ALTER TABLE "CompanyWaWelcome" ADD CONSTRAINT "CompanyWaWelcome_chatId_fkey" FOREIGN KEY ("chatId") REFERENCES "Chat"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CompanyWaWelcome" ADD CONSTRAINT "CompanyWaWelcome_numberId_fkey" FOREIGN KEY ("numberId") REFERENCES "CompanyWaNumber"("id") ON DELETE CASCADE ON UPDATE CASCADE;

