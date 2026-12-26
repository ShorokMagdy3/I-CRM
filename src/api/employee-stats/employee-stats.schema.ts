import { z } from "zod";
import { DEAL_STATUS } from "../../constants/permissions.js";

const optionalDateString = z
  .string()
  .trim()
  .optional()
  .refine((val) => !val || !Number.isNaN(Date.parse(val)), {
    message: "صيغة التاريخ غير صالحة",
  });

const optionalUuid = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
  z.string().uuid("معرف غير صالح").optional(),
);

const optionalBool = z.preprocess((v) => {
  if (typeof v === "boolean") return v;
  if (typeof v === "string") {
    if (v.toLowerCase() === "true" || v === "1") return true;
    if (v.toLowerCase() === "false" || v === "0" || v.trim() === "") return false;
  }
  return undefined;
}, z.boolean().optional());

export const employeeStatsSortFields = [
  "name",
  "totalRequests",
  "activeRequests",
  "closedRequests",
  "totalDeals",
  "wonDeals",
  "lostDeals",
  "wonValue",
  "totalValue",
  "winRate",
  "totalHandledCustomers",
  "totalWarnings",
  "totalTasks",
  "completedTasks",
  "overdueTasks",
  "chatsCount",
] as const;

export type EmployeeStatsSortField = (typeof employeeStatsSortFields)[number];

export const listEmployeeStatsQuerySchema = z.object({
  from: optionalDateString,
  to: optionalDateString,
  startDate: optionalDateString,
  endDate: optionalDateString,
  companyId: optionalUuid,
  departmentId: optionalUuid,
  teamId: optionalUuid,
  search: z.string().trim().optional(),
  includeAll: optionalBool,
  sortBy: z.enum(employeeStatsSortFields).optional().default("wonDeals"),
  sortOrder: z.enum(["asc", "desc"]).optional().default("desc"),
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(100).optional().default(20),
});

export const exportAllEmployeeStatsQuerySchema = z.object({
  from: optionalDateString,
  to: optionalDateString,
  startDate: optionalDateString,
  endDate: optionalDateString,
  companyId: optionalUuid,
  departmentId: optionalUuid,
  teamId: optionalUuid,
  search: z.string().trim().optional(),
  includeAll: optionalBool,
  sortBy: z.enum(employeeStatsSortFields).optional().default("wonDeals"),
  sortOrder: z.enum(["asc", "desc"]).optional().default("desc"),
});

export const employeeIdParamsSchema = z.object({
  userId: z.string().uuid("معرف الموظف غير صالح"),
});

export const employeeDetailQuerySchema = z.object({
  from: optionalDateString,
  to: optionalDateString,
  startDate: optionalDateString,
  endDate: optionalDateString,
  dealStatus: z
    .enum([
      DEAL_STATUS.NEW,
      DEAL_STATUS.IN_PROGRESS,
      DEAL_STATUS.PENDING_APPROVAL,
      DEAL_STATUS.PENDING_CONFIRMATION,
      DEAL_STATUS.CONFIRMED,
      DEAL_STATUS.WON,
      DEAL_STATUS.PENDING_LOSS_APPROVAL,
      DEAL_STATUS.LOST,
    ])
    .optional(),
  requestStatus: z.enum(["NEW", "ASSIGNED", "CLOSED"]).optional(),
  stageId: optionalUuid,
  search: z.string().trim().optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(100).optional().default(20),
});

export const exportEmployeeDetailQuerySchema = z.object({
  from: optionalDateString,
  to: optionalDateString,
  startDate: optionalDateString,
  endDate: optionalDateString,
  dealStatus: z
    .enum([
      DEAL_STATUS.NEW,
      DEAL_STATUS.IN_PROGRESS,
      DEAL_STATUS.PENDING_APPROVAL,
      DEAL_STATUS.PENDING_CONFIRMATION,
      DEAL_STATUS.CONFIRMED,
      DEAL_STATUS.WON,
      DEAL_STATUS.PENDING_LOSS_APPROVAL,
      DEAL_STATUS.LOST,
    ])
    .optional(),
  requestStatus: z.enum(["NEW", "ASSIGNED", "CLOSED"]).optional(),
  stageId: optionalUuid,
  search: z.string().trim().optional(),
});

export type ListEmployeeStatsQuery = z.infer<typeof listEmployeeStatsQuerySchema>;
export type ExportAllEmployeeStatsQuery = z.infer<typeof exportAllEmployeeStatsQuerySchema>;
export type EmployeeDetailQuery = z.infer<typeof employeeDetailQuerySchema>;
export type ExportEmployeeDetailQuery = z.infer<typeof exportEmployeeDetailQuerySchema>;
