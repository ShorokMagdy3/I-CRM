ALTER TABLE "GroupMessage"
  ADD COLUMN "mediaUrl" TEXT,
  ADD COLUMN "mediaName" TEXT,
  ADD COLUMN "mediaMimeType" TEXT,
  ADD COLUMN "mediaSize" INTEGER;

ALTER TABLE "DirectMessage"
  ADD COLUMN "mediaUrl" TEXT,
  ADD COLUMN "mediaName" TEXT,
  ADD COLUMN "mediaMimeType" TEXT,
  ADD COLUMN "mediaSize" INTEGER;
