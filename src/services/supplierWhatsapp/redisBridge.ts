import { Queue, QueueEvents } from "bullmq";
import { connection, queuePrefix } from "../../lib/redis.js";

const waNamespace =
  process.env.SUPPLIER_WA_NAMESPACE ||
  `${process.env.NODE_ENV || "development"}-${process.env.PORT || "1414"}`;

export const SUPPLIER_WA_QUEUE_NAME = `supplier-wa-commands-${waNamespace}`;
export const SUPPLIER_WA_EVENTS_CHANNEL = `supplier-wa:events:${waNamespace}`;

export type SupplierWaCommandName =
  | "connect"
  | "disconnect"
  | "sync-groups"
  | "send-message"
  | "react-message"
  | "delete-message"
  | "edit-message"
  | "mark-read"
  | "send-presence"
  | "check-whatsapp"
  | "create-group"
  | "update-group"
  | "update-participants"
  | "update-group-avatar"
  | "get-group-invite-link"
  | "revoke-group-invite-link"
  | "leave-group"
  | "company-number-connect"
  | "company-number-disconnect"
  | "company-number-send-message"
  | "company-number-resend-message"
  | "company-number-edit-message"
  | "company-number-delete-message"
  | "company-number-mark-read"
  | "company-number-send-welcomes"
  | "company-number-send-pending";

/** Chat rooms that receive a company-number chat event (same targets as official chats). */
export interface CompanyNumberChatTargets {
  assignedTo?: string | null;
  senderId?: string | null;
  teamId?: string | null;
  departmentId?: string | null;
  companyId?: string | null;
}

export type CompanyNumberRealtimeEvent =
  | {
      event: "companyNumber:qr";
      room: string;
      companyId: string;
      payload: {
        companyId: string;
        sessionId: string;
        qr?: string;
        qrDataUrl?: string;
        pairingCode?: string;
      };
    }
  | {
      event: "companyNumber:status";
      room: string;
      companyId: string;
      payload: {
        companyId: string;
        sessionId: string;
        status: string;
        phoneNumber?: string | null;
        lastError?: string | null;
        connectedAt?: string | null;
      };
    }
  | {
      // Re-emitted to the chat rooms as payload.socketEvent
      event: "companyNumber:chatEvent";
      room: string;
      companyId: string;
      payload: {
        socketEvent:
          | "companyNumber:newMessage"
          | "companyNumber:messageStatusUpdate"
          | "companyNumber:messageEdited"
          | "companyNumber:messageDeleted";
        targets: CompanyNumberChatTargets;
        data: Record<string, unknown>;
      };
    };

export type SupplierWaRealtimeEvent =
  | CompanyNumberRealtimeEvent
  | {
      event: "supplierWa:qr";
      room: string;
      companyId: string;
      payload: {
        companyId: string;
        sessionId: string;
        qr?: string;
        qrDataUrl?: string;
        pairingCode?: string;
      };
    }
  | {
      event: "supplierWa:status";
      room: string;
      companyId: string;
      payload: {
        companyId: string;
        sessionId: string;
        status: string;
        phoneNumber?: string | null;
        lastError?: string | null;
        connectedAt?: string | null;
      };
    }
  | {
      event: "supplierWa:newMessage";
      room: string;
      companyId: string;
      payload: {
        companyId: string;
        sessionId: string;
        chatId: string;
        message: Record<string, unknown>;
        unreadCount?: number;
      };
    }
  | {
      event: "supplierWa:messageStatus";
      room: string;
      companyId: string;
      payload: {
        companyId: string;
        sessionId: string;
        chatId: string;
        messageId: string;
        status: string;
      };
    }
  | {
      event: "supplierWa:messageReaction";
      room: string;
      companyId: string;
      payload: {
        companyId: string;
        sessionId: string;
        chatId: string;
        messageId: string;
        reactions: unknown[];
      };
    }
  | {
      event: "supplierWa:chatUpdated";
      room: string;
      companyId: string;
      payload: {
        companyId: string;
        sessionId: string;
        chat: Record<string, unknown>;
      };
    }
  | {
      event: "supplierWa:groupUpdated";
      room: string;
      companyId: string;
      payload: {
        companyId: string;
        sessionId: string;
        chatId: string;
        chat?: Record<string, unknown>;
      };
    }
  | {
      event: "supplierWa:messageDeleted";
      room: string;
      companyId: string;
      payload: {
        companyId: string;
        sessionId: string;
        chatId: string;
        messageId: string;
        deletedAt: string;
      };
    }
  | {
      event: "supplierWa:messageEdited";
      room: string;
      companyId: string;
      payload: {
        companyId: string;
        sessionId: string;
        chatId: string;
        messageId: string;
        content: unknown;
        isEdited: boolean;
        editedAt: string;
      };
    }
  | {
      event: "supplierWa:presence";
      room: string;
      companyId: string;
      payload: {
        companyId: string;
        sessionId: string;
        chatId: string;
        presence: string;
        participantName?: string;
      };
    }
  | {
      event: "supplierWa:historySynced";
      room: string;
      companyId: string;
      payload: {
        companyId: string;
        sessionId: string;
        importedMessages: number;
        syncedChats: number;
        isFinal: boolean;
      };
    };

