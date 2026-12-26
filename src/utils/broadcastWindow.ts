import { prisma } from "../lib/prisma.js";
import { AppError } from "./appError.js";
import { buildTemplateMessage, type TemplateParams } from "./whatsappTemplate.js";

const WINDOW_MS = 24 * 60 * 60 * 1000;

interface BroadcastChat {
  channel: string;
  lastCustomerMessageAt: Date | null;
}

/** Counts the WhatsApp chats that can only be reached with an approved template. */
export function countChatsNeedingTemplate(chats: BroadcastChat[]): number {
  const now = Date.now();
  return chats.filter(
    (chat) =>
      chat.channel === "WHATSAPP" &&
      (!chat.lastCustomerMessageAt || now - new Date(chat.lastCustomerMessageAt).getTime() >= WINDOW_MS),
  ).length;
}

/**
 * Rejects the whole broadcast, before anything is queued, when a template is needed but is
 * missing, not approved, or lacks values. Otherwise every job would fail unseen in the worker.
 */
export async function assertBroadcastTemplate(
  chats: BroadcastChat[],
  templateId: unknown,
  params: TemplateParams,
  companyId: string | null,
): Promise<void> {
  const count = countChatsNeedingTemplate(chats);
  if (count === 0) return;
  if (typeof templateId !== "string" || !templateId) {
    throw new AppError(
      `يجب اختيار قالب واتساب معتمد: ${count} من المحادثات خارج نافذة الـ 24 ساعة`,
      400,
    );
  }
  const template = await prisma.whatsAppTemplate.findFirst({
    where: { id: templateId, status: "APPROVED", ...(companyId ? { companyId } : {}) },
  });
  if (!template) throw new AppError("قالب واتساب غير موجود أو غير معتمد", 400);
  buildTemplateMessage(template, params);
}
