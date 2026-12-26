import { DealStatus, MessageDirection, MessageStatus, SenderType } from "../../../generated/prisma/index.js";
import { prisma } from "../../lib/prisma.js";
import { io } from "../../socket.js";
import { emitToChatRooms } from "../../utils/chatSocket.js";
import { AppError } from "../../utils/appError.js";
import { sendMedia, sendTemplateMsg, sendTextMsg, sendReactionMsg, uploadMedia, uploadMediaBuffer, type WhatsAppApiOptions } from "../../utils/whatsapp.js";
import type { TemplatePayload } from "../../utils/whatsappTemplate.js";
import { updateReactionsList } from "../../workers/processors/receiveMessage.js";
import { Roles } from "../../constants/roles.js";
import { Permissions } from "../../constants/permissions.js";
import { convertImageBuffer, convertVoiceBuffer } from "../../utils/convertFile.js";
import fs from "fs";
import { uploadToS3 } from "../../utils/s3.js";
import path from "path";
import { getTikTokLeadStats } from "../../services/tiktok/tiktok.attribution.js";
import { formatCustomerInfo } from "../../utils/customerInfo.js";
import { sendNotification } from "../../services/notification.service.js";
import { buildMessagePreview } from "../../services/fcm.service.js";
import { expandRolePermissions } from "../../lib/authCache.js";
import { markInternalMessageDeliveredIfConnected } from "../../services/internalMessageStatus.service.js";

export interface ChatWindowStatus {
  isOpen: boolean;
  expiresAt: Date | null;
  remainingMinutes: number;
  canSendFreeform: boolean;
}

export interface CustomerActivityStatus {
  lastActiveAt: Date | null;
  isOnline: boolean;
}

const ACTIVE_THRESHOLD_MS = 10 * 60 * 1000; // 10 minutes
export const WINDOW_DURATION_MS = 24 * 60 * 60 * 1000; // 24 hours

export function computeCustomerActivity(
  lastActiveAt: Date | null | undefined,
): CustomerActivityStatus {
  if (!lastActiveAt) {
    return {
      lastActiveAt: null,
      isOnline: false,
    };
  }
  const dateObj = new Date(lastActiveAt);
  const diffMs = Date.now() - dateObj.getTime();
  const isOnline = diffMs >= 0 && diffMs <= ACTIVE_THRESHOLD_MS;
  return {
    lastActiveAt: dateObj,
    isOnline,
  };
}

export const FREE_ENTRY_POINT_DURATION_MS = 72 * 60 * 60 * 1000; // 72 hours

export interface FreeEntryPointWindowStatus {
  isActive: boolean;
  expiresAt: Date | null;
  remainingMinutes: number;
  freeTemplatesAvailable: boolean;
}

export function computeFreeEntryPointWindow(chat: {
  freeEntryPointExpiresAt?: Date | null;
}): FreeEntryPointWindowStatus {
  if (!chat.freeEntryPointExpiresAt) {
    return {
      isActive: false,
      expiresAt: null,
      remainingMinutes: 0,
      freeTemplatesAvailable: false,
    };
  }

  const expiresAtTime = new Date(chat.freeEntryPointExpiresAt).getTime();
  const remainingMs = expiresAtTime - Date.now();
  const isActive = remainingMs > 0;

  return {
    isActive,
    expiresAt: new Date(expiresAtTime),
    remainingMinutes: isActive ? Math.floor(remainingMs / (60 * 1000)) : 0,
    freeTemplatesAvailable: isActive,
  };
}

export function computeChatWindowStatus(chat: {
  lastCustomerMessageAt?: Date | null;
  channel?: string;
}): ChatWindowStatus {
  if (!chat.lastCustomerMessageAt) {
    return {
      isOpen: false,
      expiresAt: null,
      remainingMinutes: 0,
      canSendFreeform: false,
    };
  }

  const lastCustomerMsgTime = new Date(chat.lastCustomerMessageAt).getTime();
  const expiresAtTime = lastCustomerMsgTime + WINDOW_DURATION_MS;
  const now = Date.now();
  const remainingMs = expiresAtTime - now;
  const isOpen = remainingMs > 0;

  return {
    isOpen,
    expiresAt: new Date(expiresAtTime),
    remainingMinutes: isOpen ? Math.floor(remainingMs / (60 * 1000)) : 0,
    canSendFreeform: isOpen,
  };
}

export const syncChatWindows = async () => {
  try {
    const count = await prisma.$executeRaw`
      UPDATE "Chat" c
      SET "lastCustomerMessageAt" = sub.max_created,
          "lastActiveAt" = sub.max_created
      FROM (
        SELECT "chatId", MAX("createdAt") AS max_created
        FROM "Message"
        WHERE ("senderType" = 'CUSTOMER' OR direction = 'INCOMING')
          -- Messages on company QR numbers do not open the official number's 24h window
          AND "waNumberId" IS NULL
        GROUP BY "chatId"
      ) sub
      WHERE c.id = sub."chatId"
        AND (c."lastCustomerMessageAt" IS NULL OR c."lastCustomerMessageAt" < sub.max_created)
    `;
    if (count > 0) {
      console.log(`[syncChatWindows] Synced ${count} chat(s) with latest customer messages`);
    }
  } catch (err) {
    console.error("[syncChatWindows Error]:", err);
  }
};


export const getCustomerByPhone = async (companyId: string, phone: string) =>
  prisma.customer.findUnique({ where: { companyId_phone: { companyId, phone } } });

export const updateCustomerName = async (companyId: string, name: string, customizedPhone: string) => {
  await prisma.customer.update({
    where: { companyId_phone: { companyId, phone: customizedPhone } },
    data: { name: name || 'غير معروف' },
  });
}

