import { MessageDirection, MessageStatus } from "../../../generated/prisma/index.js";
import { prisma } from "../../lib/prisma.js";
import type { ChatRoomTargets } from "../../utils/chatSocket.js";
import { checkWhatsAppUsageThresholds } from "../../services/whatsappUsage.service.js";

const VALID_STATUSES = new Set<string>([
  MessageStatus.PENDING,
  MessageStatus.SENT,
  MessageStatus.DELIVERED,
  MessageStatus.READ,
  MessageStatus.FAILED,
]);

const STATUS_RANK: Record<string, number> = {
  [MessageStatus.PENDING]: 0,
  [MessageStatus.SENT]: 1,
  [MessageStatus.DELIVERED]: 2,
  [MessageStatus.READ]: 3,
};

function getUpdatablePriorStatuses(nextStatus: MessageStatus): MessageStatus[] {
  switch (nextStatus) {
    case MessageStatus.SENT:
      return [MessageStatus.PENDING];
    case MessageStatus.DELIVERED:
      return [MessageStatus.PENDING, MessageStatus.SENT];
    case MessageStatus.READ:
      return [MessageStatus.PENDING, MessageStatus.SENT, MessageStatus.DELIVERED];
    case MessageStatus.FAILED:
      return [MessageStatus.PENDING, MessageStatus.SENT];
    default:
      return [];
  }
}

function canTransitionStatus(
  currentStatus: MessageStatus | null | undefined,
  nextStatus: MessageStatus,
): boolean {
  if (!currentStatus) return true;
  if (currentStatus === nextStatus) return false;
  if (nextStatus === MessageStatus.FAILED) {
    return currentStatus === MessageStatus.PENDING || currentStatus === MessageStatus.SENT;
  }
  if (currentStatus === MessageStatus.FAILED) {
    return true;
  }
  const currentRank = STATUS_RANK[currentStatus] ?? -1;
  const nextRank = STATUS_RANK[nextStatus] ?? -1;
  return nextRank > currentRank;
}

const FREE_ENTRY_POINT_FALLBACK_MS = 72 * 60 * 60 * 1000; // 72 hours

export interface ExtractedPricingMetadata {
  pricingBillable?: boolean;
  pricingCategory?: string;
  pricingType?: string;
}

export function extractPricingMetadata(statusObj: any): ExtractedPricingMetadata | null {
  const pricing = statusObj?.pricing;
  if (!pricing || typeof pricing !== "object") return null;

  const result: ExtractedPricingMetadata = {};
  if (typeof pricing.billable === "boolean") {
    result.pricingBillable = pricing.billable;
  }
  if (typeof pricing.category === "string" && pricing.category.trim()) {
    result.pricingCategory = pricing.category.trim().toUpperCase();
  }
  if (typeof pricing.type === "string" && pricing.type.trim()) {
    result.pricingType = pricing.type.trim().toUpperCase();
  }
  return Object.keys(result).length > 0 ? result : null;
}

export function extractFreeEntryPointExpiry(statusObj: any): Date | null {
  const pricingType = String(statusObj?.pricing?.type ?? "").toLowerCase();
  const originType = String(statusObj?.conversation?.origin?.type ?? "").toLowerCase();
  const isFreeEntryPoint =
    pricingType === "free_entry_point" || originType === "referral_conversion";

  if (!isFreeEntryPoint) return null;

  const rawExp = statusObj?.conversation?.expiration_timestamp;
  const expSec = rawExp !== undefined && rawExp !== null ? Number(rawExp) : NaN;
  if (Number.isFinite(expSec) && expSec > 0) {
    return new Date(expSec * 1000);
  }
  return new Date(Date.now() + FREE_ENTRY_POINT_FALLBACK_MS);
}

export interface StatusUpdateItem {
  chatId: string;
  messageId: string;
  waMessageId: string | null;
  status: MessageStatus;
}

export interface StatusUpdateResult {
  type: "MESSAGE_STATUS_UPDATE";
  payload: {
    chatId: string;
    messageId: string;
    waMessageId: string;
    status: MessageStatus;
    message: any;
    updates: StatusUpdateItem[];
    freeEntryPointExpiresAt?: Date | null;
    freeEntryPointUpdated?: boolean;
    rooms: ChatRoomTargets;
  };
}

