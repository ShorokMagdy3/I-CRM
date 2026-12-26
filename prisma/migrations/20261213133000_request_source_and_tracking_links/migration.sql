-- AlterTable
ALTER TABLE "customer_attributions"
ADD COLUMN IF NOT EXISTS "campaign_name" TEXT,
ADD COLUMN IF NOT EXISTS "tiktok_username" TEXT;

-- AlterTable
ALTER TABLE "Request"
ADD COLUMN IF NOT EXISTS "source" TEXT NOT NULL DEFAULT 'WHATSAPP',
ADD COLUMN IF NOT EXISTS "sourceCampaignId" TEXT,
ADD COLUMN IF NOT EXISTS "sourceCampaignName" TEXT,
ADD COLUMN IF NOT EXISTS "sourceAdId" TEXT,
ADD COLUMN IF NOT EXISTS "sourceAttributionType" "AttributionType";

-- CreateTable
CREATE TABLE IF NOT EXISTS "attribution_rules" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "channel" TEXT NOT NULL DEFAULT 'TIKTOK',
    "matchType" TEXT NOT NULL DEFAULT 'CONTAINS',
    "matchPattern" TEXT NOT NULL,
    "campaignId" TEXT,
    "campaignName" TEXT,
    "adId" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "attribution_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "tracking_links" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "channel" TEXT NOT NULL DEFAULT 'TIKTOK',
    "campaignId" TEXT,
    "campaignName" TEXT,
    "adId" TEXT,
    "prefilledMessage" TEXT,
    "hideTrackingCode" BOOLEAN NOT NULL DEFAULT true,
    "clicksCount" INTEGER NOT NULL DEFAULT 0,
    "conversionsCount" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tracking_links_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "tracking_clicks" (
    "id" TEXT NOT NULL,
    "trackingLinkId" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "clickToken" TEXT NOT NULL,
    "ttclid" TEXT,
    "fbclid" TEXT,
    "gclid" TEXT,
    "utmSource" TEXT,
    "utmMedium" TEXT,
    "utmCampaign" TEXT,
    "utmContent" TEXT,
    "ipHash" TEXT,
    "userAgent" TEXT,
    "convertedAt" TIMESTAMP(3),
    "customerId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tracking_clicks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Request_companyId_source_createdAt_idx" ON "Request"("companyId", "source", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "attribution_rules_companyId_isActive_priority_idx" ON "attribution_rules"("companyId", "isActive", "priority");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "tracking_links_slug_key" ON "tracking_links"("slug");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "tracking_links_companyId_isActive_idx" ON "tracking_links"("companyId", "isActive");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "tracking_clicks_clickToken_key" ON "tracking_clicks"("clickToken");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "tracking_clicks_companyId_convertedAt_createdAt_idx" ON "tracking_clicks"("companyId", "convertedAt", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "tracking_clicks_trackingLinkId_createdAt_idx" ON "tracking_clicks"("trackingLinkId", "createdAt");

-- AddForeignKey
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'attribution_rules_companyId_fkey') THEN
        ALTER TABLE "attribution_rules" ADD CONSTRAINT "attribution_rules_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tracking_links_companyId_fkey') THEN
        ALTER TABLE "tracking_links" ADD CONSTRAINT "tracking_links_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tracking_clicks_trackingLinkId_fkey') THEN
        ALTER TABLE "tracking_clicks" ADD CONSTRAINT "tracking_clicks_trackingLinkId_fkey" FOREIGN KEY ("trackingLinkId") REFERENCES "tracking_links"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;
