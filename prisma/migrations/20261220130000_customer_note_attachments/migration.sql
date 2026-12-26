-- CreateEnum
CREATE TYPE "NoteAttachmentType" AS ENUM ('IMAGE', 'VIDEO', 'AUDIO', 'DOCUMENT');

-- CreateTable
CREATE TABLE "CustomerNoteAttachment" (
    "id" TEXT NOT NULL,
    "noteId" TEXT NOT NULL,
    "type" "NoteAttachmentType" NOT NULL,
    "url" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CustomerNoteAttachment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CustomerNoteAttachment_noteId_idx" ON "CustomerNoteAttachment"("noteId");

-- AddForeignKey
ALTER TABLE "CustomerNoteAttachment" ADD CONSTRAINT "CustomerNoteAttachment_noteId_fkey" FOREIGN KEY ("noteId") REFERENCES "CustomerNote"("id") ON DELETE CASCADE ON UPDATE CASCADE;
