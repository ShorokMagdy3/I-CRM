import z from "zod"

export const createDepartmentSchema = z.object({
  name: z.string().trim().min(1, "اسم القسم مطلوب"),
  companyId: z.string().uuid("الشركة غير صحيحة"),
  headId: z.string().uuid().optional(),
  canManageAllRequests: z.boolean().optional(),
})

export const updateDepartmentSchema = z.object({
  name: z.string().trim().min(1).optional(),
  companyId: z.string().uuid().nullable().optional(),
  headId: z.string().uuid().nullable().optional(),
  canManageAllRequests: z.boolean().optional(),
})

export const departmentParamsSchema = z.object({
  id: z.string().uuid(),
})

