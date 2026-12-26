import express, { type NextFunction, type Request } from "express";
import { authorize, protect } from "../../middlewares/protectRoutes.js";
import {
  addChatName,
  assignChat,
  createChat,
  createCustomer,
  deleteChat,
  getAllChats,
  getChatByCustomer,
  getChatById,
  getChatCustomerDetails,
  updateCustomerProfile,
  getChatMessages,
  chatSearchWhere,
  searchChatMessages,
  getCustomerByPhone,
  updateCustomerName,
  resendChatMessage,
  reactToChatMessage,
  computeChatWindowStatus,
  computeFreeEntryPointWindow,
  computeCustomerActivity,
  setChatArchiveStatus,
  WINDOW_DURATION_MS,
  sendInternalMessageIfRequested,
  editInternalMessage,
  deleteInternalMessage,
} from "./whats.servises.js";
import { uploadToS3 } from "../../utils/s3.js";
import { assertBroadcastTemplate } from "../../utils/broadcastWindow.js";
import { buildTemplateMessage, templateParamsSchema } from "../../utils/whatsappTemplate.js";
import { validate } from "../../middlewares/validate.js";
import {
  assignChatBodySchema,
  chatMessageQuerySchema,
  chatMessageSearchQuerySchema,
  chatListQuerySchema,
  createChatSchema,
  deleteChatParamsSchema,
  nameChatBodySchema,
  sendMessageParamsSchema,
  messageParamsSchema,
  reactMessageBodySchema,
  editInternalMessageBodySchema,
} from "./whats.schema.js";
import { Permissions } from "../../constants/permissions.js";
import { Roles } from "../../constants/roles.js";
import { getDepartmentUserIds } from "../../utils/scope.js";
import { AppError } from "../../utils/appError.js";
import { successResponse, errorResponse } from "../../utils/responseHandler.js";
import { normalizePhoneNumber } from "../../utils/normalizePhone.js";
import { prisma } from "../../lib/prisma.js";
import { upload } from "../../utils/upload.js";
import { messageQueue, broadcastQueue } from "../../queues/message.queue.js";
import { connection, queuePrefix } from "../../lib/redis.js";
import { QueueEvents } from "bullmq";
import { WINDOW_CLOSED_MESSAGE } from "../../constants/whatsapp.js";
import { getUserCompanyId } from "../customers/customers.routes.js";
import { buildChatScopeWhere } from "./chatScope.js";
import { buildChatAssigneeFilter, buildChatDealFilter } from "./chatFilters.js";
import { canViewCustomerPhone, hideCustomerPhoneInResponse } from "../../utils/customerPhoneVisibility.js";

const router = express.Router();
router.use(hideCustomerPhoneInResponse);

// Shared with the company-numbers screen
export { buildChatDealFilter } from "./chatFilters.js";

function assertChatCompanyAccess(chat: any, user: any) {
  if (user?.role?.name === Roles.ADMIN) return;
  const actorCompanyId = user?.companyId || user?.managedCompany?.id || null;
  const chatCompanyId = chat?.customer?.companyId ?? null;
  if (!actorCompanyId || (chatCompanyId && chatCompanyId !== actorCompanyId)) {
    throw new AppError("غير مصرح لك بالوصول لمحادثة لا تنتمي لشركتك", 403);
  }
}

// find or create chat by customer phone. Called by front end when sales opens a chat with customer.
// Response: { chat }
// POST /chats
router.post(
  "/",
  protect,
  authorize(Permissions.READ_WRITE_WHATSAPP),
  validate({ body: createChatSchema }),
  async (req, res, next) => {
    const { phone, name } = req.body;

    const customizedPhone = normalizePhoneNumber(phone);

    const companyId = await getUserCompanyId(req.user);

    if (!companyId) {
      throw new AppError("المستخدم غير مرتبط بشركة", 400);
    }

    let customer = await getCustomerByPhone(companyId, customizedPhone);

    if (customer) {
      await updateCustomerName(companyId, name, customizedPhone);
    } else {
      customer = await createCustomer(companyId, name, customizedPhone);
    }

    let chat = await getChatByCustomer(customer.id);

    // Create chat if not exists
    if (!chat) {
      if (!req.user || !req.user.id) {
        throw new AppError("غير مصرح به", 401);
      }

      chat = await createChat(req.user.id, customer.id);
    }

    return successResponse(res, 201, undefined, chat);
  },
);

