import { prisma } from "../../lib/prisma.js";
import { Roles } from "../../constants/roles.js";
import { Permissions } from "../../constants/permissions.js";
import { expandRolePermissions } from "../../lib/authCache.js";
import { AppError } from "../../utils/appError.js";
import { normalizePhoneNumber } from "../../utils/normalizePhone.js";
import { dispatchSupplierWaCommand } from "../../services/supplierWhatsapp/redisBridge.js";
import { MessageDirection, MessageStatus, SenderType } from "../../../generated/prisma/index.js";
import { uploadToS3 } from "../../utils/s3.js";
import { emitToChatRooms, type ChatRoomTargets } from "../../utils/chatSocket.js";
import {
  resolveShouldIncludeSenderName,
  resolveSupplierCompanyId,
  validateCompanyAssignees,
} from "../supplier-whatsapp/supplier-whatsapp.service.js";
import {
  formatOutgoingCaption,
  formatOutgoingText,
} from "../../workers/processors/sendMessage.js";
import { buildChatScopeWhere } from "../whatsapp/chatScope.js";
import { canViewCustomerPhone } from "../../utils/customerPhoneVisibility.js";
import { buildChatAssigneeFilter, buildChatDealFilter } from "../whatsapp/chatFilters.js";
import {
  chatSearchWhere,
  computeChatWindowStatus,
  getAllChats,
  WINDOW_DURATION_MS,
  getChatMessages,
  searchChatMessages,
  type ChatMessagesOptions,
  sendInternalMessageIfRequested,
} from "../whatsapp/whats.servises.js";

const NUMBER_NOT_FOUND = "رقم الشركة غير موجود";

const linksInclude = {
  linkedUsers: {
    include: { user: { select: { id: true, name: true, email: true, profileImageUrl: true } } },
  },
  linkedTeams: {
    include: { team: { select: { id: true, name: true } } },
  },
} as const;

export function canManageCompanyNumbers(user: any): boolean {
  const role = user?.role?.name;
  if (role === Roles.ADMIN || role === Roles.MANAGER) return true;
  return expandRolePermissions(user?.role?.permissions).includes(Permissions.MANAGE_COMPANY_WA_NUMBERS);
}

function serializeNumber(number: any) {
  return {
    id: number.id,
    companyId: number.companyId,
    label: number.label,
    status: number.status,
    phoneNumber: number.phoneNumber,
    isActive: number.isActive,
    lastError: number.lastError ?? null,
    connectedAt: number.connectedAt,
    createdAt: number.createdAt,
    ...(number.linkedUsers ? { linkedUsers: number.linkedUsers.map((l: any) => l.user) } : {}),
    ...(number.linkedTeams ? { linkedTeams: number.linkedTeams.map((l: any) => l.team) } : {}),
  };
}

async function getCompanyNumber(user: any, numberId: string) {
  const number = await prisma.companyWaNumber.findUnique({ where: { id: numberId } });
  if (!number) throw new AppError(NUMBER_NOT_FOUND, 404);
  resolveSupplierCompanyId(user, number.companyId);
  return number;
}

/** A user or team can be linked to one number only. */
async function assertNotLinkedElsewhere(
  numberId: string | null,
  userIds?: string[],
  teamIds?: string[],
) {
  if (userIds?.length) {
    const taken = await prisma.companyWaNumberUser.findMany({
      where: { userId: { in: userIds }, ...(numberId ? { numberId: { not: numberId } } : {}) },
      select: { user: { select: { name: true } }, number: { select: { label: true } } },
    });
    if (taken.length > 0) {
      const names = taken.map((t) => `${t.user.name} (${t.number.label})`).join("، ");
      throw new AppError(`الموظفين دول مربوطين برقم تاني بالفعل: ${names}`, 409);
    }
  }
  if (teamIds?.length) {
    const taken = await prisma.companyWaNumberTeam.findMany({
      where: { teamId: { in: teamIds }, ...(numberId ? { numberId: { not: numberId } } : {}) },
      select: { team: { select: { name: true } }, number: { select: { label: true } } },
    });
    if (taken.length > 0) {
      const names = taken.map((t) => `${t.team.name} (${t.number.label})`).join("، ");
      throw new AppError(`التيمز دي مربوطة برقم تاني بالفعل: ${names}`, 409);
    }
  }
}

