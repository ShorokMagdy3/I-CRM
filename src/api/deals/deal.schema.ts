import { z } from "zod";
import { DEAL_STATUS, type DealStatusType } from "../../constants/permissions.js";

const dealStatusEnum = z.enum(DEAL_STATUS);

const dealStatusFilter = z
  .union([z.string(), z.array(z.string())])
  .optional()
  .transform((value, ctx) => {
    if (!value) return undefined;

    const statuses: DealStatusType[] = [];
    for (const rawStatus of (Array.isArray(value) ? value : [value]).flatMap((item) => item.split(","))) {
      const status = rawStatus.trim().toUpperCase();
      if (!status) continue;

      const parsed = dealStatusEnum.safeParse(status);
      if (!parsed.success) {
        ctx.addIssue({ code: "custom", message: `status غير صالح: ${status}` });
        return z.NEVER;
      }
      statuses.push(parsed.data);
    }

    return statuses.length > 0 ? Array.from(new Set(statuses)) : undefined;
  });

export const listDealsQuerySchema = z.object({
  companyId: z.string().trim().min(1).optional(),
  status: dealStatusFilter,
}).passthrough();

export const changeStageSchema = z.object({
  stageId: z.string().uuid("معرف المرحلة غير صالح"),
});

export const notInterestedSchema = z.object({
  lossReason: z.string().min(3, "سبب عدم الاهتمام مطلوب ويجب ألا يقل عن 3 أحرف"),
});

export const submitProposalSchema = z
  .object({
    details: z.string().trim().min(1, "تفاصيل الإغلاق مطلوبة وتوضح ما تم مع العميل").optional(),
    notes: z.string().trim().optional(),
    value: z.number().positive("قيمة الصفقة يجب أن تكون رقماً موجباً").optional(),
    currency: z.string().default("EGP").optional(),
  })
  .refine((data) => Boolean(data.details || data.notes), {
    message: "تفاصيل الإغلاق مطلوبة وتوضح ما تم مع العميل",
    path: ["details"],
  });

export const submitConfirmationProposalSchema = z
  .object({
    travelDate: z.coerce.date(),
    returnDate: z.coerce.date(),
    notes: z.string().trim().optional(),
  })
  .refine((data) => data.returnDate >= data.travelDate, {
    message: "تاريخ العودة يجب أن يكون في نفس يوم السفر أو بعده",
    path: ["returnDate"],
  });

export const rejectReviewSchema = z.object({
  reviewNote: z.string().min(3, "ملاحظات الرفض مطلوبة وتوضح سبب الإرجاع للمندوب"),
});

