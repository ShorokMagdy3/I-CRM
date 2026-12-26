-- AlterTable
ALTER TABLE "QrLoginTicket" ALTER COLUMN "userId" DROP NOT NULL,
ADD COLUMN     "approvedAt" TIMESTAMP(3);
