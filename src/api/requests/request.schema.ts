import { z } from "zod";

export const requestIdSchema = z.object({
  id: z.string().min(1, "معرف الطلب مطلوب"),
});

export const agentUserIdParamSchema = z.object({
  userId: z.string().min(1, "معرف المستخدم مطلوب"),
});

const optionalIdList = z
  .union([z.string(), z.array(z.string())])
  .optional()
  .transform((val) => {
    if (!val) return undefined;
    const raw = Array.isArray(val) ? val : [val];
    const items = raw
      .flatMap((v) => v.split(","))
      .map((v) => v.trim())
      .filter(Boolean);
    return items.length > 0 ? Array.from(new Set(items)) : undefined;
  });

const optionalBooleanQuery = z.preprocess((val) => {
  if (val === undefined || val === null) return undefined;
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const normalized = val.trim().toLowerCase();
    if (normalized === "") return undefined;
    if (normalized === "true" || normalized === "1") return true;
    if (normalized === "false" || normalized === "0") return false;
  }
  return val;
}, z.boolean().optional());

export const listRequestsSchema = z.object({
  page: z.coerce.number().int().min(1, "رقم الصفحة يجب أن يكون موجباً").default(1),
  limit: z.coerce.number().int().min(1, "الحد الأدنى للنتائج 1").max(100, "الحد الأقصى للنتائج 100").default(20),
  companyId: z.string().min(1).optional(),
  status: z.enum(["NEW", "ASSIGNED", "CLOSED"]).optional(),
  source: z.string().trim().min(1).max(40).optional(),
  unassigned: optionalBooleanQuery,
  assignedToId: optionalIdList,
  assignedToIds: optionalIdList,
  employeeId: optionalIdList,
});

export const createRequestSchema = z.object({
  companyId: z.string().min(1, "معرف الشركة مطلوب").optional(),
  customerId: z.string().min(1, "معرف العميل غير صالح").optional(),
  phone: z.string().min(3, "رقم الهاتف غير صالح").optional(),
  name: z.string().trim().min(1, "اسم العميل غير صالح").optional(),
  assignedToId: z.string().min(1, "معرف المستخدم غير صالح").optional(),
}).refine((value) => Boolean(value.customerId || value.phone), {
  message: "customerId أو phone مطلوب",
});

export const pullRequestSchema = z.object({
  reason: z.string().trim().max(1000).optional(),
});

export const approvePullRequestSchema = z.object({
  overrideLimit: z.boolean().optional(),
}).default({});

export const assignRequestSchema = z.object({
  userId: z.string().min(1, "معرف المستخدم غير صالح").optional(),
  teamId: z.string().min(1, "معرف الفريق غير صالح").optional(),
}).refine((value) => Boolean(value.userId || value.teamId), {
  message: "يجب تحديد userId أو teamId لإسناد الطلب",
}).refine((value) => !(value.userId && value.teamId), {
  message: "لا يمكن تحديد userId و teamId معاً في نفس الطلب",
});

export const unassignRequestSchema = z.object({
  clearTeam: z.boolean().optional(),
}).default({});

export const distributionSettingsSchema = z
  .object({
    maxOpenPerAgent: z.number().int().min(1, "الحد الأدنى للطلبات اليومية هو 1").max(1000, "الحد الأقصى هو 1000").optional(),
    // 0 = disable automatic loss of inactive deals
    autoLoseAfterDays: z.number().int().min(0, "القيمة لا يمكن أن تكون سالبة").max(365, "الحد الأقصى هو 365 يوم").optional(),
    autoLoseWarningDays: z.number().int().min(0, "القيمة لا يمكن أن تكون سالبة").max(30, "الحد الأقصى هو 30 يوم").optional(),
    // 0 = disable automatic approval of pending loss / confirmation / win submissions
    autoApprovePendingAfterDays: z.number().int().min(0, "القيمة لا يمكن أن تكون سالبة").max(365, "الحد الأقصى هو 365 يوم").optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: "يجب إرسال إعداد واحد على الأقل",
  });

export const updateAgentRequestLimitSchema = z.object({
  maxOpenRequests: z
    .number()
    .int()
    .min(1, "الحد الأدنى للطلبات اليومية هو 1")
    .max(1000, "الحد الأقصى هو 1000")
    .nullable(),
});