// list chats, Admin sees all, sales sees assigned ones.
// GET /api/chats

router.get(
  "/",
  protect,
  authorize(Permissions.READ_WHATSAPP),
  validate({ query: chatListQuerySchema }),
  async (req: any, res: any, next: any) => {
    const user = req.user;
    const scope = await buildChatScopeWhere(user, { screen: "official" });
    let whereClause: any = scope.whereClause;
    const isGlobalAdmin = scope.isGlobalAdmin;

    const andConditions: any[] = [
      whereClause,
      { isArchived: req.query.isArchived ?? false },
    ];

    if (isGlobalAdmin && req.query.companyId) {
      andConditions.push({ customer: { companyId: req.query.companyId } });
    }

    if (req.query.channel) {
      andConditions.push({ channel: req.query.channel });
    }

    if (req.query.isOpen !== undefined) {
      const windowCutoff = new Date(Date.now() - WINDOW_DURATION_MS);
      if (req.query.isOpen) {
        andConditions.push({ lastCustomerMessageAt: { gt: windowCutoff } });
      } else {
        andConditions.push({
          OR: [
            { lastCustomerMessageAt: null },
            { lastCustomerMessageAt: { lte: windowCutoff } },
          ],
        });
      }
    }

    if (typeof req.query.search === "string" && req.query.search.trim()) {
      andConditions.push(
        chatSearchWhere(req.query.search.trim(), "official", { includePhone: canViewCustomerPhone(user) }),
      );
    }

    const dealFilter = buildChatDealFilter(req.query);
    if (dealFilter) {
      andConditions.push(dealFilter);
    }

    const assigneeFilter = buildChatAssigneeFilter(req.query);
    if (assigneeFilter) {
      andConditions.push(assigneeFilter);
    }

    whereClause = { AND: andConditions };

    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 100;
    const chats = await getAllChats(whereClause, { page, limit });

    chats.sort((a, b) => {
      const aDate =
        a.messages?.[0]?.createdAt?.getTime() ?? a.createdAt?.getTime() ?? 0;
      const bDate =
        b.messages?.[0]?.createdAt?.getTime() ?? b.createdAt?.getTime() ?? 0;
      return bDate - aDate;
    });

    return successResponse(res, 200, undefined, chats);
  },
);

// get messages for a chat
// GET /api/chats/:chatId/messages

router.get(
  "/:chatId/messages",
  protect,
  authorize(Permissions.READ_WHATSAPP),
  validate({ params: sendMessageParamsSchema, query: chatMessageQuerySchema }),
  async (
    req: Request<{ chatId: string }, {}, {}, { cursor?: string; direction?: "older" | "newer"; aroundMessageId?: string }>,
    res,
    next,
  ) => {
    const { chatId } = req.params;
    const { cursor, direction, aroundMessageId } = req.query;

    if (!chatId) {
      throw new AppError("معرف المحادثة مطلوب", 400);
    }

    const [chat, messagesResult] = await Promise.all([
      prisma.chat.findUnique({
        where: { id: chatId },
        include: { customer: { select: { companyId: true } } },
      }),
      getChatMessages(chatId, cursor, "official", { direction, aroundMessageId }),
    ]);
    if (!chat) {
      return errorResponse(res, 404, "المحادثة غير موجودة");
    }
    const msgActorCompanyId = req.user?.companyId || req.user?.managedCompany?.id || null;
    if (
      req.user?.role?.name !== Roles.ADMIN &&
      (!msgActorCompanyId ||
        ((chat as any).customer?.companyId &&
          (chat as any).customer.companyId !== msgActorCompanyId))
    ) {
      return errorResponse(res, 403, "غير مصرح لك بالوصول لمحادثة لا تنتمي لشركتك");
    }

    const { orderedMessages, hasNextPage, nextCursor, ...extra } = messagesResult as any;
    const windowStatus = computeChatWindowStatus(chat);
    const freeEntryPointWindow = computeFreeEntryPointWindow(chat);
    const customerActivity = computeCustomerActivity(chat.lastActiveAt);

    const data = {
      orderedMessages,
      hasNextPage: hasNextPage ?? false,
      nextCursor: nextCursor ?? null,
      // aroundMessageId / direction=newer: targetMessageId, hasNewerPage, newerCursor
      ...extra,
      windowStatus,
      freeEntryPointWindow,
      customerActivity,
    };

    return successResponse(res, 200, undefined, data);
  },
);

