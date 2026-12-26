import { UnrecoverableError, Worker } from "bullmq";
import { connection, queuePrefix } from "../lib/redis.js";
import { AppError } from "../utils/appError.js";
import { sendMessageProcessor } from "./processors/sendMessage.js";
import { receiveMessageProcessor } from "./processors/receiveMessage.js";
import { io } from "../socket.js";
import { emitToChatRooms } from "../utils/chatSocket.js";
import { notifyCustomerMessagePush } from "../services/fcm.service.js";

const chatSendChains = new Map<string, Promise<unknown>>();
const ASYNC_MEDIA_TYPES = new Set(["image", "video", "audio", "document", "sticker"]);

export function shouldSerializeSendJob(jobData: any): boolean {
  if (!jobData?.chatId) return false;
  const type = String(jobData?.type ?? "text").toLowerCase();
  if (ASYNC_MEDIA_TYPES.has(type)) return false;
  if (Array.isArray(jobData?.files) && jobData.files.length > 0) return false;
  return true;
}

/**
 * Serializes outgoing message sends per chatId in strict FIFO order so that
 * concurrent worker slots (concurrency: 4) can never send two messages for the
 * same chat out of order, while different chats still execute in parallel.
 */
export async function runSerializedByChat<T>(
  chatId: string | undefined,
  task: () => Promise<T>,
): Promise<T> {
  if (!chatId) return task();
  const previous = chatSendChains.get(chatId) ?? Promise.resolve();
  const resultPromise = previous.catch(() => {}).then(task);
  const tail = resultPromise.then(
    () => undefined,
    () => undefined,
  );
  chatSendChains.set(chatId, tail);
  void tail.finally(() => {
    if (chatSendChains.get(chatId) === tail) {
      chatSendChains.delete(chatId);
    }
  });
  return resultPromise;
}

/**
 * Key that groups incoming messages from the same customer on the same business
 * number, so they are saved in the order WhatsApp delivered them (a slow image
 * download can no longer let the next text jump ahead) and two first messages
 * from a new customer cannot race into two separate chats.
 */
export function incomingSerialKey(jobData: any): string | undefined {
  const sender = jobData?.from || jobData?.whatsappUserId || jobData?.from_user_id;
  if (!sender) return undefined;
  const phoneNumberId = jobData?.metadata?.phone_number_id ?? "";
  return `in:${phoneNumberId}:${sender}`;
}

/**
 * Retrying cannot fix client errors (window closed, chat missing, invalid file)
 * and must never happen after Meta already accepted the message (duplicate to the
 * customer). Failing immediately also lets the HTTP request get the real error
 * instead of waiting for ~30s of retries.
 */
export function toSendJobError(err: any): Error {
  if (err?.sentButNotSaved === true) {
    return new UnrecoverableError(err.message);
  }
  if (err instanceof AppError && err.statusCode < 500) {
    return new UnrecoverableError(err.message);
  }
  return err;
}

function emitErrorToChat(assignedTo: string | null | undefined, error: any) {
  const errorMsg = error?.message || "حدث خطأ أثناء إرسال الرسالة";
  console.error("[Worker Error]", errorMsg, error?.response?.data || "");
  if (assignedTo) {
    io.to(`user:${assignedTo}`).emit("messageError", { error: errorMsg });
  }
  io.to("admins").emit("messageError", { error: errorMsg });
}

function extractAssignedTo(jobData: any): string | null | undefined {
  return jobData.assignedTo ?? jobData.user?.id;
}

new Worker(
  "messages",
  async job => {
    let result: any;
    switch (job.name) {
      case "incoming-message":
        try {
          result = await runSerializedByChat(incomingSerialKey(job.data), () =>
            receiveMessageProcessor(job.data),
          );
          if (result) {
            const { chatId, assignedTo, message, unReadCount, windowStatus, lastCustomerMessageAt } = result.payload;
            const payload = {
              ...message,
              unReadCount,
              windowStatus,
              chatWindowStatus: windowStatus,
              lastCustomerMessageAt,
            };
            const windowPayload = {
              chatId,
              windowStatus,
              lastCustomerMessageAt,
            };
            if (assignedTo) {
              io.to(`user:${assignedTo}`).emit("newMessage", payload);
              io.to(`user:${assignedTo}`).emit("chatWindowStatusUpdated", windowPayload);
              io.to(`reviewers:user:${assignedTo}`).emit("newMessage", payload);
              io.to(`reviewers:user:${assignedTo}`).emit("chatWindowStatusUpdated", windowPayload);
            }
            if (result.payload?.teamId) {
              io.to(`team-leaders:${result.payload.teamId}`).emit("newMessage", payload);
              io.to(`team-leaders:${result.payload.teamId}`).emit("chatWindowStatusUpdated", windowPayload);
            }
            if (result.payload?.departmentId) {
              io.to(`department-heads:${result.payload.departmentId}`).emit("newMessage", payload);
              io.to(`department-heads:${result.payload.departmentId}`).emit("chatWindowStatusUpdated", windowPayload);
            }
            if (result.payload?.companyId) {
              io.to([`company-admins:${result.payload.companyId}`, `official-chats:${result.payload.companyId}`]).emit("newMessage", payload);
              io.to([`company-admins:${result.payload.companyId}`, `official-chats:${result.payload.companyId}`]).emit("chatWindowStatusUpdated", windowPayload);
            }
            io.to("admins").emit("newMessage", payload);
            io.to("admins").emit("chatWindowStatusUpdated", windowPayload);
            io.to("readonly").emit("newMessage", payload);
            io.to("readonly").emit("chatWindowStatusUpdated", windowPayload);

            // نفس جمهور السوكت، وبالـ id اللي اتبعت في الحدث نفسه
            if (message?.id) {
              void notifyCustomerMessagePush({
                companyId: result.payload.companyId,
                assignedTo,
                teamId: result.payload.teamId ?? null,
                departmentId: result.payload.departmentId ?? null,
                chatId,
                messageId: message.id,
                customerName: result.payload.customerName ?? null,
                from: message.from,
                content: message.content,
                caption: message.caption,
                type: message.type,
                filesURL: (message as { filesURL?: string[] | null }).filesURL ?? null,
              });
            }
          }
          return result;
        } catch (err: any) {
          console.error("[Worker Error - incoming message]", err?.message || err);
          throw err;
        }
      case "send-message":
        try {
          result = shouldSerializeSendJob(job.data)
            ? await runSerializedByChat(job.data?.chatId, () =>
                sendMessageProcessor(job.data),
              )
            : await sendMessageProcessor(job.data);
          if (result) {
            const { assignedTo, senderId, teamId, departmentId, companyId, message, messages } = result.payload;
            const toEmit = Array.isArray(messages) && messages.length > 0 ? messages : message ? [message] : [];
            for (const msg of toEmit) {
              emitToChatRooms("newMessage", msg, {
                assignedTo,
                senderId: senderId ?? msg?.senderId ?? null,
                teamId,
                departmentId,
                companyId,
              });
            }
          }
          return result;
        } catch (err: any) {
          emitErrorToChat(extractAssignedTo(job.data), err);
          throw toSendJobError(err);
        }
    }
  },
  {
    connection,
    prefix: queuePrefix,
    // Incoming and outgoing share this queue; jobs of the same chat/customer wait on
    // each other in-process, so keep enough slots for other chats to keep flowing.
    concurrency: 10,
    lockDuration: 60_000,
  }
);


