CREATE TYPE "ChatChannel" AS ENUM ('WHATSAPP', 'INSTAGRAM');

ALTER TABLE "Customer"
  ALTER COLUMN "phone" DROP NOT NULL,
  ADD COLUMN "instagramScopedUserId" TEXT;

CREATE UNIQUE INDEX "Customer_companyId_instagramScopedUserId_key"
  ON "Customer"("companyId", "instagramScopedUserId");

ALTER TABLE "Chat"
  ADD COLUMN "channel" "ChatChannel" NOT NULL DEFAULT 'WHATSAPP';

ALTER TABLE "Message"
  ADD COLUMN "externalMessageId" TEXT;

CREATE UNIQUE INDEX "Message_externalMessageId_key"
  ON "Message"("externalMessageId");

ALTER TABLE "Company"
  ADD COLUMN "instagramAccountId" TEXT,
  ADD COLUMN "instagramAccessToken" TEXT;

CREATE UNIQUE INDEX "Company_instagramAccountId_key"
  ON "Company"("instagramAccountId");
