/*
  Warnings:

  - Added the required column `codeExpiry` to the `User` table without a default value. This is not possible if the table is not empty.

*/
-- AlterTable
ALTER TABLE "public"."User" ADD COLUMN     "codeExpiry" TIMESTAMP(3) NOT NULL,
ADD COLUMN     "resetCode" TEXT;