export async function listNumbers(user: any, requestedCompanyId?: string) {
  const companyId = resolveSupplierCompanyId(user, requestedCompanyId);
  const numbers = await prisma.companyWaNumber.findMany({
    where: { companyId },
    include: linksInclude,
    orderBy: { createdAt: "asc" },
  });
  return numbers.map(serializeNumber);
}

export async function createNumber(
  user: any,
  body: { companyId?: string; label: string; userIds?: string[]; teamIds?: string[] },
) {
  const companyId = resolveSupplierCompanyId(user, body.companyId);
  const { uniqueUserIds, uniqueTeamIds } = await validateCompanyAssignees(
    companyId,
    body.userIds,
    body.teamIds,
  );
  await assertNotLinkedElsewhere(null, uniqueUserIds, uniqueTeamIds);

  const number = await prisma.companyWaNumber.create({
    data: {
      companyId,
      label: body.label.trim(),
      ...(uniqueUserIds?.length
        ? { linkedUsers: { create: uniqueUserIds.map((userId) => ({ userId })) } }
        : {}),
      ...(uniqueTeamIds?.length
        ? { linkedTeams: { create: uniqueTeamIds.map((teamId) => ({ teamId })) } }
        : {}),
    },
    include: linksInclude,
  });
  return serializeNumber(number);
}

export async function updateNumber(
  user: any,
  numberId: string,
  body: { label?: string; isActive?: boolean; userIds?: string[]; teamIds?: string[] },
) {
  const existing = await getCompanyNumber(user, numberId);
  const { uniqueUserIds, uniqueTeamIds } = await validateCompanyAssignees(
    existing.companyId,
    body.userIds,
    body.teamIds,
  );
  await assertNotLinkedElsewhere(numberId, uniqueUserIds, uniqueTeamIds);

  const updated = await prisma.$transaction(async (tx) => {
    if (uniqueUserIds !== undefined) {
      await tx.companyWaNumberUser.deleteMany({ where: { numberId } });
      if (uniqueUserIds.length > 0) {
        await tx.companyWaNumberUser.createMany({
          data: uniqueUserIds.map((userId) => ({ numberId, userId })),
        });
      }
    }
    if (uniqueTeamIds !== undefined) {
      await tx.companyWaNumberTeam.deleteMany({ where: { numberId } });
      if (uniqueTeamIds.length > 0) {
        await tx.companyWaNumberTeam.createMany({
          data: uniqueTeamIds.map((teamId) => ({ numberId, teamId })),
        });
      }
    }
    return tx.companyWaNumber.update({
      where: { id: numberId },
      data: {
        ...(body.label !== undefined ? { label: body.label.trim() } : {}),
        ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
      },
      include: linksInclude,
    });
  });
  return serializeNumber(updated);
}

export async function deleteNumber(user: any, numberId: string) {
  const existing = await getCompanyNumber(user, numberId);
  try {
    await dispatchSupplierWaCommand(
      "company-number-disconnect",
      { numberId, companyId: existing.companyId },
      { wait: true, timeoutMs: 15_000 },
    );
  } catch {
    // non-fatal if the worker is offline
  }
  await prisma.companyWaNumber.delete({ where: { id: numberId } });
  return { id: numberId, deleted: true };
}

export async function connectNumber(user: any, numberId: string, body: { pairingPhone?: string }) {
  const number = await getCompanyNumber(user, numberId);
  const pairingPhone = body.pairingPhone ? normalizePhoneNumber(body.pairingPhone) : undefined;
  const result = await dispatchSupplierWaCommand(
    "company-number-connect",
    { numberId, companyId: number.companyId, ...(pairingPhone ? { pairingPhone } : {}) },
    { wait: true, timeoutMs: 30_000 },
  );
  return { companyId: number.companyId, numberId, ...result };
}

