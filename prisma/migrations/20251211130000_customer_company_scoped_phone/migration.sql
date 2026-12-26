-- 1) ربط العملاء القدامى بشركة (من المستخدم صاحب الشات، أو من الشركة اللي بيديرها)
UPDATE "Customer" c SET "companyId" = u."companyId"
FROM "Chat" ch JOIN "User" u ON u.id = ch."userId"
WHERE ch."customerId" = c.id AND c."companyId" IS NULL AND u."companyId" IS NOT NULL;

UPDATE "Customer" c SET "companyId" = co.id
FROM "Chat" ch JOIN "Company" co ON co."managerId" = ch."userId"
WHERE ch."customerId" = c.id AND c."companyId" IS NULL;

ALTER TABLE "Customer" ALTER COLUMN "companyId" SET NOT NULL;

DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_attribute att ON att.attrelid = rel.oid AND att.attnum = ANY (con.conkey)
    WHERE rel.relname = 'Customer' AND con.contype = 'f' AND att.attname = 'companyId'
  LOOP
    EXECUTE format('ALTER TABLE "Customer" DROP CONSTRAINT %I', r.conname);
  END LOOP;
END $$;
ALTER TABLE "Customer" ADD CONSTRAINT "Customer_companyId_fkey"
  FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

DROP INDEX IF EXISTS "Customer_phone_key";
CREATE UNIQUE INDEX IF NOT EXISTS "Customer_companyId_phone_key" ON "Customer"("companyId", "phone");
CREATE INDEX IF NOT EXISTS "Customer_companyId_status_idx" ON "Customer"("companyId", "status");