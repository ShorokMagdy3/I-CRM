import crypto from "crypto";
import env from "../../env.js";
import { prisma } from "../../lib/prisma.js";
import type { Prisma } from "../../../generated/prisma/index.js";

/* ============================================================
 * Conversions API for Business Messaging (Meta)
 * المرجع: docs/marketing-api/conversions-api/business-messaging + parameters
 * ============================================================ */

/** إصدار Graph API في مكان واحد — v27.0 هو اللي مستخدم في دوكس Meta حاليًا */
export const META_GRAPH_VERSION = "v27.0";
export const META_GRAPH_BASE_URL = `https://graph.facebook.com/${META_GRAPH_VERSION}`;

/** الدوكس: event_time أقصى حد ليه 7 أيام قبل الإرسال، وأي حدث أقدم بيرفض الطلب كله */
export const META_MAX_EVENT_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export type MetaMessagingChannel = "whatsapp" | "instagram" | "messenger";

/** الأحداث المدعومة في Business Messaging حسب الدوكس (FAQ) */
export const META_BUSINESS_MESSAGING_EVENTS = [
  "Purchase",
  "LeadSubmitted",
  "InitiateCheckout",
  "AddToCart",
  "ViewContent",
  "OrderCreated",
  "OrderShipped",
  "OrderDelivered",
  "OrderCanceled",
  "OrderReturned",
  "CartAbandoned",
  "QualifiedLead",
  "RatingProvided",
  "ReviewProvided",
] as const;

export type MetaBusinessMessagingEvent = (typeof META_BUSINESS_MESSAGING_EVENTS)[number];

/** إعدادات الشركة اللي بيحتاجها مسار الأحداث */
export interface MetaCompanyConfig {
  metaDatasetId?: string | null | undefined;
  metaConversionsAccessToken?: string | null | undefined;
  whatsappBusinessAccountId?: string | null | undefined;
  instagramAccountId?: string | null | undefined;
  metaPageId?: string | null | undefined;
  metaTestEventCode?: string | null | undefined;
}

export interface ResolvedMetaConfig {
  datasetId: string;
  accessToken: string;
  whatsappBusinessAccountId?: string | undefined;
  instagramAccountId?: string | undefined;
  pageId?: string | undefined;
  testEventCode?: string | undefined;
}

/** المعرّفات اللي بتتحط في user_data حسب القناة */
export interface MetaUserIdentifiers {
  ctwaClid?: string | null | undefined;
  igSid?: string | null | undefined;
  pageScopedUserId?: string | null | undefined;
  customerPhone?: string | null | undefined;
  customerEmail?: string | null | undefined;
}

export interface MetaConversionEventInput {
  companyId: string;
  customerId?: string | null | undefined;
  channel: MetaMessagingChannel;
  eventName: MetaBusinessMessagingEvent | string;
  eventId: string;
  eventTime?: Date | undefined;
  company: MetaCompanyConfig | null | undefined;
  ids?: MetaUserIdentifiers | undefined;
  customData?:
    | { value?: number | null | undefined; currency?: string | null | undefined }
    | undefined;
}

/**
 * بيحدد الإعدادات الكاملة المطلوبة للإرسال.
 * الإرسال محتاج datasetId + conversions token + معرّف القناة (WABA / IG account / Page).
 * test_event_code بقى لكل شركة، والـ env بديل للتطوير المحلي بس.
 */