// search inside a chat (text + captions)
// GET /api/chats/:chatId/messages/search?q=

router.get(
  "/:chatId/messages/search",
  protect,
  authorize(Permissions.READ_WHATSAPP),
  validate({ params: sendMessageParamsSchema, query: chatMessageSearchQuerySchema }),
  async (req: any, res: any) => {
    const { chatId } = req.params;
    const chat = await prisma.chat.findUnique({
      where: { id: chatId },
      select: { customer: { select: { companyId: true } } },
    });
    if (!chat) {
      return errorResponse(res, 404, "المحادثة غير موجودة");
    }
    const actorCompanyId = req.user?.companyId || req.user?.managedCompany?.id || null;
    if (
      req.user?.role?.name !== Roles.ADMIN &&
      (!actorCompanyId ||
        (chat.customer?.companyId && chat.customer.companyId !== actorCompanyId))
    ) {
      return errorResponse(res, 403, "غير مصرح لك بالوصول لمحادثة لا تنتمي لشركتك");
    }
    const data = await searchChatMessages(chatId, req.query.q, "official", {
      cursor: req.query.cursor,
      limit: req.query.limit,
    });
    return successResponse(res, 200, undefined, data);
  },
);

// sales send message to a caht
// POST /api/chats/:chatId/messages

function inferTypeFromMime(mimetype: string): string {
  if (mimetype.startsWith("image/")) return "image";
  if (mimetype.startsWith("video/")) return "video";
  if (mimetype.startsWith("audio/")) return "audio";
  return "document";
}

let sharedMessageQueueEvents: QueueEvents | null = null;
function getMessageQueueEvents(): QueueEvents {
  if (!sharedMessageQueueEvents) {
    sharedMessageQueueEvents = new QueueEvents("messages", { connection, prefix: queuePrefix });
  }
  return sharedMessageQueueEvents;
}

/** Thrown when the job is still running at timeout: the message may still go out. */
export class SendStillPendingError extends Error {
  constructor() {
    super("SEND_PENDING");
  }
}

const TEXT_SEND_WAIT_MS = 25_000;
const MEDIA_SEND_WAIT_MS = 90_000;

function parseReturnValue(returnvalue: unknown) {
  if (!returnvalue) return undefined;
  return typeof returnvalue === "string" ? JSON.parse(returnvalue) : returnvalue;
}

// Create (and connect) the listener at startup, not on the first send: a listener
// created lazily can subscribe after a fast job already finished.
if (process.env.NODE_ENV !== "test") {
  const qe = getMessageQueueEvents();
  void qe.waitUntilReady?.().catch((err) =>
    console.error("[whats.routes] QueueEvents not ready:", err?.message || err),
  );
}

