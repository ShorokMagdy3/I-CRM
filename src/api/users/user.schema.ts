import z from "zod"
import { INVALID_EMAIL_DOMAIN_MESSAGE, isAllowedEmailForSchema } from "../../utils/emailDomain.js"
import { strongPasswordSchema } from "../../utils/passwordValidation.js"

export const createUserSchema = z.object({
  name: z.string().min(1),
  email: z.string().trim().email().min(1).refine(isAllowedEmailForSchema, { message: INVALID_EMAIL_DOMAIN_MESSAGE }),
  password: strongPasswordSchema,
  passwordConfirm: z.string().min(1, "تأكيد كلمة المرور مطلوب"),
  roleId: z.string().uuid().optional(),
  companyId: z.string().uuid().optional(),
  managerId: z.string().uuid().optional(),
  departmentId: z.string().uuid().optional(),
  teamId: z.string().uuid().optional(),
  jobTitle: z.string().optional(),
  personalPhoneCode: z.string().nullable().optional(),
  personalPhone: z.string().nullable().optional(),
  workPhoneCode: z.string().nullable().optional(),
  workPhone: z.string().nullable().optional(),
  pbxExtension: z.string().trim().min(1).max(32).nullable().optional(),
  pbxSipPassword: z.string().min(1).max(128).nullable().optional(),
});

export const updateMeSchema = z.object({
  name: z.string().trim().min(1).optional(),
  personalPhoneCode: z.string().trim().nullable().optional(),
  personalPhone: z.string().trim().nullable().optional(),
  workPhoneCode: z.string().trim().nullable().optional(),
  workPhone: z.string().trim().nullable().optional(),
  avatarUrl: z.string().trim().nullable().optional(),
  profileImageUrl: z.string().trim().nullable().optional(),
  jobTitle: z.string().trim().nullable().optional(),
  showNameInMessages: z.boolean().optional(),
});

export const updateUserSchema = z.object({
    name: z.string().optional(),
    roleId: z.string().uuid().optional(),
    companyId: z.string().uuid().optional(),
    managerId: z.string().uuid().optional(),
    departmentId: z.string().uuid().optional(),
    teamId: z.string().uuid().optional(),
    jobTitle: z.string().optional(),
    personalPhoneCode: z.string().nullable().optional(),
    personalPhone: z.string().nullable().optional(),
    workPhoneCode: z.string().nullable().optional(),
    workPhone: z.string().nullable().optional(),
    profileImageUrl: z.string().nullable().optional(),
    showNameInMessages: z.boolean().optional(),
    maxOpenRequests: z.number().int().min(1).max(1000).nullable().optional(),
    pbxExtension: z.string().trim().min(1).max(32).nullable().optional(),
    pbxSipPassword: z.string().min(1).max(128).nullable().optional(),
});

export const updatePbxExtensionSchema = z.object({
  pbxExtension: z.string().trim().min(1).max(32).nullable(),
  pbxSipPassword: z.string().min(1).max(128).nullable().optional(),
});

export const reassignUserSchema = z.object({
  departmentId: z.string().uuid().nullable().optional(),
  teamId: z.string().uuid().nullable().optional(),
});

export const updateReviewScopeSchema = z.object({
  userIds: z.array(z.string().uuid()).optional().default([]),
  teamIds: z.array(z.string().uuid()).optional().default([]),
});

export const userByNameSchema = z.object({
    name: z.string()
});

export const userParamsSchema = z.object({
  id: z.string().uuid()
});

export const getUsersQuerySchema = z.object({
  companyId: z.string().uuid().optional().or(z.literal('')),
  company_id: z.string().uuid().optional().or(z.literal('')),
  search: z.string().trim().optional(),
}).passthrough();


/**
 * Normalizes a (code, number) phone pair.
 * - code: "+20" / "20" / "0020" -> "+20"
 * - number: digits only (spaces, dashes, parentheses stripped; a leading trunk "0" is removed)
 * Returns only the keys that were provided in `input`, so it is safe for PATCH.
 */
export function parsePhonePair(
  input: Record<string, any>,
  prefix: "personalPhone" | "workPhone",
): Record<string, string | null> {
  const codeKey = `${prefix}Code`;
  const hasCode = input[codeKey] !== undefined;
  const hasNumber = input[prefix] !== undefined;
  if (!hasCode && !hasNumber) return {};

  const rawCode = input[codeKey];
  const rawNumber = input[prefix];

  const numberDigits =
    rawNumber === null || rawNumber === undefined
      ? ""
      : String(rawNumber).replace(/[^\d]/g, "").replace(/^0+/, "");
  const codeDigits =
    rawCode === null || rawCode === undefined
      ? ""
      : String(rawCode).replace(/[^\d]/g, "").replace(/^0{2}/, "");

  // Clearing: empty number (or explicit null) clears both
  if (hasNumber && numberDigits === "") {
    return { [codeKey]: null, [prefix]: null };
  }

  if (hasNumber && !codeDigits && !hasCode) {
    throw new Error(`يجب إرسال كود الدولة مع رقم الهاتف (${codeKey})`);
  }
  if (codeDigits && (codeDigits.length < 1 || codeDigits.length > 4)) {
    throw new Error("كود الدولة غير صالح");
  }
  if (numberDigits && (numberDigits.length < 4 || numberDigits.length > 14)) {
    throw new Error("رقم الهاتف غير صالح");
  }
  if (numberDigits && !codeDigits) {
    throw new Error(`يجب إرسال كود الدولة مع رقم الهاتف (${codeKey})`);
  }

  const out: Record<string, string | null> = {};
  if (hasCode) out[codeKey] = codeDigits ? `+${codeDigits}` : null;
  if (hasNumber) out[prefix] = numberDigits || null;
  return out;
}