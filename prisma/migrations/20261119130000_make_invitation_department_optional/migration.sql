-- DropForeignKey
ALTER TABLE "Invitation" DROP CONSTRAINT "Invitation_departmentId_fkey";

-- AlterTable
ALTER TABLE "Invitation" ALTER COLUMN "departmentId" DROP NOT NULL;

-- AddForeignKey
ALTER TABLE "Invitation" ADD CONSTRAINT "Invitation_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE SET NULL ON UPDATE CASCADE;
