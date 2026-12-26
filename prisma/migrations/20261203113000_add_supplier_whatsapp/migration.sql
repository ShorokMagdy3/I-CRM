-- CreateEnum
CREATE TYPE "SupplierWaSessionStatus" AS ENUM ('DISCONNECTED', 'QR_READY', 'CONNECTING', 'CONNECTED');

-- CreateEnum
CREATE TYPE "SupplierChatType" AS ENUM ('DIRECT', 'GROUP');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "Permissions" ADD VALUE 'MANAGE_SUPPLIER_WHATSAPP';
ALTER TYPE "Permissions" ADD VALUE 'READ_SUPPLIER_CHATS';
ALTER TYPE "Permissions" ADD VALUE 'READ_WRITE_SUPPLIER_CHATS';
ALTER TYPE "Permissions" ADD VALUE 'CREATE_SUPPLIER_GROUP';
ALTER TYPE "Permissions" ADD VALUE 'UPDATE_SUPPLIER_GROUP';

-- CreateTable
CREATE TABLE "SupplierWhatsAppSession" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "status" "SupplierWaSessionStatus" NOT NULL DEFAULT 'DISCONNECTED',
    "phoneNumber" TEXT,
    "jid" TEXT,
    "lastError" TEXT,
    "connectedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupplierWhatsAppSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupplierWhatsAppAuth" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupplierWhatsAppAuth_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Supplier" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "name" TEXT,
    "phone" TEXT NOT NULL,
    "jid" TEXT NOT NULL,
    "lid" TEXT,
    "pushName" TEXT,
    "notes" TEXT,
    "isRegistered" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Supplier_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupplierChat" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "type" "SupplierChatType" NOT NULL,
    "remoteJid" TEXT NOT NULL,
    "supplierId" TEXT,
    "subject" TEXT,
    "description" TEXT,
    "avatarUrl" TEXT,
    "isHidden" BOOLEAN NOT NULL DEFAULT false,
    "unreadCount" INTEGER NOT NULL DEFAULT 0,
    "lastMessageAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupplierChat_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupplierChatParticipant" (
    "id" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "supplierId" TEXT NOT NULL,
    "isAdmin" BOOLEAN NOT NULL DEFAULT false,
    "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupplierChatParticipant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupplierMessage" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "waMessageId" TEXT,
    "direction" "MessageDirection" NOT NULL,
    "status" "MessageStatus" NOT NULL DEFAULT 'PENDING',
    "senderSupplierId" TEXT,
    "sentByUserId" TEXT,
    "type" TEXT NOT NULL DEFAULT 'text',
    "content" TEXT,
    "mediaUrl" TEXT,
    "mediaMimeType" TEXT,
    "mediaFileName" TEXT,
    "quotedMessageId" TEXT,
    "reactions" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupplierMessage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SupplierWhatsAppSession_companyId_key" ON "SupplierWhatsAppSession"("companyId");

-- CreateIndex
CREATE INDEX "SupplierWhatsAppAuth_companyId_idx" ON "SupplierWhatsAppAuth"("companyId");

-- CreateIndex
CREATE UNIQUE INDEX "SupplierWhatsAppAuth_companyId_key_key" ON "SupplierWhatsAppAuth"("companyId", "key");

-- CreateIndex
CREATE INDEX "Supplier_companyId_lid_idx" ON "Supplier"("companyId", "lid");

-- CreateIndex
CREATE INDEX "Supplier_companyId_isRegistered_idx" ON "Supplier"("companyId", "isRegistered");

-- CreateIndex
CREATE UNIQUE INDEX "Supplier_companyId_phone_key" ON "Supplier"("companyId", "phone");

-- CreateIndex
CREATE UNIQUE INDEX "Supplier_companyId_jid_key" ON "Supplier"("companyId", "jid");

-- CreateIndex
CREATE INDEX "SupplierChat_companyId_isHidden_lastMessageAt_idx" ON "SupplierChat"("companyId", "isHidden", "lastMessageAt" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "SupplierChat_companyId_remoteJid_key" ON "SupplierChat"("companyId", "remoteJid");

-- CreateIndex
CREATE INDEX "SupplierChatParticipant_supplierId_idx" ON "SupplierChatParticipant"("supplierId");

-- CreateIndex
CREATE UNIQUE INDEX "SupplierChatParticipant_chatId_supplierId_key" ON "SupplierChatParticipant"("chatId", "supplierId");

-- CreateIndex
CREATE INDEX "SupplierMessage_chatId_createdAt_idx" ON "SupplierMessage"("chatId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "SupplierMessage_senderSupplierId_idx" ON "SupplierMessage"("senderSupplierId");

-- CreateIndex
CREATE INDEX "SupplierMessage_sentByUserId_idx" ON "SupplierMessage"("sentByUserId");

-- CreateIndex
CREATE UNIQUE INDEX "SupplierMessage_companyId_waMessageId_key" ON "SupplierMessage"("companyId", "waMessageId");

-- AddForeignKey
ALTER TABLE "SupplierWhatsAppSession" ADD CONSTRAINT "SupplierWhatsAppSession_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Supplier" ADD CONSTRAINT "Supplier_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierChat" ADD CONSTRAINT "SupplierChat_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierChat" ADD CONSTRAINT "SupplierChat_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierChatParticipant" ADD CONSTRAINT "SupplierChatParticipant_chatId_fkey" FOREIGN KEY ("chatId") REFERENCES "SupplierChat"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierChatParticipant" ADD CONSTRAINT "SupplierChatParticipant_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierMessage" ADD CONSTRAINT "SupplierMessage_chatId_fkey" FOREIGN KEY ("chatId") REFERENCES "SupplierChat"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierMessage" ADD CONSTRAINT "SupplierMessage_senderSupplierId_fkey" FOREIGN KEY ("senderSupplierId") REFERENCES "Supplier"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierMessage" ADD CONSTRAINT "SupplierMessage_sentByUserId_fkey" FOREIGN KEY ("sentByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierMessage" ADD CONSTRAINT "SupplierMessage_quotedMessageId_fkey" FOREIGN KEY ("quotedMessageId") REFERENCES "SupplierMessage"("id") ON DELETE SET NULL ON UPDATE CASCADE;