export async function disconnectNumber(user: any, numberId: string) {
  const number = await getCompanyNumber(user, numberId);
  const result = await dispatchSupplierWaCommand(
    "company-number-disconnect",
    { numberId, companyId: number.companyId },
    { wait: true, timeoutMs: 15_000 },
  );
  return { companyId: number.companyId, numberId, ...result };
}

/** The number a user talks from: their own link first, otherwise their team's. */
export async function findLinkedNumber(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      companyWaNumberLink: { select: { number: true } },
      team: { select: { companyWaNumberLink: { select: { number: true } } } },
      ledTeam: { select: { companyWaNumberLink: { select: { number: true } } } },
    },
  });
  return (
    user?.companyWaNumberLink?.number ??
    user?.team?.companyWaNumberLink?.number ??
    user?.ledTeam?.companyWaNumberLink?.number ??
    null
  );
}

export async function getMyNumber(user: any) {
  const number = await findLinkedNumber(user.id);
  return number && number.isActive ? serializeNumber(number) : null;
}

/** The chat, only when the user may see it (same rules as the WhatsApp chats screen). */
export async function getScopedChat(user: any, chatId: string) {
  const { whereClause } = await buildChatScopeWhere(user);
  const chat = await prisma.chat.findFirst({
    where: { AND: [whereClause, { id: chatId, channel: "WHATSAPP" }] },
    select: {
      id: true,
      assignedTo: true,
      user: { select: { teamId: true, departmentId: true } },
      customer: { select: { companyId: true, name: true, phone: true } },
    },
  });
  if (!chat) throw new AppError("المحادثة غير موجودة أو غير مصرح لك بها", 404);
  return chat;
}

/** Customers' chats the user may see; last message and unread count come from company numbers. */
export async function listChats(
  user: any,
  query: {
    page?: number | undefined;
    limit?: number | undefined;
    search?: string | undefined;
    companyId?: string | undefined;
    /** WhatsApp Business 24h window: true = open, false = closed */
    isOpen?: boolean | undefined;
    isArchived?: boolean | undefined;
    // Same deal / assignee filters as the WhatsApp Business screen
    hasDeal?: boolean | undefined;
    dealStatus?: string[] | undefined;
    dealPipelineId?: string | undefined;
    dealStageId?: string | undefined;
    assignedTo?: string | undefined;
    assignedToId?: string | undefined;
    assignedToIds?: string[] | undefined;
    unassigned?: boolean | undefined;
  },
) {
  const { whereClause, isGlobalAdmin } = await buildChatScopeWhere(user);
  const andConditions: any[] = [whereClause, { channel: "WHATSAPP" }, { isArchived: query.isArchived ?? false }];
  if (isGlobalAdmin && query.companyId) {
    andConditions.push({ customer: { companyId: query.companyId } });
  }
  const q = query.search?.trim();
  if (q) {
    andConditions.push(chatSearchWhere(q, "companyNumber", { includePhone: canViewCustomerPhone(user) }));
  }
  const dealFilter = buildChatDealFilter(query);
  if (dealFilter) andConditions.push(dealFilter);
  const assigneeFilter = buildChatAssigneeFilter(query);
  if (assigneeFilter) andConditions.push(assigneeFilter);
  if (query.isOpen !== undefined) {
    const windowCutoff = new Date(Date.now() - WINDOW_DURATION_MS);
    andConditions.push(
      query.isOpen
        ? { lastCustomerMessageAt: { gt: windowCutoff } }
        : { OR: [{ lastCustomerMessageAt: null }, { lastCustomerMessageAt: { lte: windowCutoff } }] },
    );
  }

  const chats = await getAllChats(
    { AND: andConditions },
    {
      ...(query.page ? { page: query.page } : {}),
      ...(query.limit ? { limit: query.limit } : {}),
      screen: "companyNumber",
    },
  );
  chats.sort((a: any, b: any) => {
    const aDate = a.messages?.[0]?.createdAt?.getTime() ?? a.createdAt?.getTime() ?? 0;
    const bDate = b.messages?.[0]?.createdAt?.getTime() ?? b.createdAt?.getTime() ?? 0;
    return bDate - aDate;
  });
  return chats.map((chat: any) => ({ ...chat, windowStatus: computeChatWindowStatus(chat) }));
}

