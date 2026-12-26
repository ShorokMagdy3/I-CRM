-- CreateTable
CREATE TABLE "company_whatsapp_profiles" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "name" TEXT,
    "description" TEXT,
    "about" TEXT,
    "address" TEXT,
    "email" TEXT,
    "website" TEXT,
    "facebook" TEXT,
    "instagram" TEXT,
    "imageUrl" TEXT,
    "metaSyncStatus" TEXT,
    "metaSyncError" TEXT,
    "lastSyncedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "company_whatsapp_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "company_whatsapp_profiles_companyId_key" ON "company_whatsapp_profiles"("companyId");

-- AddForeignKey
ALTER TABLE "company_whatsapp_profiles" ADD CONSTRAINT "company_whatsapp_profiles_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

