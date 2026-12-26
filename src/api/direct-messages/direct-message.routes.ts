import express from "express";
import { z } from "zod";
import { prisma } from "../../lib/prisma.js";
import { io } from "../../socket.js";
import { protect } from "../../middlewares/protectRoutes.js";
import { validate } from "../../middlewares/validate.js";
import { upload } from "../../utils/upload.js";
import { uploadToS3 } from "../../utils/s3.js";
import { AppError } from "../../utils/appError.js";
import { successResponse } from "../../utils/responseHandler.js";
import { getUserCompanyId } from "../customers/customers.routes.js";
import { notifyDirectMessagePush } from "../../services/fcm.service.js";
import { conversationParamsSchema, messagesQuerySchema, sendMessageSchema, userParamsSchema } from "./direct-message.schema.js";

const router = express.Router();
router.use(protect);
const pair = (a: string, b: string) => [a, b].sort();
const DELETED_CONTENT = "This message was deleted";

// Deleted messages keep their row (for order/replies) but expose no content.
function serializeMessage<T extends { deletedAt?: Date | null; replyTo?: any } | null>(message: T): T {
  if (!message) return message;
  const out: any = { ...message, isDeleted: !!message.deletedAt };
  if (out.isDeleted) Object.assign(out, { content: DELETED_CONTENT, stickerUrl: null, mediaUrl: null, mediaName: null, mediaMimeType: null, mediaSize: null });
  if (message.replyTo) out.replyTo = serializeMessage(message.replyTo);
  return out;
}

async function scopedConversation(conversationId: string, userId: string, companyId: string) {
  const conversation = await prisma.directConversation.findFirst({
    where: { id: conversationId, companyId, OR: [{ userAId: userId }, { userBId: userId }] },
    include: { userA: { select: { id: true, name: true, email: true } }, userB: { select: { id: true, name: true, email: true } } },
  });
  if (!conversation) throw new AppError("Conversation not found", 404);
  return conversation;
}

// المستلم لو فاتح الشات دلوقتي (عنده سوكيت)، الرسالة تتحسب اتسلّمت فورًا
// من غير ما نستنى الفرونت ينده على /delivered
async function markDeliveredIfConnected(conversationId: string, messageId: string, recipientId: string, senderId: string) {
  try {
    const sockets = await io.in(`user:${recipientId}`).fetchSockets();
    if (!sockets.length) return;
    const deliveredAt = new Date();
    const { count } = await prisma.directMessage.updateMany({ where: { id: messageId, status: "SENT" }, data: { status: "DELIVERED", deliveredAt } });
    if (count > 0) io.to(`user:${senderId}`).emit("directMessageStatus", { conversationId, messageId, status: "DELIVERED", deliveredAt });
  } catch (error: any) {
    console.error("[direct-messages] auto-delivered failed:", error?.message || error);
  }
}

router.get("/", async (req, res) => {
  const companyId = await getUserCompanyId(req.user!);
  if (!companyId) throw new AppError("User is not associated with a company", 403);
  const conversations = await prisma.directConversation.findMany({
    where: { companyId, OR: [{ userAId: req.user!.id }, { userBId: req.user!.id }] },
    orderBy: { updatedAt: "desc" },
    include: {
      userA: { select: { id: true, name: true, email: true } }, userB: { select: { id: true, name: true, email: true } },
      messages: { orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 1, select: { id: true, content: true, kind: true, stickerUrl: true, senderId: true, createdAt: true, status: true, deliveredAt: true, readAt: true, deletedAt: true } },
      _count: { select: { messages: { where: { senderId: { not: req.user!.id }, status: { not: "READ" } } } } },
    },
  });
  return successResponse(res, 200, undefined, conversations.map((c) => ({ ...c, peer: c.userAId === req.user!.id ? c.userB : c.userA, lastMessage: serializeMessage(c.messages[0] ?? null), unreadCount: c._count.messages, _count: undefined, messages: undefined })));
});

router.post("/:userId", validate({ params: userParamsSchema }), async (req, res) => {
  const user = req.user!;
  const companyId = await getUserCompanyId(user);
  if (!companyId) throw new AppError("User is not associated with a company", 403);
  const peerId = req.params.userId!;
  if (peerId === user.id) throw new AppError("Cannot start a conversation with yourself", 400);
  const peer = await prisma.user.findFirst({ where: { id: peerId, OR: [{ companyId }, { managedCompany: { is: { id: companyId } } }] }, select: { id: true } });
  if (!peer) throw new AppError("Employee not found in your company", 404);
  const [userAId, userBId] = pair(user.id, peer.id) as [string, string];
  const conversation = await prisma.directConversation.upsert({
    where: { companyId_userAId_userBId: { companyId, userAId, userBId } },
    create: { companyId, userAId, userBId }, update: {},
    include: { userA: { select: { id: true, name: true, email: true } }, userB: { select: { id: true, name: true, email: true } } },
  });
  return successResponse(res, 200, undefined, { ...conversation, peer: conversation.userAId === user.id ? conversation.userB : conversation.userA });
});