export async function statusUpdateProcessor(
  statuses: any,
): Promise<StatusUpdateResult | undefined> {
  const statusObj = Array.isArray(statuses) ? statuses[0] : statuses;
  if (!statusObj?.id || !statusObj?.status) {
    return undefined;
  }

  const waMessageId = String(statusObj.id);
  const rawStatusUpper = String(statusObj.status).toUpperCase();
  // Meta sends "played" when a customer listens to an outgoing voice note -> treat as READ
  const normalizedStatus = rawStatusUpper === "PLAYED" ? MessageStatus.READ : rawStatusUpper;
  if (!VALID_STATUSES.has(normalizedStatus)) {
    console.log(
      `[statusUpdate] Ignoring unsupported WhatsApp status "${rawStatusUpper}" for waMessageId ${waMessageId}`,
    );
    return undefined;
  }
  const status = normalizedStatus as MessageStatus;

  const message = await prisma.message.findUnique({
    where: { waMessageId },
    include: {
      chat: {
        include: {
          user: { select: { teamId: true, departmentId: true } },
          customer: { select: { companyId: true } },
        },
      },
    },
  });

  if (!message) {
    // Throw so BullMQ retries with exponential backoff in case the webhook
    // arrived before sendMessageProcessor finished persisting the message.
    throw new Error(
      `Message with waMessageId ${waMessageId} not found yet for status ${status}`,
    );
  }

  const updates: StatusUpdateItem[] = [];
  const priorStatuses = getUpdatablePriorStatuses(status);
  const pricingMeta = extractPricingMetadata(statusObj);

  if (canTransitionStatus(message.status, status)) {
    const allowedFrom: Array<{ status: MessageStatus | null } | { status: { in: MessageStatus[] } }> = [
      { status: null },
      ...(priorStatuses.length > 0 ? [{ status: { in: priorStatuses } }] : []),
      ...(status !== MessageStatus.FAILED ? [{ status: MessageStatus.FAILED }] : []),
    ];

    const updated = await prisma.message.updateMany({
      where: {
        id: message.id,
        OR: allowedFrom,
      },
      data: {
        status,
        ...(pricingMeta ?? {}),
      },
    });

    if (updated.count > 0) {
      updates.push({
        chatId: message.chatId,
        messageId: message.id,
        waMessageId,
        status,
      });
    }
  } else if (
    pricingMeta &&
    (message.pricingCategory !== pricingMeta.pricingCategory ||
      message.pricingType !== pricingMeta.pricingType ||
      message.pricingBillable !== pricingMeta.pricingBillable)
  ) {
    await prisma.message
      .updateMany({
        where: { id: message.id },
        data: pricingMeta,
      })
      .catch(() => {});
  }

  // WhatsApp frequently sends READ (and sometimes DELIVERED) webhooks only for
  // the latest outgoing message when a customer opens a chat with multiple messages.
  // Cascade forward to earlier outgoing messages in the same chat so they don't stay stale.
  if (
    (status === MessageStatus.READ || status === MessageStatus.DELIVERED) &&
    message.chatId &&
    message.direction === MessageDirection.OUTGOING
  ) {
    const cascadeFromStatuses =
      status === MessageStatus.READ
        ? [MessageStatus.PENDING, MessageStatus.SENT, MessageStatus.DELIVERED]
        : [MessageStatus.PENDING, MessageStatus.SENT];

    const earlierMessages = await prisma.message.findMany({
      where: {
        chatId: message.chatId,
        direction: MessageDirection.OUTGOING,
        // Internal notes have their own ticks (assignee seen), never the customer's
        isInternal: false,
        id: { not: message.id },
        createdAt: { lte: message.createdAt },
        OR: [{ status: null }, { status: { in: cascadeFromStatuses } }],
      },
      select: {
        id: true,
        waMessageId: true,
      },
    });

    if (earlierMessages.length > 0) {
      const earlierIds = earlierMessages.map((m) => m.id);
      await prisma.message.updateMany({
        where: {
          id: { in: earlierIds },
          OR: [{ status: null }, { status: { in: cascadeFromStatuses } }],
        },
        data: { status },
      });

      for (const earlier of earlierMessages) {
        updates.push({
          chatId: message.chatId,
          messageId: earlier.id,
          waMessageId: earlier.waMessageId,
          status,
        });
      }
    }
  }

  const detectedFepExpiry = extractFreeEntryPointExpiry(statusObj);
  const currentFepExpiry = message.chat?.freeEntryPointExpiresAt
    ? new Date(message.chat.freeEntryPointExpiresAt)
    : null;
  const shouldUpdateFep =
    detectedFepExpiry !== null &&
    (!currentFepExpiry || detectedFepExpiry.getTime() > currentFepExpiry.getTime());

  const chatUpdateData: { lastActiveAt?: Date; freeEntryPointExpiresAt?: Date } = {};
  if (status === MessageStatus.READ) {
    chatUpdateData.lastActiveAt = new Date();
  }
  if (shouldUpdateFep && detectedFepExpiry) {
    chatUpdateData.freeEntryPointExpiresAt = detectedFepExpiry;
  }

  if (message.chatId && Object.keys(chatUpdateData).length > 0) {
    await prisma.chat
      .update({
        where: { id: message.chatId },
        data: chatUpdateData,
      })
      .catch(() => {});
  }

  // Trigger non-blocking usage threshold alerts (80% / 100%) when a billable/service message is delivered
  const companyIdForAlert = message.chat?.customer?.companyId ?? null;
  if (
    companyIdForAlert &&
    process.env.NODE_ENV !== "test" &&
    (status === MessageStatus.DELIVERED || status === MessageStatus.SENT) &&
    pricingMeta?.pricingType !== "FREE_ENTRY_POINT"
  ) {
    void checkWhatsAppUsageThresholds(companyIdForAlert).catch(() => {});
  }

  if (updates.length === 0 && !shouldUpdateFep) {
    return undefined;
  }

  return {
    type: "MESSAGE_STATUS_UPDATE",
    payload: {
      chatId: message.chatId,
      messageId: message.id,
      waMessageId,
      status,
      message,
      updates,
      freeEntryPointExpiresAt: shouldUpdateFep ? detectedFepExpiry : currentFepExpiry,
      freeEntryPointUpdated: shouldUpdateFep,
      rooms: {
        assignedTo: message.chat?.assignedTo ?? null,
        senderId: message.senderId ?? null,
        teamId: message.chat?.user?.teamId ?? null,
        departmentId: message.chat?.user?.departmentId ?? null,
        companyId: message.chat?.customer?.companyId ?? null,
      },
    },
  };
}
