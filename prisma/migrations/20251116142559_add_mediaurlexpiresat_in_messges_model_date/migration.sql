/*
  Warnings:

  - The `mediaUrlExpiresAt` column on the `Message` table would be dropped and recreated. This will lead to data loss if there is data in the column.

*/
-- AlterTable
ALTER TABLE "Message" DROP COLUMN "mediaUrlExpiresAt",
ADD COLUMN     "mediaUrlExpiresAt" TIMESTAMP(3);
