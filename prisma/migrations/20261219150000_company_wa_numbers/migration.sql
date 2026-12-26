-- AlterEnum
ALTER TYPE "Permissions" ADD VALUE 'MANAGE_COMPANY_WA_NUMBERS';

-- AlterTable
ALTER TABLE "Message" ADD COLUMN     "waNumberId" TEXT,
ADD COLUMN     "waRemoteJid" TEXT;

-- CreateTable
CREATE TABLE "CompanyWaNumber" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "label" TEXT NOT NULL DEFAULT 'رقم الشركة',
    "status" "SupplierWaSessionStatus" NOT NULL DEFAULT 'DISCONNECTED',
    "phoneNumber" TEXT,
    "jid" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "lastError" TEXT,
    "connectedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CompanyWaNumber_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CompanyWaNumberUser" (
    "id" TEXT NOT NULL,
    "numberId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CompanyWaNumberUser_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CompanyWaNumberTeam" (
    "id" TEXT NOT NULL,
    "numberId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CompanyWaNumberTeam_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CompanyWaNumberAuth" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CompanyWaNumberAuth_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CompanyWaNumber_companyId_idx" ON "CompanyWaNumber"("companyId");

-- CreateIndex
CREATE UNIQUE INDEX "CompanyWaNumberUser_userId_key" ON "CompanyWaNumberUser"("userId");

-- CreateIndex
CREATE INDEX "CompanyWaNumberUser_numberId_idx" ON "CompanyWaNumberUser"("numberId");

-- CreateIndex
CREATE UNIQUE INDEX "CompanyWaNumberTeam_teamId_key" ON "CompanyWaNumberTeam"("teamId");

-- CreateIndex
CREATE INDEX "CompanyWaNumberTeam_numberId_idx" ON "CompanyWaNumberTeam"("numberId");

-- CreateIndex
CREATE INDEX "CompanyWaNumberAuth_sessionId_idx" ON "CompanyWaNumberAuth"("sessionId");

-- CreateIndex
CREATE UNIQUE INDEX "CompanyWaNumberAuth_sessionId_key_key" ON "CompanyWaNumberAuth"("sessionId", "key");

-- CreateIndex
CREATE INDEX "Message_waNumberId_idx" ON "Message"("waNumberId");

-- AddForeignKey
ALTER TABLE "Message" ADD CONSTRAINT "Message_waNumberId_fkey" FOREIGN KEY ("waNumberId") REFERENCES "CompanyWaNumber"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CompanyWaNumber" ADD CONSTRAINT "CompanyWaNumber_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CompanyWaNumberUser" ADD CONSTRAINT "CompanyWaNumberUser_numberId_fkey" FOREIGN KEY ("numberId") REFERENCES "CompanyWaNumber"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CompanyWaNumberUser" ADD CONSTRAINT "CompanyWaNumberUser_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CompanyWaNumberTeam" ADD CONSTRAINT "CompanyWaNumberTeam_numberId_fkey" FOREIGN KEY ("numberId") REFERENCES "CompanyWaNumber"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CompanyWaNumberTeam" ADD CONSTRAINT "CompanyWaNumberTeam_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CompanyWaNumberAuth" ADD CONSTRAINT "CompanyWaNumberAuth_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "CompanyWaNumber"("id") ON DELETE CASCADE ON UPDATE CASCADE;