router.get("/:conversationId/messages", validate({ params: conversationParamsSchema, query: messagesQuerySchema }), async (req, res) => {
  const companyId = await getUserCompanyId(req.user!);
  if (!companyId) throw new AppError("User is not associated with a company", 403);
  const conversation = await scopedConversation(req.params.conversationId!, req.user!.id, companyId);
  const { cursor, limit } = messagesQuerySchema.parse(req.query);
  const page = await prisma.directMessage.findMany({
    where: { conversationId: conversation.id }, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: limit + 1,
    include: { sender: { select: { id: true, name: true } }, replyTo: { select: { id: true, senderId: true, content: true, kind: true, stickerUrl: true, deletedAt: true } } },
  });
  const hasNextPage = page.length > limit;
  const messages = page.slice(0, limit).reverse();

  // أي رسالة جاية للمستلم واتجابت من الداتا بيز تبقى اتسلّمت، حتى لو الفرونت مبعتش تأكيد التسليم
  const incomingSent = messages.filter((m) => m.senderId !== req.user!.id && m.status === "SENT");
  if (incomingSent.length) {
    const deliveredAt = new Date();
    void prisma.directMessage
      .updateMany({ where: { id: { in: incomingSent.map((m) => m.id) }, status: "SENT" }, data: { status: "DELIVERED", deliveredAt } })
      .then(() => {
        for (const m of incomingSent) {
          io.to(`user:${m.senderId}`).emit("directMessageStatus", { conversationId: conversation.id, messageId: m.id, status: "DELIVERED", deliveredAt });
        }
      })
      .catch((error: any) => console.error("[direct-messages] mark delivered on fetch failed:", error?.message || error));
  }

  return successResponse(res, 200, undefined, { messages: messages.map(serializeMessage), hasNextPage, nextCursor: hasNextPage ? messages[0]?.id ?? null : null });
});

router.post("/:conversationId/messages", upload.single("file"), validate({ params: conversationParamsSchema, body: sendMessageSchema }), async (req, res) => {
  const companyId = await getUserCompanyId(req.user!);
  if (!companyId) throw new AppError("User is not associated with a company", 403);
  const conversation = await scopedConversation(req.params.conversationId!, req.user!.id, companyId);
  if (["FILE", "VOICE"].includes(req.body.kind) && !req.file) throw new AppError("Attachment file is required", 400);
  if (req.body.replyToId) {
    const reply = await prisma.directMessage.findFirst({ where: { id: req.body.replyToId, conversationId: conversation.id }, select: { id: true } });
    if (!reply) throw new AppError("Reply target not found in conversation", 404);
  }
  // لو فيه ملف، النوع لازم يبقى FILE مهما كان اللي جاي في البودي
  const kind = req.file && !["FILE", "VOICE"].includes(req.body.kind) ? "FILE" : req.body.kind;
  const mediaUrl = req.file ? await uploadToS3(req.file.buffer, req.file.originalname, req.file.mimetype) : null;
  const message = await prisma.directMessage.create({
    data: {
      conversationId: conversation.id, senderId: req.user!.id, content: req.body.content, kind,
      stickerUrl: req.body.stickerUrl ?? null, replyToId: req.body.replyToId ?? null,
      mediaUrl,
      mediaName: req.file?.originalname ?? null, mediaMimeType: req.file?.mimetype ?? null, mediaSize: req.file?.size ?? null,
    },
    include: { sender: { select: { id: true, name: true } }, replyTo: { select: { id: true, senderId: true, content: true, kind: true, stickerUrl: true, deletedAt: true } } },
  });

  const recipientId = conversation.userAId === req.user!.id ? conversation.userBId : conversation.userAId;

  // الـ emit قبل أي حاجة تانية: المستلم يستلم الرسالة فورًا، مش بعد تحديث المحادثة
  io.to(`user:${recipientId}`).emit("directMessage", { conversationId: conversation.id, message });

  // لو المستلم متصل دلوقتي، نسجل التسليم على طول
  void markDeliveredIfConnected(conversation.id, message.id, recipientId, req.user!.id);

  void notifyDirectMessagePush(recipientId, {
    conversationId: conversation.id,
    messageId: message.id,
    senderName: message.sender?.name || req.user!.name || null,
    content: req.body.content,
    kind,
    // الإشعار يعرض الاستيكر أو الصورة نفسها
    imageUrl: kind === "STICKER" ? message.stickerUrl : req.file?.mimetype.startsWith("image/") ? mediaUrl : null,
  });

  // تحديث updatedAt للمحادثة في الخلفية، مش بنستناه
  void prisma.directConversation.update({ where: { id: conversation.id }, data: { updatedAt: new Date() } }).catch((error: any) => {
    console.error("[direct-messages] Failed to touch conversation:", error?.message || error);
  });

  return successResponse(res, 201, undefined, message);
});

