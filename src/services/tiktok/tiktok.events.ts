import axios from "axios";
import crypto from "crypto";
import env from "../../env.js";
import { prisma } from "../../lib/prisma.js";
import type { Prisma } from "../../../generated/prisma/index.js";
import { hasTikTokTrackingToken } from "../attribution/attribution.service.js";

export type TikTokEventSource =
  | "web"
  | "crm"
  | "offline"
  | "app"
  | "business_messaging";

export type TikTokMessagingChannel = "WhatsApp" | "Messenger" | "TikTok" | "Zalo";

/**
 * Normalizes and SHA-256 hashes general user fields (email, external_id)
 * according to TikTok Events API specification.
 */
export function hashSha256(value: string): string {
  const cleaned = value.trim().toLowerCase();
  return crypto.createHash("sha256").update(cleaned).digest("hex");
}

/**
 * Normalizes a phone number to strict E.164 format WITH leading '+' (e.g. "+966501234567")
 * as required by TikTok Events API before SHA-256 hashing.
 */
export function normalizeE164PhoneForTikTok(phone: string): string | null {
  const digits = phone.replace(/[^\d]/g, "");
  if (!digits) return null;
  return `+${digits}`;
}

/**
 * Normalizes a phone number to E.164 (+<digits>) and returns its lowercase SHA-256 hex digest.
 */
export function hashPhoneSha256(phone: string): string | null {
  const e164 = normalizeE164PhoneForTikTok(phone);
  if (!e164) return null;
  return crypto.createHash("sha256").update(e164).digest("hex");
}

/** Event reported when a customer starts a WhatsApp conversation from a TikTok ad. */
export const TIKTOK_CONVERSATION_EVENT = "Contact";

/**
 * Temporary trial: TikTok doesn't document which event name counts as a "Conversation", so the
 * event sets below report every name that truthfully describes a first incoming message.
 * Once the Conversations metric moves, keep the name that counts and delete the rest.
 */
const TRIAL_CONVERSATION_EVENTS = [
  TIKTOK_CONVERSATION_EVENT,
  "Message",
  "Conversation",
  "ConversationStarted",
  "StartConversation",
  "InstantMessage",
  "MessageReceived",
] as const;
const TRIAL_EVENT_SET_IDS = new Set(["7718356201024634887"]);

/** Event names to report when a conversation starts in this event set. */
export function getConversationEventNames(
  eventSourceId: string | null | undefined,
): readonly string[] {
  return eventSourceId && TRIAL_EVENT_SET_IDS.has(eventSourceId)
    ? TRIAL_CONVERSATION_EVENTS
    : [TIKTOK_CONVERSATION_EVENT];
}

function isConversationEventName(eventName: string): boolean {
  return (TRIAL_CONVERSATION_EVENTS as readonly string[]).includes(eventName);
}

export interface TikTokEventParams {
  eventName?: "Contact" | "SubmitForm" | "CompleteRegistration" | "ViewContent" | string | undefined;
  phone?: string | null | undefined;
  email?: string | null | undefined;
  externalId?: string | null | undefined;
  ttclid?: string | null | undefined;
  eventId?: string | undefined;
  eventTime?: Date | undefined;
  eventSource?: TikTokEventSource | undefined;
  eventSourceId?: string | null | undefined;
  messagingChannel?: TikTokMessagingChannel | undefined;
  messageId?: string | null | undefined;
  waId?: string | null | undefined;
  imAccountId?: string | null | undefined;
  messageText?: string | null | undefined;
  accessToken?: string | null | undefined;
  companyId?: string | null | undefined;
  customerId?: string | null | undefined;
  properties?: {
    currency?: string | undefined;
    value?: number | undefined;
    content_name?: string | undefined;
    [key: string]: any;
  } | undefined;
  testEventCode?: string | null | undefined;
}

const TIKTOK_EVENTS_ENDPOINT_V1_3 = "https://business-api.tiktok.com/open_api/v1.3/event/track/";
const TIKTOK_EVENTS_ENDPOINT_V2_0 = "https://business-api.tiktok.com/open_api/v2.0/event/track/";
const CONTACT_DEDUP_WINDOW_MS = 24 * 60 * 60 * 1000;
const ENQUEUE_TIMEOUT_MS = 5000;

export type TikTokEventBody = Record<string, any>;

/** A failed delivery. `retryable` is false when sending the same payload again cannot succeed. */
export class TikTokEventError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly responseBody: unknown = null,
  ) {
    super(message);
    this.name = "TikTokEventError";
  }
}

/** Rate limiting (40100) and TikTok-side errors (5xxxx and above) are worth retrying. */
function isRetryableTikTokCode(code: unknown): boolean {
  return typeof code === "number" && (code === 40100 || code >= 50000);
}

