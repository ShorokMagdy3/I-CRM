import { z } from "zod";

export const companyQuerySchema = z.object({
  companyId: z.string().uuid().optional(),
});

export const sessionIdParamsSchema = z.object({
  sessionId: z.string().uuid(),
});

export const createSessionBodySchema = z.object({
  companyId: z.string().uuid().optional(),
  label: z.string().trim().min(1, "اسم الجلسة/الرقم مطلوب").max(100),
  userIds: z.array(z.string().uuid()).default([]),
  teamIds: z.array(z.string().uuid()).default([]),
});

export const updateSessionBodySchema = z.object({
  label: z.string().trim().min(1).max(100).optional(),
  isActive: z.boolean().optional(),
  userIds: z.array(z.string().uuid()).optional(),
  teamIds: z.array(z.string().uuid()).optional(),
});

export const connectSessionBodySchema = z.object({
  pairingPhone: z.string().trim().min(7).max(25).optional(),
});

export const createSupplierBodySchema = z.object({
  companyId: z.string().uuid().optional(),
  sessionId: z.string().uuid().optional(),
  name: z.string().trim().min(1, "اسم المورد مطلوب").max(120),
  phone: z.string().trim().min(7, "رقم هاتف المورد مطلوب").max(25),
  notes: z.string().trim().max(1000).optional().nullable(),
  verifyOnWhatsApp: z.boolean().optional(),
});

export const updateSupplierParamsSchema = z.object({
  id: z.string().uuid(),
});

export const updateSupplierBodySchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  notes: z.string().trim().max(1000).optional().nullable(),
});

export const listSuppliersQuerySchema = z.object({
  companyId: z.string().uuid().optional(),
  search: z.string().trim().max(100).optional(),
  registeredOnly: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
  unregisteredOnly: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export const listChatsQuerySchema = z.object({
  companyId: z.string().uuid().optional(),
  sessionId: z.string().uuid().optional(),
  type: z.enum(["ALL", "DIRECT", "GROUP"]).default("ALL"),
  search: z.string().trim().max(100).optional(),
  archived: z.enum(["true", "false", "all"]).default("false"),
  includeHidden: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const createDirectChatBodySchema = z.object({
  companyId: z.string().uuid().optional(),
  sessionId: z.string().uuid().optional(),
  supplierId: z.string().uuid().optional(),
  phone: z.string().trim().min(7).max(25).optional(),
  name: z.string().trim().min(1).max(120).optional(),
}).refine((data) => Boolean(data.supplierId || data.phone), {
  message: "يجب تحديد المورد (supplierId) أو رقم الهاتف (phone)",
});

export const createGroupBodySchema = z.object({
  companyId: z.string().uuid().optional(),
  sessionId: z.string().uuid().optional(),
  subject: z.string().trim().min(1, "اسم المجموعة مطلوب").max(100),
  description: z.string().trim().max(512).optional().nullable(),
  supplierIds: z.array(z.string().uuid()).default([]),
  phones: z.array(z.string().trim().min(7).max(25)).default([]),
}).refine(
  (data) => data.supplierIds.length > 0 || data.phones.length > 0,
  { message: "يجب إضافة مورد واحد على الأقل للمجموعة" },
);

export const chatIdParamsSchema = z.object({
  chatId: z.string().uuid(),
});

export const updateGroupBodySchema = z.object({
  subject: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().max(512).optional(),
}).refine(
  (data) => data.subject !== undefined || data.description !== undefined,
  { message: "يجب إرسال الاسم أو الوصف للتحديث" },
);

export const addParticipantsBodySchema = z.object({
  supplierIds: z.array(z.string().uuid()).default([]),
  phones: z.array(z.string().trim().min(7).max(25)).default([]),
}).refine(
  (data) => data.supplierIds.length > 0 || data.phones.length > 0,
  { message: "يجب تحديد مورد واحد على الأقل للإضافة" },
);

export const removeParticipantParamsSchema = z.object({
  chatId: z.string().uuid(),
  supplierId: z.string().uuid(),
});

export const toggleVisibilityBodySchema = z.object({
  isHidden: z.boolean(),
});

export const pinChatBodySchema = z.object({
  isPinned: z.boolean(),
});

export const archiveChatBodySchema = z.object({
  isArchived: z.boolean(),
});

export const muteChatBodySchema = z.object({
  isMuted: z.boolean(),
  durationMinutes: z.coerce.number().int().min(1).max(525600).optional(),
  mutedUntil: z.string().datetime().optional().nullable(),
});

export const renameChatSupplierBodySchema = z.object({
  name: z.string().trim().min(1, "اسم المورد مطلوب").max(120),
  notes: z.string().trim().max(1000).optional().nullable(),
});

export const listMessagesQuerySchema = z.object({
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  search: z.string().trim().max(100).optional(),
});

export const searchMessagesQuerySchema = z.object({
  companyId: z.string().uuid().optional(),
  sessionId: z.string().uuid().optional(),
  chatId: z.string().uuid().optional(),
  q: z.string().trim().min(1, "كلمة البحث مطلوبة").max(100),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

const optionalBooleanField = z.preprocess(
  (v) => (v === "" ? undefined : v),
  z
    .union([z.boolean(), z.enum(["true", "false"])])
    .transform((v) => v === true || v === "true")
    .optional(),
);

export const sendMessageBodySchema = z.object({
  content: z.string().trim().max(4096).optional(),
  caption: z.string().trim().max(4096).optional(),
  type: z
    .enum(["text", "image", "video", "audio", "document", "sticker", "location", "contacts"])
    .optional(),
  quotedMessageId: z.string().uuid().optional(),
  replyToMessageId: z.string().uuid().optional(),
  lat: z.coerce.number().min(-90).max(90).optional(),
  long: z.coerce.number().min(-180).max(180).optional(),
  contacts: z.union([z.string(), z.array(z.any())]).optional(),
  mentionedSupplierIds: z.union([z.string(), z.array(z.string().uuid())]).optional(),
  includeSenderName: optionalBooleanField,
  showSenderName: optionalBooleanField,
});

export const reactMessageParamsSchema = z.object({
  chatId: z.string().uuid(),
  messageId: z.string().uuid(),
});

export const reactMessageBodySchema = z.object({
  emoji: z.string().trim().max(16),
});

export const editMessageBodySchema = z.object({
  content: z.string().trim().min(1, "نص الرسالة مطلوب").max(4096),
});

export const forwardMessageBodySchema = z.object({
  targetChatIds: z
    .array(z.string().uuid())
    .min(1, "يجب تحديد محادثة واحدة على الأقل")
    .max(20, "الحد الأقصى لإعادة التوجيه هو 20 محادثة في المرة الواحدة"),
});

export const sendPresenceBodySchema = z.object({
  state: z.enum(["composing", "recording", "paused"]),
});

export const broadcastBodySchema = z.object({
  companyId: z.string().uuid().optional(),
  sessionId: z.string().uuid().optional(),
  chatIds: z.union([z.string(), z.array(z.string().uuid())]).optional(),
  supplierIds: z.union([z.string(), z.array(z.string().uuid())]).optional(),
  content: z.string().trim().max(4096).optional(),
  caption: z.string().trim().max(4096).optional(),
  type: z.enum(["text", "image", "video", "audio", "document"]).optional(),
  includeSenderName: optionalBooleanField,
  showSenderName: optionalBooleanField,
});
