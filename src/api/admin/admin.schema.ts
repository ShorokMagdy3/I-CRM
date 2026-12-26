import z from 'zod'
import { INVALID_EMAIL_DOMAIN_MESSAGE, isAllowedEmailForSchema } from '../../utils/emailDomain.js'
import { strongPasswordSchema } from '../../utils/passwordValidation.js'


export const loginSchema = z.object({
    email: z.email().min(1, "البريد الإلكتروني مطلوب"),
    password: z.string().min(5)
}) 
export const createAdminSchema = z.object({
    name: z.string(),
    email: z.email().min(1, "البريد الإلكتروني مطلوب").refine(isAllowedEmailForSchema, { message: INVALID_EMAIL_DOMAIN_MESSAGE }),
    password: strongPasswordSchema,
    passwordConfirm: z.string().min(1, "تأكيد كلمة المرور مطلوب")
})

export const adminCreateUserSchema = z.object({
    name: z.string().min(1, "الاسم مطلوب"),
    email: z.string().email().min(1, "البريد الإلكتروني مطلوب").refine(isAllowedEmailForSchema, { message: INVALID_EMAIL_DOMAIN_MESSAGE }),
    password: strongPasswordSchema,
    passwordConfirm: z.string().min(1, "تأكيد كلمة المرور مطلوب"),
    role: z.string().optional(),
    managerId: z.string().uuid().optional(),
    departmentId: z.string().uuid(),
    teamId: z.string().uuid().optional(),
})

export const adminUpdateUserRoleSchema = z.object({
    role: z.string().min(1, "الدور مطلوب"),
    departmentId: z.string().uuid().optional(),
    teamId: z.string().uuid().optional(),
})

export const userParamsSchema = z.object({
    id: z.string().uuid(),
})