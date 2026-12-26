import z from "zod"

export const createTeamSchema = z.object({
  name: z.string().min(1, "اسم الفريق مطلوب"),
  departmentId: z.string().uuid("القسم مطلوب"),
  leaderId: z.string().uuid().optional(),
})

export const updateTeamSchema = z.object({
  name: z.string().optional(),
  departmentId: z.string().uuid().optional(),
  leaderId: z.string().uuid().nullable().optional(),
})

export const teamParamsSchema = z.object({
  id: z.string().uuid(),
})
