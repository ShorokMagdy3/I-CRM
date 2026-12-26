-- AlterEnum
ALTER TYPE "Permissions" ADD VALUE IF NOT EXISTS 'READ_WHATSAPP_USAGE';

-- AlterTable
ALTER TABLE "Message" ADD COLUMN IF NOT EXISTS "pricingBillable" BOOLEAN;
ALTER TABLE "Message" ADD COLUMN IF NOT EXISTS "pricingCategory" TEXT;
ALTER TABLE "Message" ADD COLUMN IF NOT EXISTS "pricingType" TEXT;

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Message_direction_createdAt_idx" ON "Message"("direction", "createdAt");