// The recipient calls this when the message has arrived on their client.
router.patch("/:conversationId/messages/:messageId/delivered", validate({ params: conversationParamsSchema.extend({ messageId: z.string().uuid() }) }), async (req, res) => {
  const companyId = await getUserCompanyId(req.user!);
  if (!companyId) throw new AppError("User is not associated with a company", 403);
  const conversation = await scopedConversation(req.params.conversationId!, req.user!.id, companyId);
  const message = await prisma.directMessage.findFirst({ where: { id: req.params.messageId!, conversationId: conversation.id, senderId: { not: req.user!.id } }, select: { id: true, senderId: true, status: true } });
  if (!message) throw new AppError("Message not found", 404);

  // لو الرسالة اتقرأت خلاص، مش بنرجّع الحالة لورا لـ DELIVERED
  if (message.status === "READ") {
    return successResponse(res, 200, undefined, { conversationId: conversation.id, messageId: message.id, status: "READ" });
  }

  const deliveredAt = new Date();
  const { count } = await prisma.directMessage.updateMany({ where: { id: message.id, status: "SENT" }, data: { status: "DELIVERED", deliveredAt } });
  const update = { conversationId: conversation.id, messageId: message.id, status: "DELIVERED", deliveredAt };
  // بنبعت الحدث بس لو في صف اتغير فعلاً
  if (count > 0) io.to(`user:${message.senderId}`).emit("directMessageStatus", update);
  return successResponse(res, 200, undefined, update);
});

// Only the sender can delete their own message; it stays in the thread as deleted.
router.delete("/:conversationId/messages/:messageId", validate({ params: conversationParamsSchema.extend({ messageId: z.string().uuid() }) }), async (req, res) => {
  const companyId = await getUserCompanyId(req.user!);
  if (!companyId) throw new AppError("User is not associated with a company", 403);
  const conversation = await scopedConversation(req.params.conversationId!, req.user!.id, companyId);
  const message = await prisma.directMessage.findFirst({ where: { id: req.params.messageId!, conversationId: conversation.id }, select: { id: true, senderId: true, deletedAt: true } });
  if (!message) throw new AppError("Message not found", 404);
  if (message.senderId !== req.user!.id) throw new AppError("You can only delete your own messages", 403);

  const deletedAt = message.deletedAt ?? new Date();
  const payload = { conversationId: conversation.id, messageId: message.id, deletedAt, isDeleted: true, content: DELETED_CONTENT };
  if (!message.deletedAt) {
    await prisma.directMessage.update({
      where: { id: message.id },
      data: { deletedAt, content: "", stickerUrl: null, mediaUrl: null, mediaName: null, mediaMimeType: null, mediaSize: null },
    });
    io.to(`user:${conversation.userAId}`).emit("directMessageDeleted", payload);
    io.to(`user:${conversation.userBId}`).emit("directMessageDeleted", payload);
  }

  return successResponse(res, 200, undefined, payload);
});

// Mark all incoming messages in this conversation as read when the recipient opens it.
router.patch("/:conversationId/read", validate({ params: conversationParamsSchema }), async (req, res) => {
  const companyId = await getUserCompanyId(req.user!);
  if (!companyId) throw new AppError("User is not associated with a company", 403);
  const conversation = await scopedConversation(req.params.conversationId!, req.user!.id, companyId);
  const readAt = new Date();
  const changed = await prisma.directMessage.findMany({ where: { conversationId: conversation.id, senderId: { not: req.user!.id }, status: { not: "READ" } }, select: { id: true, senderId: true } });

  if (changed.length) {
    await prisma.directMessage.updateMany({ where: { conversationId: conversation.id, senderId: { not: req.user!.id }, status: { not: "READ" } }, data: { status: "READ", readAt } });
    // deliveredAt بيتسجل بس لو فاضي، عشان مبنكتبش فوق وقت التسليم الحقيقي
    await prisma.directMessage.updateMany({ where: { conversationId: conversation.id, senderId: { not: req.user!.id }, deliveredAt: null }, data: { deliveredAt: readAt } });

    for (const senderId of new Set(changed.map((m) => m.senderId))) {
      io.to(`user:${senderId}`).emit("directMessagesRead", { conversationId: conversation.id, messageIds: changed.filter((m) => m.senderId === senderId).map((m) => m.id), readAt });
    }
  }

  return successResponse(res, 200, undefined, { conversationId: conversation.id, messageIds: changed.map((m) => m.id), readAt });
});

export default router;
