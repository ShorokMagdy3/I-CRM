-- Keep one owner for each FCM token, retaining the most recently registered owner
-- if a legacy database was created without the unique index.
WITH ranked_tokens AS (
  SELECT "id", ROW_NUMBER() OVER (
    PARTITION BY "token"
    ORDER BY "updatedAt" DESC, "createdAt" DESC, "id" DESC
  ) AS row_num
  FROM "DeviceToken"
)
DELETE FROM "DeviceToken"
WHERE "id" IN (SELECT "id" FROM ranked_tokens WHERE row_num > 1);

CREATE UNIQUE INDEX IF NOT EXISTS "DeviceToken_token_key" ON "DeviceToken"("token");

ALTER TABLE "DeviceToken" ADD COLUMN "sessionId" TEXT;
CREATE INDEX "DeviceToken_sessionId_idx" ON "DeviceToken"("sessionId");
