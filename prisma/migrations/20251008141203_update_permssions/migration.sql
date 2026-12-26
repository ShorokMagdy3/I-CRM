/*
  Warnings:

  - The values [WRITE_WHATSAPP] on the enum `Permissions` will be removed. If these variants are still used in the database, this will fail.

*/
-- AlterEnum
BEGIN;
CREATE TYPE "Permissions_new" AS ENUM ('READ_WHATSAPP', 'READ_WRITE_WHATSAPP', 'READ_USERS', 'CREATE_USER', 'UPDATE_USER', 'DELETE_USER', 'READ_ROLES', 'CREATE_Role', 'UPDATE_Role', 'DELETE_Role');
ALTER TABLE "Role" ALTER COLUMN "permissions" TYPE "Permissions_new"[] USING ("permissions"::text::"Permissions_new"[]);
ALTER TYPE "Permissions" RENAME TO "Permissions_old";
ALTER TYPE "Permissions_new" RENAME TO "Permissions";
DROP TYPE "public"."Permissions_old";
COMMIT;