/** Posts one Events API body. Throws TikTokEventError on any failure, including HTTP 200 + code != 0. */
export async function postTikTokEvent(body: TikTokEventBody, accessToken: string) {
  const endpoint =
    body.event_source === "business_messaging"
      ? TIKTOK_EVENTS_ENDPOINT_V2_0
      : TIKTOK_EVENTS_ENDPOINT_V1_3;

  let data: any;
  try {
    const response = await axios.post(endpoint, body, {
      headers: { "Access-Token": accessToken, "Content-Type": "application/json" },
      timeout: 10000,
    });
    data = response.data;
  } catch (error: any) {
    const status: number | undefined = error?.response?.status;
    const responseBody = error?.response?.data ?? null;
    throw new TikTokEventError(
      `TikTok request failed (${status ?? error?.code ?? "network"}): ${responseBody?.message || error?.message || "Unknown error"}`,
      status === undefined || status === 429 || status >= 500,
      responseBody,
    );
  }

  if (data?.code !== 0) {
    throw new TikTokEventError(
      `TikTok API rejected event (code=${data?.code}, request_id=${data?.request_id ?? "N/A"}): ${data?.message || "Unknown error"}`,
      isRetryableTikTokCode(data?.code),
      data,
    );
  }
  return data;
}

/** Picks the event set, source and token of a connected company, or null when it can't send. */
export function resolveTikTokEventTarget(
  company:
    | {
        tiktokEventSetId?: string | null;
        tiktokOfflineEventSetId?: string | null;
        tiktokAccessToken?: string | null;
        tiktokEventsAccessToken?: string | null;
        tiktokSyncStatus?: string | null;
      }
    | null
    | undefined,
) {
  const eventSourceId = company?.tiktokEventSetId || company?.tiktokOfflineEventSetId;
  if (!company || !eventSourceId || company.tiktokSyncStatus === "DISCONNECTED") return null;
  const eventSource: TikTokEventSource = company.tiktokEventSetId
    ? "business_messaging"
    : "offline";
  return {
    eventSourceId,
    eventSource,
    accessToken: company.tiktokAccessToken || company.tiktokEventsAccessToken || null,
  };
}

/**
 * A message with TikTok's tracking ID is one ad click, so only the same text is a duplicate.
 * A greeting without it can't be told apart from a repeat, so it counts once per 24 hours.
 */
async function isDuplicateConversation(
  customerId: string,
  eventName: string,
  messageText: string,
): Promise<boolean> {
  try {
    const existing = await prisma.tikTokConversionEvent.findFirst({
      where: {
        customerId,
        eventName,
        status: { in: ["PENDING", "SENT"] },
        ...(hasTikTokTrackingToken(messageText)
          ? {
              payload: {
                path: ["data", "0", "properties", "message_text"],
                equals: messageText,
              },
            }
          : { createdAt: { gte: new Date(Date.now() - CONTACT_DEDUP_WINDOW_MS) } }),
      },
      select: { id: true },
    });
    return Boolean(existing);
  } catch (err: any) {
    console.warn("[TikTok Events] Dedup lookup failed, sending anyway:", err?.message || err);
    return false;
  }
}

/** Stores the event as PENDING. Returns null when this event ID was already queued or sent. */
async function savePendingEvent(input: {
  customerId: string;
  eventName: string;
  eventId: string;
  eventTime: Date;
  body: TikTokEventBody;
}): Promise<{ id: string } | null> {
  const payload = input.body as Prisma.InputJsonObject;
  const existing = await prisma.tikTokConversionEvent.findUnique({
    where: { eventId: input.eventId },
    select: { id: true, status: true },
  });
  if (existing) {
    if (existing.status !== "FAILED") return null;
    return prisma.tikTokConversionEvent.update({
      where: { id: existing.id },
      data: { status: "PENDING", payload, errorMessage: null },
      select: { id: true },
    });
  }
  try {
    return await prisma.tikTokConversionEvent.create({
      data: {
        customerId: input.customerId,
        eventName: input.eventName,
        eventId: input.eventId,
        eventTime: input.eventTime,
        status: "PENDING",
        payload,
      },
      select: { id: true },
    });
  } catch (err: any) {
    if (err?.code === "P2002") return null;
    throw err;
  }
}