export function resolveMetaEventConfig(
  channel: MetaMessagingChannel,
  company: MetaCompanyConfig | null | undefined,
): { ok: true; config: ResolvedMetaConfig } | { ok: false; missing: string[] } {
  const datasetId = company?.metaDatasetId?.trim() ?? "";
  const accessToken = company?.metaConversionsAccessToken?.trim() ?? "";
  const wabaId = company?.whatsappBusinessAccountId?.trim() ?? "";
  const igAccountId = company?.instagramAccountId?.trim() ?? "";
  const pageId = company?.metaPageId?.trim() ?? "";

  const missing: string[] = [];
  if (!datasetId) missing.push("metaDatasetId");
  if (!accessToken) missing.push("metaConversionsAccessToken");
  if (channel === "whatsapp" && !wabaId) missing.push("whatsappBusinessAccountId");
  if (channel === "instagram" && !igAccountId) missing.push("instagramAccountId");
  if (channel === "messenger" && !pageId) missing.push("metaPageId");

  if (missing.length > 0) return { ok: false, missing };

  const envTestCode =
    env.NODE_ENV === "production" ? undefined : env.FACEBOOK_TEST_EVENT_CODE?.trim();
  const testEventCode = company?.metaTestEventCode?.trim() || envTestCode || undefined;

  const config: ResolvedMetaConfig = { datasetId, accessToken };
  if (wabaId) config.whatsappBusinessAccountId = wabaId;
  if (igAccountId) config.instagramAccountId = igAccountId;
  if (pageId) config.pageId = pageId;
  if (testEventCode) config.testEventCode = testEventCode;
  return { ok: true, config };
}

/** تطبيع الإيميل ثم SHA-256 (customer information parameters: hashing required) */
export function hashMetaEmail(email: string): string | null {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return null;
  return crypto.createHash("sha256").update(normalized).digest("hex");
}

/** تطبيع الموبايل لأرقام فقط بكود الدولة (من غير + وأصفار بادئة) ثم SHA-256 */
export function hashMetaPhone(phone: string): string | null {
  const digits = phone.replace(/\D/g, "").replace(/^0+/, "");
  if (digits.length < 6) return null;
  return crypto.createHash("sha256").update(digits).digest("hex");
}

/**
 * يبني user_data زي ما الدوكس بيقول لكل قناة:
 * - WhatsApp CTWA: whatsapp_business_account_id + ctwa_clid (من غير hashing)
 * - WhatsApp من غير ctwa_clid: page_id + whatsapp_business_account_id + em/ph مجزّأة
 * - Instagram Direct: instagram_business_account_id + ig_sid
 * - Messenger: page_id + page_scoped_user_id
 */
export function buildMetaUserData(
  channel: MetaMessagingChannel,
  config: ResolvedMetaConfig,
  ids: MetaUserIdentifiers,
): { userData: Record<string, unknown> } | { error: string } {
  if (channel === "whatsapp") {
    const ctwaClid = ids.ctwaClid?.trim() ?? "";
    if (ctwaClid) {
      return {
        userData: {
          whatsapp_business_account_id: config.whatsappBusinessAccountId,
          ctwa_clid: ctwaClid,
        },
      };
    }
    // Meta rejects this fallback without page_id ("Missing Page ID", subcode 2804069)
    if (!config.pageId) {
      return { error: "whatsapp user_data without ctwa_clid needs page_id — missing metaPageId" };
    }
    const userData: Record<string, unknown> = { page_id: config.pageId };
    userData.whatsapp_business_account_id = config.whatsappBusinessAccountId;
    const em = ids.customerEmail ? hashMetaEmail(ids.customerEmail) : null;
    const ph = ids.customerPhone ? hashMetaPhone(ids.customerPhone) : null;
    if (em) userData.em = [em];
    if (ph) userData.ph = [ph];
    if (!em && !ph) {
      return { error: "whatsapp user_data needs ctwa_clid or hashed em/ph" };
    }
    return { userData };
  }

  if (channel === "instagram") {
    const igSid = ids.igSid?.trim() ?? "";
    if (!igSid || !config.instagramAccountId) {
      return { error: "instagram user_data needs ig_sid + instagram_business_account_id" };
    }
    return {
      userData: {
        instagram_business_account_id: config.instagramAccountId,
        ig_sid: igSid,
      },
    };
  }

  const psid = ids.pageScopedUserId?.trim() ?? "";
  if (!psid || !config.pageId) {
    return { error: "messenger user_data needs page_id + page_scoped_user_id" };
  }
  return {
    userData: { page_id: config.pageId, page_scoped_user_id: psid },
  };
}