async function waitForJobResult(jobId: string, timeoutMs = TEXT_SEND_WAIT_MS): Promise<any> {
  const events = getMessageQueueEvents();
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      settled = true;
      clearTimeout(timer);
      if (typeof events.off === "function") {
        events.off("completed", onCompleted);
        events.off("failed", onFailed);
      } else if (typeof events.removeListener === "function") {
        events.removeListener("completed", onCompleted);
        events.removeListener("failed", onFailed);
      }
    };

    const onCompleted = ({ jobId: id, returnvalue }: { jobId: string; returnvalue: string }) => {
      if (id === jobId && !settled) {
        cleanup();
        resolve(parseReturnValue(returnvalue));
      }
    };

    const onFailed = ({ jobId: id, failedReason }: { jobId: string; failedReason: string }) => {
      if (id === jobId && !settled) {
        cleanup();
        reject(new AppError(failedReason || "فشل إرسال الرسالة", 500));
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      cleanup();
      reject(new SendStillPendingError());
    }, timeoutMs);

    events.on("completed", onCompleted);
    events.on("failed", onFailed);

    // The job may have finished before the listeners were attached: check its state once.
    if (typeof (messageQueue as any).getJob === "function") {
      void (async () => {
        try {
          const job = await messageQueue.getJob(jobId);
          if (!job || settled) return;
          const state = await job.getState();
          if (settled) return;
          if (state === "completed") {
            cleanup();
            resolve(parseReturnValue(job.returnvalue));
          } else if (state === "failed") {
            cleanup();
            reject(new AppError(job.failedReason || "فشل إرسال الرسالة", 500));
          }
        } catch {
          // fall back to the event listeners / timeout
        }
      })();
    }
  });
}

