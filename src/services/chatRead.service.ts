import { MessageDirection, MessageStatus } from "../../generated/prisma/index.js";
import { prisma } from "../lib/prisma.js";
import { Roles } from "../constants/roles.js";
import {
  markWhatsAppMessageAsRead,
  type WhatsAppApiOptions,
} from "../utils/whatsapp.js";
import type { ChatRoomTargets } from "../utils/chatSocket.js";
import { dispatchSupplierWaCommand } from "./supplierWhatsapp/redisBridge.js";
import { markInternalMessagesRead } from "./internalMessageStatus.service.js";

export interface ChatOpenedActor {
  id: string;
  companyId?: string | null;
  role?: { name?: string | null } | null;
}

export interface ChatOpenedResult {
  handled: boolean;
  sentWhatsAppReadReceipt: boolean;
  readWaMessageId: string | null;
  rooms: ChatRoomTargets | null;
}

export type ChatScreen = "official" | "companyNumber";

/** Sends read receipts through each company number the customer wrote to. */
async function markCompanyNumberMessagesRead(chatId: string): Promise<void> {
  const unread = await prisma.message.findMany({
    where: {
      chatId,
      direction: MessageDirection.INCOMING,
      waNumberId: { not: null },
      waMessageId: { not: null },
      waRemoteJid: { not: null },
      OR: [{ status: null }, { status: { not: MessageStatus.READ } }],
    },
    select: { id: true, waNumberId: true, waMessageId: true, waRemoteJid: true },
  });
  if (unread.length === 0) return;

  const byNumber = new Map<string, Array<{ remoteJid: string; id: string }>>();
  for (const m of unread) {
    const keys = byNumber.get(m.waNumberId!) ?? [];
    keys.push({ remoteJid: m.waRemoteJid!, id: m.waMessageId! });
    byNumber.set(m.waNumberId!, keys);
  }

  for (const [numberId, keys] of byNumber) {
    try {
      await dispatchSupplierWaCommand("company-number-mark-read", { numberId, keys });
    } catch (err: any) {
      console.warn(`[chatOpened] Failed to queue company-number read receipt for chat ${chatId}:`, err?.message || err);
      return;
    }
  }

  await prisma.message.updateMany({
    where: { id: { in: unread.map((m) => m.id) } },
    data: { status: MessageStatus.READ },
  });
}

export async function handleChatOpened(
  chatId: string,
  user: ChatOpenedActor,
  screen: ChatScreen = "official",
): Promise<ChatOpenedResult> {
  if (typeof chatId !== "string" || !chatId.trim() || !user?.id) {
    return {
      handled: false,
      sentWhatsAppReadReceipt: false,
      readWaMessageId: null,
      rooms: null,
    };
  }

  const chat = await prisma.chat.findUnique({
    where: { id: chatId },
    include: {
      user: {
        select: {
          teamId: true,
          departmentId: true,
        },
      },
      customer: {
        select: {
          companyId: true,
          company: {
            select: {
              phoneNumberId: true,
              whatsappToken: true,
            },
          },
        },
      },
    },
  });

  if (!chat) {
    return {
      handled: false,
      sentWhatsAppReadReceipt: false,
      readWaMessageId: null,
      rooms: null,
    };
  }

  const chatCompanyId = chat.customer?.companyId ?? null;
  if (
    user.role?.name !== Roles.ADMIN &&
    chatCompanyId &&
    user.companyId &&
    user.companyId !== chatCompanyId
  ) {
    return {
      handled: false,
      sentWhatsAppReadReceipt: false,
      readWaMessageId: null,
      rooms: null,
    };
  }

  // Only the assigned employee marks the chat as read (both in CRM and on WhatsApp).
  // Managers, admins, team leaders, or unassigned chats (assignedTo === null) do NOT mark it read.
  if (!chat.assignedTo || chat.assignedTo !== user.id) {
    return {
      handled: false,
      sentWhatsAppReadReceipt: false,
      readWaMessageId: null,
      rooms: null,
    };
  }

  const rooms: ChatRoomTargets = {
    assignedTo: chat.assignedTo,
    teamId: chat.user?.teamId ?? null,
    departmentId: chat.user?.departmentId ?? null,
    companyId: chatCompanyId,
  };

  // The official screen reads WhatsApp Business messages only. The company-numbers screen shows
  // both, so it reads its own messages and then the WhatsApp Business ones below.
  if (screen === "companyNumber") {
    await prisma.message.updateMany({
      where: {
        chatId,
        direction: MessageDirection.INCOMING,
        isRead: false,
        waNumberId: { not: null },
      },
      data: { isRead: true },
    });
    await markCompanyNumberMessagesRead(chatId);
  }

  await prisma.message.updateMany({
    where: {
      chatId,
      direction: MessageDirection.INCOMING,
      isRead: false,
      waNumberId: null,
    },
    data: { isRead: true },
  });

  // Internal notes others wrote in this chat are now seen by the assignee
  await markInternalMessagesRead(chatId, user.id, rooms).catch((err: any) => {
    console.warn(`[chatOpened] Failed to mark internal messages read for chat ${chatId}:`, err?.message || err);
  });

  let sentWhatsAppReadReceipt = false;
  let readWaMessageId: string | null = null;

  if (chat.channel === "WHATSAPP") {
    const latestUnreadIncoming = await prisma.message.findFirst({
      where: {
        chatId,
        direction: MessageDirection.INCOMING,
        waMessageId: { not: null },
        // Company-number messages are read from their own screen
        waNumberId: null,
        OR: [{ status: null }, { status: { not: MessageStatus.READ } }],
      },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        waMessageId: true,
        createdAt: true,
      },
    });

    if (latestUnreadIncoming?.waMessageId) {
      const companyOptions: WhatsAppApiOptions = {};
      if (chat.customer?.company?.phoneNumberId) {
        companyOptions.phoneNumberId = chat.customer.company.phoneNumberId;
      }
      if (chat.customer?.company?.whatsappToken) {
        companyOptions.whatsappToken = chat.customer.company.whatsappToken;
      }

      try {
        await markWhatsAppMessageAsRead(
          latestUnreadIncoming.waMessageId,
          companyOptions,
        );
        sentWhatsAppReadReceipt = true;
        readWaMessageId = latestUnreadIncoming.waMessageId;

        await prisma.message.updateMany({
          where: {
            chatId,
            direction: MessageDirection.INCOMING,
            createdAt: { lte: latestUnreadIncoming.createdAt },
            OR: [{ status: null }, { status: { not: MessageStatus.READ } }],
          },
          data: { status: MessageStatus.READ },
        });
      } catch (err: any) {
        console.warn(
          `[chatOpened] Failed to send WhatsApp read receipt for chat ${chatId} (waMessageId=${latestUnreadIncoming.waMessageId}):`,
          err?.response?.data || err?.message || err,
        );
      }
    }
  }

  return {
    handled: true,
    sentWhatsAppReadReceipt,
    readWaMessageId,
    rooms,
  };
}
