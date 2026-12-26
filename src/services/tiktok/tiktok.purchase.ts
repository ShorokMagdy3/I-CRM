import { prisma } from "../../lib/prisma.js";
import { parseTikTokMessage } from "../attribution/attribution.service.js";
import { resolveTikTokEventTarget, sendTikTokConversionEvent } from "./tiktok.events.js";

/** Reports a won deal to TikTok when its customer came from a TikTok ad. Never throws. */
export async function sendTikTokPurchaseEvent(dealId: string) {
  try {
    const deal = await prisma.deal.findUnique({
      where: { id: dealId },
      include: { customer: { include: { attribution: true, company: true } } },
    });
    const customer = deal?.customer;
    const attribution = customer?.attribution;
    if (!deal || !customer?.phone || attribution?.channel !== "TIKTOK") return null;
    if (deal.value == null || !deal.currency) return null;

    const target = resolveTikTokEventTarget(customer.company);
    if (!target) return null;

    // The original ad message carries TikTok's tracking ID; any other text stays private
    const adMessage = attribution.rawPrefilledMsg;
    const messageText = adMessage && parseTikTokMessage(adMessage) ? adMessage : undefined;

    return await sendTikTokConversionEvent({
      ...target,
      eventName: "CompletePayment",
      eventId: `tk_purchase_${dealId}`,
      eventTime: deal.reviewedAt ?? new Date(),
      phone: customer.phone,
      waId: customer.phone,
      ttclid: attribution.ttclid,
      imAccountId: customer.company.phoneNumber,
      messageText,
      companyId: customer.companyId,
      customerId: customer.id,
      properties: {
        content_name: "Deal Won",
        value: Number(deal.value),
        currency: deal.currency,
      },
    });
  } catch (err: any) {
    console.error("[TikTok Purchase Event Error]:", err?.message || err);
    return null;
  }
}