// validate({params: sendMessageParamsSchema, body: sendMessageBodySchema })
router.post(
  "/:chatId/messages",
  protect,
  authorize(Permissions.READ_WRITE_WHATSAPP),
  upload.array("files"),
  async (req, res, next) => {
    const { chatId } = req.params;
    if (!chatId) {
      return errorResponse(res, 400, "معرف المحادثة مطلوب");
    }
    let {
      content,
      type = "text",
      templateName,
      languageCode,
      caption,
      lat,
      long,
      contacts,
      includeSenderName,
      showSenderName,
      replyToMessageId,
    } = req.body;
    let files = req.files as Express.Multer.File[] | undefined;
    const user = req.user;
    try {
      const chat = await prisma.chat.findUnique({ where: { id: chatId }, include: { customer: { select: { companyId: true } } } });
      if (!chat) {
        return errorResponse(res, 404, "المحادثة غير موجودة");
      }
      assertChatCompanyAccess(chat, req.user);

      // Internal message: saved for the team only, never sent to the customer.
      // A reply to an internal message stays internal, whoever writes it.
      const internalMessage = await sendInternalMessageIfRequested(user, chatId, {
        isInternal: req.body.isInternal,
        content,
        caption,
        files,
        replyToMessageId,
      });
      if (internalMessage) {
        return successResponse(res, 200, "تم إرسال الرسالة الداخلية بنجاح", internalMessage);
      }

      if (files?.[0]) {
        if (type === "sticker" || files[0].mimetype === "image/webp") {
          type = "sticker";
        } else {
          type = inferTypeFromMime(files[0].mimetype);
        }
      }

      const windowStatus = computeChatWindowStatus(chat);

      if (!windowStatus.isOpen && type !== "template") {
        return res.status(400).json({
          success: false,
          code: "WINDOW_CLOSED",
          message:
            "نافذة الـ 24 ساعة منتهية، لا يمكنك إرسال رسائل عادية. يرجى إرسال رسالة قالب (Template).",
          data: {
            windowStatus,
          },
        });
      }

      if (type === "template" && !content && !templateName) {
        return errorResponse(res, 400, "اسم القالب مطلوب لإرسال رسالة قالب");
      }

      let builtTemplate: ReturnType<typeof buildTemplateMessage> | undefined;
      if (type === "template") {
        const templateCompanyId = (chat as any).customer?.companyId;
        if (!templateCompanyId) return errorResponse(res, 400, "لا يمكن إرسال قالب دون شركة مرتبطة بالمحادثة");
        const approved = await prisma.whatsAppTemplate.findFirst({
          where: { companyId: templateCompanyId, name: templateName || content, language: req.body.languageCode || "en_US", status: "APPROVED" },
          select: { components: true },
        });
        if (!approved) return errorResponse(res, 400, "لا يمكن إرسال قالب غير معتمد أو غير تابع لشركتك");
        builtTemplate = buildTemplateMessage(
          { name: templateName || content, language: languageCode || "en_US", components: approved.components },
          templateParamsSchema.parse(req.body),
        );
      }

      const shouldIncludeSenderName =
        includeSenderName !== undefined
          ? includeSenderName === true || includeSenderName === "true"
          : showSenderName !== undefined
            ? showSenderName === true || showSenderName === "true"
            : Boolean((user as any)?.showNameInMessages);

      if (type === "text" && !content) {
        return errorResponse(res, 400, "محتوى الرسالة مطلوب للنص");
      }

      let parsedContacts: any[] | undefined;
      if (contacts) {
        if (typeof contacts === "string") {
          try {
            parsedContacts = JSON.parse(contacts);
          } catch {
            return errorResponse(res, 400, "تنسيق جهات الاتصال غير صالح");
          }
        } else if (Array.isArray(contacts)) {
          parsedContacts = contacts;
        } else {
          return errorResponse(res, 400, "تنسيق جهات الاتصال غير صالح");
        }
        if (!Array.isArray(parsedContacts) || parsedContacts.length === 0) {
          return errorResponse(res, 400, "جهات الاتصال مطلوبة");
        }
      }

      const filesBase64 = files?.map((f) => ({
        originalname: f.originalname,
        mimetype: f.mimetype,
        buffer: f.buffer.toString("base64"),
      }));

      const job = await messageQueue.add("send-message", {
        user,
        chatId,
        content: builtTemplate?.renderedText || content || templateName,
        type,
        ...(builtTemplate ? { templateComponents: builtTemplate.payload.components } : {}),
        ...(builtTemplate?.renderedText ? { renderedTemplateText: builtTemplate.renderedText } : {}),
        templateName: templateName || content,
        languageCode: languageCode || "en_US",
        files: filesBase64,
        caption,
        lat,
        long,
        contacts: parsedContacts,
        assignedTo: chat.assignedTo,
        includeSenderName: shouldIncludeSenderName,
        replyToMessageId,
      });

      let jobResult: any;
      try {
        jobResult = await waitForJobResult(
          job.id!,
          filesBase64?.length ? MEDIA_SEND_WAIT_MS : TEXT_SEND_WAIT_MS,
        );
      } catch (waitErr: any) {
        if (waitErr instanceof SendStillPendingError) {
          // Still being sent: the message reaches the UI through the "newMessage"
          // socket event. Do not report an error, or the agent will send it twice.
          return res.status(202).json({
            success: true,
            code: "SEND_PENDING",
            message: "جاري إرسال الرسالة، ستظهر في المحادثة فور إرسالها",
            data: null,
          });
        }
        if (waitErr?.message === WINDOW_CLOSED_MESSAGE) {
          return res.status(400).json({
            success: false,
            code: "WINDOW_CLOSED",
            message: WINDOW_CLOSED_MESSAGE,
            data: { windowStatus: { ...windowStatus, isOpen: false } },
          });
        }
        throw waitErr;
      }

      return successResponse(
        res,
        200,
        "تم إرسال الرسالة بنجاح",
        jobResult?.payload?.message || jobResult?.message,
      );
    } catch (err: any) {
      return next(err);
    }
  },
);

// Edit an internal message (its author, or SEND_INTERNAL_MESSAGE)
// PATCH /api/chats/:chatId/messages/:messageId
router.patch(
  "/:chatId/messages/:messageId",
  protect,
  authorize(Permissions.READ_WRITE_WHATSAPP),
  validate({ params: messageParamsSchema, body: editInternalMessageBodySchema }),
  async (req: Request<{ chatId: string; messageId: string }>, res, next) => {
    try {
      const { chatId, messageId } = req.params;
      const chat = await prisma.chat.findUnique({
        where: { id: chatId },
        include: { customer: { select: { companyId: true } } },
      });
      if (!chat) return errorResponse(res, 404, "المحادثة غير موجودة");
      assertChatCompanyAccess(chat, req.user);
      const message = await editInternalMessage(req.user, chatId, messageId, req.body.content);
      return successResponse(res, 200, "تم تعديل الرسالة بنجاح", message);
    } catch (err) {
      return next(err);
    }
  },
);

