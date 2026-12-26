/*
  Warnings:

  - The values [admin] on the enum `Permissions` will be removed. If these variants are still used in the database, this will fail.

*/
-- AlterEnum
BEGIN;
CREATE TYPE "Permissions_new" AS ENUM ('ADMIN', 'READ_WHATSAPP', 'READ_WRITE_WHATSAPP', 'READ_ALL_CHATS', 'DELETE_CHAT', 'READ_USERS', 'CREATE_USER', 'UPDATE_USER', 'DELETE_USER', 'READ_ROLES', 'CREATE_ROLE', 'UPDATE_ROLE', 'DELETE_ROLE', 'READ_ALL_TASKS', 'CREATE_TASK', 'UPDATE_TASK', 'DELETE_TASK', 'READ_ASSIGNED_TASKS', 'UPDATE_TASK_STATUS');
ALTER TABLE "Role" ALTER COLUMN "permissions" TYPE "Permissions_new"[] USING ("permissions"::text::"Permissions_new"[]);
ALTER TYPE "Permissions" RENAME TO "Permissions_old";
ALTER TYPE "Permissions_new" RENAME TO "Permissions";
DROP TYPE "public"."Permissions_old";
COMMIT;
