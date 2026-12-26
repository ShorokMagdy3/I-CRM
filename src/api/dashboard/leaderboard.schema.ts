import { z } from "zod";

const MONTH_REGEX = /^\d{4}-(0[1-9]|1[0-2])$/;

export const leaderboardQuerySchema = z.object({
  period: z.enum(["current_month", "all_time"]).optional(),
  month: z
    .string()
    .regex(MONTH_REGEX, "صيغة الشهر غير صالحة، استخدم YYYY-MM")
    .optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  companyId: z.string().uuid().optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export type LeaderboardQuery = z.infer<typeof leaderboardQuerySchema>;
