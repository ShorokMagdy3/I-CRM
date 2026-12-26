import z from 'zod'
import { TaskStatus } from '../../../generated/prisma/index.js';


export const createTaskSchema = z.object({
  title: z.string().min(2),
  description: z.string().min(2),
  assignedTo: z.union([z.array(z.string()), z.string()]).optional(),
  companyId: z.string().uuid('تنسيق معرف الشركة غير صالح').optional(),

  endDate: z.coerce.date().refine((date) => date > new Date(), {
    message: "يجب أن يكون تاريخ النهاية في المستقبل",
  }),
});

export const updateTaskSchema = createTaskSchema.partial()

export const updateTaskStatusSchema = z.object({
    status: z.enum([ TaskStatus.IN_PROGRESS, TaskStatus.COMPLETED]) 
});

export const taskParamsSchema = z.object({
    id: z.string().uuid()
})

const optionalCompanyIdQueryParam = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
  z.string().uuid('تنسيق معرف الشركة غير صالح').optional(),
);

export const taskListQuerySchema = z.object({
  companyId: optionalCompanyIdQueryParam,
});