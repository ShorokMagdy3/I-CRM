import axios from "axios";
import { Prisma } from "../../../generated/prisma/index.js";
import env from "../../env.js";
import { prisma } from "../../lib/prisma.js";
import { normalizePhoneNumber } from "../../utils/normalizePhone.js";
import { parseFacebookReferral, type AdChannel, type FacebookReferral } from "./facebook.referral.js";
import {
  META_GRAPH_BASE_URL,
  enqueueMetaConversionEvent,
  sendFacebookConversionEvent,
} from "./facebook.events.js";
import {
  extractWhatsAppSenderIdentity,
  resolveCompanyFromMetadata,
} from "../../api/webhooks/webhook.services.js";

const GRAPH_URL = META_GRAPH_BASE_URL;




/** توقيت الحدث من رسالة واتساب (ثواني أو مللي) — event_time لازم يكون وقت الحدث نفسه */
export function resolveMessageEventTime(message: any): Date {
  const ts = Number(message?.timestamp);
  if (Number.isFinite(ts) && ts > 0) {
    return new Date(ts > 1e12 ? ts : ts * 1000);
  }
  return new Date();
}

export function detectChannelFromPlatforms(platforms?: string[] | null): AdChannel | null {
  if (!platforms || platforms.length === 0) return null;
  const set = new Set(platforms.map((p) => p.toLowerCase()).filter((p) => p === "facebook" || p === "instagram"));
  if (set.size !== 1) return null;
  return set.has("instagram") ? "INSTAGRAM" : "FACEBOOK";
}

const AD_INFO_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
type CachedAdInfo = {
  value: {
    adName: string | undefined;
    campaignId: string | undefined;
    campaignName: string | undefined;
    adSetId: string | undefined;
    channel: AdChannel | null;
  } | null;
  expiresAt: number;
};
const adInfoCache = new Map<string, CachedAdInfo>();

// يجيب اسم الإعلان والحملة والـ placement من الـ ad id باستخدام توكن الشركة
async function fetchAdInfo(adId: string, token?: string | null) {
  const accessToken = token || env.FACEBOOK_ADS_ACCESS_TOKEN;
  if (!accessToken) return null;

  const cached = adInfoCache.get(adId);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.value;
  }

  try {
    const { data } = await axios.get(`${GRAPH_URL}/${adId}`, {
      params: {
        fields: "name,campaign{id,name},adset{id,name,targeting}",
        access_token: accessToken,
      },
      timeout: 8000,
    });
    const result = {
      adName: data?.name as string | undefined,
      campaignId: data?.campaign?.id as string | undefined,
      campaignName: data?.campaign?.name as string | undefined,
      adSetId: data?.adset?.id as string | undefined,
      channel: detectChannelFromPlatforms(data?.adset?.targeting?.publisher_platforms),
    };
    adInfoCache.set(adId, { value: result, expiresAt: Date.now() + AD_INFO_CACHE_TTL_MS });
    return result;
  } catch (err: any) {
    console.error("[Facebook] fetchAdInfo failed:", err?.response?.data || err?.message);
    return null;
  }
}

export interface FacebookAttributionContext {
  customer?: { id: string } | null;
  company?: {
    id: string;
    metaAdsAccessToken?: string | null;
    metaDatasetId?: string | null;
    metaConversionsAccessToken?: string | null;
    whatsappBusinessAccountId?: string | null;
    metaPageId?: string | null;
    metaTestEventCode?: string | null;
    instagramAccountId?: string | null;
  } | null;
}

