import z from "zod"

const slugSchema = z
  .string()
  .trim()
  .min(1)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "الـ slug يجب أن يحتوي على حروف إنجليزية صغيرة وأرقام وشرطات فقط");

export const createCompanySchema = z.object({
  slug: slugSchema.optional(),
  name: z.string().min(1, "اسم الشركة مطلوب"),
  managerId: z.string().uuid().nullable().optional(),
  managerIds: z.array(z.string().uuid()).optional(),
  phoneNumber: z.string().optional(),
  phoneNumberId: z.string().optional(),
  whatsappToken: z.string().optional(),
})

export const updateCompanySchema = z.object({
  slug: slugSchema.optional(),
  name: z.string().optional(),
  managerId: z.string().uuid().nullable().optional(),
  managerIds: z.array(z.string().uuid()).optional(),
  phoneNumber: z.string().optional(),
  phoneNumberId: z.string().optional(),
  whatsappToken: z.string().optional(),
})

export const companyParamsSchema = z.object({
  id: z.string().uuid(),
})

export const updateWhatsappCredentialsSchema = z.object({
  phoneNumber: z.string().min(1).nullable().optional(),
  phoneNumberId: z.string().min(1).nullable().optional(),
  whatsappBusinessAccountId: z.string().trim().min(1).nullable().optional(),
  whatsappToken: z.string().min(1).nullable().optional(),
})

export const updateInstagramCredentialsSchema = z.object({
  instagramAccountId: z.string().trim().min(1).nullable().optional(),
  instagramAccessToken: z.string().trim().min(1).nullable().optional(),
  metaAppSecret: z.string().trim().min(1).nullable().optional(),
})

export const updateAttributionSchema = z.object({
  metaAdsAccessToken: z.string().nullable().optional(),
  metaDatasetId: z.string().nullable().optional(),
  metaConversionsAccessToken: z.string().nullable().optional(),
  metaPageId: z.string().nullable().optional(),
  metaTestEventCode: z.string().nullable().optional(),
})

export const updateTikTokCredentialsSchema = z.object({
  advertiserId: z.string().trim().min(1, "رقم الحساب الإعلاني (Advertiser ID) مطلوب"),
  accessToken: z.string().trim().min(1, "الـ Access Token مطلوب").optional(),
  eventsAccessToken: z.string().trim().min(1).nullable().optional(),
})

export const patchTikTokEventsCredentialsSchema = z.object({
  eventsAccessToken: z.string().trim().min(1).nullable().optional(),
  tiktokEventsAccessToken: z.string().trim().min(1).nullable().optional(),
  eventSetId: z.string().trim().min(1).nullable().optional(),
  tiktokEventSetId: z.string().trim().min(1).nullable().optional(),
  offlineEventSetId: z.string().trim().min(1).nullable().optional(),
  tiktokOfflineEventSetId: z.string().trim().min(1).nullable().optional(),
})

export const assignCompanyTikTokAppSchema = z.object({
  tiktokAppId: z.string().uuid("معرف تطبيق تيك توك غير صالح").nullable(),
})

export const updateWhatsappProfileSchema = z.object({
  name: z.string().trim().max(256).nullable().optional(),
  description: z.string().trim().max(512).nullable().optional(),
  about: z.string().trim().max(139).nullable().optional(),
  address: z.string().trim().max(256).nullable().optional(),
  email: z.string().trim().email("بريد إلكتروني غير صالح").or(z.literal("")).nullable().optional(),
  website: z.string().trim().url("رابط موقع غير صالح").or(z.literal("")).nullable().optional(),
  facebook: z.string().trim().url("رابط فيسبوك غير صالح").or(z.literal("")).nullable().optional(),
  instagram: z.string().trim().url("رابط انستغرام غير صالح").or(z.literal("")).nullable().optional(),
  imageUrl: z.string().trim().url("رابط صورة غير صالح").or(z.literal("")).nullable().optional(),
})

export const applyWhatsappDisplayNameSchema = z.object({
  pin: z
    .string()
    .trim()
    .regex(/^\d{6}$/, "رمز التحقق الثنائي (PIN) يجب أن يتكون من 6 أرقام"),
})

export const updateCompanyProfileSchema = z.object({
  name: z.string().trim().min(1, "اسم الشركة مطلوب").optional(),
  slug: slugSchema.optional(),
  tradeName: z.string().trim().nullable().optional(),
  email: z.string().trim().email("بريد إلكتروني غير صالح").or(z.literal("")).nullable().optional(),
  website: z.string().trim().url("رابط موقع غير صالح").or(z.literal("")).nullable().optional(),
  address: z.string().trim().nullable().optional(),
  industry: z.string().trim().nullable().optional(),
  employeeCountRange: z.string().trim().nullable().optional(),
  additionalPhones: z.array(z.string().trim()).optional(),
  phoneNumber: z.string().trim().nullable().optional(),
  logoUrl: z.string().trim().url("رابط لوجو غير صالح").or(z.literal("")).nullable().optional(),
});

export const updateWelcomeMessageSchema = z
  .object({
    enabled: z.boolean().optional(),
    message: z.string().trim().max(4096, "نص الرسالة الترحيبية طويل جداً").nullable().optional(),
  })
  .refine((data) => data.enabled !== undefined || data.message !== undefined, {
    message: "يجب إرسال حقل واحد على الأقل للتحديث",
  });

const timeStringSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "صيغة الوقت يجب أن تكون HH:mm (مثال: 09:00)");

export const workingHourDaySchema = z.object({
  dayOfWeek: z.number().int().min(0, "رقم اليوم يجب أن يكون بين 0 و 6").max(6, "رقم اليوم يجب أن يكون بين 0 و 6"),
  isWorkingDay: z.boolean(),
  startTime: timeStringSchema.default("09:00"),
  endTime: timeStringSchema.default("17:00"),
});

export const updateCompanyWorkingHoursSchema = z.object({
  timezone: z.string().trim().min(1, "المنطقة الزمنية غير صالحة").max(100).optional(),
  days: z
    .array(workingHourDaySchema)
    .min(1, "يجب تحديد يوم واحد على الأقل")
    .max(7, "الحد الأقصى 7 أيام")
    .refine(
      (days) => new Set(days.map((d) => d.dayOfWeek)).size === days.length,
      { message: "لا يمكن تكرار نفس اليوم أكثر من مرة" },
    ),
});
