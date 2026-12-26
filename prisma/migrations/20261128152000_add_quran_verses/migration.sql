-- CreateTable
CREATE TABLE "QuranVerse" (
    "id" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "surahName" TEXT,
    "ayahNumber" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "isPinned" BOOLEAN NOT NULL DEFAULT false,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "QuranVerse_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "QuranVerseSetting" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "dailyRotationEnabled" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "QuranVerseSetting_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "QuranVerse_isActive_createdAt_idx" ON "QuranVerse"("isActive", "createdAt");

-- CreateIndex
CREATE INDEX "QuranVerse_isPinned_isActive_idx" ON "QuranVerse"("isPinned", "isActive");

-- AddForeignKey
ALTER TABLE "QuranVerse" ADD CONSTRAINT "QuranVerse_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
