import { templateParamsShape } from "../../utils/whatsappTemplate.js";
import { z } from "zod";
import ExcelJS from "exceljs";
import { normalizePhoneWithCode } from "../../utils/normalizePhone.js";

export const CUSTOMER_STATUSES = ["NEW", "INTERESTED", "CONFIRMED", "COLD", "NOT_INTERESTED"] as const;
const statusEnum = z.enum(CUSTOMER_STATUSES);

export const customerIdParamsSchema = z.object({ id: z.string().min(1) });

const statusFilter = z
  .union([z.string(), z.array(z.string())])
  .optional()
  .transform((value, ctx) => {
    if (!value) return undefined;
    const parts = (Array.isArray(value) ? value : [value])
      .flatMap((v) => v.split(","))
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    if (parts.length === 0 || (parts.length === 1 && parts[0] === "ALL")) return undefined;
    const bad = parts.find((p) => !statusEnum.safeParse(p).success);
    if (bad) {
      ctx.addIssue({ code: "custom", message: `status غير صالح: ${bad}` });
      return z.NEVER;
    }
    return parts as (typeof CUSTOMER_STATUSES)[number][];
  });

export const optionalCompanyId = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
  z.string().uuid("تنسيق معرف الشركة غير صالح").optional(),
);

export const listCustomersQuerySchema = z.object({
  status: statusFilter,
  search: z.string().trim().min(1).optional(),
  channel: z.string().trim().min(1).optional(),
  companyId: optionalCompanyId,
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const updateCustomerStatusSchema = z.object({ status: statusEnum });

const phoneCodeSchema = z
  .string()
  .trim()
  .min(1, "كود الدولة غير صالح")
  .max(6, "كود الدولة غير صالح")
  .optional();

function applyCustomerPhoneValidation<T extends { phone?: string | undefined; phoneCode?: string | undefined }>(
  data: T,
  ctx: z.RefinementCtx,
): T & { phone?: string | undefined } {
  if (data.phoneCode !== undefined && data.phone === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["phone"],
      message: "يجب إرسال رقم الهاتف مع كود الدولة",
    });
    return data;
  }
  if (data.phone === undefined) return data;
  try {
    const normalized = normalizePhoneWithCode(data.phone, data.phoneCode, { strict: true });
    return { ...data, phone: normalized };
  } catch (err: any) {
    ctx.addIssue({
      code: "custom",
      path: ["phone"],
      message: err?.message ?? "رقم هاتف غير صالح",
    });
    return data;
  }
}

export const createCustomerSchema = z
  .object({
    phoneCode: phoneCodeSchema,
    phone: z.string().trim().min(4, "رقم الهاتف قصير جداً"),
    name: z.string().trim().min(1).optional(),
    companyId: optionalCompanyId,
  })
  .transform(applyCustomerPhoneValidation);

export const customerMessagesQuerySchema = z.object({
  cursor: z.string().optional(),
});

export const broadcastCustomersSchema = z.object({
  content: z.string().min(1).max(4096),
  type: z.enum(["text", "image", "video", "audio", "document"]).default("text"),
  companyId: optionalCompanyId,
  templateId: z.string().uuid().optional(),
  ...templateParamsShape,
  statuses: z.union([z.literal("ALL"), z.array(statusEnum).min(1)]).default("ALL"),
  customerIds: z.array(z.string().min(1)).optional(),
  dryRun: z.boolean().default(false),
  includeSenderName: z.boolean().optional(),
});

export const broadcastCustomersQuerySchema = z.object({ companyId: optionalCompanyId });

export const exportCustomersQuerySchema = z.object({
  status: statusFilter,
  search: z.string().trim().min(1).optional(),
  channel: z.string().trim().min(1).optional(),
  companyId: optionalCompanyId,
});

export const summaryCustomersQuerySchema = z.object({
  companyId: optionalCompanyId,
});

export const updateCustomerProfileSchema = z
  .object({
    name: z.string().trim().min(1).nullable().optional(),
    email: z.string().trim().email("بريد إلكتروني غير صالح").or(z.literal("")).nullable().optional(),
    notes: z.string().trim().nullable().optional(),
    avatarUrl: z.string().trim().url("رابط صورة غير صالح").or(z.literal("")).nullable().optional(),
    phoneCode: phoneCodeSchema,
    phone: z.string().trim().min(4, "رقم الهاتف قصير جداً").optional(),
  })
  .transform(applyCustomerPhoneValidation);
