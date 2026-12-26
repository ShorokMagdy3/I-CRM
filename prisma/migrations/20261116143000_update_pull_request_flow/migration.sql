ALTER TABLE "PullRequest"
  ALTER COLUMN "requestId" DROP NOT NULL;

ALTER TABLE "Request"
  DROP COLUMN "acknowledgedAt";

ALTER TABLE "RequestDistributionSettings"
  DROP COLUMN "ackTimeoutMinutes";
