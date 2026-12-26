-- AlterEnum
ALTER TYPE "RequestAssignmentAction" ADD VALUE IF NOT EXISTS 'ASSIGNED_TO_TEAM';
ALTER TYPE "RequestAssignmentAction" ADD VALUE IF NOT EXISTS 'UNASSIGNED';

-- AlterTable: User
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "maxOpenRequests" INTEGER;

-- AlterTable: Company
ALTER TABLE "Company" ADD COLUMN IF NOT EXISTS "timezone" TEXT NOT NULL DEFAULT 'Africa/Cairo';

-- AlterTable: Request
ALTER TABLE "Request" ADD COLUMN IF NOT EXISTS "teamId" TEXT;
ALTER TABLE "Request" ADD COLUMN IF NOT EXISTS "isManualPool" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable: PullRequest
ALTER TABLE "PullRequest" ADD COLUMN IF NOT EXISTS "isOutOfHours" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable: CompanyWorkingHours
CREATE TABLE IF NOT EXISTS "CompanyWorkingHours" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "dayOfWeek" INTEGER NOT NULL,
    "isWorkingDay" BOOLEAN NOT NULL DEFAULT true,
    "startTime" TEXT NOT NULL DEFAULT '09:00',
    "endTime" TEXT NOT NULL DEFAULT '17:00',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CompanyWorkingHours_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "CompanyWorkingHours_companyId_dayOfWeek_key" ON "CompanyWorkingHours"("companyId", "dayOfWeek");
CREATE INDEX IF NOT EXISTS "CompanyWorkingHours_companyId_idx" ON "CompanyWorkingHours"("companyId");
CREATE INDEX IF NOT EXISTS "Request_companyId_status_teamId_idx" ON "Request"("companyId", "status", "teamId");
CREATE INDEX IF NOT EXISTS "Request_companyId_assignedToId_assignedAt_idx" ON "Request"("companyId", "assignedToId", "assignedAt");

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'CompanyWorkingHours_companyId_fkey'
  ) THEN
    ALTER TABLE "CompanyWorkingHours" ADD CONSTRAINT "CompanyWorkingHours_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'Request_teamId_fkey'
  ) THEN
    ALTER TABLE "Request" ADD CONSTRAINT "Request_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
