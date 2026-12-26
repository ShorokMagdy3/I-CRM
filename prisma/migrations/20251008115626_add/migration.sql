/*
  Warnings:

  - The `permissions` column on the `Role` table would be dropped and recreated. This will lead to data loss if there is data in the column.

*/
-- CreateEnum
CREATE TYPE "Permissions" AS ENUM ('READ_WHATSAPP', 'WRITE_WHATSAPP', 'READ_USERS', 'CREATE_USER', 'UPDATE_USER', 'DELETE_USER', 'CREATE_Role', 'UPDATE_Role', 'DELETE_Role');

-- AlterTable
ALTER TABLE "Role" DROP COLUMN "permissions",
ADD COLUMN     "permissions" "Permissions"[];

-- DropEnum
DROP TYPE "public"."Permission";
