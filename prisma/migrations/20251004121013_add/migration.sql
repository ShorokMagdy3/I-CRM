-- AlterTable
ALTER TABLE "public"."User" ADD COLUMN     "magicToken" TEXT,
ADD COLUMN     "magicTokenExpiry" TIMESTAMP(3),
ADD COLUMN     "password" TEXT;