export async function listChatMessages(
  user: any,
  chatId: string,
  cursor?: string,
  options: ChatMessagesOptions = {},
) {
  await getScopedChat(user, chatId);
  return getChatMessages(chatId, cursor, "companyNumber", options);
}

/** Search inside a company-number chat (text + captions). */
export async function searchMessages(
  user: any,
  chatId: string,
  q: string,
  options: { cursor?: string | undefined; limit?: number | undefined } = {},
) {
  await getScopedChat(user, chatId);
  return searchChatMessages(chatId, q, "companyNumber", options);
}

// ─── Old phone chats with people outside the CRM (read-only) ────────────────

/** Numbers whose old chats the user may read: managers/admins the company's, others their own. */
async function getReadableNumberIds(user: any, requestedCompanyId?: string): Promise<string[]> {
  if (canManageCompanyNumbers(user) || user?.managedCompany?.id) {
    const companyId = resolveSupplierCompanyId(user, requestedCompanyId);
    const numbers = await prisma.companyWaNumber.findMany({ where: { companyId }, select: { id: true } });
    return numbers.map((n) => n.id);
  }
  const number = await findLinkedNumber(user.id);
  return number ? [number.id] : [];
}

export async function listHistoryChats(
  user: any,
  query: {
    numberId?: string | undefined;
    search?: string | undefined;
    page?: number | undefined;
    limit?: number | undefined;
    companyId?: string | undefined;
  },
) {
  const readable = await getReadableNumberIds(user, query.companyId);
  const numberIds = query.numberId ? readable.filter((id) => id === query.numberId) : readable;
  if (!numberIds.length) return [];

  const q = query.search?.trim();
  const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
  const page = Math.max(query.page ?? 1, 1);
  const chats = await prisma.companyWaHistoryChat.findMany({
    where: {
      numberId: { in: numberIds },
      ...(q
        ? {
            OR: [
              { name: { contains: q, mode: "insensitive" as const } },
              ...(canViewCustomerPhone(user) ? [{ phone: { contains: q } }] : []),
              {
                messages: {
                  some: {
                    OR: [
                      { content: { contains: q, mode: "insensitive" as const } },
                      { caption: { contains: q, mode: "insensitive" as const } },
                    ],
                  },
                },
              },
            ],
          }
        : {}),
    },
    orderBy: { lastMessageAt: { sort: "desc", nulls: "last" } },
    skip: (page - 1) * limit,
    take: limit,
    include: {
      number: { select: { id: true, label: true, phoneNumber: true } },
      messages: { orderBy: { timestamp: "desc" }, take: 1 },
    },
  });
  return chats.map(({ messages, ...chat }) => ({
    ...chat,
    lastMessage: messages[0] ?? null,
    readOnly: true,
  }));
}

export async function listHistoryMessages(user: any, historyChatId: string, cursor?: string) {
  const chat = await prisma.companyWaHistoryChat.findUnique({
    where: { id: historyChatId },
    select: { id: true, numberId: true },
  });
  const allowed =
    chat && (user?.role?.name === Roles.ADMIN || (await getReadableNumberIds(user)).includes(chat.numberId));
  if (!chat || !allowed) throw new AppError("المحادثة غير موجودة أو غير مصرح لك بها", 404);

  const limit = 30;
  const rows = await prisma.companyWaHistoryMessage.findMany({
    where: { chatId: chat.id },
    orderBy: { timestamp: "desc" },
    take: limit + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  });
  const hasNextPage = rows.length > limit;
  const items = hasNextPage ? rows.slice(0, limit) : rows;
  return {
    orderedMessages: items
      .reverse()
      .map((m) => ({ ...m, direction: m.fromMe ? "OUTGOING" : "INCOMING" })),
    hasNextPage,
    nextCursor: hasNextPage ? (items[0]?.id ?? null) : null,
  };
}

