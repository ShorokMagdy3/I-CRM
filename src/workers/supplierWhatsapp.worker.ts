import "dotenv/config";
import { Worker } from "bullmq";
import { connection, queuePrefix } from "../lib/redis.js";
import { SUPPLIER_WA_QUEUE_NAME } from "../services/supplierWhatsapp/redisBridge.js";
import { supplierWaSessionManager } from "../services/supplierWhatsapp/sessionManager.js";
import { companyWaNumberManager } from "../services/companyWaNumbers/numberSessionManager.js";

// Baileys event handlers are async and their promises are not awaited: one DB error in
// a handler would otherwise crash this process and drop every connected session.
process.on("unhandledRejection", (reason) => {
  console.error("[supplierWa-worker] Unhandled promise rejection (process kept alive):", reason);
});

async function bootstrap() {
  console.log("[supplierWa-worker] Starting Multi-Session Supplier WhatsApp Baileys Worker...");

  await supplierWaSessionManager.restoreAllSessions();
  await companyWaNumberManager.restoreAllSessions();

  const worker = new Worker(
    SUPPLIER_WA_QUEUE_NAME,
    async (job) => {
      const data = job.data as any;
      switch (job.name) {
        case "connect":
          return supplierWaSessionManager.connectSession(data.sessionId, {
            pairingPhone: data.pairingPhone,
            fresh: true,
          });
        case "disconnect":
          return supplierWaSessionManager.disconnectSession(data.sessionId);
        case "sync-groups":
          return supplierWaSessionManager.syncGroups(data.sessionId);
        case "check-whatsapp":
          return supplierWaSessionManager.checkWhatsApp(data.sessionId, data.phone);
        case "send-message":
          return supplierWaSessionManager.sendMessage(data.sessionId, data);
        case "react-message":
          return supplierWaSessionManager.reactToMessage(data.sessionId, data);
        case "delete-message":
          return supplierWaSessionManager.deleteMessage(data.sessionId, data);
        case "edit-message":
          return supplierWaSessionManager.editMessage(data.sessionId, data);
        case "mark-read":
          return supplierWaSessionManager.markRead(data.sessionId, data);
        case "send-presence":
          return supplierWaSessionManager.sendPresence(data.sessionId, data);
        case "create-group":
          return supplierWaSessionManager.createGroup(data.sessionId, data);
        case "update-group":
          return supplierWaSessionManager.updateGroup(data.sessionId, data);
        case "update-participants":
          return supplierWaSessionManager.updateGroupParticipants(data.sessionId, data);
        case "update-group-avatar":
          return supplierWaSessionManager.updateGroupAvatar(data.sessionId, data);
        case "get-group-invite-link":
          return supplierWaSessionManager.getGroupInviteLink(data.sessionId, data);
        case "revoke-group-invite-link":
          return supplierWaSessionManager.revokeGroupInviteLink(data.sessionId, data);
        case "leave-group":
          return supplierWaSessionManager.leaveGroup(data.sessionId, data);
        case "company-number-connect":
          return companyWaNumberManager.connectSession(data.numberId, {
            pairingPhone: data.pairingPhone,
            fresh: true,
          });
        case "company-number-disconnect":
          return companyWaNumberManager.disconnectSession(data.numberId);
        case "company-number-send-message":
          return companyWaNumberManager.sendMessage(data.numberId, data);
        case "company-number-resend-message":
          return companyWaNumberManager.resendMessage(data.numberId, data);
        case "company-number-edit-message":
          return companyWaNumberManager.editMessage(data.numberId, data);
        case "company-number-delete-message":
          return companyWaNumberManager.deleteMessage(data.numberId, data);
        case "company-number-mark-read":
          return companyWaNumberManager.markRead(data.numberId, data);
        case "company-number-send-pending":
          return companyWaNumberManager.sendPendingMessages(data.numberId, data);
        case "company-number-send-welcomes":
          return companyWaNumberManager.triggerWelcomes(data.numberId);
        default:
          throw new Error(`Unknown supplier-wa command: ${job.name}`);
      }
    },
    {
      connection: connection.duplicate(),
      prefix: queuePrefix,
      concurrency: 5,
      lockDuration: 60_000,
    },
  );

  worker.on("failed", (job, err) => {
    console.error(
      `[supplierWa-worker] Job ${job?.name} (${job?.id}) failed:`,
      err?.message || err,
    );
  });

  const shutdown = async (signal: string) => {
    console.log(`[supplierWa-worker] Received ${signal}, shutting down gracefully...`);
    await worker.close();
    await supplierWaSessionManager.shutdownAll();
    await companyWaNumberManager.shutdownAll();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  console.log("[supplierWa-worker] Ready and listening for commands.");
}

bootstrap().catch((err) => {
  console.error("[supplierWa-worker] Fatal startup error:", err);
  process.exit(1);
});
