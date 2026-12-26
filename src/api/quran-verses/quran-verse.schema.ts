import z from "zod";

const optionalSurahNameSchema = z
  .string()
  .trim()
  .max(100, "اسم السورة طويل جدًا")
  .nullable()
  .optional();

const optionalAyahNumberSchema = z
  .union([z.string(), z.number()])
  .transform((val) => String(val).trim())
  .refine((val) => val.length <= 30, "رقم الآية طويل جدًا")
  .nullable()
  .optional();

export const createQuranVerseSchema = z.object({
  text: z
    .string({ message: "نص الآية مطلوب" })
    .trim()
    .min(1, "نص الآية مطلوب")
    .max(2000, "نص الآية طويل جدًا"),
  surahName: optionalSurahNameSchema,
  ayahNumber: optionalAyahNumberSchema,
  isActive: z.boolean().optional(),
  isPinned: z.boolean().optional(),
});

export const updateQuranVerseSchema = z
  .object({
    text: z
      .string()
      .trim()
      .min(1, "نص الآية لا يمكن أن يكون فارغًا")
      .max(2000, "نص الآية طويل جدًا")
      .optional(),
    surahName: optionalSurahNameSchema,
    ayahNumber: optionalAyahNumberSchema,
    isActive: z.boolean().optional(),
    isPinned: z.boolean().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: "يجب إرسال حقل واحد على الأقل للتحديث",
  });

export const updateQuranVerseSettingsSchema = z.object({
  dailyRotationEnabled: z.boolean({
    message: "حالة التبديل اليومي مطلوبة",
  }),
});

export const quranVerseIdParamsSchema = z.object({
  id: z.string().uuid("معرّف الآية غير صالح"),
});

export type CreateQuranVerseInput = z.infer<typeof createQuranVerseSchema>;
export type UpdateQuranVerseInput = z.infer<typeof updateQuranVerseSchema>;
export type UpdateQuranVerseSettingsInput = z.infer<
  typeof updateQuranVerseSettingsSchema
>;
