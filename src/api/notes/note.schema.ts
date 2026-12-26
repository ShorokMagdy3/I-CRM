import { z } from "zod";

export const noteVisibilityEnum = z.enum(["PRIVATE", "SHARED"]);

export const noteIdParamsSchema = z.object({
  id: z.string().uuid("معرف الملاحظة غير صالح"),
});

// Multipart form fields always arrive as strings
const booleanField = z.union([
  z.boolean(),
  z.enum(["true", "false"]).transform((v) => v === "true"),
]);

const contentField = z
  .string()
  .trim()
  .max(5000, "الحد الأقصى لطول الملاحظة هو 5000 حرف");

const removeAttachmentIdsField = z
  .union([z.string().transform((v) => v.split(",")), z.array(z.string())])
  .transform((ids) => ids.map((id) => id.trim()).filter(Boolean))
  .pipe(z.array(z.string().uuid("معرف المرفق غير صالح")));

// Content may be empty when files are attached; the service enforces that at
// least one of them is present.
export const createScopedNoteBodySchema = z.object({
  content: contentField.optional().default(""),
  visibility: noteVisibilityEnum.optional().default("PRIVATE"),
  isPinned: booleanField.optional().default(false),
});

export const createCustomerScopedNoteBodySchema = createScopedNoteBodySchema.extend({
  dealId: z.string().uuid("معرف الصفقة غير صالح").nullable().optional(),
});

export const createNoteBodySchema = createScopedNoteBodySchema
  .extend({
    customerId: z.string().uuid("معرف العميل غير صالح").optional(),
    dealId: z.string().uuid("معرف الصفقة غير صالح").optional(),
  })
  .refine((data) => Boolean(data.customerId || data.dealId), {
    message: "يجب تحديد العميل أو الصفقة",
    path: ["customerId"],
  });

export const updateNoteBodySchema = z.object({
  content: contentField.optional(),
  visibility: noteVisibilityEnum.optional(),
  isPinned: booleanField.optional(),
  removeAttachmentIds: removeAttachmentIdsField.optional(),
});

export const togglePinBodySchema = z
  .object({
    isPinned: z.boolean().optional(),
  })
  .optional();

export const listNotesQuerySchema = z.object({
  visibility: noteVisibilityEnum.optional(),
  isPinned: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === "true")),
  search: z.string().trim().max(200).optional(),
  includeCustomerNotes: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v === "true"),
  dealId: z.string().uuid("معرف الصفقة غير صالح").optional(),
  onlyGeneral: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v === "true"),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

export type CreateScopedNoteInput = z.infer<typeof createScopedNoteBodySchema>;
export type CreateCustomerScopedNoteInput = z.infer<typeof createCustomerScopedNoteBodySchema>;
export type CreateNoteInput = z.infer<typeof createNoteBodySchema>;
export type UpdateNoteInput = z.infer<typeof updateNoteBodySchema>;
export type ListNotesQuery = z.infer<typeof listNotesQuerySchema>;