/** يبني الـ server event الواحد بالشكل اللي الدوكس بيطلبه */
export function buildMetaServerEvent(params: {
  eventName: string;
  eventTime: Date;
  eventId: string;
  channel: MetaMessagingChannel;
  userData: Record<string, unknown>;
  customData?: { value: number; currency: string } | undefined;
}): Record<string, unknown> {
  const event: Record<string, unknown> = {
    event_name: params.eventName,
    event_time: Math.floor(params.eventTime.getTime() / 1000),
    event_id: params.eventId,
    action_source: "business_messaging",
    messaging_channel: params.channel,
    user_data: params.userData,
  };
  if (params.customData) event.custom_data = params.customData;
  return event;
}

interface StoredMetaEventPayload {
  event?: Record<string, unknown> | null;
  datasetId?: string;
  testEventCode?: string;
  partnerAgent?: string;
  held?: boolean;
  holdReason?: string;
}

/**
 * المسار الوحيد لإرسال أي حدث Meta:
 * 1) يتأكد من الإعدادات الكاملة (وإلا سطر لوج واحد باسم الناقص)
 * 2) يرفض الأحداث الأقدم من 7 أيام
 * 3) بيمنع Purchase من غير value/currency ويسيبه PENDING في الطابور
 * 4) بيسجّل الصف في meta_conversion_events ثم يرمي job على الـ queue
 */
export async function enqueueMetaConversionEvent(
  input: MetaConversionEventInput,
): Promise<{ id: string; status: string } | null> {
  const resolved = resolveMetaEventConfig(input.channel, input.company);
  if (!resolved.ok) {
    console.warn(
      `[Meta CAPI] skipped — company ${input.companyId}: missing ${resolved.missing.join(", ")}`,
    );
    return null;
  }
  const config = resolved.config;
  const eventTime = input.eventTime ?? new Date();

  if (Date.now() - eventTime.getTime() > META_MAX_EVENT_AGE_MS) {
    console.warn(
      `[Meta CAPI] skipped — event ${input.eventId} (${input.eventName}) is older than 7 days (${eventTime.toISOString()})`,
    );
    return null;
  }

  const isPurchase = input.eventName === "Purchase";
  const rawValue = input.customData?.value;
  const currency = input.customData?.currency?.trim() ?? "";
  const value = rawValue === null || rawValue === undefined ? null : Number(rawValue);
  const hasCustomData = value !== null && Number.isFinite(value) && currency.length > 0;

  const built = buildMetaUserData(input.channel, config, input.ids ?? {});
  if ("error" in built) {
    console.warn(`[Meta CAPI] skipped — event ${input.eventId}: ${built.error}`);
    return null;
  }

  // Purchase من غير value/currency مبيتبعتش خالص، وبنحفظه PENDING عشان يبان ويتعاد
  const held = isPurchase && !hasCustomData;
  const holdReason = held
    ? "Purchase بدون value/currency — متسجل PENDING ومحتاج يتعاد بعد ما القيمة تتحدد"
    : null;

  const payload: StoredMetaEventPayload = {
    datasetId: config.datasetId,
    ...(config.testEventCode ? { testEventCode: config.testEventCode } : {}),
    ...(env.FACEBOOK_PARTNER_AGENT ? { partnerAgent: env.FACEBOOK_PARTNER_AGENT } : {}),
  };
  if (held) {
    payload.held = true;
    payload.holdReason = holdReason ?? "";
  } else {
    payload.event = buildMetaServerEvent({
      eventName: input.eventName,
      eventTime,
      eventId: input.eventId,
      channel: input.channel,
      userData: built.userData,
      ...(hasCustomData && value !== null ? { customData: { value, currency } } : {}),
    });
  }

  const existing = await prisma.metaConversionEvent.findUnique({
    where: { eventId: input.eventId },
    select: { id: true, status: true },
  });
  if (existing?.status === "SENT") {
    console.log(`[Meta CAPI] duplicate event skipped — ${input.eventId} already SENT`);
    return null;
  }

  const data = {
    companyId: input.companyId,
    customerId: input.customerId ?? null,
    channel: input.channel,
    eventName: input.eventName,
    eventTime,
    payload: payload as unknown as Prisma.InputJsonObject,
    errorMessage: holdReason,
  };

  const row = existing
    ? await prisma.metaConversionEvent.update({
        where: { eventId: input.eventId },
        data: { ...data, status: "PENDING" as const },
        select: { id: true, status: true },
      })
    : await prisma.metaConversionEvent.create({
        data: { ...data, eventId: input.eventId, status: "PENDING" as const },
        select: { id: true, status: true },
      });

  if (held) {
    console.warn(
      `[Meta CAPI] held — Purchase ${input.eventId} has no value/currency, row ${row.id} left PENDING`,
    );
    return row;
  }

  const { addMetaEventJob } = await import("../../queues/meta.queue.js");
  await addMetaEventJob({ eventRowId: row.id, eventId: input.eventId });
  return row;
}

