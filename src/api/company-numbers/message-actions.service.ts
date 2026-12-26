import { prisma } from "../../lib/prisma.js";
import { Roles } from "../../constants/roles.js";
import { AppError } from "../../utils/appError.js";
import { emitToChatRooms, type ChatRoomTargets } from "../../utils/chatSocket.js";
import { dispatchSupplierWaCommand } from "../../services/supplierWhatsapp/redisBridge.js";
import { getCompanyManagerIds, sendNotification } from "../../services/notification.service.js";
import { formatOutgoingText } from "../../workers/processors/sendMessage.js";
import { getScopedChat } from "./company-numbers.service.js";
import { deleteInternalMessage, editInternalMessage, isInternalMessage } from "../whatsapp/whats.servises.js";

/** WhatsApp only lets the sender edit for 15 minutes and delete for everyone for about 2 days. */
export const EDIT_WINDOW_MS = 15 * 60 * 1000;
export const DELETE_WINDOW_MS = 48 * 60 * 60 * 1000;

const DELETE_REQUESTS_LINK = "/company-numbers/delete-requests";

/** Team leaders, company managers and admins edit any message and delete without approval. */
export function isMessageReviewer(user: any): boolean {
  const role = user?.role?.name;
  return (
    role === Roles.ADMIN ||
    role === Roles.MANAGER ||
    role === Roles.TEAM_LEADER ||
    Boolean(user?.managedCompany?.id)
  );
}

function actorCompanyId(user: any): string | null {
  return user?.companyId || user?.managedCompany?.id || null;
}

function chatRooms(chat: {
  assignedTo: string | null;
  user?: { teamId: string | null; departmentId: string | null } | null;
  customer: { companyId: string };
}): ChatRoomTargets {
  return {
    assignedTo: chat.assignedTo,
    teamId: chat.user?.teamId ?? null,
    departmentId: chat.user?.departmentId ?? null,
    companyId: chat.customer.companyId,
  };
}

/** An outgoing company-number message already delivered to WhatsApp and not deleted. */
async function getSentMessage(chatId: string, messageId: string) {
  const message = await prisma.message.findFirst({
    where: { id: messageId, chatId, waNumberId: { not: null } },
    select: {
      id: true,
      type: true,
      content: true,
      senderId: true,
      senderName: true,
      direction: true,
      waMessageId: true,
      waNumberId: true,
      isDeleted: true,
      createdAt: true,
    },
  });
  if (!message) throw new AppError("الرسالة غير موجودة", 404);
  if (message.direction !== "OUTGOING") {
    throw new AppError("يمكن تعديل أو حذف رسائلنا فقط، وليس رسائل العميل", 400);
  }
  if (!message.waMessageId) {
    throw new AppError("الرسالة لم تُرسل على واتساب بعد", 400);
  }
  if (message.isDeleted) throw new AppError("الرسالة محذوفة بالفعل", 400);
  return message;
}

function isPastWindow(createdAt: Date, windowMs: number): boolean {
  return Date.now() - new Date(createdAt).getTime() > windowMs;
}

async function runWorkerCommand(
  name: "company-number-edit-message" | "company-number-delete-message",
  data: Record<string, unknown>,
) {
  try {
    const result: any = await dispatchSupplierWaCommand(name, data, { wait: true, timeoutMs: 25_000 });
    return result?.message ?? null;
  } catch (err: any) {
    throw new AppError(err?.message || "تعذر تنفيذ العملية على واتساب", 400);
  }
}

// ─── Edit ───────────────────────────────────────────────────────────────────

/** The sender, a team leader or a manager edits a sent text message, within 15 minutes. */
export async function editChatMessage(user: any, chatId: string, messageId: string, content: string) {
  await getScopedChat(user, chatId);
  // Internal messages: no WhatsApp and no time limit
  if (await isInternalMessage(chatId, messageId)) {
    return editInternalMessage(user, chatId, messageId, content);
  }
  const message = await getSentMessage(chatId, messageId);

  if (message.senderId !== user.id && !isMessageReviewer(user)) {
    throw new AppError("يمكن تعديل الرسالة لمن أرسلها أو للتيم ليدر أو المدير فقط", 403);
  }
  if (message.type !== "text") {
    throw new AppError("يمكن تعديل الرسائل النصية فقط", 400);
  }
  const trimmed = content?.trim();
  if (!trimmed) throw new AppError("محتوى الرسالة مطلوب", 400);
  if (isPastWindow(message.createdAt, EDIT_WINDOW_MS)) {
    throw new AppError("انتهت مهلة التعديل (15 دقيقة من الإرسال)", 400);
  }

  // Keep the sender-name prefix the message was sent with.
  const senderName = message.senderName?.trim();
  const hadNamePrefix = Boolean(senderName && message.content?.startsWith(`*${senderName}:*`));
  const finalContent = hadNamePrefix ? formatOutgoingText(trimmed, senderName) : trimmed;

  return runWorkerCommand("company-number-edit-message", {
    numberId: message.waNumberId,
    messageId: message.id,
    content: finalContent,
  });
}