// Delete an internal message (its author, or SEND_INTERNAL_MESSAGE)
// DELETE /api/chats/:chatId/messages/:messageId
router.delete(
  "/:chatId/messages/:messageId",
  protect,
  authorize(Permissions.READ_WRITE_WHATSAPP),
  validate({ params: messageParamsSchema }),
  async (req: Request<{ chatId: string; messageId: string }>, res, next) => {
    try {
      const { chatId, messageId } = req.params;
      const chat = await prisma.chat.findUnique({
        where: { id: chatId },
        include: { customer: { select: { companyId: true } } },
      });
      if (!chat) return errorResponse(res, 404, "المحادثة غير موجودة");
      assertChatCompanyAccess(chat, req.user);
      const message = await deleteInternalMessage(req.user, chatId, messageId);
      return successResponse(res, 200, "تم حذف الرسالة بنجاح", message);
    } catch (err) {
      return next(err);
    }
  },
);

// Resend a failed message
// POST /api/chats/:chatId/messages/:messageId/resend
router.post(
  "/:chatId/messages/:messageId/resend",
  protect,
  authorize(Permissions.READ_WRITE_WHATSAPP),
  validate({ params: messageParamsSchema }),
  async (req: Request<{ chatId: string; messageId: string }>, res, next) => {
    try {
      const { chatId, messageId } = req.params;
      const chat = await prisma.chat.findUnique({
        where: { id: chatId },
        include: { customer: { select: { companyId: true } } },
      });
      if (!chat) {
        return errorResponse(res, 404, "المحادثة غير موجودة");
      }
      assertChatCompanyAccess(chat, req.user);

      const message = await resendChatMessage(chatId, messageId, req.user);

      return successResponse(res, 200, "تم إعادة إرسال الرسالة بنجاح", message);
    } catch (err) {
      return next(err);
    }
  },
);

// React to a message
// POST /api/chats/:chatId/messages/:messageId/reaction
router.post(
  "/:chatId/messages/:messageId/reaction",
  protect,
  authorize(Permissions.READ_WRITE_WHATSAPP),
  validate({ params: messageParamsSchema, body: reactMessageBodySchema }),
  async (
    req: Request<{ chatId: string; messageId: string }, {}, { emoji: string }>,
    res,
    next,
  ) => {
    try {
      const { chatId, messageId } = req.params;
      const { emoji } = req.body;
      const chat = await prisma.chat.findUnique({
        where: { id: chatId },
        include: { customer: { select: { companyId: true } } },
      });
      if (!chat) {
        return errorResponse(res, 404, "المحادثة غير موجودة");
      }
      assertChatCompanyAccess(chat, req.user);

      const result = await reactToChatMessage(
        chatId,
        messageId,
        req.user,
        emoji,
      );

      return successResponse(
        res,
        200,
        emoji ? "تم إضافة التفاعل بنجاح" : "تمت إزالة التفاعل بنجاح",
        result,
      );
    } catch (err) {
      return next(err);
    }
  },
);

router.delete(
  "/:chatId",
  protect,
  authorize(Permissions.DELETE_CHAT),
  validate({ params: deleteChatParamsSchema }),
  async (req: Request<{ chatId: string }>, res, next) => {
    try {
      const { chatId } = req.params;

      const chat = await getChatById(chatId);

      if (!chat) throw new AppError("المحادثة غير موجودة", 404);
      assertChatCompanyAccess(chat, req.user);

      await deleteChat(chatId);

      return successResponse(res, 204, "تم حذف المحادثة بنجاح", undefined);
    } catch (err) {
      return next(err);
    }
  },
);

