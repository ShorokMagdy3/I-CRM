ALTER TYPE "Permissions" ADD VALUE IF NOT EXISTS 'READ_GROUPS';
ALTER TYPE "Permissions" ADD VALUE IF NOT EXISTS 'READ_ALL_GROUPS';
ALTER TYPE "Permissions" ADD VALUE IF NOT EXISTS 'CREATE_GROUP';
ALTER TYPE "Permissions" ADD VALUE IF NOT EXISTS 'UPDATE_GROUP';
ALTER TYPE "Permissions" ADD VALUE IF NOT EXISTS 'DELETE_GROUP';

CREATE TYPE "GroupMemberRole" AS ENUM ('ADMIN', 'MEMBER');

CREATE TABLE "Group" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "companyId" TEXT,
    "teamId" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Group_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "GroupMember" (
    "id" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" "GroupMemberRole" NOT NULL DEFAULT 'MEMBER',
    "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "GroupMember_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "GroupMessage" (
    "id" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "senderId" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "mentionedUserIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "GroupMessage_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Group_teamId_key" ON "Group"("teamId");
CREATE INDEX "Group_companyId_isDefault_idx" ON "Group"("companyId", "isDefault");
CREATE UNIQUE INDEX "GroupMember_groupId_userId_key" ON "GroupMember"("groupId", "userId");
CREATE INDEX "GroupMember_userId_idx" ON "GroupMember"("userId");
CREATE INDEX "GroupMessage_groupId_createdAt_id_idx" ON "GroupMessage"("groupId", "createdAt", "id");
CREATE INDEX "GroupMessage_senderId_idx" ON "GroupMessage"("senderId");

ALTER TABLE "Group"
  ADD CONSTRAINT "Group_companyId_fkey"
  FOREIGN KEY ("companyId") REFERENCES "Company"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Group"
  ADD CONSTRAINT "Group_teamId_fkey"
  FOREIGN KEY ("teamId") REFERENCES "Team"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Group"
  ADD CONSTRAINT "Group_createdById_fkey"
  FOREIGN KEY ("createdById") REFERENCES "User"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "GroupMember"
  ADD CONSTRAINT "GroupMember_groupId_fkey"
  FOREIGN KEY ("groupId") REFERENCES "Group"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "GroupMember"
  ADD CONSTRAINT "GroupMember_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "GroupMessage"
  ADD CONSTRAINT "GroupMessage_groupId_fkey"
  FOREIGN KEY ("groupId") REFERENCES "Group"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "GroupMessage"
  ADD CONSTRAINT "GroupMessage_senderId_fkey"
  FOREIGN KEY ("senderId") REFERENCES "User"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

INSERT INTO "Group" (
  "id", "name", "description", "isDefault", "companyId", "teamId", "createdAt", "updatedAt"
)
SELECT
  gen_random_uuid()::TEXT,
  t."name",
  'Default group for team ' || t."name",
  true,
  d."companyId",
  t."id",
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM "Team" t
LEFT JOIN "Department" d ON d."id" = t."departmentId"
ON CONFLICT ("teamId") DO NOTHING;

INSERT INTO "GroupMember" ("id", "groupId", "userId", "role", "joinedAt")
SELECT
  gen_random_uuid()::TEXT,
  g."id",
  u."id",
  CASE WHEN t."leaderId" = u."id" THEN 'ADMIN'::"GroupMemberRole" ELSE 'MEMBER'::"GroupMemberRole" END,
  CURRENT_TIMESTAMP
FROM "User" u
JOIN "Group" g ON g."isDefault" = true
JOIN "Team" t ON t."id" = g."teamId"
  AND (u."teamId" = t."id" OR t."leaderId" = u."id")
ON CONFLICT ("groupId", "userId") DO NOTHING;