export const createCustomer = async (companyId: string, name: string, customizedPhone: string) =>
  prisma.customer.create({ data: { companyId, phone: customizedPhone, name: name || 'غير معروف' } });

export const getChatByCustomer = async (customerId: string) => {
  const chat = await prisma.chat.findFirst({
    where: { customerId: customerId },
    include: {
      customer: {
        select: { phone: true, name: true, id: true }
      }
    }
  });

  return chat;
}

export const createChat = async (userId: string, customerId: string) => {
  const chat = await prisma.chat.create({
    data: {
      userId,
      customerId,
      assignedTo: userId
    },
    include: {
      customer: {
        select: { id: true, name: true, phone: true },
      },
    }
  });
  return chat;
}

/** Which messages a chat screen shows: the official number or the company QR numbers. */
export type ChatMessagesScreen = "official" | "companyNumber";

/**
 * The official screen shows WhatsApp Business messages only. The company-numbers screen shows
 * everything: its own messages and the WhatsApp Business ones (`waNumberId: null`), so the
 * salesperson sees the whole conversation.
 */
export function screenMessageFilter(screen: ChatMessagesScreen = "official") {
  return screen === "companyNumber" ? {} : { waNumberId: null };
}

/** Where a message went through: the official WhatsApp Business number or a company number. */
export function messageSource(msg: { waNumberId?: string | null }): "OFFICIAL" | "COMPANY_NUMBER" {
  return msg.waNumberId ? "COMPANY_NUMBER" : "OFFICIAL";
}

/** Text messages whose text, or any message whose caption, contains the query. */
function messageTextMatch(q: string) {
  return {
    OR: [
      { type: "text", content: { contains: q, mode: "insensitive" as const } },
      { caption: { contains: q, mode: "insensitive" as const } },
    ],
  };
}

/**
 * Chats list search: customer name / phone / username, or the text of a message on this screen.
 * Without `includePhone` (users who may not see customers' numbers) the phone is not searched.
 */
export function chatSearchWhere(
  q: string,
  screen: ChatMessagesScreen = "official",
  options: { includePhone?: boolean } = {},
) {
  const includePhone = options.includePhone ?? true;
  return {
    OR: [
      {
        customer: {
          OR: [
            { name: { contains: q, mode: "insensitive" as const } },
            ...(includePhone ? [{ phone: { contains: q } }] : []),
            { whatsappUsername: { contains: q, mode: "insensitive" as const } },
          ],
        },
      },
      { messages: { some: { ...screenMessageFilter(screen), ...messageTextMatch(q) } } },
    ],
  };
}

export const getAllChats = async (
  whereClause: any,
  options?: { page?: number; limit?: number; screen?: ChatMessagesScreen },
) => {
  const messageFilter = screenMessageFilter(options?.screen);
  const limit = Math.min(Math.max(options?.limit ?? 100, 1), 500);
  const page = Math.max(options?.page ?? 1, 1);
  const skip = (page - 1) * limit;

  const chats = await prisma.chat.findMany({
    where: whereClause,
    orderBy: [{ lastActiveAt: 'desc' }, { createdAt: 'desc' }],
    skip,
    take: limit,
    select: {
      id: true,
      channel: true,
      assignedTo: true,
      isArchived: true,
      lastCustomerMessageAt: true,
      lastActiveAt: true,
      freeEntryPointExpiresAt: true,
      createdAt: true,
      customer: {
        select: {
          id: true,
          companyId: true,
          company: {
            select: {
              id: true,
              name: true,
              logoUrl: true,
            },
          },
          name: true,
          phone: true,
          whatsappUserId: true,
          whatsappUsername: true,
          instagramScopedUserId: true,
          avatarUrl: true,
          email: true,
          notes: true,
          status: true,
          createdAt: true,
          _count: { select: { calls: true } },
          deals: {
            where: { status: { notIn: [DealStatus.WON, DealStatus.LOST] } },
            orderBy: { updatedAt: 'desc' },
            take: 1,
            select: {
              id: true,
              title: true,
              status: true,
              value: true,
              currency: true,
              teamId: true,
              pipeline: { select: { id: true, name: true } },
              stage: { select: { id: true, name: true } },
              assignedTo: { select: { id: true, name: true } },
              createdAt: true,
              updatedAt: true,
            },
          },
        },
      },
      user: { select: { name: true, id: true } },
      messages: {
        where: messageFilter,
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: {
          id: true,
          waMessageId: true,
          content: true,
          timestamp: true,
          status: true,
          createdAt: true,
          direction: true,
          type: true,
          filesURL: true,
          waNumberId: true,
          isInternal: true,
        }
      },
      _count: {
        select: {
          messages: {
            where: {
              isRead: false,
              direction: MessageDirection.INCOMING,
              ...messageFilter,
            },
          },
        },
      },
    }
  });

  const customerIds = chats.map((c) => c.customer?.id).filter(Boolean);
  const attributionsMap: Record<string, any> = {};

  if (customerIds.length > 0) {
    try {
      const rows: any[] = await prisma.$queryRaw`
        SELECT customer_id, channel, campaign_id, ad_id
        FROM customer_attributions
        WHERE customer_id = ANY(${customerIds})
      `;
      rows.forEach((r) => {
        attributionsMap[r.customer_id] = {
          channel: r.channel,
          campaignId: r.campaign_id,
          adId: r.ad_id,
        };
      });
    } catch (e) { }
  }

  return chats.map((chat) => {
    const { _count: customerCount, deals, ...customer } = chat.customer ?? ({} as any);
    return {
      ...chat,
      callsCount: customerCount?.calls ?? 0,
      activeDeal: deals?.[0] ?? null,
      windowStatus: computeChatWindowStatus(chat),
      freeEntryPointWindow: computeFreeEntryPointWindow(chat),
      customerActivity: computeCustomerActivity(chat.lastActiveAt),
      customer: chat.customer
        ? formatCustomerInfo({
          ...customer,
          attribution: attributionsMap[chat.customer?.id] || null,
        })
        : null,
    };
  });
}