export interface SendNumberMessageInput {
  type?: string | undefined;
  content?: string | undefined;
  caption?: string | undefined;
  replyToMessageId?: string | undefined;
  files?: Express.Multer.File[] | undefined;
  /** Same option as the WhatsApp chats screen; defaults to the user's showNameInMessages */
  includeSenderName?: boolean | string | undefined;
  showSenderName?: boolean | string | undefined;
  /** Internal message: saved for the team only, never sent to the customer */
  isInternal?: boolean | string | undefined;
}

/**
 * Sends from the number linked to the chat's assignee, so the customer keeps talking to
 * the same number whoever writes (the assignee, or a manager who can see the chat).
 */
/** The connected number of the chat's current assignee: every send/resend goes through it. */
/**
 * The number of the chat's assignee. Sending does not need it connected: the message is saved and
 * becomes FAILED (resendable) if the number is offline. Resending does.
 */
async function getAssigneeNumber(
  chat: { assignedTo: string | null; customer: { companyId: string } },
  options: { requireConnected?: boolean } = { requireConnected: true },
) {
  if (!chat.assignedTo) {
    throw new AppError("العميل غير معيّن على موظف، لا يمكن مراسلته من أرقام الشركة", 400);
  }
  const number = await findLinkedNumber(chat.assignedTo);
  if (!number || !number.isActive || number.companyId !== chat.customer.companyId) {
    throw new AppError("الموظف المسؤول عن العميل غير مربوط برقم شركة", 400);
  }
  if (options.requireConnected && number.status !== "CONNECTED") {
    throw new AppError("رقم الشركة غير متصل حالياً، يرجى ربطه أولاً", 400);
  }
  return number;
}

function inferTypeFromMime(mime: string): string {
  if (mime === "image/webp") return "sticker";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return "document";
}

/**
 * Saves the message(s) as PENDING with a real id and returns right away; the worker sends them in
 * order from the assignee's number and moves each to SENT or FAILED
 * (`companyNumber:messageStatusUpdate`). A FAILED message stays saved and can be resent.
 */
