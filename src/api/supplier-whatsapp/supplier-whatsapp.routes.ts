import express from "express";
import { protect, authorize } from "../../middlewares/protectRoutes.js";
import { validate } from "../../middlewares/validate.js";
import { Permissions } from "../../constants/permissions.js";
import { successResponse } from "../../utils/responseHandler.js";
import { upload } from "../../utils/upload.js";
import {
  addParticipantsBodySchema,
  archiveChatBodySchema,
  broadcastBodySchema,
  chatIdParamsSchema,
  companyQuerySchema,
  connectSessionBodySchema,
  createDirectChatBodySchema,
  createGroupBodySchema,
  createSessionBodySchema,
  createSupplierBodySchema,
  editMessageBodySchema,
  forwardMessageBodySchema,
  listChatsQuerySchema,
  listMessagesQuerySchema,
  listSuppliersQuerySchema,
  muteChatBodySchema,
  pinChatBodySchema,
  reactMessageBodySchema,
  reactMessageParamsSchema,
  removeParticipantParamsSchema,
  renameChatSupplierBodySchema,
  searchMessagesQuerySchema,
  sendMessageBodySchema,
  sendPresenceBodySchema,
  sessionIdParamsSchema,
  toggleVisibilityBodySchema,
  updateGroupBodySchema,
  updateSessionBodySchema,
  updateSupplierBodySchema,
  updateSupplierParamsSchema,
} from "./supplier-whatsapp.schema.js";
import {
  addSupplierGroupParticipants,
  broadcastToSuppliers,
  connectSessionById,
  createOrOpenDirectChat,
  createOrRegisterSupplier,
  createSession,
  createSupplierGroup,
  deleteSession,
  deleteSupplierMessage,
  disconnectSessionById,
  editSupplierMessage,
  forwardSupplierMessage,
  getSupplierChatById,
  getSupplierChatMessages,
  getSupplierGroupInviteLink,
  leaveSupplierGroup,
  listSessions,
  listSupplierChats,
  listSuppliers,
  markSupplierChatRead,
  reactToSupplierMessage,
  removeSupplierGroupParticipant,
  renameChatSupplier,
  resendSupplierMessage,
  revokeSupplierGroupInviteLink,
  searchSupplierMessages,
  sendSupplierChatMessage,
  sendSupplierChatPresence,
  setSupplierChatArchived,
  setSupplierChatMuted,
  setSupplierChatPinned,
  setSupplierChatVisibility,
  syncSessionGroupsById,
  updateSession,
  updateSupplier,
  updateSupplierGroup,
  updateSupplierGroupAvatar,
} from "./supplier-whatsapp.service.js";

const router = express.Router();

router.use(protect);

// ============================================================
// 1. Multi-Session Management & Team/User Assignment
// ============================================================