// ─── Delete ─────────────────────────────────────────────────────────────────

/** Who gets the request: the requester's team leader, otherwise the company managers. */
async function getRequestReviewerIds(requesterId: string, companyId: string): Promise<string[]> {
  const requester = await prisma.user.findUnique({
    where: { id: requesterId },
    select: { team: { select: { leaderId: true } } },
  });
  const leaderId = requester?.team?.leaderId;
  if (leaderId && leaderId !== requesterId) return [leaderId];
  return getCompanyManagerIds(companyId);
}

async function canReviewRequest(user: any, request: { companyId: string; requestedBy: { teamId: string | null } }) {
  const role = user?.role?.name;
  if (role === Roles.ADMIN) return true;
  if (actorCompanyId(user) !== request.companyId) return false;
  if (role === Roles.MANAGER || user?.managedCompany?.id) return true;
  if (role === Roles.TEAM_LEADER && user?.ledTeam?.id && user.ledTeam.id === request.requestedBy.teamId) {
    return true;
  }
  const managerIds = await getCompanyManagerIds(request.companyId);
  return managerIds.includes(user.id);
}

/**
 * Team leaders, managers and admins delete right away. Anyone else sends a request that
 * their team leader (or a company manager) has to approve.
 */
export async function deleteChatMessage(user: any, chatId: string, messageId: string) {
  const chat = await getScopedChat(user, chatId);
  // Internal messages: no WhatsApp, no time limit, no approval
  if (await isInternalMessage(chatId, messageId)) {
    const deleted = await deleteInternalMessage(user, chatId, messageId);
    return { deleted: true, message: deleted, request: null };
  }
  const message = await getSentMessage(chatId, messageId);

  if (isPastWindow(message.createdAt, DELETE_WINDOW_MS)) {
    throw new AppError("انتهت مهلة الحذف من واتساب (يومين من الإرسال)، لا يمكن حذف الرسالة", 400);
  }

  if (isMessageReviewer(user)) {
    const deleted = await runWorkerCommand("company-number-delete-message", {
      numberId: message.waNumberId,
      messageId: message.id,
      deletedById: user.id,
    });
    return { deleted: true, message: deleted, request: null };
  }

  if (message.senderId !== user.id && chat.assignedTo !== user.id) {
    throw new AppError("غير مصرح لك بطلب حذف هذه الرسالة", 403);
  }
  const pending = await prisma.messageDeleteRequest.findFirst({
    where: { messageId: message.id, status: "PENDING" },
    select: { id: true },
  });
  if (pending) throw new AppError("يوجد طلب حذف قيد المراجعة لهذه الرسالة", 409);

  const companyId = chat.customer.companyId;
  const request = await prisma.messageDeleteRequest.create({
    data: { messageId: message.id, chatId, companyId, requestedById: user.id },
  });

  const reviewerIds = await getRequestReviewerIds(user.id, companyId);
  const customerName = chat.customer.name || "عميل";
  await Promise.all(
    reviewerIds.map((reviewerId) =>
      sendNotification({
        userId: reviewerId,
        title: "طلب حذف رسالة",
        message: `${user.name || "موظف"} يطلب حذف رسالة في محادثة ${customerName}`,
        type: "MESSAGE_DELETE_REQUEST",
        link: DELETE_REQUESTS_LINK,
      }),
    ),
  );
  emitToChatRooms(
    "companyNumber:deleteRequestUpdated",
    { chatId, messageId: message.id, requestId: request.id, status: request.status },
    { ...chatRooms(chat), senderId: user.id },
  );

  return { deleted: false, message: null, request };
}

const requestInclude = {
  requestedBy: { select: { id: true, name: true, teamId: true } },
  reviewer: { select: { id: true, name: true } },
  message: {
    select: {
      id: true,
      chatId: true,
      type: true,
      content: true,
      caption: true,
      createdAt: true,
      waNumberId: true,
      isDeleted: true,
      chat: {
        select: {
          assignedTo: true,
          user: { select: { teamId: true, departmentId: true } },
          customer: { select: { companyId: true, name: true, phone: true } },
        },
      },
    },
  },
} as const;