export async function sendChatMessage(user: any, chatId: string, input: SendNumberMessageInput) {
  const chat = await getScopedChat(user, chatId);
  // Internal messages (and replies to them) never go to the customer
  const internalMessage = await sendInternalMessageIfRequested(user, chatId, input);
  if (internalMessage) return internalMessage;
  const number = await getAssigneeNumber(chat, { requireConnected: false });
  if (!input.files?.length && !input.content?.trim()) {
    throw new AppError("محتوى الرسالة مطلوب", 400);
  }
  if (!chat.customer.phone) {
    throw new AppError("رقم هاتف العميل غير موجود", 400);
  }

  // Sender name goes before the text, or in the caption for files (like the official number)
  let content = input.content;
  let caption = input.caption;
  if (resolveShouldIncludeSenderName(user, input as any)) {
    if (input.files?.length) {
      caption = formatOutgoingCaption(caption, user.name);
    } else if (content) {
      content = formatOutgoingText(content, user.name);
    }
  }

  let replyToId: string | null = null;
  if (input.replyToMessageId) {
    const parent = await prisma.message.findFirst({
      where: { chatId, OR: [{ id: input.replyToMessageId }, { waMessageId: input.replyToMessageId }] },
      select: { id: true },
    });
    replyToId = parent?.id ?? null;
  }

  // Files go to S3 first, so a FAILED file message keeps its URL and can be resent.
  const items = input.files?.length
    ? await Promise.all(
        input.files.map(async (f) => ({
          type: input.type && input.type !== "text" ? input.type : inferTypeFromMime(f.mimetype),
          content: await uploadToS3(f.buffer, f.originalname, f.mimetype),
          caption: caption?.trim() ? caption : null,
        })),
      )
    : [{ type: "text", content: content ?? "", caption: null }];

  const created: any[] = [];
  for (const item of items) {
    created.push(
      await prisma.message.create({
        data: {
          chatId,
          direction: MessageDirection.OUTGOING,
          senderType: SenderType.USER,
          status: MessageStatus.PENDING,
          from: number.phoneNumber ?? "",
          to: chat.customer.phone,
          type: item.type,
          content: item.content,
          ...(item.caption ? { caption: item.caption } : {}),
          senderId: user.id,
          senderName: user.name ?? null,
          replyToId,
          waNumberId: number.id,
        },
        include: {
          sender: { select: { id: true, name: true, email: true, profileImageUrl: true } },
          replyTo: true,
        },
      }),
    );
  }
  await prisma.chat.update({ where: { id: chatId }, data: { lastActiveAt: new Date() } });

  const rooms: ChatRoomTargets = {
    assignedTo: chat.assignedTo,
    senderId: user.id,
    teamId: chat.user?.teamId ?? null,
    departmentId: chat.user?.departmentId ?? null,
    companyId: chat.customer.companyId,
  };
  for (const message of created) {
    emitToChatRooms("companyNumber:newMessage", message, rooms);
  }

  const messageIds = created.map((m) => m.id);
  try {
    await dispatchSupplierWaCommand("company-number-send-pending", { numberId: number.id, messageIds });
  } catch (err: any) {
    // Could not reach the worker: the messages stay saved as FAILED and can be resent.
    console.error(`[companyNumbers] Could not queue messages ${messageIds.join(",")}:`, err?.message || err);
    await prisma.message.updateMany({ where: { id: { in: messageIds } }, data: { status: MessageStatus.FAILED } });
    for (const message of created) {
      message.status = MessageStatus.FAILED;
      emitToChatRooms(
        "companyNumber:messageStatusUpdate",
        { chatId, messageId: message.id, waMessageId: null, status: MessageStatus.FAILED },
        rooms,
      );
    }
  }

  const last = created[created.length - 1];
  return { ...last, messages: created };
}

/** A PENDING message older than this is considered stuck (e.g. the worker was down). */
const STUCK_PENDING_MS = 2 * 60 * 1000;

// Message ids being resent right now: a double click must not send the message twice.
const resendingMessageIds = new Set<string>();

/** Resends a FAILED company-number message from the current assignee's number. */
export async function resendChatMessage(user: any, chatId: string, messageId: string) {
  const chat = await getScopedChat(user, chatId);
  const message = await prisma.message.findFirst({
    where: { id: messageId, chatId, waNumberId: { not: null } },
    select: { id: true, direction: true, status: true, createdAt: true },
  });
  if (!message) throw new AppError("الرسالة غير موجودة", 404);
  if (message.direction !== "OUTGOING") {
    throw new AppError("لا يمكن إعادة إرسال إلا الرسائل الصادرة", 400);
  }
  if (message.status !== "FAILED" && message.status !== "PENDING") {
    throw new AppError("يمكن فقط إعادة إرسال الرسائل التي فشل إرسالها", 400);
  }
  // PENDING is normal while the worker sends it; only a stuck one may be resent.
  if (message.status === "PENDING" && Date.now() - new Date(message.createdAt).getTime() < STUCK_PENDING_MS) {
    throw new AppError("جاري إرسال هذه الرسالة بالفعل", 409);
  }
  const number = await getAssigneeNumber(chat);

  if (resendingMessageIds.has(messageId)) {
    throw new AppError("جاري إعادة إرسال هذه الرسالة بالفعل", 409);
  }
  resendingMessageIds.add(messageId);
  try {
    const result: any = await dispatchSupplierWaCommand(
      "company-number-resend-message",
      { numberId: number.id, messageId },
      { wait: true, timeoutMs: 90_000 },
    );
    return result?.message ?? null;
  } catch (err: any) {
    throw new AppError(err?.message || "فشل في إعادة إرسال الرسالة", 400);
  } finally {
    resendingMessageIds.delete(messageId);
  }
}