export async function handleFacebookAttribution(
  message: any,
  context?: FacebookAttributionContext,
) {
  try {
    const referral: FacebookReferral | null = parseFacebookReferral(message);
    if (!referral) return null;

    const targetCompany =
      context?.company ?? (await resolveCompanyFromMetadata(message.metadata));
    if (!targetCompany) return null;

    let customer: { id: string } | null = context?.customer ?? null;
    if (!customer) {
      const identity = extractWhatsAppSenderIdentity(message);
      customer = identity.whatsappUserId
        ? await prisma.customer.findUnique({
            where: {
              companyId_whatsappUserId: {
                companyId: targetCompany.id,
                whatsappUserId: identity.whatsappUserId,
              },
            },
          })
        : null;

      if (!customer && identity.phone) {
        customer = await prisma.customer.findUnique({
          where: {
            companyId_phone: {
              companyId: targetCompany.id,
              phone: identity.phone,
            },
          },
        });
      }

      if (!customer) {
        console.warn("[Facebook] customer not found yet for", identity.senderIdentifier);
        return null;
      }
    }

    const company = targetCompany;
    const info = referral.adId ? await fetchAdInfo(referral.adId, company?.metaAdsAccessToken) : null;
    const campaignId = referral.campaignId ?? info?.campaignId ?? null;
    const headline = referral.headline ?? info?.adName ?? null;
    const channel: AdChannel = info?.channel ?? referral.channel;

    await prisma.customerAttribution.upsert({
      where: { customerId: customer.id },
      create: {
        customerId: customer.id,
        channel,
        attributionType: "DETERMINISTIC",
        campaignId,
        adId: referral.adId,
        ctwaClid: referral.ctwaClid,
        adHeadline: headline,
        landingUrl: referral.sourceUrl,
        rawPrefilledMsg: referral.rawMessage,
      },
      update: {
        channel,
        attributionType: "DETERMINISTIC",
        campaignId,
        adId: referral.adId,
        ctwaClid: referral.ctwaClid ?? undefined,
        adHeadline: headline,
        landingUrl: referral.sourceUrl,
      } as Prisma.CustomerAttributionUpdateInput,
    });

    console.log(
      `[Facebook] Customer ${customer.id} attributed to ad ${referral.adId} campaign ${campaignId ?? "N/A"} (${channel}, ${referral.method})`,
    );

    // بنبعت LeadSubmitted لكل referral إعلاني حقيقي (CTWA)، بالـ ctwa_clid لو موجود،
    // وإلا بمسار الدوكس البديل: page_id + بيانات العميل المجزّأة
    if (referral.method === "CTWA_REFERRAL") {
      const customerRecord = customer as {
        id: string;
        phone?: string | null;
        email?: string | null;
      };
      sendFacebookConversionEvent({
        waMessageId: message.id,
        companyId: company.id,
        customerId: customer.id,
        ctwaClid: referral.ctwaClid,
        datasetId: company?.metaDatasetId,
        accessToken: company?.metaConversionsAccessToken,
        whatsappBusinessAccountId: company?.whatsappBusinessAccountId,
        metaPageId: company?.metaPageId ?? null,
        metaTestEventCode: company?.metaTestEventCode ?? null,
        customerPhone: customerRecord.phone ?? null,
        customerEmail: customerRecord.email ?? null,
        eventTime: resolveMessageEventTime(message),
        eventName: "LeadSubmitted",
      }).catch((e) => console.error("[Facebook CAPI] failed:", e?.response?.data ?? e?.message));
    }

    return { ...referral, channel, campaignId };
  } catch (err: any) {
    console.error("[Facebook Attribution Error]:", err?.message || err);
    return null;
  }
}

const META_AD_CHANNELS = new Set(["FACEBOOK", "INSTAGRAM"]);

/**
 * Real deal prices are never sent to Meta. Meta requires value/currency on Purchase,
 * so every won deal carries this same fixed value: Meta learns "who buys", not "for how much".
 */
export const META_PURCHASE_FIXED_VALUE = { value: 1, currency: "USD" } as const;

/**
 * Sends a funnel event for a customer whose latest attribution is a Meta ad.
 * - Click-to-WhatsApp (including Instagram placements): matched by ctwa_clid.
 * - Click-to-Instagram-Direct: matched by ig_sid (no ctwa_clid on that path).
 * Customers whose latest touch is another channel (e.g. TikTok) are skipped so Meta is not credited twice.
 * Meta does not deduplicate business-messaging events, so callers pass a stable event id.
 */
async function sendMetaFunnelEvent(opts: {
  customerId: string;
  companyId: string;
  eventName: "QualifiedLead" | "Purchase";
  eventId: string;
  customData?: { value: number; currency: string } | undefined;
}) {
  const customer = await prisma.customer.findUnique({
    where: { id: opts.customerId },
    select: { id: true, instagramScopedUserId: true, attribution: true },
  });
  const attribution = customer?.attribution;
  if (!customer || !attribution || !META_AD_CHANNELS.has(attribution.channel)) return null;

  const company = await prisma.company.findUnique({ where: { id: opts.companyId } });
  if (!company) return null;

  if (attribution.ctwaClid) {
    return sendFacebookConversionEvent({
      waMessageId: opts.eventId,
      eventId: opts.eventId,
      eventName: opts.eventName,
      companyId: company.id,
      customerId: customer.id,
      ctwaClid: attribution.ctwaClid,
      datasetId: company.metaDatasetId,
      accessToken: company.metaConversionsAccessToken,
      whatsappBusinessAccountId: company.whatsappBusinessAccountId,
      metaPageId: company.metaPageId ?? null,
      metaTestEventCode: company.metaTestEventCode ?? null,
      customData: opts.customData,
    });
  }

  if (
    attribution.channel === "INSTAGRAM" &&
    attribution.attributionType === "DETERMINISTIC" &&
    attribution.adId &&
    customer.instagramScopedUserId
  ) {
    return enqueueMetaConversionEvent({
      companyId: company.id,
      customerId: customer.id,
      channel: "instagram",
      eventName: opts.eventName,
      eventId: opts.eventId,
      company,
      ids: { igSid: customer.instagramScopedUserId },
      customData: opts.customData,
    });
  }

  return null;
}

