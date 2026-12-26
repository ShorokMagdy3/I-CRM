import { z } from 'zod';
import { DealStatus } from '../../../generated/prisma/index.js';
import * as validator from 'validator';

export const createChatSchema = z.object({
    phone: z.string().min(5, 'رقم الهاتف قصير جداً').max(20, 'رقم الهاتف طويل جداً'),
    name: z.string().max(255, 'الاسم طويل جداً').optional(),
});


export const assignChatSchema = z.object({
    salesId: z.string().uuid('تنسيق معرف المبيعات غير صالح'),
});


export const sendMessageBodySchema = z.object({
    content: z.string().min(1, 'محتوى الرسالة لا يمكن أن يكون فارغاً').max(4096, 'محتوى الرسالة طويل جداً').optional(),
    type: z.enum(['text', 'image', 'video', 'audio', 'document', 'sticker', 'location', 'contacts', 'template']).optional().default('text'),
    templateName: z.string().optional(),
    languageCode: z.string().optional(),
    replyToMessageId: z.string().optional(),
});
export const sendMessageParamsSchema = z.object({
    chatId: z.string().uuid('تنسيق معرف المحادثة غير صالح'),
});

export const getUserChatsParamsSchema = z.object({
    userId: z.string().uuid('تنسيق معرف المستخدم غير صالح'),
});

export const deleteChatParamsSchema = z.object({
    chatId: z.string().uuid('تنسيق معرف المحادثة غير صالح'),
});

export const assignChatBodySchema = z.object({
    userId: z.string().uuid('تنسيق معرف المستخدم غير صالح'),
});

export const nameChatBodySchema = z.object({
    name: z.string('تنسيق معرف الاسم غير صالح'),
});


export const chatMessageQuerySchema = z.object({
    cursor: z.string().optional(),
    direction: z.enum(["older", "newer"]).optional(),
    aroundMessageId: z.string().uuid('تنسيق معرف الرسالة غير صالح').optional(),
})

export const chatMessageSearchQuerySchema = z.object({
    q: z.string().trim().min(1, 'كلمة البحث مطلوبة').max(120),
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(50).optional(),
})

const booleanQueryParam = z
    .enum(['true', 'false'])
    .transform((v) => v === 'true');

const optionalCompanyIdQueryParam = z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().uuid('تنسيق معرف الشركة غير صالح').optional(),
);

const optionalAssignedToQueryParam = z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z
        .union([
            z.literal('unassigned'),
            z.string().uuid('تنسيق معرف الموظف غير صالح'),
        ])
        .optional(),
);

const optionalAssignedToIdsQueryParam = z.preprocess((v) => {
    if (v === undefined || v === null) return undefined;
    const rawList = Array.isArray(v)
        ? v.flatMap((item) => String(item).split(','))
        : String(v).split(',');
    const cleaned = rawList.map((s) => s.trim()).filter(Boolean);
    return cleaned.length > 0 ? cleaned : undefined;
}, z.array(z.string().uuid('تنسيق معرف الموظف غير صالح')).optional());

const optionalUuidQueryParam = (message: string) =>
    z.preprocess(
        (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
        z.string().uuid(message).optional(),
    );

// ?dealStatus=WON or ?dealStatus=NEW,IN_PROGRESS or ?dealStatus=NEW&dealStatus=WON
const optionalDealStatusesQueryParam = z.preprocess((v) => {
    if (v === undefined || v === null) return undefined;
    const rawList = Array.isArray(v)
        ? v.flatMap((item) => String(item).split(','))
        : String(v).split(',');
    const cleaned = rawList.map((s) => s.trim().toUpperCase()).filter(Boolean);
    return cleaned.length > 0 ? cleaned : undefined;
}, z.array(z.enum(DealStatus, { message: 'حالة الصفقة غير صالحة' })).optional());

export const chatListQuerySchema = z.object({
    // Deal filters (a deal belongs to the chat's customer). When several are sent they
    // apply to the SAME deal: e.g. dealStatus=WON&dealPipelineId=X => a WON deal in pipeline X.
    // hasDeal=true  => customer has at least one deal (matching the other deal filters, if any)
    // hasDeal=false => customer has no deal (matching the other deal filters, if any)
    hasDeal: booleanQueryParam.optional(),
    dealStatus: optionalDealStatusesQueryParam,
    dealPipelineId: optionalUuidQueryParam('تنسيق معرف خط المبيعات غير صالح'),
    dealStageId: optionalUuidQueryParam('تنسيق معرف مرحلة الصفقة غير صالح'),
    channel: z.enum(["WHATSAPP", "INSTAGRAM"]).optional(),
    isOpen: booleanQueryParam.optional(),
    isArchived: booleanQueryParam.optional(),
    companyId: optionalCompanyIdQueryParam,
    assignedTo: optionalAssignedToQueryParam,
    assignedToId: optionalAssignedToQueryParam,
    assignedToIds: optionalAssignedToIdsQueryParam,
    unassigned: booleanQueryParam.optional(),
    page: z.coerce.number().int().min(1).optional().default(1),
    limit: z.coerce.number().int().min(1).max(500).optional().default(100),
    search: z.string().trim().max(120).optional(),
});

export const editInternalMessageBodySchema = z.object({
    content: z.string().trim().min(1, "محتوى الرسالة مطلوب").max(4096),
});

export const messageParamsSchema = z.object({
    chatId: z.string().uuid('تنسيق معرف المحادثة غير صالح'),
    messageId: z.string().uuid('تنسيق معرف الرسالة غير صالح'),
});

export const reactMessageBodySchema = z.object({
    emoji: z.string().max(10, 'الإيموجي طويل جداً'),
});
