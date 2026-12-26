import { z } from "zod";

const uuid = z.string().uuid();

export const groupIdParamsSchema = z.object({
  groupId: uuid,
});

export const groupMemberParamsSchema = groupIdParamsSchema.extend({
  userId: uuid,
});

export const groupMessageParamsSchema = groupIdParamsSchema.extend({
  messageId: uuid,
});

export const listGroupsQuerySchema = z.object({
  search: z
    .string()
    .trim()
    .optional()
    .transform((val) => (val && val.length > 0 ? val : undefined)),
});

export const createGroupSchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(1000).optional(),
  companyId: uuid.optional(),
  memberIds: z.array(uuid).max(100).optional(),
});

export const updateGroupSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().max(1000).nullable().optional(),
}).refine((value) => value.name !== undefined || value.description !== undefined, {
  message: "يجب توفير اسم المجموعة أو وصفها",
});

export const groupMemberSchema = z.object({
  userId: uuid,
});

export const groupMemberRoleSchema = z.object({
  role: z.enum(["ADMIN", "MEMBER"]),
});

export const createGroupMessageSchema = z.object({
  content: z.string().trim().max(5000).optional().default(""),
  kind: z.enum(["TEXT", "EMOJI", "STICKER", "FILE", "VOICE"]).default("TEXT"),
  stickerUrl: z.string().url().max(2000).optional(),
  mentionedUserIds: z.array(uuid).max(100).default([]),
  replyToId: uuid.optional(),
}).superRefine((value, ctx) => {
  if (value.kind === "STICKER" && !value.stickerUrl) ctx.addIssue({ code: "custom", path: ["stickerUrl"], message: "Sticker URL is required" });
});

export const groupMessagesQuerySchema = z.object({
  cursor: uuid.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const groupMessageReceiptSchema = z.object({
  status: z.enum(["DELIVERED", "READ"]),
});