router.get(
  "/sessions",
  authorize(Permissions.READ_SUPPLIER_CHATS),
  validate({ query: companyQuerySchema }),
  async (req, res, next) => {
    try {
      const data = await listSessions(req.user!, req.query.companyId as string | undefined);
      return successResponse(res, 200, "تم جلب جلسات واتساب الموردين بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/sessions",
  authorize(Permissions.MANAGE_SUPPLIER_WHATSAPP),
  validate({ body: createSessionBodySchema }),
  async (req, res, next) => {
    try {
      const data = await createSession(req.user!, req.body);
      return successResponse(res, 201, "تم إنشاء جلسة واتساب الموردين بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.patch(
  "/sessions/:sessionId",
  authorize(Permissions.MANAGE_SUPPLIER_WHATSAPP),
  validate({ params: sessionIdParamsSchema, body: updateSessionBodySchema }),
  async (req, res, next) => {
    try {
      const data = await updateSession(req.user!, req.params.sessionId!, req.body);
      return successResponse(res, 200, "تم تحديث إعدادات الجلسة والتعيينات بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.delete(
  "/sessions/:sessionId",
  authorize(Permissions.MANAGE_SUPPLIER_WHATSAPP),
  validate({ params: sessionIdParamsSchema }),
  async (req, res, next) => {
    try {
      const data = await deleteSession(req.user!, req.params.sessionId!);
      return successResponse(res, 200, "تم حذف جلسة واتساب الموردين بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/sessions/:sessionId/connect",
  authorize(Permissions.MANAGE_SUPPLIER_WHATSAPP),
  validate({ params: sessionIdParamsSchema, body: connectSessionBodySchema }),
  async (req, res, next) => {
    try {
      const data = await connectSessionById(req.user!, req.params.sessionId!, req.body ?? {});
      return successResponse(res, 200, "تم بدء عملية ربط رقم الموردين", data);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/sessions/:sessionId/disconnect",
  authorize(Permissions.MANAGE_SUPPLIER_WHATSAPP),
  validate({ params: sessionIdParamsSchema }),
  async (req, res, next) => {
    try {
      const data = await disconnectSessionById(req.user!, req.params.sessionId!);
      return successResponse(res, 200, "تم فصل جلسة واتساب الموردين بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/sessions/:sessionId/sync-groups",
  authorize(Permissions.MANAGE_SUPPLIER_WHATSAPP),
  validate({ params: sessionIdParamsSchema }),
  async (req, res, next) => {
    try {
      const data = await syncSessionGroupsById(req.user!, req.params.sessionId!);
      return successResponse(res, 200, "تمت مزامنة مجموعات الجلسة بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

// ============================================================
// 2. Suppliers Directory (Company-wide shared names)
// ============================================================

router.get(
  "/suppliers",
  authorize(Permissions.READ_SUPPLIER_CHATS),
  validate({ query: listSuppliersQuerySchema }),
  async (req, res, next) => {
    try {
      const data = await listSuppliers(req.user!, req.query as any);
      return successResponse(res, 200, "تم جلب قائمة الموردين بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/suppliers",
  authorize(Permissions.MANAGE_SUPPLIER_WHATSAPP),
  validate({ body: createSupplierBodySchema }),
  async (req, res, next) => {
    try {
      const data = await createOrRegisterSupplier(req.user!, req.body);
      return successResponse(res, 201, "تم حفظ بيانات المورد بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.patch(
  "/suppliers/:id",
  authorize(Permissions.MANAGE_SUPPLIER_WHATSAPP),
  validate({ params: updateSupplierParamsSchema, body: updateSupplierBodySchema }),
  async (req, res, next) => {
    try {
      const data = await updateSupplier(req.user!, req.params.id!, req.body);
      return successResponse(res, 200, "تم تحديث بيانات المورد بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

// ============================================================
// 3. Chats & Groups (Scoped by Accessible Sessions)
// ============================================================

router.get(
  "/chats",
  authorize(Permissions.READ_SUPPLIER_CHATS),
  validate({ query: listChatsQuerySchema }),
  async (req, res, next) => {
    try {
      const data = await listSupplierChats(req.user!, req.query as any);
      return successResponse(res, 200, "تم جلب محادثات الموردين بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.get(
  "/chats/messages/search",
  authorize(Permissions.READ_SUPPLIER_CHATS),
  validate({ query: searchMessagesQuerySchema }),
  async (req, res, next) => {
    try {
      const data = await searchSupplierMessages(req.user!, req.query as any);
      return successResponse(res, 200, "تم البحث في رسائل الموردين بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.get(
  "/chats/:chatId",
  authorize(Permissions.READ_SUPPLIER_CHATS),
  validate({ params: chatIdParamsSchema }),
  async (req, res, next) => {
    try {
      const data = await getSupplierChatById(req.user!, req.params.chatId!);
      return successResponse(res, 200, "تم جلب تفاصيل المحادثة بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/chats/direct",
  authorize(Permissions.READ_WRITE_SUPPLIER_CHATS),
  validate({ body: createDirectChatBodySchema }),
  async (req, res, next) => {
    try {
      const data = await createOrOpenDirectChat(req.user!, req.body);
      return successResponse(res, 200, "تم فتح المحادثة الفردية مع المورد", data);
    } catch (err) {
      next(err);
    }
  },
);

router.patch(
  "/chats/:chatId/visibility",
  authorize(Permissions.MANAGE_SUPPLIER_WHATSAPP),
  validate({ params: chatIdParamsSchema, body: toggleVisibilityBodySchema }),
  async (req, res, next) => {
    try {
      const data = await setSupplierChatVisibility(
        req.user!,
        req.params.chatId!,
        req.body.isHidden,
      );
      return successResponse(res, 200, "تم تحديث حالة ظهور المحادثة", data);
    } catch (err) {
      next(err);
    }
  },
);

router.patch(
  "/chats/:chatId/pin",
  authorize(Permissions.READ_WRITE_SUPPLIER_CHATS),
  validate({ params: chatIdParamsSchema, body: pinChatBodySchema }),
  async (req, res, next) => {
    try {
      const data = await setSupplierChatPinned(
        req.user!,
        req.params.chatId!,
        req.body.isPinned,
      );
      return successResponse(
        res,
        200,
        req.body.isPinned ? "تم تثبيت المحادثة بنجاح" : "تم إلغاء تثبيت المحادثة بنجاح",
        data,
      );
    } catch (err) {
      next(err);
    }
  },
);

router.patch(
  "/chats/:chatId/archive",
  authorize(Permissions.READ_WRITE_SUPPLIER_CHATS),
  validate({ params: chatIdParamsSchema, body: archiveChatBodySchema }),
  async (req, res, next) => {
    try {
      const data = await setSupplierChatArchived(
        req.user!,
        req.params.chatId!,
        req.body.isArchived,
      );
      return successResponse(
        res,
        200,
        req.body.isArchived ? "تم أرشفة المحادثة بنجاح" : "تم إلغاء أرشفة المحادثة بنجاح",
        data,
      );
    } catch (err) {
      next(err);
    }
  },
);

router.patch(
  "/chats/:chatId/mute",
  authorize(Permissions.READ_SUPPLIER_CHATS),
  validate({ params: chatIdParamsSchema, body: muteChatBodySchema }),
  async (req, res, next) => {
    try {
      const data = await setSupplierChatMuted(req.user!, req.params.chatId!, req.body);
      return successResponse(
        res,
        200,
        req.body.isMuted ? "تم كتم إشعارات المحادثة بنجاح" : "تم إلغاء كتم المحادثة بنجاح",
        data,
      );
    } catch (err) {
      next(err);
    }
  },
);

router.patch(
  "/chats/:chatId/supplier-name",
  authorize(Permissions.MANAGE_SUPPLIER_WHATSAPP),
  validate({ params: chatIdParamsSchema, body: renameChatSupplierBodySchema }),
  async (req, res, next) => {
    try {
      const data = await renameChatSupplier(req.user!, req.params.chatId!, req.body);
      return successResponse(res, 200, "تم تسجيل اسم المورد بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/groups",
  authorize(Permissions.CREATE_SUPPLIER_GROUP),
  validate({ body: createGroupBodySchema }),
  async (req, res, next) => {
    try {
      const data = await createSupplierGroup(req.user!, req.body);
      return successResponse(res, 201, "تم إنشاء مجموعة الموردين بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.patch(
  "/groups/:chatId",
  authorize(Permissions.UPDATE_SUPPLIER_GROUP),
  validate({ params: chatIdParamsSchema, body: updateGroupBodySchema }),
  async (req, res, next) => {
    try {
      const data = await updateSupplierGroup(req.user!, req.params.chatId!, req.body);
      return successResponse(res, 200, "تم تحديث بيانات المجموعة بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/groups/:chatId/participants",
  authorize(Permissions.UPDATE_SUPPLIER_GROUP),
  validate({ params: chatIdParamsSchema, body: addParticipantsBodySchema }),
  async (req, res, next) => {
    try {
      const data = await addSupplierGroupParticipants(req.user!, req.params.chatId!, req.body);
      return successResponse(res, 200, "تمت معالجة إضافة الأعضاء للمجموعة", data);
    } catch (err) {
      next(err);
    }
  },
);

router.delete(
  "/groups/:chatId/participants/:supplierId",
  authorize(Permissions.UPDATE_SUPPLIER_GROUP),
  validate({ params: removeParticipantParamsSchema }),
  async (req, res, next) => {
    try {
      const data = await removeSupplierGroupParticipant(
        req.user!,
        req.params.chatId!,
        req.params.supplierId!,
      );
      return successResponse(res, 200, "تمت إزالة المورد من المجموعة بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.patch(
  "/groups/:chatId/avatar",
  authorize(Permissions.UPDATE_SUPPLIER_GROUP),
  upload.single("file"),
  validate({ params: chatIdParamsSchema }),
  async (req, res, next) => {
    try {
      const data = await updateSupplierGroupAvatar(
        req.user!,
        req.params.chatId!,
        req.file,
      );
      return successResponse(res, 200, "تم تحديث صورة المجموعة بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.get(
  "/groups/:chatId/invite-link",
  authorize(Permissions.UPDATE_SUPPLIER_GROUP),
  validate({ params: chatIdParamsSchema }),
  async (req, res, next) => {
    try {
      const data = await getSupplierGroupInviteLink(req.user!, req.params.chatId!);
      return successResponse(res, 200, "تم جلب رابط دعوة المجموعة بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/groups/:chatId/invite-link/revoke",
  authorize(Permissions.UPDATE_SUPPLIER_GROUP),
  validate({ params: chatIdParamsSchema }),
  async (req, res, next) => {
    try {
      const data = await revokeSupplierGroupInviteLink(req.user!, req.params.chatId!);
      return successResponse(res, 200, "تم إعادة توليد رابط دعوة المجموعة بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/groups/:chatId/leave",
  authorize(Permissions.MANAGE_SUPPLIER_WHATSAPP),
  validate({ params: chatIdParamsSchema }),
  async (req, res, next) => {
    try {
      const data = await leaveSupplierGroup(req.user!, req.params.chatId!);
      return successResponse(res, 200, "تمت مغادرة المجموعة بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

// ============================================================
// 4. Messages & Media
// ============================================================

router.get(
  "/chats/:chatId/messages",
  authorize(Permissions.READ_SUPPLIER_CHATS),
  validate({ params: chatIdParamsSchema, query: listMessagesQuerySchema }),
  async (req, res, next) => {
    try {
      const data = await getSupplierChatMessages(req.user!, req.params.chatId!, req.query as any);
      return successResponse(res, 200, "تم جلب الرسائل بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/chats/:chatId/messages",
  authorize(Permissions.READ_WRITE_SUPPLIER_CHATS),
  upload.fields([
    { name: "file", maxCount: 1 },
    { name: "files", maxCount: 10 },
  ]),
  validate({ params: chatIdParamsSchema, body: sendMessageBodySchema }),
  async (req, res, next) => {
    try {
      const filesMap = req.files as Record<string, Express.Multer.File[]> | undefined;
      const uploadedFiles = [
        ...(filesMap?.file ?? []),
        ...(filesMap?.files ?? []),
      ];
      const data = await sendSupplierChatMessage(
        req.user!,
        req.params.chatId!,
        req.body,
        uploadedFiles,
      );
      return successResponse(res, 201, "تم إرسال الرسالة بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/chats/:chatId/messages/:messageId/reaction",
  authorize(Permissions.READ_WRITE_SUPPLIER_CHATS),
  validate({ params: reactMessageParamsSchema, body: reactMessageBodySchema }),
  async (req, res, next) => {
    try {
      const data = await reactToSupplierMessage(
        req.user!,
        req.params.chatId!,
        req.params.messageId!,
        req.body.emoji,
      );
      return successResponse(
        res,
        200,
        req.body.emoji ? "تم إضافة التفاعل بنجاح" : "تمت إزالة التفاعل بنجاح",
        data,
      );
    } catch (err) {
      next(err);
    }
  },
);

router.delete(
  "/chats/:chatId/messages/:messageId",
  authorize(Permissions.READ_WRITE_SUPPLIER_CHATS),
  validate({ params: reactMessageParamsSchema }),
  async (req, res, next) => {
    try {
      const data = await deleteSupplierMessage(
        req.user!,
        req.params.chatId!,
        req.params.messageId!,
      );
      return successResponse(res, 200, "تم حذف الرسالة بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.patch(
  "/chats/:chatId/messages/:messageId",
  authorize(Permissions.READ_WRITE_SUPPLIER_CHATS),
  validate({ params: reactMessageParamsSchema, body: editMessageBodySchema }),
  async (req, res, next) => {
    try {
      const data = await editSupplierMessage(
        req.user!,
        req.params.chatId!,
        req.params.messageId!,
        req.body.content,
      );
      return successResponse(res, 200, "تم تعديل الرسالة بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/chats/:chatId/messages/:messageId/forward",
  authorize(Permissions.READ_WRITE_SUPPLIER_CHATS),
  validate({ params: reactMessageParamsSchema, body: forwardMessageBodySchema }),
  async (req, res, next) => {
    try {
      const data = await forwardSupplierMessage(
        req.user!,
        req.params.chatId!,
        req.params.messageId!,
        req.body.targetChatIds,
      );
      return successResponse(res, 201, "تمت إعادة توجيه الرسالة بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/chats/:chatId/messages/:messageId/resend",
  authorize(Permissions.READ_WRITE_SUPPLIER_CHATS),
  validate({ params: reactMessageParamsSchema }),
  async (req, res, next) => {
    try {
      const data = await resendSupplierMessage(
        req.user!,
        req.params.chatId!,
        req.params.messageId!,
      );
      return successResponse(res, 200, "تمت إعادة إرسال الرسالة بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/chats/:chatId/read",
  authorize(Permissions.READ_SUPPLIER_CHATS),
  validate({ params: chatIdParamsSchema }),
  async (req, res, next) => {
    try {
      const data = await markSupplierChatRead(req.user!, req.params.chatId!);
      return successResponse(res, 200, "تم تحديد المحادثة كمقروءة", data);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/chats/:chatId/presence",
  authorize(Permissions.READ_WRITE_SUPPLIER_CHATS),
  validate({ params: chatIdParamsSchema, body: sendPresenceBodySchema }),
  async (req, res, next) => {
    try {
      const data = await sendSupplierChatPresence(
        req.user!,
        req.params.chatId!,
        req.body.state,
      );
      return successResponse(res, 200, "تم تحديث حالة الكتابة بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

// ============================================================
// 5. Broadcast Messaging
// ============================================================

router.post(
  "/broadcast",
  authorize(Permissions.READ_WRITE_SUPPLIER_CHATS),
  upload.single("file"),
  validate({ body: broadcastBodySchema }),
  async (req, res, next) => {
    try {
      const data = await broadcastToSuppliers(req.user!, req.body, req.file);
      return successResponse(res, 201, "تم جدولة الإرسال الجماعي للموردين بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

export default router;
