ALTER TABLE "Company"
ADD COLUMN     "metaPageId" TEXT,
ADD COLUMN     "metaTestEventCode" TEXT,
ADD COLUMN     "metaLastEventAt" TIMESTAMP(3),
ADD COLUMN     "metaLastError" TEXT;
