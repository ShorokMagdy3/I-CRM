import { z } from "zod";
import { Permissions } from "../../../generated/prisma/index.js";



export const createRoleSchema = z.object({
  name: z.string().min(2),
  permissions: z.array(z.enum(Permissions)),
  companyId: z.string().uuid().nullable().optional(),
});


export const updateRoleSchema = createRoleSchema.partial()

export const roleParamsSchema = z.object({
  id: z.string().uuid()
})