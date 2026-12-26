-- AlterEnum
ALTER TYPE "CallDirection" ADD VALUE 'INTERNAL';

-- AlterTable
ALTER TABLE "Call" ADD COLUMN     "calleeUserId" TEXT;

-- CreateIndex
CREATE INDEX "Call_calleeUserId_startedAt_idx" ON "Call"("calleeUserId", "startedAt");

-- AddForeignKey
ALTER TABLE "Call" ADD CONSTRAINT "Call_calleeUserId_fkey" FOREIGN KEY ("calleeUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
