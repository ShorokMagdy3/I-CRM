import z from "zod";

export const tikTokAppParamsSchema = z.object({
  id: z.string().uuid("معرف التطبيق غير صالح"),
});

export const createTikTokAppSchema = z.object({
  name: z.string().trim().min(1, "اسم التطبيق مطلوب").max(120, "اسم التطبيق طويل جداً"),
  appId: z.string().trim().min(1, "معرف تطبيق تيك توك (App ID) مطلوب"),
  appSecret: z.string().trim().min(1, "المفتاح السري (App Secret) مطلوب"),
  redirectUri: z
    .string()
    .trim()
    .url("رابط إعادة التوجيه (Redirect URI) غير صالح")
    .or(z.literal(""))
    .nullable()
    .optional(),
  isActive: z.boolean().optional(),
  isDefault: z.boolean().optional(),
});

export const updateTikTokAppSchema = z
  .object({
    name: z.string().trim().min(1, "اسم التطبيق مطلوب").max(120, "اسم التطبيق طويل جداً").optional(),
    appId: z.string().trim().min(1, "معرف تطبيق تيك توك (App ID) مطلوب").optional(),
    appSecret: z.string().trim().min(1, "المفتاح السري (App Secret) مطلوب").optional(),
    redirectUri: z
      .string()
      .trim()
      .url("رابط إعادة التوجيه (Redirect URI) غير صالح")
      .or(z.literal(""))
      .nullable()
      .optional(),
    isActive: z.boolean().optional(),
    isDefault: z.boolean().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: "يجب إرسال حقل واحد على الأقل للتحديث",
  });