/**
 * غلاف متوافق مع النداءات القديمة (attribution / deals).
 * بيمر على نفس المسار الآمن: تحقق إعدادات + تسجيل + طابور.
 */
export async function sendFacebookConversionEvent(opts: {
  waMessageId: string;
  ctwaClid?: string | null | undefined;
  datasetId?: string | null | undefined;
  accessToken?: string | null | undefined;
  whatsappBusinessAccountId?: string | null | undefined;
  eventName: string;
  eventId?: string | undefined;
  customData?: { value: number; currency: string } | undefined;
  companyId?: string | null | undefined;
  customerId?: string | null | undefined;
  eventTime?: Date | undefined;
  customerPhone?: string | null | undefined;
  customerEmail?: string | null | undefined;
  metaPageId?: string | null | undefined;
  metaTestEventCode?: string | null | undefined;
}) {
  const companyId = opts.companyId ?? "";
  if (!companyId) {
    console.warn("[Meta CAPI] skipped — sendFacebookConversionEvent without companyId");
    return null;
  }
  return enqueueMetaConversionEvent({
    companyId,
    customerId: opts.customerId ?? null,
    channel: "whatsapp",
    eventName: opts.eventName,
    eventId: opts.eventId ?? `lead-${companyId}-${opts.waMessageId}`,
    eventTime: opts.eventTime,
    company: {
      metaDatasetId: opts.datasetId ?? null,
      metaConversionsAccessToken: opts.accessToken ?? null,
      whatsappBusinessAccountId: opts.whatsappBusinessAccountId ?? null,
      metaPageId: opts.metaPageId ?? null,
      metaTestEventCode: opts.metaTestEventCode ?? null,
    },
    ids: {
      ctwaClid: opts.ctwaClid ?? null,
      customerPhone: opts.customerPhone ?? null,
      customerEmail: opts.customerEmail ?? null,
    },
    customData: opts.customData,
  });
}

/**
 * حدث Instagram Direct (Ads That Click to Instagram Direct).
 * الدوكس بيطلب instagram_business_account_id + ig_sid، ومفيش ctwa_clid في مسار IG.
 */
export async function sendInstagramLeadEvent(opts: {
  companyId: string;
  customerId?: string | null | undefined;
  igSid: string;
  mid: string;
  eventTime?: Date | undefined;
  company: MetaCompanyConfig | null | undefined;
  eventName?: MetaBusinessMessagingEvent | undefined;
}) {
  return enqueueMetaConversionEvent({
    companyId: opts.companyId,
    customerId: opts.customerId ?? null,
    channel: "instagram",
    eventName: opts.eventName ?? "LeadSubmitted",
    eventId: `ig-lead-${opts.companyId}-${opts.mid}`,
    eventTime: opts.eventTime,
    company: opts.company,
    ids: { igSid: opts.igSid },
  });
}

/** إعادة إرسال صف PENDING/FAILED بعد ما الإعدادات أو قيمة الصف تتصلح */
export async function retryMetaConversionEvent(eventId: string) {
  const row = await prisma.metaConversionEvent.findUnique({ where: { eventId } });
  if (!row) return null;
  const payload = row.payload as StoredMetaEventPayload;
  if (payload.held || !payload.event) {
    console.warn(
      `[Meta CAPI] retry refused — ${eventId} is held (${payload.holdReason ?? "no payload"})`,
    );
    return null;
  }
  await prisma.metaConversionEvent.update({
    where: { eventId },
    data: { status: "PENDING", errorMessage: null },
  });
  const { addMetaEventJob } = await import("../../queues/meta.queue.js");
  await addMetaEventJob({ eventRowId: row.id, eventId });
  return row;
}
