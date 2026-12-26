import z from 'zod'
import { INVALID_EMAIL_DOMAIN_MESSAGE, isAllowedEmailForSchema } from '../../utils/emailDomain.js'
import { strongPasswordSchema } from '../../utils/passwordValidation.js'

export const loginSchema = z.object({
    email: z.email().min(1, "البريد الإلكتروني مطلوب"),
    password: z.string().min(5)
}) 


export const forgetPasswordSchema = z.object({
    email: z.email().min(1, "البريد الإلكتروني مطلوب"),
}) 


export const verifyCodeSchema = z.object({
    code: z.string()
}) 

export const resetPasswordSchema = z.object({
    password: strongPasswordSchema,
    passwordConfirm: z.string().min(1, "تأكيد كلمة المرور مطلوب")
}) 

export const resetPasswordParamsSchema = z.object({
   token: z.string() 
})

const optionalUuid = z.preprocess(
    (value) => (value === '' || value === null ? undefined : value),
    z.string().uuid().optional(),
)

export const invitationSchema = z.object({
    email: z
        .string()
        .trim()
        .email()
        .transform((value) => value.toLowerCase())
        .refine(isAllowedEmailForSchema, { message: INVALID_EMAIL_DOMAIN_MESSAGE }),
    roleId: z.string().uuid(),
    companyId: optionalUuid,
    departmentId: optionalUuid,
    teamId: optionalUuid,
})

export const invitationTokenSchema = z.object({
    token: z.string().min(1),
})

export const acceptInvitationSchema = z.object({
    token: z.string().min(1),
    name: z.string().trim().min(1).max(255),
    email: z
        .string()
        .trim()
        .email()
        .transform((value) => value.toLowerCase())
        .refine(isAllowedEmailForSchema, { message: INVALID_EMAIL_DOMAIN_MESSAGE }),
    password: strongPasswordSchema,
    passwordConfirm: z.string().min(1, "تأكيد كلمة المرور مطلوب"),
}).refine((data) => data.password === data.passwordConfirm, {
    message: "كلمتا المرور غير متطابقتين",
    path: ["passwordConfirm"],
})

export const changePasswordSchema = z.object({
    oldPassword: z.string().min(1, "كلمة المرور الحالية مطلوبة"),
    newPassword: strongPasswordSchema,
    newPasswordConfirm: z.string().min(1, "تأكيد كلمة المرور الجديدة مطلوب")
})  

export const refreshTokenSchema = z.object({
    refreshToken: z.string().min(1, "رمز التحديث مطلوب")
})


export const resendCodeSchema = z.object({
    resendCodeToken: z.string()
})


