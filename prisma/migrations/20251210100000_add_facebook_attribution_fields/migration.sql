ALTER TABLE "customer_attributions" ADD COLUMN IF NOT EXISTS "ctwa_clid" TEXT;
ALTER TABLE "customer_attributions" ADD COLUMN IF NOT EXISTS "ad_headline" TEXT;