// Archive a chat manually
// PATCH /api/chats/:chatId/archive
router.patch(
  "/:chatId/archive",
  protect,
  authorize(Permissions.ARCHIVE_CHAT),
  validate({ params: sendMessageParamsSchema }),
  async (req: Request<{ chatId: string }>, res, next) => {
    try {
      const { chatId } = req.params;
      const chat = await getChatById(chatId);
      if (!chat) {
        throw new AppError("المحادثة غير موجودة", 404);
      }
      assertChatCompanyAccess(chat, req.user);

      const updatedChat = await setChatArchiveStatus(chatId, true);
      return successResponse(res, 200, "تم أرشفة المحادثة بنجاح", updatedChat);
    } catch (err) {
      return next(err);
    }
  },
);

// Unarchive a chat manually
// PATCH /api/chats/:chatId/unarchive
router.patch(
  "/:chatId/unarchive",
  protect,
  authorize(Permissions.UNARCHIVE_CHAT),
  validate({ params: sendMessageParamsSchema }),
  async (req: Request<{ chatId: string }>, res, next) => {
    try {
      const { chatId } = req.params;
      const chat = await getChatById(chatId);
      if (!chat) {
        throw new AppError("المحادثة غير موجودة", 404);
      }
      assertChatCompanyAccess(chat, req.user);

      const updatedChat = await setChatArchiveStatus(chatId, false);
      return successResponse(res, 200, "تم إلغاء أرشفة المحادثة بنجاح", updatedChat);
    } catch (err) {
      return next(err);
    }
  },
);

// assign a chat to another user
router.post(
  "/assign/:chatId",
  protect,
  authorize(Permissions.ASSIGN_CHAT),
  validate({ params: sendMessageParamsSchema, body: assignChatBodySchema }),
  async (req: Request<{ chatId: string }>, res, next) => {
    const { chatId } = req.params;
    const { userId } = req.body;

    const chat = await getChatById(chatId);

    if (!chat) {
      throw new AppError("المحادثة غير موجودة", 404);
    }
    assertChatCompanyAccess(chat, req.user);

    const targetUser = await prisma.user.findUnique({
      where: { id: userId },
      include: { role: true },
    });
    if (!targetUser) {
      throw new AppError("المستخدم غير موجود", 404);
    }
    const actorCompanyId = req.user?.companyId || req.user?.managedCompany?.id || null;
    if (
      req.user?.role?.name !== Roles.ADMIN &&
      actorCompanyId &&
      targetUser.companyId &&
      targetUser.companyId !== actorCompanyId
    ) {
      throw new AppError("غير مسموح بتعيين المحادثة لمستخدم من شركة أخرى", 403);
    }
    if (!targetUser.role || !targetUser.role.permissions.includes(Permissions.READ_WRITE_WHATSAPP)) {
      throw new AppError("لا يمكن تعيين المحادثة لمستخدم ليس لديه صلاحية القراءة والكتابة", 400);
    }

    const updatedChat = await assignChat(chatId, userId);
    return successResponse(
      res,
      200,
      "تم تعيين المحادثة للمستخدم الجديد بنجاح",
      updatedChat,
    );
  },
);

// GET customer profile card for a specific chat
router.get(
  "/:chatId/customer",
  protect,
  authorize(Permissions.READ_WHATSAPP),
  validate({ params: sendMessageParamsSchema }),
  async (req: any, res, next) => {
    const { chatId } = req.params;
    const chat = await prisma.chat.findUnique({
      where: { id: chatId },
      select: { customer: { select: { companyId: true } } },
    });
    if (!chat) {
      return errorResponse(res, 404, "المحادثة أو العميل غير موجود");
    }
    assertChatCompanyAccess(chat, req.user);
    const customerDetails = await getChatCustomerDetails(chatId);
    if (!customerDetails) {
      return errorResponse(res, 404, "المحادثة أو العميل غير موجود");
    }
    return successResponse(res, 200, undefined, customerDetails);
  }
);