export const getChatCustomerDetails = async (chatId: string) => {
  const chat = await prisma.chat.findUnique({
    where: { id: chatId },
    include: {
      customer: {
        include: {
          attribution: true,
          deals: {
            orderBy: { createdAt: "desc" },
            take: 5,
            select: {
              id: true,
              title: true,
              status: true,
              value: true,
              currency: true,
              stage: { select: { id: true, name: true, color: true } },
              createdAt: true,
            },
          },
        },
      },
      user: {
        select: { id: true, name: true, email: true },
      },
    },
  });

  if (!chat || !chat.customer) return null;

  return {
    chatId: chat.id,
    assignedTo: chat.user,
    customer: formatCustomerInfo(chat.customer),
    windowStatus: computeChatWindowStatus(chat),
    freeEntryPointWindow: computeFreeEntryPointWindow(chat),
    customerActivity: computeCustomerActivity(chat.lastActiveAt),
  };
};

export const updateCustomerProfile = async (
  customerId: string,
  data: {
    name?: string | null;
    email?: string | null;
    notes?: string | null;
    avatarUrl?: string | null;
  }
) => {
  const updateData: any = {};
  if (data.name !== undefined) updateData.name = data.name;
  if (data.email !== undefined) updateData.email = data.email === "" ? null : data.email;
  if (data.notes !== undefined) updateData.notes = data.notes === "" ? null : data.notes;
  if (data.avatarUrl !== undefined) updateData.avatarUrl = data.avatarUrl === "" ? null : data.avatarUrl;

  const customer = await prisma.customer.update({
    where: { id: customerId },
    data: updateData,
    include: {
      attribution: true,
    },
  });

  return formatCustomerInfo(customer);
};

