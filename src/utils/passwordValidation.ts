import { z } from "zod";

export const PASSWORD_RULES_SUMMARY =
  "كلمة المرور يجب أن تحتوي على 8 أحرف على الأقل، وحرف كبير (A-Z)، وحرف صغير (a-z)، ورقم (0-9)، ورمز خاص (مثل !@#$%^&*)";

export function getMissingPasswordRequirements(password: string): string[] {
  const missing: string[] = [];
  if (password.length < 8) missing.push("8 أحرف على الأقل");
  if (!/[A-Z]/.test(password)) missing.push("حرف كبير (A-Z)");
  if (!/[a-z]/.test(password)) missing.push("حرف صغير (a-z)");
  if (!/[0-9]/.test(password)) missing.push("رقم (0-9)");
  if (!/[^A-Za-z0-9\s]/.test(password)) missing.push("رمز خاص (مثل !@#$%^&*)");
  return missing;
}

export const strongPasswordSchema = z.string().superRefine((val, ctx) => {
  const missing = getMissingPasswordRequirements(val);
  if (missing.length > 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `كلمة المرور يجب أن تحتوي على: ${missing.join("، ")}`,
    });
  }
});
