-- AlterTable
ALTER TABLE "Task" ADD COLUMN IF NOT EXISTS "companyId" TEXT;

-- Backfill existing tasks from assigned users' company (or managed company)
UPDATE "Task" t
SET "companyId" = sub."companyId"
FROM (
  SELECT DISTINCT ON (tu."A")
    tu."A" AS task_id,
    COALESCE(u."companyId", c."id") AS "companyId"
  FROM "_TaskToUser" tu
  JOIN "User" u ON u."id" = tu."B"
  LEFT JOIN "Company" c ON c."managerId" = u."id"
  WHERE COALESCE(u."companyId", c."id") IS NOT NULL
  ORDER BY tu."A", u."createdAt" ASC
) sub
WHERE t."id" = sub.task_id
  AND t."companyId" IS NULL;

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Task_companyId_idx" ON "Task"("companyId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Task_companyId_status_idx" ON "Task"("companyId", "status");

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'Task_companyId_fkey'
  ) THEN
    ALTER TABLE "Task" ADD CONSTRAINT "Task_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
