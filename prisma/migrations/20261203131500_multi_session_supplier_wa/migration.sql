-- 1. Update SupplierWhatsAppSession to allow multiple sessions per company
DROP INDEX IF EXISTS "SupplierWhatsAppSession_companyId_key";

ALTER TABLE "SupplierWhatsAppSession"
  ADD COLUMN "label" TEXT NOT NULL DEFAULT 'رقم الموردين',
  ADD COLUMN "isActive" BOOLEAN NOT NULL DEFAULT true;

CREATE INDEX "SupplierWhatsAppSession_companyId_idx" ON "SupplierWhatsAppSession"("companyId");
CREATE INDEX "SupplierWhatsAppSession_companyId_isActive_idx" ON "SupplierWhatsAppSession"("companyId", "isActive");

-- 2. Create assignment join tables (Users & Teams per Session)
CREATE TABLE "SupplierSessionUser" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupplierSessionUser_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "SupplierSessionTeam" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupplierSessionTeam_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "SupplierSessionUser_userId_idx" ON "SupplierSessionUser"("userId");
CREATE UNIQUE INDEX "SupplierSessionUser_sessionId_userId_key" ON "SupplierSessionUser"("sessionId", "userId");

CREATE INDEX "SupplierSessionTeam_teamId_idx" ON "SupplierSessionTeam"("teamId");
CREATE UNIQUE INDEX "SupplierSessionTeam_sessionId_teamId_key" ON "SupplierSessionTeam"("sessionId", "teamId");

ALTER TABLE "SupplierSessionUser"
  ADD CONSTRAINT "SupplierSessionUser_sessionId_fkey"
  FOREIGN KEY ("sessionId") REFERENCES "SupplierWhatsAppSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "SupplierSessionUser"
  ADD CONSTRAINT "SupplierSessionUser_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "SupplierSessionTeam"
  ADD CONSTRAINT "SupplierSessionTeam_sessionId_fkey"
  FOREIGN KEY ("sessionId") REFERENCES "SupplierWhatsAppSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "SupplierSessionTeam"
  ADD CONSTRAINT "SupplierSessionTeam_teamId_fkey"
  FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 3. Migrate SupplierWhatsAppAuth from companyId -> sessionId
DROP INDEX IF EXISTS "SupplierWhatsAppAuth_companyId_idx";
DROP INDEX IF EXISTS "SupplierWhatsAppAuth_companyId_key_key";

ALTER TABLE "SupplierWhatsAppAuth" ADD COLUMN "sessionId" TEXT;

UPDATE "SupplierWhatsAppAuth" a
SET "sessionId" = s."id"
FROM "SupplierWhatsAppSession" s
WHERE s."companyId" = a."companyId";

DELETE FROM "SupplierWhatsAppAuth" WHERE "sessionId" IS NULL;

ALTER TABLE "SupplierWhatsAppAuth"
  ALTER COLUMN "sessionId" SET NOT NULL,
  DROP COLUMN "companyId";

CREATE INDEX "SupplierWhatsAppAuth_sessionId_idx" ON "SupplierWhatsAppAuth"("sessionId");
CREATE UNIQUE INDEX "SupplierWhatsAppAuth_sessionId_key_key" ON "SupplierWhatsAppAuth"("sessionId", "key");

ALTER TABLE "SupplierWhatsAppAuth"
  ADD CONSTRAINT "SupplierWhatsAppAuth_sessionId_fkey"
  FOREIGN KEY ("sessionId") REFERENCES "SupplierWhatsAppSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 4. Migrate SupplierChat to include sessionId
DROP INDEX IF EXISTS "SupplierChat_companyId_remoteJid_key";

ALTER TABLE "SupplierChat" ADD COLUMN "sessionId" TEXT;

UPDATE "SupplierChat" c
SET "sessionId" = s."id"
FROM "SupplierWhatsAppSession" s
WHERE s."companyId" = c."companyId";

DELETE FROM "SupplierChat" WHERE "sessionId" IS NULL;

ALTER TABLE "SupplierChat" ALTER COLUMN "sessionId" SET NOT NULL;

CREATE UNIQUE INDEX "SupplierChat_sessionId_remoteJid_key" ON "SupplierChat"("sessionId", "remoteJid");
CREATE INDEX "SupplierChat_sessionId_isHidden_lastMessageAt_idx" ON "SupplierChat"("sessionId", "isHidden", "lastMessageAt" DESC);

ALTER TABLE "SupplierChat"
  ADD CONSTRAINT "SupplierChat_sessionId_fkey"
  FOREIGN KEY ("sessionId") REFERENCES "SupplierWhatsAppSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;
