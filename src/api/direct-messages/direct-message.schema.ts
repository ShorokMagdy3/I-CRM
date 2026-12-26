import { z } from "zod";

const uuid = z.string().uuid();
export const userParamsSchema = z.object({ userId: uuid });
export const conversationParamsSchema = z.object({ conversationId: uuid });
export const messagesQuerySchema = z.object({ cursor: uuid.optional(), limit: z.coerce.number().int().min(1).max(100).default(30) });
export const sendMessageSchema = z.object({
  content: z.string().trim().max(5000).default(""),
  kind: z.enum(["TEXT", "EMOJI", "STICKER", "FILE", "VOICE"]).default("TEXT"),
  stickerUrl: z.string().url().max(2000).optional(),
  replyToId: uuid.optional(),
}).superRefine((value, ctx) => {
  if (value.kind === "STICKER" && !value.stickerUrl) ctx.addIssue({ code: "custom", path: ["stickerUrl"], message: "Sticker URL is required" });
  if (["TEXT", "EMOJI"].includes(value.kind) && !value.content) ctx.addIssue({ code: "custom", path: ["content"], message: "Message content is required" });
});
