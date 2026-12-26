import { z } from "zod";

export const createDealWarningSchema = z.object({
  content: z.string().trim().min(3, "نص الملاحظة/الإنذار مطلوب ويجب ألا يقل عن 3 أحرف"),
  type: z.enum(["NOTE", "WARNING", "PENALTY"]).default("NOTE"),
  visibility: z.enum(["PRIVATE", "TEAM_PUBLIC"]).default("PRIVATE"),
  messageIds: z.array(z.string()).default([]),
});

export const updateDealWarningSchema = z.object({
  content: z.string().trim().min(3, "نص الملاحظة/الإنذار يجب ألا يقل عن 3 أحرف").optional(),
  type: z.enum(["NOTE", "WARNING", "PENALTY"]).optional(),
  visibility: z.enum(["PRIVATE", "TEAM_PUBLIC"]).optional(),
  messageIds: z.array(z.string()).optional(),
});

export const listDealWarningsQuerySchema = z.object({
  dealId: z.string().uuid("معرف الصفقة غير صالح").optional(),
  employeeId: z.string().uuid("معرف الموظف غير صالح").optional(),
  authorId: z.string().uuid("معرف المشرف غير صالح").optional(),
  teamId: z.string().uuid("معرف الفريق غير صالح").optional(),
  type: z.enum(["NOTE", "WARNING", "PENALTY"]).optional(),
  visibility: z.enum(["PRIVATE", "TEAM_PUBLIC"]).optional(),
  startDate: z.string().datetime({ offset: true }).or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).optional(),
  endDate: z.string().datetime({ offset: true }).or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const exportDealWarningsQuerySchema = z.object({
  employeeId: z.string().uuid("معرف الموظف غير صالح").optional(),
  teamId: z.string().uuid("معرف الفريق غير صالح").optional(),
  dealId: z.string().uuid("معرف الصفقة غير صالح").optional(),
  type: z.enum(["NOTE", "WARNING", "PENALTY"]).optional(),
  startDate: z.string().datetime({ offset: true }).or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).optional(),
  endDate: z.string().datetime({ offset: true }).or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).optional(),
});