export const supplierWaCommandQueue = new Queue(SUPPLIER_WA_QUEUE_NAME, {
  connection,
  prefix: queuePrefix,
  defaultJobOptions: {
    attempts: 1,
    removeOnComplete: 200,
    removeOnFail: 500,
  },
});

let queueEventsInstance: QueueEvents | null = null;
function getQueueEvents(): QueueEvents {
  if (!queueEventsInstance) {
    queueEventsInstance = new QueueEvents(SUPPLIER_WA_QUEUE_NAME, {
      connection: connection.duplicate(),
      prefix: queuePrefix,
    });
  }
  return queueEventsInstance;
}

export async function dispatchSupplierWaCommand<T = any>(
  name: SupplierWaCommandName,
  data: Record<string, unknown>,
  options?: { wait?: boolean; timeoutMs?: number; delayMs?: number },
): Promise<T | { jobId: string | undefined }> {
  let qe: QueueEvents | null = null;
  if (options?.wait) {
    qe = getQueueEvents();
    await qe.waitUntilReady();
  }
  const job = await supplierWaCommandQueue.add(
    name,
    data,
    options?.delayMs && options.delayMs > 0 ? { delay: options.delayMs } : undefined,
  );
  if (!options?.wait || !qe) {
    return { jobId: job.id };
  }
  const result = await job.waitUntilFinished(qe, options.timeoutMs ?? 30_000);
  return result as T;
}

export async function publishSupplierWaEvent(
  event: SupplierWaRealtimeEvent,
): Promise<void> {
  try {
    await connection.publish(SUPPLIER_WA_EVENTS_CHANNEL, JSON.stringify(event));
  } catch (err) {
    console.error("[supplierWa] Failed to publish Redis event:", err);
  }
}

export function subscribeSupplierWaEvents(
  handler: (event: SupplierWaRealtimeEvent) => void,
) {
  const subscriber = connection.duplicate();

  subscriber.subscribe(SUPPLIER_WA_EVENTS_CHANNEL, (err) => {
    if (err) {
      console.error("[supplierWa] Failed to subscribe to Redis channel:", err);
    } else {
      console.log(`[supplierWa] Subscribed to ${SUPPLIER_WA_EVENTS_CHANNEL}`);
    }
  });

  subscriber.on("message", (channel, rawMessage) => {
    if (channel !== SUPPLIER_WA_EVENTS_CHANNEL) return;
    try {
      const parsed = JSON.parse(rawMessage) as SupplierWaRealtimeEvent;
      handler(parsed);
    } catch (err) {
      console.error("[supplierWa] Invalid Redis event payload:", err);
    }
  });

  return subscriber;
}