const chatMessageInclude = {
      waNumber: { select: { id: true, label: true, phoneNumber: true } },
      deletedBy: { select: { id: true, name: true } },
      deleteRequests: {
        where: { status: "PENDING" },
        select: { id: true, requestedById: true, createdAt: true },
      },
      sender: {
        select: {
          id: true,
          name: true,
          email: true,
          profileImageUrl: true,
        },
      },
      replyTo: {
        select: {
          id: true,
          content: true,
          caption: true,
          type: true,
          senderType: true,
          senderName: true,
          direction: true,
          filesURL: true,
          createdAt: true,
          reactions: true,
          sender: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      },
} as const;

function formatChatMessage(msg: any) {
  return {
    ...msg,
    source: messageSource(msg),
    reactions: msg.reactions || [],
    senderName:
      msg.senderName ||
      msg.sender?.name ||
      (msg.direction === "OUTGOING" ? msg.from : null),
    replyTo: msg.replyTo
      ? {
        ...msg.replyTo,
        senderName:
          msg.replyTo.senderName ||
          msg.replyTo.sender?.name ||
          (msg.replyTo.direction === "OUTGOING" ? "أنا" : "العميل"),
      }
      : null,
  };
}

/** Whether replying to this message must stay internal (the reply target is an internal message). */
export async function isInternalReplyTarget(chatId: string, replyToMessageId: unknown): Promise<boolean> {
  if (typeof replyToMessageId !== "string" || !replyToMessageId) return false;
  const parent = await prisma.message.findFirst({
    where: { chatId, OR: [{ id: replyToMessageId }, { waMessageId: replyToMessageId }] },
    select: { isInternal: true },
  });
  return Boolean(parent?.isInternal);
}

function inferInternalFileType(mimetype: string): string {
  if (mimetype.startsWith("image/")) return "image";
  if (mimetype.startsWith("video/")) return "video";
  if (mimetype.startsWith("audio/")) return "audio";
  return "document";
}

/**
 * Saves a message that only the team sees in the chat: it is never sent to WhatsApp/Instagram.
 * A reply to an internal message is internal too.
 */
export async function createInternalMessage(params: {
  chatId: string;
  user: any;
  content?: string | undefined;
  caption?: string | undefined;
  files?: Express.Multer.File[] | undefined;
  replyToMessageId?: string | undefined;
}) {
  const { chatId, user, files } = params;
  const chat = await prisma.chat.findUnique({
    where: { id: chatId },
    select: {
      id: true,
      assignedTo: true,
      user: { select: { teamId: true, departmentId: true } },
      customer: { select: { companyId: true, name: true } },
    },
  });
  if (!chat) throw new AppError("المحادثة غير موجودة", 404);

  const content = typeof params.content === "string" ? params.content.trim() : "";
  if (!content && !files?.length) throw new AppError("محتوى الرسالة مطلوب", 400);

  let replyToId: string | null = null;
  let repliedToAuthorId: string | null = null;
  if (params.replyToMessageId) {
    const parent = await prisma.message.findFirst({
      where: { chatId, OR: [{ id: params.replyToMessageId }, { waMessageId: params.replyToMessageId }] },
      select: { id: true, isInternal: true, senderId: true },
    });
    if (!parent) throw new AppError("الرسالة المراد الرد عليها غير موجودة", 404);
    replyToId = parent.id;
    if (parent.isInternal) repliedToAuthorId = parent.senderId;
  }

  let type = "text";
  let filesURL: string[] | undefined;
  if (files?.length) {
    type = inferInternalFileType(files[0]!.mimetype);
    filesURL = await Promise.all(files.map((f) => uploadToS3(f.buffer, f.originalname, f.mimetype)));
  }

  const created = await prisma.message.create({
    data: {
      chatId,
      isInternal: true,
      type,
      direction: MessageDirection.OUTGOING,
      senderType: SenderType.USER,
      from: user?.email ?? "",
      to: "",
      content: content || null,
      caption: params.caption || null,
      ...(filesURL ? { filesURL } : {}),
      isRead: true,
      status: MessageStatus.SENT,
      senderId: user?.id ?? null,
      senderName: user?.name ?? null,
      replyToId,
    },
    include: chatMessageInclude,
  });

  const rooms = {
    assignedTo: chat.assignedTo,
    teamId: chat.user?.teamId ?? null,
    departmentId: chat.user?.departmentId ?? null,
    companyId: chat.customer?.companyId ?? null,
  };
  const message = formatChatMessage(created);
  emitToChatRooms("newMessage", message, { ...rooms, senderId: user?.id ?? null });
  // Ticks: SENT → DELIVERED now if the assignee is connected
  const delivered = await markInternalMessageDeliveredIfConnected(
    { id: created.id, chatId, senderId: user?.id ?? null },
    chat.assignedTo,
    rooms,
  ).catch(() => false);
  if (delivered) message.status = MessageStatus.DELIVERED;

  // Notification (saved + socket + app push) to the assignee and to the author of the
  // internal message being replied to, never to the sender
  const recipients = [...new Set([chat.assignedTo, repliedToAuthorId])].filter(
    (id): id is string => Boolean(id) && id !== user?.id,
  );
  const preview = buildMessagePreview(type, content || null, params.caption || null);
  const customerName = chat.customer?.name?.trim() || "عميل";
  for (const userId of recipients) {
    void sendNotification({
      userId,
      title: `رسالة داخلية من ${user?.name || "الإدارة"}`,
      message: `${customerName}: ${preview}`,
      type: "INTERNAL_MESSAGE",
      link: `/chats/${chatId}`,
    });
  }
  return message;
}

/**
 * Sends the message as internal when asked (`isInternal`) or when it replies to an internal
 * message; returns null for a normal message. Asking for it needs SEND_INTERNAL_MESSAGE;
 * replying to an internal message does not.
 */
export async function sendInternalMessageIfRequested(
  user: any,
  chatId: string,
  body: {
    isInternal?: unknown;
    content?: string | undefined;
    caption?: string | undefined;
    replyToMessageId?: string | undefined;
    files?: Express.Multer.File[] | undefined;
  },
) {
  const wantsInternal = body.isInternal === true || body.isInternal === "true";
  const replyIsInternal = await isInternalReplyTarget(chatId, body.replyToMessageId);
  if (!wantsInternal && !replyIsInternal) return null;
  if (!replyIsInternal && !expandRolePermissions(user?.role?.permissions).includes(Permissions.SEND_INTERNAL_MESSAGE as any)) {
    throw new AppError("ليس لديك صلاحية إرسال رسائل داخلية", 403);
  }
  return createInternalMessage({
    chatId,
    user,
    content: body.content,
    caption: body.caption,
    files: body.files,
    replyToMessageId: body.replyToMessageId,
  });
}

/** Whether this message id is an internal message of the chat (edit/delete go through the internal flow). */
export async function isInternalMessage(chatId: string, messageId: string): Promise<boolean> {
  const message = await prisma.message.findFirst({
    where: { id: messageId, chatId },
    select: { isInternal: true },
  });
  return Boolean(message?.isInternal);
}

/** An internal message the user may change: its author, or anyone with SEND_INTERNAL_MESSAGE. */
async function getManageableInternalMessage(user: any, chatId: string, messageId: string) {
  const message = await prisma.message.findFirst({
    where: { id: messageId, chatId, isInternal: true },
    select: {
      id: true,
      type: true,
      senderId: true,
      isDeleted: true,
      chat: {
        select: {
          assignedTo: true,
          user: { select: { teamId: true, departmentId: true } },
          customer: { select: { companyId: true } },
        },
      },
    },
  });
  if (!message) throw new AppError("الرسالة الداخلية غير موجودة", 404);
  if (message.isDeleted) throw new AppError("الرسالة محذوفة بالفعل", 400);
  const canManage =
    (message.senderId && message.senderId === user?.id) ||
    expandRolePermissions(user?.role?.permissions).includes(Permissions.SEND_INTERNAL_MESSAGE as any);
  if (!canManage) {
    throw new AppError("يمكن تعديل أو حذف الرسالة الداخلية لمن كتبها أو لمن لديه صلاحية الرسائل الداخلية فقط", 403);
  }
  const rooms = {
    assignedTo: message.chat.assignedTo,
    senderId: message.senderId,
    teamId: message.chat.user?.teamId ?? null,
    departmentId: message.chat.user?.departmentId ?? null,
    companyId: message.chat.customer?.companyId ?? null,
  };
  return { message, rooms };
}

/** Edits an internal message: the text, or the caption of a file. Nothing goes to the customer. */
export async function editInternalMessage(user: any, chatId: string, messageId: string, content: string) {
  const { message, rooms } = await getManageableInternalMessage(user, chatId, messageId);
  const trimmed = typeof content === "string" ? content.trim() : "";
  if (!trimmed) throw new AppError("محتوى الرسالة مطلوب", 400);

  const editedAt = new Date();
  const updated = await prisma.message.update({
    where: { id: message.id },
    data: {
      ...(message.type === "text" ? { content: trimmed } : { caption: trimmed }),
      isEdited: true,
      editedAt,
    },
    include: chatMessageInclude,
  });
  const formatted = formatChatMessage(updated);
  emitToChatRooms(
    "internalMessageEdited",
    {
      chatId,
      messageId: message.id,
      content: formatted.content,
      caption: formatted.caption,
      isEdited: true,
      editedAt: editedAt.toISOString(),
    },
    rooms,
  );
  return formatted;
}

/** Deletes an internal message for everyone in the CRM (the text is kept, marked deleted). */
export async function deleteInternalMessage(user: any, chatId: string, messageId: string) {
  const { message, rooms } = await getManageableInternalMessage(user, chatId, messageId);

  const deletedAt = new Date();
  const updated = await prisma.message.update({
    where: { id: message.id },
    data: { isDeleted: true, deletedAt, deletedById: user?.id ?? null },
    include: chatMessageInclude,
  });
  emitToChatRooms(
    "internalMessageDeleted",
    {
      chatId,
      messageId: message.id,
      isDeleted: true,
      deletedAt: deletedAt.toISOString(),
      deletedById: user?.id ?? null,
    },
    rooms,
  );
  return formatChatMessage(updated);
}

const MESSAGES_PAGE_SIZE = 20;
/** Messages loaded on each side of a search hit. */
const AROUND_OLDER = 15;
const AROUND_NEWER = 10;

export interface ChatMessagesOptions {
  /** "older" (default): page backwards from cursor. "newer": page forwards from cursor. */
  direction?: "older" | "newer" | undefined;
  /** Jump to a message (e.g. a search hit): it plus the messages around it. */
  aroundMessageId?: string | undefined;
}

export const getChatMessages = async (
  chatId: string,
  cursor: string | undefined,
  screen: ChatMessagesScreen = "official",
  options: ChatMessagesOptions = {},
) => {
  const where = { chatId, ...screenMessageFilter(screen) };

  if (options.aroundMessageId) {
    return getChatMessagesAround(where, options.aroundMessageId);
  }

  if (options.direction === "newer") {
    if (!cursor) throw new AppError("cursor مطلوب لتحميل الرسائل الأحدث", 400);
    const newer = await prisma.message.findMany({
      where,
      orderBy: { createdAt: "asc" },
      take: MESSAGES_PAGE_SIZE + 1,
      cursor: { id: cursor },
      skip: 1,
      include: chatMessageInclude,
    });
    const hasNewerPage = newer.length > MESSAGES_PAGE_SIZE;
    const items = hasNewerPage ? newer.slice(0, MESSAGES_PAGE_SIZE) : newer;
    return {
      orderedMessages: items.map(formatChatMessage),
      hasNewerPage,
      newerCursor: hasNewerPage ? (items[items.length - 1]?.id ?? null) : null,
    };
  }

  const limit = MESSAGES_PAGE_SIZE;
  const messages = await prisma.message.findMany({
    where,
    orderBy: { createdAt: "desc" },
    take: limit + 1,
    ...(cursor && {
      cursor: { id: cursor },
      skip: 1,
    }),
    include: chatMessageInclude,
  });

  const hasNextPage = messages.length > limit;
  const items = hasNextPage ? messages.slice(0, limit) : messages;
  const orderedMessages = items.reverse().map(formatChatMessage);

  return {
    orderedMessages,
    hasNextPage,
    nextCursor:
      hasNextPage && items.length > 0 ? items[items.length - 1]?.id : null,
  };
};

/**
 * The target message with some older and newer ones, oldest first. Load more older ones with
 * `cursor = nextCursor` and newer ones with `cursor = newerCursor&direction=newer`.
 */
async function getChatMessagesAround(where: any, messageId: string) {
  const target = await prisma.message.findFirst({
    where: { ...where, id: messageId },
    select: { id: true },
  });
  if (!target) throw new AppError("الرسالة غير موجودة في هذه المحادثة", 404);

  const [olderWithTarget, newer] = await Promise.all([
    prisma.message.findMany({
      where,
      orderBy: { createdAt: "desc" },
      cursor: { id: target.id },
      take: AROUND_OLDER + 2,
      include: chatMessageInclude,
    }),
    prisma.message.findMany({
      where,
      orderBy: { createdAt: "asc" },
      cursor: { id: target.id },
      skip: 1,
      take: AROUND_NEWER + 1,
      include: chatMessageInclude,
    }),
  ]);

  const hasNextPage = olderWithTarget.length > AROUND_OLDER + 1;
  const olderItems = hasNextPage ? olderWithTarget.slice(0, AROUND_OLDER + 1) : olderWithTarget;
  const hasNewerPage = newer.length > AROUND_NEWER;
  const newerItems = hasNewerPage ? newer.slice(0, AROUND_NEWER) : newer;

  return {
    orderedMessages: [...olderItems.reverse(), ...newerItems].map(formatChatMessage),
    targetMessageId: target.id,
    hasNextPage,
    nextCursor: hasNextPage ? (olderItems[0]?.id ?? null) : null,
    hasNewerPage,
    newerCursor: hasNewerPage ? (newerItems[newerItems.length - 1]?.id ?? null) : null,
  };
}

/** Search inside one chat (text and captions), newest first, with the total number of hits. */
export const searchChatMessages = async (
  chatId: string,
  q: string,
  screen: ChatMessagesScreen = "official",
  options: { cursor?: string | undefined; limit?: number | undefined } = {},
) => {
  const query = q?.trim();
  if (!query) throw new AppError("كلمة البحث مطلوبة", 400);
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 50);
  const where = { chatId, ...screenMessageFilter(screen), ...messageTextMatch(query) };

  const [rows, total] = await Promise.all([
    prisma.message.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: limit + 1,
      ...(options.cursor && { cursor: { id: options.cursor }, skip: 1 }),
      select: {
        id: true,
        type: true,
        content: true,
        caption: true,
        direction: true,
        senderType: true,
        senderName: true,
        sender: { select: { id: true, name: true } },
        isDeleted: true,
        waNumberId: true,
        createdAt: true,
      },
    }),
    prisma.message.count({ where }),
  ]);

  const hasNextPage = rows.length > limit;
  const results = (hasNextPage ? rows.slice(0, limit) : rows).map((m: any) => ({
    ...m,
    senderName: m.senderName || m.sender?.name || null,
  }));
  return {
    results,
    total,
    hasNextPage,
    nextCursor: hasNextPage ? (results[results.length - 1]?.id ?? null) : null,
  };
};

