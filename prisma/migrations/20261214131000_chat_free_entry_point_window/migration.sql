-- AlterTable
ALTER TABLE "Chat" ADD COLUMN IF NOT EXISTS "freeEntryPointExpiresAt" TIMESTAMP(3);
