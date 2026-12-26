-- AlterEnum
ALTER TYPE "Permissions" ADD VALUE IF NOT EXISTS 'REVIEW_USERS';

-- CreateTable
CREATE TABLE "UserReviewTarget" (
    "id" TEXT NOT NULL,
    "reviewerId" TEXT NOT NULL,
    "targetUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UserReviewTarget_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TeamReviewTarget" (
    "id" TEXT NOT NULL,
    "reviewerId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TeamReviewTarget_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "UserReviewTarget_reviewerId_idx" ON "UserReviewTarget"("reviewerId");

-- CreateIndex
CREATE INDEX "UserReviewTarget_targetUserId_idx" ON "UserReviewTarget"("targetUserId");

-- CreateIndex
CREATE UNIQUE INDEX "UserReviewTarget_reviewerId_targetUserId_key" ON "UserReviewTarget"("reviewerId", "targetUserId");

-- CreateIndex
CREATE INDEX "TeamReviewTarget_reviewerId_idx" ON "TeamReviewTarget"("reviewerId");

-- CreateIndex
CREATE INDEX "TeamReviewTarget_teamId_idx" ON "TeamReviewTarget"("teamId");

-- CreateIndex
CREATE UNIQUE INDEX "TeamReviewTarget_reviewerId_teamId_key" ON "TeamReviewTarget"("reviewerId", "teamId");

-- AddForeignKey
ALTER TABLE "UserReviewTarget" ADD CONSTRAINT "UserReviewTarget_reviewerId_fkey" FOREIGN KEY ("reviewerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserReviewTarget" ADD CONSTRAINT "UserReviewTarget_targetUserId_fkey" FOREIGN KEY ("targetUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamReviewTarget" ADD CONSTRAINT "TeamReviewTarget_reviewerId_fkey" FOREIGN KEY ("reviewerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TeamReviewTarget" ADD CONSTRAINT "TeamReviewTarget_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;

