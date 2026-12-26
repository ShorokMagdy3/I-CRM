/*
  Warnings:

  - You are about to drop the column `idRead` on the `Message` table. All the data in the column will be lost.

*/
-- AlterTable
ALTER TABLE "Message" DROP COLUMN "idRead",
ADD COLUMN     "isRead" BOOLEAN DEFAULT false;
