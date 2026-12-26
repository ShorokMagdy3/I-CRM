-- AlterTable
ALTER TABLE "Customer"
ADD COLUMN IF NOT EXISTS "whatsappUserId" TEXT,
ADD COLUMN IF NOT EXISTS "whatsappUsername" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "Customer_companyId_whatsappUserId_key"
ON "Customer"("companyId", "whatsappUserId");