/** Queues the stored event. If Redis doesn't accept the job in time, sends it once directly. */
async function dispatchStoredEvent(eventRowId: string, eventId: string) {
  let timer: NodeJS.Timeout | undefined;
  try {
    const { addTikTokEventJob } = await import("../../queues/tiktok.queue.js");
    // Redis keeps commands in an offline queue, so add() can hang instead of rejecting
    await Promise.race([
      addTikTokEventJob({ eventRowId, eventId }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("enqueue timed out")), ENQUEUE_TIMEOUT_MS);
      }),
    ]);
  } catch (err: any) {
    console.warn("[TikTok Events] Queue unavailable, sending directly:", err?.message || err);
    const { tiktokEventProcessor } = await import("../../workers/processors/tiktokEvents.js");
    await tiktokEventProcessor({ eventRowId, eventId }, { attempt: 1, maxAttempts: 1 });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Builds a TikTok Events API event and queues it for delivery (with retries) as a
 * `tiktok_conversion_events` row. The access token is never stored with the event.
 * Without a customerId there is nothing to attach the row to, so the event is sent immediately.
 */
export async function sendTikTokConversionEvent(params: TikTokEventParams) {
  const accessToken =
    params.accessToken?.trim() ||
    env.TIKTOK_ACCESS_TOKEN?.trim() ||
    env.TIKTOK_EVENTS_ACCESS_TOKEN?.trim();
  const explicitEventSourceId = params.eventSourceId?.trim();
  const eventSourceId = explicitEventSourceId || env.TIKTOK_PIXEL_ID?.trim();

  if (!accessToken || !eventSourceId) {
    console.warn("[TikTok Events] Missing access token or eventSourceId/pixelId. Skipping event.", {
      hasAccessToken: Boolean(accessToken),
      hasEventSourceId: Boolean(eventSourceId),
      companyId: params.companyId ?? undefined,
    });
    return null;
  }

  // A test code makes TikTok treat live events as tests, so the env one never applies in production
  const envTestCode = env.TIKTOK_TEST_EVENT_CODE?.trim();
  if (envTestCode && env.NODE_ENV === "production") {
    console.warn("[TikTok Events] Ignoring TIKTOK_TEST_EVENT_CODE in production.");
  }
  const testCode =
    params.testEventCode?.trim() ||
    (env.NODE_ENV === "production" ? undefined : envTestCode) ||
    undefined;

  const eventName = params.eventName || TIKTOK_CONVERSATION_EVENT;
  const messageText = params.messageText ?? "";
  if (
    params.customerId &&
    isConversationEventName(eventName) &&
    (await isDuplicateConversation(params.customerId, eventName, messageText))
  ) {
    console.log("[TikTok Events] Skipping duplicate conversation:", {
      customerId: params.customerId,
      eventName,
    });
    return null;
  }

  const user: Record<string, any> = {};
  const hashedPhone = params.phone ? hashPhoneSha256(params.phone) : null;
  if (hashedPhone) user.phone = hashedPhone;
  if (params.email) user.email = hashSha256(params.email);
  const externalId = params.externalId || params.customerId;
  if (externalId) user.external_id = hashSha256(externalId);
  if (params.ttclid) user.ttclid = params.ttclid;

  const properties: Record<string, any> = params.properties
    ? { ...params.properties }
    : { content_name: "Inbound WhatsApp Inquiry", currency: "USD", value: 0.0 };

  const eventId = params.eventId || crypto.randomUUID();
  const eventTime = params.eventTime ?? new Date();
  const eventSource: TikTokEventSource =
    params.eventSource || (explicitEventSourceId ? "business_messaging" : "web");
  const isMessaging = eventSource === "business_messaging";

  if (isMessaging) {
    const waDigits = (params.waId || params.phone || "").replace(/[^\d]/g, "");
    if (waDigits) user.wa_id = waDigits;
    const imDigits = params.imAccountId?.replace(/[^\d]/g, "");
    if (imDigits) properties.im_account_id = imDigits;
    if (messageText) properties.message_text = messageText;
  }

  const body: TikTokEventBody = {
    event_source: eventSource,
    event_source_id: eventSourceId,
    ...(isMessaging ? { messaging_channel: params.messagingChannel || "WhatsApp" } : {}),
    data: [
      {
        event: eventName,
        event_time: Math.floor(eventTime.getTime() / 1000),
        event_id: eventId,
        ...(isMessaging && params.messageId ? { message_id: params.messageId } : {}),
        user,
        properties,
      },
    ],
    ...(testCode ? { test_event_code: testCode } : {}),
  };

  if (!params.customerId) {
    return postTikTokEvent(body, accessToken);
  }

  // JSON round trip drops undefined properties, which Prisma rejects inside Json columns
  const row = await savePendingEvent({
    customerId: params.customerId,
    eventName,
    eventId,
    eventTime,
    body: JSON.parse(JSON.stringify(body)),
  });
  if (!row) return null;

  await dispatchStoredEvent(row.id, eventId);
  return { eventRowId: row.id, eventId };
}

/**
 * Reports one started conversation under every event name its event set uses.
 * Each name is deduplicated, stored and retried on its own, so one failure doesn't stop the others.
 */
export async function reportTikTokConversation(params: Omit<TikTokEventParams, "eventName">) {
  // TikTok validates this field but doesn't document it or its values, so "incoming" is a guess
  const properties =
    params.eventSourceId && TRIAL_EVENT_SET_IDS.has(params.eventSourceId)
      ? { ...params.properties, message_direction: "incoming" }
      : params.properties;
  await Promise.all(
    getConversationEventNames(params.eventSourceId).map(async (eventName) => {
      const eventId =
        params.eventId && eventName !== TIKTOK_CONVERSATION_EVENT
          ? `${params.eventId}_${eventName}`
          : params.eventId;
      try {
        await sendTikTokConversionEvent({ ...params, properties, eventName, eventId });
      } catch (err: any) {
        console.error("[TikTok Auto-Event Error]:", eventName, err?.message || err);
      }
    }),
  );
}
