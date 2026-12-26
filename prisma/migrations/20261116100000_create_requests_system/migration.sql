CREATE TYPE "RequestStatus" AS ENUM ('NEW', 'ASSIGNED', 'CLOSED');
CREATE TYPE "RequestAssignmentAction" AS ENUM (
  'AUTO_ASSIGNED',
  'MANUAL_CREATE',
  'MANUAL_ASSIGNED',
  'REJECTED',
  'TIMED_OUT',
  'PULL_APPROVED',
  'REOPENED',
  'BACKFILL',
  'CLOSED'
);
CREATE TYPE "PullRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');
CREATE TYPE "UserAvailability" AS ENUM ('ONLINE', 'BUSY', 'OFFLINE');

ALTER TABLE "User"
  ADD COLUMN "availability" "UserAvailability" NOT NULL DEFAULT 'OFFLINE',
  ADD COLUMN "onlineSince" TIMESTAMP(3);

ALTER TABLE "Message"
  ADD COLUMN "requestId" TEXT;
CREATE INDEX "Message_requestId_idx" ON "Message"("requestId");

CREATE TABLE "RequestDistributionSettings" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "reopenAfterDays" INTEGER NOT NULL DEFAULT 30,
  "maxOpenPerAgent" INTEGER NOT NULL DEFAULT 10,
  "ackTimeoutMinutes" INTEGER NOT NULL DEFAULT 5,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "RequestDistributionSettings_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "RequestDistributionSettings_companyId_key"
  ON "RequestDistributionSettings"("companyId");