// PATCH customer profile from chat screen
router.patch(
  "/:chatId/customer",
  protect,
  authorize(Permissions.READ_WRITE_WHATSAPP),
  upload.single("avatar"),
  validate({ params: sendMessageParamsSchema }),
  async (req: any, res, next) => {
    const { chatId } = req.params;
    const chat = await prisma.chat.findUnique({
      where: { id: chatId },
      select: { customerId: true, customer: { select: { companyId: true } } },
    });
    if (!chat || !chat.customerId) {
      return errorResponse(res, 404, "المحادثة غير موجودة");
    }
    assertChatCompanyAccess(chat, req.user);

    const { name, email, notes } = req.body;
    let avatarUrl = req.body.avatarUrl;

    if (req.file) {
      avatarUrl = await uploadToS3(req.file.buffer, req.file.originalname, req.file.mimetype);
    }

    const updated = await updateCustomerProfile(chat.customerId, {
      name,
      email,
      notes,
      avatarUrl,
    });

    return successResponse(res, 200, "تم تحديث بيانات العميل بنجاح", updated);
  }
);

// add customer name to specific chat
router.post(
  "/name/:chatId",
  protect,
  authorize(Permissions.READ_WRITE_WHATSAPP),
  validate({ params: sendMessageParamsSchema, body: nameChatBodySchema }),
  async (req: Request<{ chatId: string }>, res, next) => {
    const { chatId } = req.params;
    const { name } = req.body;
    const chat = await getChatById(chatId);
    if (!chat) {
      throw new AppError("المحادثة غير موجودة", 404);
    }
    assertChatCompanyAccess(chat, req.user);

    const updatedChat = await addChatName(chatId, name);

    return successResponse(
      res,
      200,
      "تمت إضافة الاسم للمحادثة بنجاح",
      updatedChat,
    );
  },
);

router.post(
  "/broadcast",
  protect,
  authorize(Permissions.READ_WRITE_WHATSAPP),
  async (req, res, next) => {
    const { content, type = "text", includeSenderName } = req.body;
    if (!content) {
      return next(new AppError("المحتوى مطلوب", 400));
    }

    const user = req.user;
    if (!user || !user.role) {
      return next(new AppError("غير مصرح", 401));
    }
    const userId = user.id;

    const shouldIncludeSenderName =
      includeSenderName !== undefined
        ? includeSenderName === true || includeSenderName === "true"
        : Boolean((user as any)?.showNameInMessages);

    const hasReadAllChats = user.role.permissions.includes(
      Permissions.READ_ALL_CHATS,
    );

    let whereClause: any;
    if (hasReadAllChats) {
      const deptUserIds = await getDepartmentUserIds(user as any);
      whereClause = deptUserIds
        ? { userId: { in: deptUserIds } }
        : {};
    } else {
      whereClause = { assignedTo: userId };
    }

    const chats = await prisma.chat.findMany({
      where: { AND: [whereClause, { channel: "WHATSAPP" }] },
      select: {
        id: true,
        assignedTo: true,
        channel: true,
        lastCustomerMessageAt: true,
        customer: {
          select: {
            phone: true,
          },
        },
      },
    });
    const templateParams = templateParamsSchema.parse(req.body);
    await assertBroadcastTemplate(chats, req.body.templateId, templateParams, user.companyId || user.managedCompany?.id || null);

    if (chats.length > 0) {
      const BULK_CHUNK_SIZE = 500;
      for (let i = 0; i < chats.length; i += BULK_CHUNK_SIZE) {
        const chunk = chats.slice(i, i + BULK_CHUNK_SIZE);
        await broadcastQueue.addBulk(
          chunk.map((chat) => ({
            name: "broadcast-send",
            data: {
              chatId: chat.id,
              phone: chat.customer.phone,
              from: user?.email,
              assignedTo: chat.assignedTo,
              type,
              content,
              templateId: req.body.templateId,
              ...templateParams,
              senderId: user?.id,
              senderName: user?.name,
              includeSenderName: shouldIncludeSenderName,
            },
            opts: {
              delay: 300,
            },
          })),
        );
      }
    }

    return successResponse(res, 200, "تمت إضافة البث إلى قائمة الانتظار", { total: chats.length });
  },
);

export default router;
