-- CreateTable
CREATE TABLE IF NOT EXISTS "SupplierChatReadState" (
    "id" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "lastReadAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupplierChatReadState_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "SupplierChatReadState_chatId_userId_key" ON "SupplierChatReadState"("chatId", "userId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "SupplierChatReadState_userId_chatId_idx" ON "SupplierChatReadState"("userId", "chatId");

-- AddForeignKey
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'SupplierChatReadState_chatId_fkey') THEN
        ALTER TABLE "SupplierChatReadState" ADD CONSTRAINT "SupplierChatReadState_chatId_fkey" FOREIGN KEY ("chatId") REFERENCES "SupplierChat"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'SupplierChatReadState_userId_fkey') THEN
        ALTER TABLE "SupplierChatReadState" ADD CONSTRAINT "SupplierChatReadState_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;
