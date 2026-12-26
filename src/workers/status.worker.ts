import { Worker } from "bullmq";
import { connection, queuePrefix } from "../lib/redis.js";
import {
  statusUpdateProcessor,
  type StatusUpdateResult,
} from "./processors/statusUpdate.js";
import { emitToChatRooms } from "../utils/chatSocket.js";
import {
  computeChatWindowStatus,
  computeFreeEntryPointWindow,
} from "../api/whatsapp/whats.servises.js";

export function emitStatusUpdates(result: StatusUpdateResult | undefined): void {
  if (!result?.payload) return;
  const { updates, rooms, freeEntryPointUpdated, freeEntryPointExpiresAt, chatId, message } =
    result.payload;
  for (const item of updates ?? []) {
    emitToChatRooms(
      "messageStatusUpdate",
      {
        chatId: item.chatId,
        messageId: item.messageId,
        waMessageId: item.waMessageId,
        status: item.status,
      },
      rooms,
    );
  }
  if (updates?.length) {
    console.log("[statusWorker] Emitted messageStatusUpdate", {
      chatId,
      status: result.payload.status,
      updatedCount: updates.length,
      waMessageId: result.payload.waMessageId,
    });
  }
  if (freeEntryPointUpdated && chatId) {
    emitToChatRooms(
      "chatWindowStatusUpdated",
      {
        chatId,
        windowStatus: computeChatWindowStatus(message?.chat ?? {}),
        freeEntryPointWindow: computeFreeEntryPointWindow({
          freeEntryPointExpiresAt: freeEntryPointExpiresAt ?? null,
        }),
        lastCustomerMessageAt: message?.chat?.lastCustomerMessageAt ?? null,
      },
      rooms,
    );
  }
}

new Worker(
  "status-update",
  async (job) => {
    const result = await statusUpdateProcessor(job.data);
    emitStatusUpdates(result);
    return result;
  },
  {
    connection,
    prefix: queuePrefix,
    concurrency: 5,
  },
);
