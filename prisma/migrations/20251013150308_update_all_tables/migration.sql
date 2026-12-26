/*
  Warnings:

  - The values [CREATE_Role,UPDATE_Role,DELETE_Role] on the enum `Permissions` will be removed. If these variants are still used in the database, this will fail.
  - The values [sales,customer] on the enum `SenderType` will be removed. If these variants are still used in the database, this will fail.
  - You are about to drop the column `salesId` on the `Chat` table. All the data in the column will be lost.
  - You are about to drop the column `sender` on the `Message` table. All the data in the column will be lost.
  - You are about to drop the column `text` on the `Message` table. All the data in the column will be lost.
  - A unique constraint covering the columns `[waMessageId]` on the table `Message` will be added. If there are existing duplicate values, this will fail.
  - Added the required column `userId` to the `Chat` table without a default value. This is not possible if the table is not empty.
  - Added the required column `direction` to the `Message` table without a default value. This is not possible if the table is not empty.
  - Added the required column `from` to the `Message` table without a default value. This is not possible if the table is not empty.
  - Added the required column `to` to the `Message` table without a default value. This is not possible if the table is not empty.
  - Added the required column `type` to the `Message` table without a default value. This is not possible if the table is not empty.

*/
-- CreateEnum
CREATE TYPE "MessageDirection" AS ENUM ('INCOMING', 'OUTGOING');

-- CreateEnum
CREATE TYPE "MessageStatus" AS ENUM ('PENDING', 'SENT', 'DELIVERED', 'READ', 'FAILED');

-- AlterEnum
BEGIN;
CREATE TYPE "Permissions_new" AS ENUM ('READ_WHATSAPP', 'READ_WRITE_WHATSAPP', 'READ_USERS', 'CREATE_USER', 'UPDATE_USER', 'DELETE_USER', 'READ_ROLES', 'CREATE_ROLE', 'UPDATE_ROLE', 'DELETE_ROLE');
ALTER TABLE "Role" ALTER COLUMN "permissions" TYPE "Permissions_new"[] USING ("permissions"::text::"Permissions_new"[]);
ALTER TYPE "Permissions" RENAME TO "Permissions_old";
ALTER TYPE "Permissions_new" RENAME TO "Permissions";
DROP TYPE "public"."Permissions_old";
COMMIT;

-- AlterEnum
BEGIN;
CREATE TYPE "SenderType_new" AS ENUM ('USER', 'CUSTOMER', 'SYSTEM');
ALTER TABLE "Message" ALTER COLUMN "sender" TYPE "SenderType_new" USING ("sender"::text::"SenderType_new");
ALTER TYPE "SenderType" RENAME TO "SenderType_old";
ALTER TYPE "SenderType_new" RENAME TO "SenderType";
DROP TYPE "public"."SenderType_old";
COMMIT;

-- DropForeignKey
ALTER TABLE "public"."Chat" DROP CONSTRAINT "Chat_salesId_fkey";

-- AlterTable
ALTER TABLE "Chat" DROP COLUMN "salesId",
ADD COLUMN     "assignedTo" TEXT,
ADD COLUMN     "userId" TEXT NOT NULL;

-- AlterTable
ALTER TABLE "Message"
DROP COLUMN "text",
Drop COLUMN "sender",
ADD COLUMN     "content" TEXT,
ADD COLUMN     "direction" "MessageDirection" NOT NULL,
ADD COLUMN     "from" TEXT NOT NULL,
ADD COLUMN     "senderType" "SenderType",
ADD COLUMN     "status" "MessageStatus",
ADD COLUMN     "timestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "to" TEXT NOT NULL,
ADD COLUMN     "type" TEXT NOT NULL,
ADD COLUMN     "waMessageId" TEXT;

-- CreateIndex
CREATE INDEX "Chat_assignedTo_idx" ON "Chat"("assignedTo");

-- CreateIndex
CREATE UNIQUE INDEX "Message_waMessageId_key" ON "Message"("waMessageId");

-- AddForeignKey
ALTER TABLE "Chat" ADD CONSTRAINT "Chat_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
