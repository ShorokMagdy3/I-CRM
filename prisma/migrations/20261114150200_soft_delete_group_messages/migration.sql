ALTER TABLE "GroupMessage"
  ADD COLUMN "deletedAt" TIMESTAMP(3),
  ADD COLUMN "deletedById" TEXT;

CREATE INDEX "GroupMessage_deletedById_idx"
  ON "GroupMessage"("deletedById");

ALTER TABLE "GroupMessage"
  ADD CONSTRAINT "GroupMessage_deletedById_fkey"
  FOREIGN KEY ("deletedById") REFERENCES "User"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