ALTER TABLE "RequestDistributionSettings"
  ADD CONSTRAINT "RequestDistributionSettings_companyId_fkey"
  FOREIGN KEY ("companyId") REFERENCES "Company"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "Request" (
  "id" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "customerId" TEXT NOT NULL,
  "dealId" TEXT NOT NULL,
  "chatId" TEXT,
  "assignedToId" TEXT,
  "status" "RequestStatus" NOT NULL DEFAULT 'NEW',
  "activeKey" TEXT,
  "assignedAt" TIMESTAMP(3),
  "acknowledgedAt" TIMESTAMP(3),
  "lastMessageAt" TIMESTAMP(3),
  "closedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Request_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Request_dealId_key" ON "Request"("dealId");
CREATE UNIQUE INDEX "Request_activeKey_key" ON "Request"("activeKey");
CREATE INDEX "Request_companyId_status_createdAt_idx"
  ON "Request"("companyId", "status", "createdAt");
CREATE INDEX "Request_assignedToId_status_idx"
  ON "Request"("assignedToId", "status");
CREATE INDEX "Request_customerId_createdAt_idx"
  ON "Request"("customerId", "createdAt");
ALTER TABLE "Request"
  ADD CONSTRAINT "Request_companyId_fkey"
  FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "Request_customerId_fkey"
  FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "Request_dealId_fkey"
  FOREIGN KEY ("dealId") REFERENCES "Deal"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "Request_chatId_fkey"
  FOREIGN KEY ("chatId") REFERENCES "Chat"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "Request_assignedToId_fkey"
  FOREIGN KEY ("assignedToId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Message"
  ADD CONSTRAINT "Message_requestId_fkey"
  FOREIGN KEY ("requestId") REFERENCES "Request"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "RequestAssignment" (
  "id" TEXT NOT NULL,
  "requestId" TEXT NOT NULL,
  "userId" TEXT,
  "assignedById" TEXT,
  "action" "RequestAssignmentAction" NOT NULL,
  "details" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RequestAssignment_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "RequestAssignment_requestId_createdAt_idx"
  ON "RequestAssignment"("requestId", "createdAt");
CREATE INDEX "RequestAssignment_userId_action_idx"
  ON "RequestAssignment"("userId", "action");
ALTER TABLE "RequestAssignment"
  ADD CONSTRAINT "RequestAssignment_requestId_fkey"
  FOREIGN KEY ("requestId") REFERENCES "Request"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "RequestAssignment_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "RequestAssignment_assignedById_fkey"
  FOREIGN KEY ("assignedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "PullRequest" (
  "id" TEXT NOT NULL,
  "requestId" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "requesterId" TEXT NOT NULL,
  "reviewerId" TEXT,
  "status" "PullRequestStatus" NOT NULL DEFAULT 'PENDING',
  "pendingKey" TEXT,
  "reason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolvedAt" TIMESTAMP(3),
  CONSTRAINT "PullRequest_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PullRequest_pendingKey_key" ON "PullRequest"("pendingKey");
CREATE INDEX "PullRequest_companyId_status_createdAt_idx"
  ON "PullRequest"("companyId", "status", "createdAt");
CREATE INDEX "PullRequest_requestId_status_idx"
  ON "PullRequest"("requestId", "status");
ALTER TABLE "PullRequest"
  ADD CONSTRAINT "PullRequest_requestId_fkey"
  FOREIGN KEY ("requestId") REFERENCES "Request"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "PullRequest_companyId_fkey"
  FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "PullRequest_requesterId_fkey"
  FOREIGN KEY ("requesterId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "PullRequest_reviewerId_fkey"
  FOREIGN KEY ("reviewerId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

INSERT INTO "RequestDistributionSettings" (
  "id", "companyId", "reopenAfterDays", "maxOpenPerAgent", "ackTimeoutMinutes", "updatedAt"
)
SELECT gen_random_uuid()::TEXT, "id", 30, 10, 5, CURRENT_TIMESTAMP
FROM "Company"
ON CONFLICT ("companyId") DO NOTHING;

UPDATE "Role"
SET "permissions" = ARRAY(
  SELECT DISTINCT permission
  FROM unnest("Role"."permissions" || ARRAY[
    'CREATE_REQUEST'::"Permissions",
    'RECEIVE_REQUESTS'::"Permissions",
    'ASSIGN_REQUESTS'::"Permissions",
    'READ_ALL_REQUESTS'::"Permissions",
    'MANAGE_DISTRIBUTION_SETTINGS'::"Permissions"
  ]) AS permission
)
WHERE "name" = 'ADMIN';

UPDATE "Role"
SET "permissions" = ARRAY(
  SELECT DISTINCT permission
  FROM unnest("Role"."permissions" || ARRAY[
    'CREATE_REQUEST'::"Permissions",
    'RECEIVE_REQUESTS'::"Permissions",
    'ASSIGN_REQUESTS'::"Permissions",
    'READ_ALL_REQUESTS'::"Permissions",
    'MANAGE_DISTRIBUTION_SETTINGS'::"Permissions"
  ]) AS permission
)
WHERE "name" = 'MANAGER';

UPDATE "Role"
SET "permissions" = ARRAY(
  SELECT DISTINCT permission
  FROM unnest("Role"."permissions" || ARRAY[
    'CREATE_REQUEST'::"Permissions",
    'RECEIVE_REQUESTS'::"Permissions",
    'ASSIGN_REQUESTS'::"Permissions",
    'READ_ALL_REQUESTS'::"Permissions"
  ]) AS permission
)
WHERE "name" = 'TEAM_LEADER';

UPDATE "Role"
SET "permissions" = ARRAY(
  SELECT DISTINCT permission
  FROM unnest("Role"."permissions" || ARRAY[
    'CREATE_REQUEST'::"Permissions",
    'RECEIVE_REQUESTS'::"Permissions"
  ]) AS permission
)
WHERE "name" IN ('USER', 'HEAD_OF_DEPARTMENT');

-- Backfill one open request per customer with an open chat or active deal.
WITH open_customers AS (
  SELECT DISTINCT c."id" AS "customerId", c."companyId"
  FROM "Customer" c
  LEFT JOIN "Chat" ch ON ch."customerId" = c."id"
  LEFT JOIN "Deal" d ON d."customerId" = c."id"
  WHERE (ch."id" IS NOT NULL AND ch."isArchived" = false)
     OR d."status" IN ('NEW', 'IN_PROGRESS', 'PENDING_APPROVAL', 'PENDING_LOSS_APPROVAL')
), customers_without_active_deal AS (
  SELECT oc."customerId", oc."companyId"
  FROM open_customers oc
  WHERE NOT EXISTS (
    SELECT 1 FROM "Deal" d
    WHERE d."customerId" = oc."customerId"
      AND d."companyId" = oc."companyId"
      AND d."status" IN ('NEW', 'IN_PROGRESS', 'PENDING_APPROVAL', 'PENDING_LOSS_APPROVAL')
  )
)
INSERT INTO "Deal" (
  "id", "title", "customerId", "companyId", "status", "currency", "createdAt", "updatedAt"
)
SELECT gen_random_uuid()::TEXT,
       'صفقة جديدة - ' || COALESCE(c."name", c."phone", 'عميل'),
       c."id", c."companyId", 'NEW', 'EGP', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM customers_without_active_deal missing
JOIN "Customer" c ON c."id" = missing."customerId";

WITH open_customers AS (
  SELECT DISTINCT c."id" AS "customerId", c."companyId"
  FROM "Customer" c
  LEFT JOIN "Chat" ch ON ch."customerId" = c."id"
  LEFT JOIN "Deal" d ON d."customerId" = c."id"
  WHERE (ch."id" IS NOT NULL AND ch."isArchived" = false)
     OR d."status" IN ('NEW', 'IN_PROGRESS', 'PENDING_APPROVAL', 'PENDING_LOSS_APPROVAL')
), candidates AS (
  SELECT
    oc."customerId",
    oc."companyId",
    chat."id" AS "chatId",
    CASE
      WHEN EXISTS (
        SELECT 1
        FROM "User" employee
        WHERE employee."id" = COALESCE(chat."assignedTo", deal."assignedToId")
          AND employee."companyId" = oc."companyId"
      ) THEN COALESCE(chat."assignedTo", deal."assignedToId")
      ELSE NULL
    END AS "assignedToId",
    deal."id" AS "dealId"
  FROM open_customers oc
  LEFT JOIN LATERAL (
    SELECT ch."id", ch."assignedTo"
    FROM "Chat" ch
    WHERE ch."customerId" = oc."customerId" AND ch."isArchived" = false
    ORDER BY ch."lastActiveAt" DESC NULLS LAST, ch."createdAt" DESC
    LIMIT 1
  ) chat ON true
  JOIN LATERAL (
    SELECT d."id", d."assignedToId"
    FROM "Deal" d
    WHERE d."customerId" = oc."customerId"
      AND d."companyId" = oc."companyId"
      AND d."status" IN ('NEW', 'IN_PROGRESS', 'PENDING_APPROVAL', 'PENDING_LOSS_APPROVAL')
      AND NOT EXISTS (SELECT 1 FROM "Request" r WHERE r."dealId" = d."id")
    ORDER BY d."createdAt" DESC
    LIMIT 1
  ) deal ON true
)
INSERT INTO "Request" (
  "id", "companyId", "customerId", "dealId", "chatId", "assignedToId", "status",
  "activeKey", "assignedAt", "acknowledgedAt", "lastMessageAt", "createdAt", "updatedAt"
)
SELECT
  gen_random_uuid()::TEXT,
  candidate."companyId",
  candidate."customerId",
  candidate."dealId",
  candidate."chatId",
  candidate."assignedToId",
  CASE WHEN candidate."assignedToId" IS NULL THEN 'NEW'::"RequestStatus"
       ELSE 'ASSIGNED'::"RequestStatus" END,
  candidate."customerId",
  CASE WHEN candidate."assignedToId" IS NULL THEN NULL ELSE CURRENT_TIMESTAMP END,
  CASE WHEN candidate."assignedToId" IS NULL THEN NULL ELSE CURRENT_TIMESTAMP END,
  COALESCE(chat_message."createdAt", CURRENT_TIMESTAMP),
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM candidates candidate
LEFT JOIN LATERAL (
  SELECT m."createdAt"
  FROM "Message" m
  WHERE m."chatId" = candidate."chatId"
  ORDER BY m."createdAt" DESC
  LIMIT 1
) chat_message ON true
ON CONFLICT ("activeKey") DO NOTHING;

INSERT INTO "RequestAssignment" ("id", "requestId", "userId", "action", "createdAt")
SELECT gen_random_uuid()::TEXT, r."id", r."assignedToId", 'BACKFILL', CURRENT_TIMESTAMP
FROM "Request" r
WHERE r."status" = 'ASSIGNED';

UPDATE "Message" m
SET "requestId" = r."id"
FROM "Request" r
WHERE r."chatId" = m."chatId"
  AND r."status" <> 'CLOSED';
