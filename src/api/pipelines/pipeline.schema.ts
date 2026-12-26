import { z } from "zod";

export const createStageSchema = z.object({
  name: z.string().min(1, "اسم المرحلة مطلوب"),
  color: z.string().optional(),
  order: z.number().int().positive().optional(),
  teamId: z.string().uuid("معرف الفريق غير صالح").optional(),
});

export const updateStageSchema = z.object({
  name: z.string().min(1, "اسم المرحلة مطلوب").optional(),
  color: z.string().optional(),
  order: z.number().int().positive().optional(),
});

export const reorderStagesSchema = z.object({
  pipelineId: z.string().uuid("معرف خط المبيعات غير صالح"),
  stageIds: z.array(z.string().uuid()).min(1, "يجب تحديد المراحل لترتيبها"),
});

