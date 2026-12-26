import express from "express";
import { z } from "zod";
import { protect, authorize } from "../../middlewares/protectRoutes.js";
import { validate } from "../../middlewares/validate.js";
import { Permissions } from "../../constants/permissions.js";
import { successResponse } from "../../utils/responseHandler.js";
import { upload } from "../../utils/upload.js";
import { chatListQuerySchema as officialChatListQuerySchema } from "../whatsapp/whats.schema.js";
import {
  connectSessionBodySchema,
  createSessionBodySchema,
  updateSessionBodySchema,
} from "../supplier-whatsapp/supplier-whatsapp.schema.js";
import {
  connectNumber,
  createNumber,
  deleteNumber,
  disconnectNumber,
  getMyNumber,
  listChatMessages,
  listChats,
  listHistoryChats,
  listHistoryMessages,
  listNumbers,
  resendChatMessage,
  searchMessages,
  sendChatMessage,
  updateNumber,
} from "./company-numbers.service.js";
import {
  approveDeleteRequest,
  deleteChatMessage,
  editChatMessage,
  listDeleteRequests,
  rejectDeleteRequest,
} from "./message-actions.service.js";
import { hideCustomerPhoneInResponse } from "../../utils/customerPhoneVisibility.js";
import { markPendingInternalMessagesDelivered } from "../../services/internalMessageStatus.service.js";

const router = express.Router();
router.use(protect);
router.use(hideCustomerPhoneInResponse);

const numberIdParamsSchema = z.object({ numberId: z.string().uuid() });
const chatIdParamsSchema = z.object({ chatId: z.string().uuid() });
const companyQuerySchema = z.object({ companyId: z.string().uuid().optional() });
// Same filters as the WhatsApp Business chats list (GET /api/chats); `channel` is always WHATSAPP here.
const chatListQuerySchema = officialChatListQuerySchema;
const messageParamsSchema = z.object({ chatId: z.string().uuid(), messageId: z.string().uuid() });
const editMessageBodySchema = z.object({ content: z.string().trim().min(1).max(4096) });
const requestIdParamsSchema = z.object({ requestId: z.string().uuid() });
const deleteRequestsQuerySchema = z.object({
  status: z.enum(["PENDING", "APPROVED", "REJECTED", "EXPIRED"]).optional(),
  companyId: z.string().uuid().optional(),
});
const rejectBodySchema = z.object({ reason: z.string().trim().max(500).optional() });
const messagesQuerySchema = z.object({
  cursor: z.string().optional(),
  direction: z.enum(["older", "newer"]).optional(),
  aroundMessageId: z.string().uuid().optional(),
});
const messageSearchQuerySchema = z.object({
  q: z.string().trim().min(1, "كلمة البحث مطلوبة").max(120),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});

// ─── Numbers management (company admin) ─────────────────────────────────────