/**
 * Requests the user can review (team leader: their team; manager: their company; admin: all),
 * or, for anyone else, the requests they sent.
 */
export async function listDeleteRequests(
  user: any,
  query: { status?: "PENDING" | "APPROVED" | "REJECTED" | "EXPIRED" | undefined; companyId?: string | undefined },
) {
  const role = user?.role?.name;
  const where: any = { ...(query.status ? { status: query.status } : {}) };

  if (role === Roles.ADMIN) {
    if (query.companyId) where.companyId = query.companyId;
  } else if (role === Roles.MANAGER || user?.managedCompany?.id) {
    where.companyId = actorCompanyId(user);
  } else if (role === Roles.TEAM_LEADER && user?.ledTeam?.id) {
    where.companyId = actorCompanyId(user);
    where.requestedBy = { teamId: user.ledTeam.id };
  } else {
    where.requestedById = user.id;
  }

  return prisma.messageDeleteRequest.findMany({
    where,
    include: requestInclude,
    orderBy: { createdAt: "desc" },
    take: 200,
  });
}

async function getReviewableRequest(user: any, requestId: string) {
  const request = await prisma.messageDeleteRequest.findUnique({
    where: { id: requestId },
    include: requestInclude,
  });
  if (!request) throw new AppError("طلب الحذف غير موجود", 404);
  if (!(await canReviewRequest(user, request))) {
    throw new AppError("غير مصرح لك بمراجعة هذا الطلب", 403);
  }
  if (request.status !== "PENDING") {
    throw new AppError("تمت مراجعة هذا الطلب بالفعل", 409);
  }
  return request;
}

async function resolveRequest(
  request: Awaited<ReturnType<typeof getReviewableRequest>>,
  reviewerId: string,
  status: "APPROVED" | "REJECTED" | "EXPIRED",
  rejectReason?: string | null,
) {
  const updated = await prisma.messageDeleteRequest.update({
    where: { id: request.id },
    data: { status, reviewerId, reviewedAt: new Date(), rejectReason: rejectReason ?? null },
    include: requestInclude,
  });

  const customerName = request.message.chat.customer.name || "عميل";
  const texts = {
    APPROVED: { title: "تمت الموافقة على حذف الرسالة", message: `تم حذف رسالتك في محادثة ${customerName}` },
    REJECTED: {
      title: "تم رفض طلب حذف الرسالة",
      message: `تم رفض حذف رسالتك في محادثة ${customerName}${rejectReason ? `: ${rejectReason}` : ""}`,
    },
    EXPIRED: {
      title: "لم يتم حذف الرسالة",
      message: `انتهت مهلة الحذف من واتساب لرسالتك في محادثة ${customerName}، لم يتم حذفها`,
    },
  }[status];
  await sendNotification({
    userId: request.requestedById,
    ...texts,
    type: `MESSAGE_DELETE_${status}`,
    link: DELETE_REQUESTS_LINK,
  });

  emitToChatRooms(
    "companyNumber:deleteRequestUpdated",
    { chatId: request.chatId, messageId: request.messageId, requestId: request.id, status },
    { ...chatRooms(request.message.chat), senderId: request.requestedById },
  );
  return updated;
}

/** Approve: the message is deleted for the customer and marked deleted in the CRM. */
export async function approveDeleteRequest(user: any, requestId: string) {
  const request = await getReviewableRequest(user, requestId);

  if (request.message.isDeleted) {
    return resolveRequest(request, user.id, "APPROVED");
  }
  // Too late for WhatsApp: nothing is deleted, here or for the customer.
  if (isPastWindow(request.message.createdAt, DELETE_WINDOW_MS)) {
    await resolveRequest(request, user.id, "EXPIRED");
    throw new AppError("انتهت مهلة الحذف من واتساب (يومين من الإرسال)، لم يتم حذف الرسالة", 400);
  }

  await runWorkerCommand("company-number-delete-message", {
    numberId: request.message.waNumberId,
    messageId: request.messageId,
    deletedById: request.requestedById,
  });
  return resolveRequest(request, user.id, "APPROVED");
}

export async function rejectDeleteRequest(user: any, requestId: string, reason?: string) {
  const request = await getReviewableRequest(user, requestId);
  return resolveRequest(request, user.id, "REJECTED", reason?.trim() || null);
}
