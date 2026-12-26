import { prisma } from "../../lib/prisma.js";
import { dispatchSupplierWaCommand } from "../supplierWhatsapp/redisBridge.js";

/** Gap between two welcome messages from the same number. */
export const WELCOME_GAP_MS = 5_000;

/** The company number the user talks from: their own link, else their team's, else the team they lead. */
export async function findLinkedNumberForUser(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      companyWaNumberLink: { select: { number: true } },
      team: { select: { companyWaNumberLink: { select: { number: true } } } },
      ledTeam: { select: { companyWaNumberLink: { select: { number: true } } } },
    },
  });
  return (
    user?.companyWaNumberLink?.number ??
    user?.team?.companyWaNumberLink?.number ??
    user?.ledTeam?.companyWaNumberLink?.number ??
    null
  );
}

export function buildWelcomeText(input: {
  customerName?: string | null | undefined;
  companyName?: string | null | undefined;
}): string {
  const customer = input.customerName?.trim();
  const company = input.companyName?.trim();
  return [
    customer ? `يا هلا ومرحبا ${customer} 👋` : "يا هلا ومرحبا 👋",
    `معك ${company || "فريق خدمة العملاء"}، وصلنا طلبك وبنكون معك خطوة بخطوة.`,
    "إذا عندك أي استفسار حنا حاضرين وبخدمتك، تقدر تراسلنا هنا على طول.",
  ].join("\n");
}

/**
 * After a customer is assigned: queue a welcome from the assignee's company number so the chat
 * appears on that number's phone. Skipped when the assignee has no number or the chat already
 * exists on that number. If the number is offline it waits and is sent once it connects.
 * Never throws: assignment must not fail because of it.
 */
export async function queueCompanyNumberWelcome(chatId: string, assigneeId: string): Promise<string | null> {
  try {
    const number = await findLinkedNumberForUser(assigneeId);
    if (!number?.isActive) return null;

    const chat = await prisma.chat.findUnique({
      where: { id: chatId },
      select: { channel: true, customer: { select: { companyId: true, phone: true } } },
    });
    if (!chat || chat.channel !== "WHATSAPP" || !chat.customer?.phone) return null;
    if (chat.customer.companyId !== number.companyId) return null;

    const onNumber = await prisma.message.findFirst({
      where: { chatId, waNumberId: number.id },
      select: { id: true },
    });
    if (onNumber) return null;

    await prisma.companyWaWelcome.upsert({
      where: { chatId_numberId: { chatId, numberId: number.id } },
      create: { chatId, numberId: number.id, assigneeId },
      update: { assigneeId, status: "PENDING", error: null },
    });
    await dispatchSupplierWaCommand("company-number-send-welcomes", { numberId: number.id });
    return number.id;
  } catch (err: any) {
    console.error(`[companyWaWelcome] Could not queue welcome for chat ${chatId}:`, err?.message || err);
    return null;
  }
}