router.get(
  "/numbers",
  authorize(Permissions.MANAGE_COMPANY_WA_NUMBERS),
  validate({ query: companyQuerySchema }),
  async (req, res, next) => {
    try {
      const data = await listNumbers(req.user!, req.query.companyId as string | undefined);
      return successResponse(res, 200, "تم جلب أرقام الشركة بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/numbers",
  authorize(Permissions.MANAGE_COMPANY_WA_NUMBERS),
  validate({ body: createSessionBodySchema }),
  async (req, res, next) => {
    try {
      const data = await createNumber(req.user!, req.body);
      return successResponse(res, 201, "تم إضافة رقم الشركة بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.patch(
  "/numbers/:numberId",
  authorize(Permissions.MANAGE_COMPANY_WA_NUMBERS),
  validate({ params: numberIdParamsSchema, body: updateSessionBodySchema }),
  async (req, res, next) => {
    try {
      const data = await updateNumber(req.user!, req.params.numberId!, req.body);
      return successResponse(res, 200, "تم تحديث رقم الشركة بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.delete(
  "/numbers/:numberId",
  authorize(Permissions.MANAGE_COMPANY_WA_NUMBERS),
  validate({ params: numberIdParamsSchema }),
  async (req, res, next) => {
    try {
      const data = await deleteNumber(req.user!, req.params.numberId!);
      return successResponse(res, 200, "تم حذف رقم الشركة بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/numbers/:numberId/connect",
  authorize(Permissions.MANAGE_COMPANY_WA_NUMBERS),
  validate({ params: numberIdParamsSchema, body: connectSessionBodySchema }),
  async (req, res, next) => {
    try {
      const data = await connectNumber(req.user!, req.params.numberId!, req.body ?? {});
      return successResponse(res, 200, "تم بدء ربط رقم الشركة", data);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/numbers/:numberId/disconnect",
  authorize(Permissions.MANAGE_COMPANY_WA_NUMBERS),
  validate({ params: numberIdParamsSchema }),
  async (req, res, next) => {
    try {
      const data = await disconnectNumber(req.user!, req.params.numberId!);
      return successResponse(res, 200, "تم فصل رقم الشركة بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

// ─── Company-numbers chats screen ───────────────────────────────────────────

// The number the current user talks from (null when not linked).
router.get("/me", authorize(Permissions.READ_WHATSAPP), async (req, res, next) => {
  try {
    const data = await getMyNumber(req.user!);
    return successResponse(res, 200, undefined, data);
  } catch (err) {
    next(err);
  }
});

// The app calls this when an internal-message push reaches the phone (internet on, socket may be off):
// the notes waiting in the chats assigned to the user become DELIVERED.
router.post("/internal-messages/delivered", async (req, res, next) => {
  try {
    const updated = await markPendingInternalMessagesDelivered(req.user!.id);
    return successResponse(res, 200, undefined, { updated });
  } catch (err) {
    next(err);
  }
});

router.get(
  "/chats",
  authorize(Permissions.READ_WHATSAPP),
  validate({ query: chatListQuerySchema }),
  async (req, res, next) => {
    try {
      const data = await listChats(req.user!, req.query as any);
      return successResponse(res, 200, undefined, data);
    } catch (err) {
      next(err);
    }
  },
);

router.get(
  "/chats/:chatId/messages",
  authorize(Permissions.READ_WHATSAPP),
  validate({ params: chatIdParamsSchema, query: messagesQuerySchema }),
  async (req, res, next) => {
    try {
      const query = req.query as { cursor?: string; direction?: "older" | "newer"; aroundMessageId?: string };
      const { orderedMessages, hasNextPage, nextCursor, ...extra } = (await listChatMessages(
        req.user!,
        req.params.chatId!,
        query.cursor,
        { direction: query.direction, aroundMessageId: query.aroundMessageId },
      )) as any;
      return successResponse(res, 200, undefined, {
        orderedMessages,
        hasNextPage: hasNextPage ?? false,
        nextCursor: nextCursor ?? null,
        // aroundMessageId / direction=newer: targetMessageId, hasNewerPage, newerCursor
        ...extra,
      });
    } catch (err) {
      next(err);
    }
  },
);

// Old chats from the number's phone with people outside the CRM (read-only)
const historyChatsQuerySchema = z.object({
  numberId: z.string().uuid().optional(),
  companyId: z.string().uuid().optional(),
  search: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

router.get(
  "/history-chats",
  authorize(Permissions.READ_WHATSAPP),
  validate({ query: historyChatsQuerySchema }),
  async (req, res, next) => {
    try {
      const data = await listHistoryChats(req.user!, req.query as any);
      return successResponse(res, 200, undefined, data);
    } catch (err) {
      next(err);
    }
  },
);

router.get(
  "/history-chats/:historyChatId/messages",
  authorize(Permissions.READ_WHATSAPP),
  validate({
    params: z.object({ historyChatId: z.string().uuid() }),
    query: z.object({ cursor: z.string().optional() }),
  }),
  async (req, res, next) => {
    try {
      const data = await listHistoryMessages(
        req.user!,
        req.params.historyChatId!,
        (req.query as { cursor?: string }).cursor,
      );
      return successResponse(res, 200, undefined, data);
    } catch (err) {
      next(err);
    }
  },
);

// Search inside a chat (text + captions)
router.get(
  "/chats/:chatId/messages/search",
  authorize(Permissions.READ_WHATSAPP),
  validate({ params: chatIdParamsSchema, query: messageSearchQuerySchema }),
  async (req, res, next) => {
    try {
      const query = req.query as unknown as { q: string; cursor?: string; limit?: number };
      const data = await searchMessages(req.user!, req.params.chatId!, query.q, {
        cursor: query.cursor,
        limit: query.limit,
      });
      return successResponse(res, 200, undefined, data);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/chats/:chatId/messages",
  authorize(Permissions.READ_WRITE_WHATSAPP),
  upload.array("files"),
  validate({ params: chatIdParamsSchema }),
  async (req, res, next) => {
    try {
      const { type, content, caption, replyToMessageId, includeSenderName, showSenderName, isInternal } =
        req.body ?? {};
      const data = await sendChatMessage(req.user!, req.params.chatId!, {
        type,
        content,
        caption,
        replyToMessageId,
        includeSenderName,
        showSenderName,
        isInternal,
        files: req.files as Express.Multer.File[] | undefined,
      });
      return successResponse(res, 200, "تم إرسال الرسالة بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

// Resend a FAILED message (from the current assignee's number)
router.post(
  "/chats/:chatId/messages/:messageId/resend",
  authorize(Permissions.READ_WRITE_WHATSAPP),
  validate({ params: messageParamsSchema }),
  async (req, res, next) => {
    try {
      const data = await resendChatMessage(req.user!, req.params.chatId!, req.params.messageId!);
      return successResponse(res, 200, "تم إعادة إرسال الرسالة بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

// Edit a sent text message (sender, team leader or manager; 15 minutes)
router.patch(
  "/chats/:chatId/messages/:messageId",
  authorize(Permissions.READ_WRITE_WHATSAPP),
  validate({ params: messageParamsSchema, body: editMessageBodySchema }),
  async (req, res, next) => {
    try {
      const data = await editChatMessage(req.user!, req.params.chatId!, req.params.messageId!, req.body.content);
      return successResponse(res, 200, "تم تعديل الرسالة بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

// Delete a sent message: team leader / manager / admin right away, others through a request
router.delete(
  "/chats/:chatId/messages/:messageId",
  authorize(Permissions.READ_WRITE_WHATSAPP),
  validate({ params: messageParamsSchema }),
  async (req, res, next) => {
    try {
      const data = await deleteChatMessage(req.user!, req.params.chatId!, req.params.messageId!);
      return data.deleted
        ? successResponse(res, 200, "تم حذف الرسالة بنجاح", data)
        : successResponse(res, 202, "تم إرسال طلب الحذف للتيم ليدر للموافقة", data);
    } catch (err) {
      next(err);
    }
  },
);

// ─── Delete requests (team leader / manager approval) ───────────────────────

router.get(
  "/delete-requests",
  authorize(Permissions.READ_WHATSAPP),
  validate({ query: deleteRequestsQuerySchema }),
  async (req, res, next) => {
    try {
      const data = await listDeleteRequests(req.user!, req.query as any);
      return successResponse(res, 200, undefined, data);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/delete-requests/:requestId/approve",
  authorize(Permissions.READ_WRITE_WHATSAPP),
  validate({ params: requestIdParamsSchema }),
  async (req, res, next) => {
    try {
      const data = await approveDeleteRequest(req.user!, req.params.requestId!);
      return successResponse(res, 200, "تمت الموافقة وحذف الرسالة", data);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/delete-requests/:requestId/reject",
  authorize(Permissions.READ_WRITE_WHATSAPP),
  validate({ params: requestIdParamsSchema, body: rejectBodySchema }),
  async (req, res, next) => {
    try {
      const data = await rejectDeleteRequest(req.user!, req.params.requestId!, req.body?.reason);
      return successResponse(res, 200, "تم رفض طلب الحذف", data);
    } catch (err) {
      next(err);
    }
  },
);

export default router;