// Message ids being resent right now: a double click must not send the message twice.
const resendingMessageIds = new Set<string>();

export const resendChatMessage = async (
  chatId: string,
  messageId: string,
  user: any,
) => {
  if (resendingMessageIds.has(messageId)) {
    throw new AppError("جاري إعادة إرسال هذه الرسالة بالفعل", 409);
  }
  resendingMessageIds.add(messageId);
  try {
    return await resendChatMessageOnce(chatId, messageId, user);
  } finally {
    resendingMessageIds.delete(messageId);
  }
};

const resendChatMessageOnce = async (
  chatId: string,
  messageId: string,
  user: any,
) => {
  const message = await prisma.message.findFirst({
    where: { id: messageId, chatId },
    include: {
      chat: {
        include: {
          user: {
            select: { teamId: true, departmentId: true },
          },
          customer: {
            include: { company: true },
          },
        },
      },
      replyTo: {
        select: { id: true, waMessageId: true },
      },
    },
  });

  if (!message) {
    throw new AppError("الرسالة غير موجودة", 404);
  }

  if (message.direction !== MessageDirection.OUTGOING) {
    throw new AppError("لا يمكن إعادة إرسال إلا الرسائل الصادرة", 400);
  }

  if (
    message.status !== MessageStatus.FAILED &&
    message.status !== MessageStatus.PENDING
  ) {
    throw new AppError("يمكن فقط إعادة إرسال الرسائل التي فشل إرسالها", 400);
  }

  const customerPhone = message.chat?.customer?.phone || message.chat?.customer?.whatsappUserId;
  if (!customerPhone) {
    throw new AppError("رقم هاتف العميل أو معرف واتساب غير موجود", 400);
  }

  const companyOptions: WhatsAppApiOptions = {};
  if (message.chat?.customer?.company?.phoneNumberId) {
    companyOptions.phoneNumberId = message.chat.customer.company.phoneNumberId;
  }
  if (message.chat?.customer?.company?.whatsappToken) {
    companyOptions.whatsappToken = message.chat.customer.company.whatsappToken;
  }
  if (message.replyTo?.waMessageId) {
    companyOptions.contextMessageId = message.replyTo.waMessageId;
  }

  const statusRooms = {
    assignedTo: message.chat?.assignedTo ?? null,
    senderId: message.senderId ?? user?.id ?? null,
    teamId: message.chat?.user?.teamId ?? null,
    departmentId: message.chat?.user?.departmentId ?? null,
    companyId: message.chat?.customer?.companyId ?? null,
  };

  // Update status to PENDING initially
  await prisma.message.update({
    where: { id: message.id },
    data: { status: MessageStatus.PENDING },
  });

  emitToChatRooms(
    "messageStatusUpdate",
    {
      chatId,
      messageId: message.id,
      waMessageId: message.waMessageId,
      status: MessageStatus.PENDING,
    },
    statusRooms,
  );

  try {
    let response: any;
    const type = message.type;

    if (type === "text") {
      response = await sendTextMsg(
        customerPhone,
        message.content || "",
        companyOptions,
      );
    } else if (["image", "video", "audio", "document", "sticker"].includes(type)) {
      const fileUrls = Array.isArray(message.filesURL)
        ? (message.filesURL as string[])
        : [];
      const mediaUrl = fileUrls[0] || message.content;
      response = await sendMedia(
        mediaUrl || undefined,
        type,
        customerPhone,
        message.caption || undefined,
        undefined,
        undefined,
        undefined,
        companyOptions,
      );
    } else if (type === "location") {
      let lat = "";
      let long = "";
      if (message.content) {
        const parts = message.content.replace(/"/g, "").split(",");
        lat = parts[0] || "";
        long = parts[1] || "";
      }
      response = await sendMedia(
        undefined,
        type,
        customerPhone,
        undefined,
        lat,
        long,
        undefined,
        companyOptions,
      );
    } else if (type === "contacts") {
      let contacts: any[] = [];
      try {
        contacts = message.content ? JSON.parse(message.content) : [];
      } catch { }
      response = await sendMedia(
        undefined,
        type,
        customerPhone,
        undefined,
        undefined,
        undefined,
        contacts,
        companyOptions,
      );
    } else if (type === "template") {
      const payload = message.templatePayload as unknown as TemplatePayload | null;
      if (!payload?.name) {
        throw new AppError("لا يمكن إعادة إرسال هذا القالب، يرجى إرساله من جديد", 400);
      }
      response = await sendTemplateMsg(payload.name, customerPhone, {
        ...companyOptions,
        languageCode: payload.language,
        components: payload.components,
      });
    } else {
      throw new AppError("نوع الرسالة غير مدعوم لإعادة الإرسال", 400);
    }

    const waMessageId = response?.data?.messages?.[0]?.id;
    if (!waMessageId) {
      throw new AppError("فشل في الحصول على معرف الرسالة من واتساب", 500);
    }

    const updated = await prisma.message.update({
      where: { id: message.id },
      data: {
        status: MessageStatus.SENT,
        waMessageId,
      },
      include: {
        sender: {
          select: { id: true, name: true, email: true, profileImageUrl: true },
        },
        replyTo: true,
      },
    });

    emitToChatRooms(
      "messageStatusUpdate",
      {
        chatId,
        messageId: message.id,
        waMessageId,
        status: MessageStatus.SENT,
      },
      statusRooms,
    );

    return updated;
  } catch (err: any) {
    console.error(
      "[resendChatMessage] Error resending message:",
      err?.response?.data || err?.message || err,
    );

    await prisma.message.update({
      where: { id: message.id },
      data: { status: MessageStatus.FAILED },
    });

    emitToChatRooms(
      "messageStatusUpdate",
      {
        chatId,
        messageId: message.id,
        waMessageId: message.waMessageId,
        status: MessageStatus.FAILED,
      },
      statusRooms,
    );

    const upstreamStatus = err?.response?.status;
    // Never forward Meta's 401/403 as 401 to the frontend (would falsely log out the CRM user)
    const statusCode =
      upstreamStatus === 401 || upstreamStatus === 403
        ? 502
        : upstreamStatus && upstreamStatus >= 400 && upstreamStatus < 600
          ? upstreamStatus
          : 500;
    const errorMsg =
      upstreamStatus === 401
        ? "توكن واتساب غير صالح أو منتهي الصلاحية، يرجى تحديث إعدادات ربط واتساب للشركة"
        : err?.response?.data?.error?.message ||
          err?.message ||
          "فشل إعادة إرسال الرسالة";

    throw new AppError(errorMsg, statusCode);
  }
};

export const reactToChatMessage = async (
  chatId: string,
  messageId: string,
  user: any,
  emoji: string,
) => {
  const message = await prisma.message.findFirst({
    where: { id: messageId, chatId },
    include: {
      chat: {
        include: {
          customer: {
            include: { company: true },
          },
        },
      },
    },
  });

  if (!message) {
    throw new AppError("الرسالة غير موجودة", 404);
  }

  if (!message.waMessageId) {
    throw new AppError(
      "لا يمكن التفاعل مع رسالة لم يتم إرسالها عبر واتساب",
      400,
    );
  }

  if (message.waNumberId) {
    throw new AppError("التفاعل مع رسائل أرقام الشركة غير مدعوم حالياً", 400);
  }

  const customerPhone = message.chat?.customer?.phone || message.chat?.customer?.whatsappUserId;
  if (!customerPhone) {
    throw new AppError("رقم هاتف العميل أو معرف واتساب غير موجود", 400);
  }

  const companyOptions: WhatsAppApiOptions = {};
  if (message.chat?.customer?.company?.phoneNumberId) {
    companyOptions.phoneNumberId =
      message.chat.customer.company.phoneNumberId;
  }
  if (message.chat?.customer?.company?.whatsappToken) {
    companyOptions.whatsappToken = message.chat.customer.company.whatsappToken;
  }

  // Send reaction to WhatsApp
  try {
    await sendReactionMsg(
      customerPhone,
      message.waMessageId,
      emoji || "",
      companyOptions,
    );
  } catch (err: any) {
    console.error(
      "[reactToChatMessage] WhatsApp API reaction error:",
      err?.response?.data || err?.message || err,
    );
    throw new AppError(
      err?.response?.data?.error?.message ||
      err?.message ||
      "فشل إرسال التفاعل إلى واتساب",
      err?.response?.status || 500,
    );
  }

  const updatedReactions = updateReactionsList(message.reactions, {
    emoji: emoji || "",
    from: "user",
    senderId: user?.id,
    senderName: user?.name,
  });

  const updatedMessage = await prisma.message.update({
    where: { id: message.id },
    data: {
      reactions: updatedReactions as any,
    },
  });

  const payload = {
    chatId,
    messageId: message.id,
    waMessageId: message.waMessageId,
    reactions: updatedReactions,
  };

  if (message.chat?.assignedTo) {
    io.to(`user:${message.chat.assignedTo}`).emit(
      "messageReaction",
      payload,
    );
  }
  io.to("admins").emit("messageReaction", payload);
  io.to("readonly").emit("messageReaction", payload);

  return {
    message: updatedMessage,
    reactions: updatedReactions,
  };
};

export const deleteChat = async (chatId: string) => {
  await prisma.chat.delete({
    where: { id: chatId },
  });
}

export const getChatById = async (id: string) => {
  return await prisma.chat.findUnique({
    where: {
      id
    },
    include: {
      customer: { select: { companyId: true } },
    },
  });
}

export const assignChat = async (chatId: string, userId: string) => {
  return await prisma.chat.update({
    where: { id: chatId },
    data: {
      userId,
      assignedTo: userId,
      assignedAt: new Date(),
    }
  });
}

export const setChatArchiveStatus = async (chatId: string, isArchived: boolean) => {
  return await prisma.chat.update({
    where: { id: chatId },
    data: { isArchived },
  });
}

export const addChatName = async (chatId: string, name: string) => {
  return await prisma.chat.update({
    where: { id: chatId },
    data: {
      customer: {
        update: { name }
      }
    },
    include: {
      customer: true
    }
  });
}

export const sendMessageToCustomer = async (user: any, chatId: string, content: string, type: string = 'text', files: Express.Multer.File[] | undefined, caption: string | undefined, lat: string | undefined, long: string | undefined, contacts: []) => {
  const chat = await prisma.chat.findUnique({
    where: { id: chatId },
    include: { user: true, customer: true },
  });
  if (!chat) {
    throw new AppError('هذه المحادثة غير موجودة', 404);
  };
  const phone = chat.customer.phone || chat.customer.whatsappUserId;
  if (!phone) {
    throw new AppError('لا يوجد رقم هاتف أو معرف واتساب لإرسال رسالة واتساب', 400);
  }

  let message;

  const lastIncoming = await prisma.message.findFirst({
    where: { chatId, direction: MessageDirection.INCOMING },
    orderBy: { createdAt: 'desc' },
  });

  const hoursSince = lastIncoming
    ? (Date.now() - lastIncoming.createdAt.getTime()) / (1000 * 60 * 60)
    : 25;

  let response: any;
  if (hoursSince >= 24) {
    response = await sendTemplateMsg('hello_world', phone);
    const templateContent = `Template:'hello_world'`;
    message = await createMessageAndEmit(chatId, chat.user?.email!, phone, templateContent, type, response.data.messages[0].id, undefined, chat.assignedTo);

    io.to(`user:${chat.assignedTo}`).emit("newMessage", message);
    io.to("admins").emit("newMessage", message);
    io.to("readonly").emit("newMessage", message);

  } else {
    if (type === 'text') {
      response = await sendTextMsg(phone, content);
      const waId = response.data.messages[0].id;

      message = await createMessageAndEmit(chatId, chat.user?.email!, phone, content, type, waId, undefined, chat.assignedTo);

      io.to(`user:${chat.assignedTo}`).emit("newMessage", message);
      io.to("admins").emit("newMessage", message);
      io.to("readonly").emit("newMessage", message);
    }
    else if (type === 'audio') {
      const file = files?.[0];
      if (!file) {
        throw new AppError("ملف الصوت مطلوب", 400);
      }
      if (!file.mimetype.startsWith('audio/')) {
        throw new AppError("ملف صوت غير صالح", 400);
      }
      const convertedBuffer = await convertVoiceBuffer(file.buffer);
      const baseName = file.originalname.replace(/\.[^.]+$/, "") || `voice-${Date.now()}`;
      const fileName = `${baseName}.ogg`;
      const mimeType = "audio/ogg";
      const s3Url = await uploadToS3(convertedBuffer, fileName, mimeType);

      response = await sendMedia(s3Url, type, phone, caption);
      const waId = response.data.messages[0].id;

      message = await createMessageAndEmit(chatId, chat.user?.email, phone, s3Url, type, waId, undefined, chat.assignedTo);

      io.to(`user:${chat.assignedTo}`).emit("newMessage", message);
      io.to("admins").emit("newMessage", message);
      io.to("readonly").emit("newMessage", message);
    }
    else if (type === 'image') {
      if (!files || files.length === 0) {
        throw new AppError("صورة واحدة على الأقل مطلوبة", 400);
      }
      for (const f of files) {
        if (!f.mimetype.startsWith('image/')) {
          throw new AppError("ملف صورة غير صالح", 400);
        }

        let convertedBuffer = await convertImageBuffer(f.buffer);
        const s3Url = await uploadToS3(convertedBuffer.buffer, f.originalname, convertedBuffer.mimeType);
        const response = await sendMedia(s3Url, type, phone, caption);
        const waId = response.data.messages[0].id;
        message = await createMessageAndEmit(chatId, chat.user?.email!, phone, s3Url, type, waId, caption, chat.assignedTo);
        io.to(`user:${chat.assignedTo}`).emit("newMessage", message);
        io.to("admins").emit("newMessage", message);
        io.to("readonly").emit("newMessage", message);
      }
    }
    else if (type === 'video') {
      if (!files || files.length === 0) {
        throw new AppError("فيديو واحد على الأقل مطلوب", 400);
      }
      for (const f of files) {
        if (!f.mimetype.startsWith('video/')) {
          throw new AppError("ملف فيديو غير صالح", 400);
        }

        const s3Url = await uploadToS3(f.buffer, f.originalname, f.mimetype);
        const response = await sendMedia(s3Url, type, phone, caption);
        const waId = response.data.messages[0].id;

        message = await createMessageAndEmit(chatId, chat.user?.email!, phone, s3Url, type, waId, caption, chat.assignedTo);
        io.to(`user:${chat.assignedTo}`).emit("newMessage", message);
        io.to("admins").emit("newMessage", message);
        io.to("readonly").emit("newMessage", message);
      }
    }
    else if (type === 'document') {
      if (!files || files.length === 0) {
        throw new AppError("مستند واحد على الأقل مطلوب", 400);
      }

      for (const f of files) {
        if (!f.mimetype.startsWith('application/')) {
          throw new AppError("ملف مستند غير صالح", 400);
        }
        const s3Url = await uploadToS3(f.buffer, f.originalname, f.mimetype);

        const response = await sendMedia(s3Url, type, phone, caption);
        const waId = response.data.messages[0].id;

        message = await createMessageAndEmit(chatId, chat.user?.email!, phone, s3Url, type, waId, caption, chat.assignedTo);
        io.to(`user:${chat.assignedTo}`).emit("newMessage", message);
        io.to("admins").emit("newMessage", message);
        io.to("readonly").emit("newMessage", message);
      }
    }
    else if (type === 'location') {
      response = await sendMedia(undefined, type, phone, undefined, lat, long);
      const waId = response.data.messages[0].id;
      message = await createMessageAndEmit(chatId, chat.user?.email!, phone, JSON.stringify(lat + ',' + long), type, waId, caption, chat.assignedTo);
      io.to(`user:${chat.assignedTo}`).emit("newMessage", message);
      io.to("admins").emit("newMessage", message);
      io.to("readonly").emit("newMessage", message);
    }
    else if (type === 'contacts') {
      response = await sendMedia(undefined, type, phone, undefined, lat, long, contacts);
      const waId = response.data.messages[0].id;

      message = createMessageAndEmit(chatId, chat.user?.email!, phone, JSON.stringify(contacts), type, waId, caption, chat.assignedTo);
      io.to(`user:${chat.assignedTo}`).emit("newMessage", message);
      io.to("admins").emit("newMessage", message);
      io.to("readonly").emit("newMessage", message);
    }
  }

  return message;
}

async function createMessageAndEmit(chatId: string, from: string, to: string, content: string, type: string, waMessageId: string, caption?: string, assignedTo?: string | null) {
  const message = await prisma.message.create({
    data: {
      chatId,
      from,
      to,
      content,
      direction: MessageDirection.OUTGOING,
      senderType: SenderType.USER,
      status: MessageStatus.SENT,
      type,
      ...(caption && { caption }),
      waMessageId,
    },
  });

  return message;
}

export { getDashboardStats as dashboard } from "../dashboard/dashboard.service.js";
