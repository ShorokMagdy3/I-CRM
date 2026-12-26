-- CreateIndex
CREATE INDEX IF NOT EXISTS "Chat_customerId_idx" ON "Chat"("customerId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Chat_userId_idx" ON "Chat"("userId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Chat_isArchived_channel_lastCustomerMessageAt_idx" ON "Chat"("isArchived", "channel", "lastCustomerMessageAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Customer_companyId_status_createdAt_idx" ON "Customer"("companyId", "status", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Customer_companyId_createdAt_idx" ON "Customer"("companyId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Deal_customerId_status_idx" ON "Deal"("customerId", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Deal_customerId_companyId_createdAt_idx" ON "Deal"("customerId", "companyId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Deal_companyId_status_updatedAt_idx" ON "Deal"("companyId", "status", "updatedAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Deal_teamId_status_updatedAt_idx" ON "Deal"("teamId", "status", "updatedAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Deal_assignedToId_status_updatedAt_idx" ON "Deal"("assignedToId", "status", "updatedAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Deal_stageId_idx" ON "Deal"("stageId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "DealActivity_dealId_createdAt_idx" ON "DealActivity"("dealId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "DealWarning_dealId_createdAt_idx" ON "DealWarning"("dealId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "DealWarning_employeeId_type_idx" ON "DealWarning"("employeeId", "type");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "DealWarning_employeeId_createdAt_idx" ON "DealWarning"("employeeId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Department_companyId_idx" ON "Department"("companyId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "GroupMember_groupId_role_joinedAt_idx" ON "GroupMember"("groupId", "role", "joinedAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "GroupMessageReceipt_messageId_status_idx" ON "GroupMessageReceipt"("messageId", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Message_chatId_createdAt_idx" ON "Message"("chatId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Message_chatId_timestamp_idx" ON "Message"("chatId", "timestamp");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Message_chatId_direction_isRead_idx" ON "Message"("chatId", "direction", "isRead");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Notification_userId_createdAt_idx" ON "Notification"("userId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "PullRequest_requesterId_status_idx" ON "PullRequest"("requesterId", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "RefreshToken_userId_idx" ON "RefreshToken"("userId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Request_companyId_lastMessageAt_createdAt_idx" ON "Request"("companyId", "lastMessageAt", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Request_status_assignedToId_idx" ON "Request"("status", "assignedToId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Task_status_endDate_idx" ON "Task"("status", "endDate");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Team_departmentId_idx" ON "Team"("departmentId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "User_companyId_idx" ON "User"("companyId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "User_departmentId_idx" ON "User"("departmentId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "User_teamId_idx" ON "User"("teamId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "User_managerId_idx" ON "User"("managerId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "User_companyId_availability_idx" ON "User"("companyId", "availability");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "User_magicToken_idx" ON "User"("magicToken");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "User_resendCodeToken_idx" ON "User"("resendCodeToken");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "customer_attributions_channel_created_at_idx" ON "customer_attributions"("channel", "created_at");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "customer_attributions_channel_campaign_id_idx" ON "customer_attributions"("channel", "campaign_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "customer_attributions_channel_ad_id_idx" ON "customer_attributions"("channel", "ad_id");
