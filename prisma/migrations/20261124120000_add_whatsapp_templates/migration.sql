CREATE TYPE "WhatsAppTemplateCategory" AS ENUM ('MARKETING', 'UTILITY', 'AUTHENTICATION');
CREATE TYPE "WhatsAppTemplateStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'PAUSED', 'DISABLED');

ALTER TABLE "Company" ADD COLUMN IF NOT EXISTS "whatsappBusinessAccountId" TEXT;

CREATE TABLE "WhatsAppTemplate" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "language" TEXT NOT NULL,
  "category" "WhatsAppTemplateCategory" NOT NULL,
  "components" JSONB NOT NULL,
  "status" "WhatsAppTemplateStatus" NOT NULL DEFAULT 'PENDING',
  "metaTemplateId" TEXT,
  "rejectedReason" TEXT,
  "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "WhatsAppTemplate_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "WhatsAppTemplate_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "WhatsAppTemplate_companyId_name_language_key" ON "WhatsAppTemplate"("companyId", "name", "language");
CREATE INDEX "WhatsAppTemplate_companyId_status_idx" ON "WhatsAppTemplate"("companyId", "status");

-- Seed template management to roles that can already write WhatsApp messages.
UPDATE "Role" SET "permissions" = array_append("permissions", 'MANAGE_TEMPLATES'::"Permissions")
WHERE 'READ_WRITE_WHATSAPP'::"Permissions" = ANY("permissions")
  AND NOT ('MANAGE_TEMPLATES'::"Permissions" = ANY("permissions"));