/**
 * Sends QualifiedLead once per customer (stable event id): when a sales rep marks the customer
 * interested, and again (deduplicated) when a deal is won.
 */
export async function sendQualifiedLeadEvent(customerId: string, companyId: string) {
  try {
    return await sendMetaFunnelEvent({
      customerId,
      companyId,
      eventName: "QualifiedLead",
      eventId: `qualified-${companyId}-${customerId}`,
    });
  } catch (e: any) {
    console.error("[Facebook CAPI] QualifiedLead failed:", e?.response?.data ?? e?.message);
    return null;
  }
}

/** Sends Purchase once per won deal with the fixed value — the deal's real price is never read. */
export async function sendPurchaseEvent(dealId: string) {
  try {
    const deal = await prisma.deal.findUnique({
      where: { id: dealId },
      select: { id: true, companyId: true, customerId: true },
    });
    if (!deal?.customerId || !deal.companyId) return null;
    return await sendMetaFunnelEvent({
      customerId: deal.customerId,
      companyId: deal.companyId,
      eventName: "Purchase",
      eventId: `purchase-${dealId}`,
      customData: { ...META_PURCHASE_FIXED_VALUE },
    });
  } catch (e: any) {
    console.error("[Facebook CAPI] Purchase failed:", e?.response?.data ?? e?.message);
    return null;
  }
}

export async function getFacebookLeadStats(
  companyId?: string | string[] | null,
  dateRange?: { gte?: Date; lte?: Date } | null,
) {
  try {
    const companyIds = Array.isArray(companyId)
      ? companyId.filter(Boolean)
      : companyId
        ? [companyId]
        : [];

    const conditions: Prisma.Sql[] = [Prisma.sql`ca.channel IN ('FACEBOOK','INSTAGRAM')`];
    if (companyIds.length === 1) {
      conditions.push(Prisma.sql`c."companyId" = ${companyIds[0]}`);
    } else if (companyIds.length > 1) {
      conditions.push(Prisma.sql`c."companyId" = ANY(${companyIds})`);
    }
    if (dateRange?.gte) {
      conditions.push(Prisma.sql`ca.created_at >= ${dateRange.gte}`);
    }
    if (dateRange?.lte) {
      conditions.push(Prisma.sql`ca.created_at <= ${dateRange.lte}`);
    }

    const whereSql = Prisma.join(conditions, " AND ");
    const needsCustomerJoin = companyIds.length > 0;

    const [total, byAd, recent] = await Promise.all([
      needsCustomerJoin
        ? prisma.$queryRaw<any[]>`
            SELECT COUNT(*)::int AS count
            FROM customer_attributions ca
            JOIN "Customer" c ON c.id = ca.customer_id
            WHERE ${whereSql}`
        : prisma.$queryRaw<any[]>`
            SELECT COUNT(*)::int AS count
            FROM customer_attributions ca
            WHERE ${whereSql}`,
      needsCustomerJoin
        ? prisma.$queryRaw<any[]>`
            SELECT COALESCE(ca.ad_id, 'UNKNOWN') AS ad_id, MAX(ca.channel) AS channel, MAX(ca.ad_headline) AS headline, COUNT(*)::int AS count
            FROM customer_attributions ca
            JOIN "Customer" c ON c.id = ca.customer_id
            WHERE ${whereSql}
            GROUP BY ca.ad_id ORDER BY count DESC`
        : prisma.$queryRaw<any[]>`
            SELECT COALESCE(ca.ad_id, 'UNKNOWN') AS ad_id, MAX(ca.channel) AS channel, MAX(ca.ad_headline) AS headline, COUNT(*)::int AS count
            FROM customer_attributions ca
            WHERE ${whereSql}
            GROUP BY ca.ad_id ORDER BY count DESC`,
      prisma.$queryRaw<any[]>`
          SELECT ca.id, ca.channel, ca.campaign_id, ca.ad_id, ca.ad_headline, ca.created_at, c.phone, c.name
          FROM customer_attributions ca
          JOIN "Customer" c ON c.id = ca.customer_id
          WHERE ${whereSql}
          ORDER BY ca.created_at DESC LIMIT 10`,
    ]);
    return { totalFacebookLeads: total[0]?.count || 0, adBreakdown: byAd, recentLeads: recent };
  } catch (err: any) {
    console.error("[Facebook Stats Error]:", err.message);
    return { totalFacebookLeads: 0, adBreakdown: [], recentLeads: [] };
  }
}
