DO $$
BEGIN
  CREATE TYPE "AttributionType" AS ENUM (
    'DETERMINISTIC',
    'PROBABILISTIC',
    'MANUAL',
    'UNATTRIBUTED'
  );
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "customer_attributions" (
  "id" TEXT NOT NULL,
  "customer_id" TEXT,
  "channel" TEXT NOT NULL DEFAULT 'TIKTOK',
  "campaign_id" TEXT,
  "ad_id" TEXT,
  "raw_message" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "ad_group_id" TEXT,
  "attribution_type" "AttributionType" NOT NULL DEFAULT 'UNATTRIBUTED',
  "landing_url" TEXT,
  "ttclid" TEXT,
  "ctwa_clid" TEXT,
  "ad_headline" TEXT,
  CONSTRAINT "customer_attributions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "customer_attributions_customer_id_fkey"
    FOREIGN KEY ("customer_id") REFERENCES "Customer"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "customer_attributions_customer_id_key"
  ON "customer_attributions"("customer_id");
CREATE INDEX IF NOT EXISTS "customer_attributions_campaign_id_idx"
  ON "customer_attributions"("campaign_id");
CREATE INDEX IF NOT EXISTS "customer_attributions_attribution_type_idx"
  ON "customer_attributions"("attribution_type");
