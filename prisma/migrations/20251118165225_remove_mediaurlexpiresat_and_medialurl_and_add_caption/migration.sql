/*
  Warnings:

  - You are about to drop the column `mediaUrl` on the `Message` table. All the data in the column will be lost.
  - You are about to drop the column `mediaUrlExpiresAt` on the `Message` table. All the data in the column will be lost.

*/
-- AlterTable
ALTER TABLE "Message" DROP COLUMN "mediaUrl",
DROP COLUMN "mediaUrlExpiresAt",
ADD COLUMN     "caption" TEXT;
