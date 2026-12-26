ALTER TABLE "RequestDistributionSettings" ADD COLUMN "autoLoseAfterDays" INTEGER NOT NULL DEFAULT 15;
ALTER TABLE "RequestDistributionSettings" ADD COLUMN "autoLoseWarningDays" INTEGER NOT NULL DEFAULT 2;
ALTER TABLE "RequestDistributionSettings" ADD COLUMN "autoApprovePendingAfterDays" INTEGER NOT NULL DEFAULT 30;
