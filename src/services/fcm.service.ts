import fs from "node:fs";
import { cert, getApps, initializeApp, type ServiceAccount } from "firebase-admin/app";
import {
  getMessaging as getFirebaseMessaging,
  type Messaging,
} from "firebase-admin/messaging";
import { prisma } from "../lib/prisma.js";
import { canViewCustomerPhone } from "../utils/customerPhoneVisibility.js";
import { APNS_INVALID_TOKEN_REASONS, sendVoipPush } from "./apns.service.js";

/** DeviceToken.platform for iOS PushKit (VoIP) tokens */
export const IOS_VOIP_PLATFORM = "ios_voip";

/** نفس اسم القناة اللي التطبيق بيعملها على أندرويد، لازم يتطابقوا بالحرف */
const ANDROID_CHANNEL_ID = "icrm_alerts_v2";
/** push المكالمة عمره 30 ثانية، بعدها ملهوش لازمة */
const CALL_PUSH_TTL_MS = 30_000;
/** الحد الأقصى لتوكنات sendEachForMulticast في نداء واحد */
const MAX_MULTICAST_TOKENS = 500;
/** أقصى طول لنص الإشعار */
const PUSH_BODY_MAX_LENGTH = 200;

/** أكواد FCM اللي معناها إن التوكن خلاص ميت ولازم يتمسح */
const INVALID_TOKEN_CODES = new Set([
  "messaging/registration-token-not-registered",
  "messaging/invalid-registration-token",
  "messaging/invalid-argument",
  "UNREGISTERED",
  "INVALID_ARGUMENT",
]);

let initialized = false;
let warnedUnconfigured = false;

function resolveCredential(): ServiceAccount | null {
  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (rawJson) {
    try {
      const decoded = rawJson.startsWith("{")
        ? rawJson
        : Buffer.from(rawJson, "base64").toString("utf8");
      return JSON.parse(decoded) as ServiceAccount;
    } catch (err) {
      console.error("[FCM] Invalid FIREBASE_SERVICE_ACCOUNT_JSON:", err);
      return null;
    }
  }

  const filePath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH?.trim();
  if (filePath && fs.existsSync(filePath)) {
    try {
      return JSON.parse(fs.readFileSync(filePath, "utf8")) as ServiceAccount;
    } catch (err) {
      console.error(`[FCM] Failed to read FIREBASE_SERVICE_ACCOUNT_PATH (${filePath}):`, err);
      return null;
    }
  }

  const projectId = process.env.FIREBASE_PROJECT_ID?.trim();
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL?.trim();
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, "\n").trim();
  if (projectId && clientEmail && privateKey) {
    return { projectId, clientEmail, privateKey };
  }

  return null;
}

function getMessaging(): Messaging | null {
  if (initialized) {
    return getApps().length ? getFirebaseMessaging() : null;
  }
  initialized = true;

  if (!getApps().length) {
    const serviceAccount = resolveCredential();
    if (!serviceAccount) {
      if (!warnedUnconfigured) {
        warnedUnconfigured = true;
        console.warn("[FCM] Firebase credentials not configured; mobile push notifications are disabled.");
      }
      return null;
    }
    initializeApp({
      credential: cert(serviceAccount),
    });
  }

  return getFirebaseMessaging();
}

export function resetFcmForTests() {
  initialized = false;
  warnedUnconfigured = false;
}

export interface PushPayload {
  title: string;
  body: string;
  /** صورة كبيرة تتعرض جوه الإشعار نفسه (ستيكر/صورة) */
  imageUrl?: string | null;
  data?: Record<string, string | number | boolean | null | undefined>;
}

interface AndroidNotificationConfig {
  channelId: string;
  sound: string;
  imageUrl?: string;
}

interface AndroidPushConfig {
  priority: "high";
  notification?: AndroidNotificationConfig;
  ttl?: number;
}

interface ApnsPushConfig {
  headers: Record<string, string>;
  payload: { aps: Record<string, unknown> };
  /** صورة الإشعار على iOS: بتتحدد هنا جنب payload مش جوه aps */
  fcmOptions?: { imageUrl: string };
}

interface PushTemplate {
  notification?: { title: string; body: string };
  data?: Record<string, string>;
  android?: AndroidPushConfig;
  apns?: ApnsPushConfig;
  webpush?: { notification: { image?: string } };
}

/** FCM بيرفض أي قيمة في data مش string، فبنحوّل كل حاجة لنص هنا مرة واحدة */
function toStringRecord(
  data: Record<string, string | number | boolean | null | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(data)) {
    if (value === null || value === undefined) continue;
    out[key] = String(value);
  }
  return out;
}

function notificationTemplate(
  title: string,
  body: string,
  data: Record<string, string | number | boolean | null | undefined>,
  imageUrl?: string | null,
): PushTemplate {
  const image = imageUrl?.trim() || undefined;
  return {
    notification: { title, body },
    data: toStringRecord(data),
    android: {
      priority: "high",
      notification: {
        channelId: ANDROID_CHANNEL_ID,
        sound: "default",
        ...(image ? { imageUrl: image } : {}),
      },
    },
    apns: {
      headers: { "apns-priority": "10" },
      // iOS: الصورة محتاجة mutable-content + Notification Service Extension في التطبيق،
      // والـ imageUrl بتتحط في fcmOptions جنب payload مش جوه aps
      payload: { aps: { sound: "default", ...(image ? { "mutable-content": 1 } : {}) } },
      ...(image ? { fcmOptions: { imageUrl: image } } : {}),
    },
    ...(image ? { webpush: { notification: { image } } } : {}),
  };
}

/** data-only: من غير notification خالص، عشان الموبايل يفتح شاشة المكالمة مش إشعار عادي */
function callTemplate(
  data: Record<string, string | number | boolean | null | undefined>,
): PushTemplate {
  return {
    data: toStringRecord(data),
    android: {
      priority: "high",
      ttl: CALL_PUSH_TTL_MS,
    },
    apns: {
      headers: {
        "apns-priority": "10",
        "apns-expiration": String(Math.floor((Date.now() + CALL_PUSH_TTL_MS) / 1000)),
      },
      payload: { aps: { "content-available": 1 } },
    },
  };
}

function chunkTokens(tokens: string[], size: number): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < tokens.length; i += size) {
    chunks.push(tokens.slice(i, i + size));
  }
  return chunks;
}

function isInvalidTokenError(error: unknown): boolean {
  const code = (error as { code?: string } | null | undefined)?.code;
  return typeof code === "string" && INVALID_TOKEN_CODES.has(code);
}

async function deleteDeviceTokens(tokens: string[]): Promise<void> {
  if (!tokens.length) return;
  try {
    await prisma.deviceToken.deleteMany({
      where: { token: { in: tokens } },
    });
  } catch (error) {
    console.error("[FCM] Failed to delete stale device tokens:", error);
  }
}

/** نتيجة محاولة الإرسال: نجاح/فشل لكل توكن، وأكواد الفشل مع عددها */
interface PushSendCounts {
  successCount: number;
  failureCount: number;
  failureCodes: Record<string, number>;
}

function emptySendCounts(): PushSendCounts {
  return { successCount: 0, failureCount: 0, failureCodes: {} };
}

/** كود خطأ FCM كنص، أو unknown لو الخطأ مش فيه كود */
function errorCodeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && code.trim() ? code.trim() : "unknown";
}

function countFailure(counts: PushSendCounts, code: string, times = 1): void {
  counts.failureCount += times;
  counts.failureCodes[code] = (counts.failureCodes[code] ?? 0) + times;
}

async function sendToTokens(
  messaging: Messaging,
  tokens: string[],
  template: PushTemplate,
  label: string,
): Promise<PushSendCounts> {
  const counts = emptySendCounts();

  if (tokens.length === 1) {
    const token = tokens[0]!;
    try {
      await messaging.send({ token, ...template });
      counts.successCount += 1;
    } catch (error) {
      countFailure(counts, errorCodeOf(error));
      if (isInvalidTokenError(error)) {
        await deleteDeviceTokens([token]);
      } else {
        console.error(`[FCM] Failed to send ${label} to a single device:`, error);
      }
    }
    return counts;
  }

  const staleTokens: string[] = [];
  for (const group of chunkTokens(tokens, MAX_MULTICAST_TOKENS)) {
    try {
      const response = await messaging.sendEachForMulticast({ tokens: group, ...template });
      response.responses.forEach((result, index) => {
        if (result.success) {
          counts.successCount += 1;
          return;
        }
        countFailure(counts, errorCodeOf(result.error));
        if (result.error && INVALID_TOKEN_CODES.has(result.error.code)) {
          const token = group[index];
          if (token) staleTokens.push(token);
        }
      });
    } catch (error) {
      // الدفعة كلها وقعت: بنحسبها فشل لكل توكن فيها
      const code = errorCodeOf(error);
      countFailure(counts, code, group.length);
      if (INVALID_TOKEN_CODES.has(code)) staleTokens.push(...group);
      else console.error(`[FCM] Failed to send ${label} to a batch of devices:`, error);
    }
  }

  await deleteDeviceTokens(staleTokens);
  return counts;
}

/** ملخص محاولة الإرسال، بيستخدمه سطر لوج المكالمات */
interface PushDispatchSummary extends PushSendCounts {
  /** عدد التوكنات اللي اتلقت (بعد إزالة التكرار) */
  tokenCount: number;
  /** سبب عدم محاولة الإرسال أصلاً */
  skipped?: "no-recipients" | "fcm-unconfigured" | "token-query-failed";
}

async function dispatchToUsers(
  userIds: string[],
  template: PushTemplate,
  label: string,
): Promise<PushDispatchSummary> {
  const summary: PushDispatchSummary = { tokenCount: 0, ...emptySendCounts() };

  const recipients = Array.from(
    new Set(userIds.filter((id): id is string => typeof id === "string" && id.length > 0)),
  );
  if (!recipients.length) return { ...summary, skipped: "no-recipients" };

  const messaging = getMessaging();
  if (!messaging) return { ...summary, skipped: "fcm-unconfigured" };

  try {
    const records = await prisma.deviceToken.findMany({
      // PushKit tokens are not FCM tokens: they go through APNs directly (sendCallPushToUser)
      where: { userId: { in: recipients }, platform: { not: IOS_VOIP_PLATFORM } },
      orderBy: { updatedAt: "desc" },
      select: { userId: true, token: true },
    });
    const recordsByUser = new Map<string, Set<string>>();
    const tokenOwners = new Set<string>();
    for (const record of records as { userId: string; token: string }[]) {
      // Defensive against legacy databases with duplicate rows: the latest owner wins.
      if (tokenOwners.has(record.token)) continue;
      tokenOwners.add(record.token);
      const userTokens = recordsByUser.get(record.userId) ?? new Set<string>();
      userTokens.add(record.token);
      recordsByUser.set(record.userId, userTokens);
    }

    // Each recipient gets a payload tagged with their own id. A multicast payload
    // shared across users would make recipientUserId ambiguous on shared devices.
    const perUser = await Promise.all(
      Array.from(recordsByUser.entries()).map(async ([userId, userTokens]) => {
        const recipientTemplate: PushTemplate = {
          ...template,
          data: { ...template.data, recipientUserId: userId },
        };
        const userTokenList = Array.from(userTokens);
        const counts = await sendToTokens(messaging, userTokenList, recipientTemplate, label);
        return { tokenCount: userTokenList.length, counts };
      }),
    );
    const totals = perUser.reduce(
      (acc, current) => {
        acc.tokenCount += current.tokenCount;
        acc.successCount += current.counts.successCount;
        acc.failureCount += current.counts.failureCount;
        for (const [code, count] of Object.entries(current.counts.failureCodes)) {
          acc.failureCodes[code] = (acc.failureCodes[code] ?? 0) + count;
        }
        return acc;
      },
      { tokenCount: 0, ...emptySendCounts() },
    );
    return { ...summary, ...totals };
  } catch (error) {
    console.error(`[FCM] Failed to load device tokens for ${recipients.length} user(s):`, error);
    return { ...summary, skipped: "token-query-failed" };
  }
}

/**
 * يبعت إشعار FCM لكل أجهزة مستخدم واحد.
 * آمن لو Firebase مش متظبط، وبيتمسح أي توكن FCM رافضه.
 */
export async function sendPushToUser(userId: string, payload: PushPayload): Promise<void> {
  await sendPushToUsers([userId], payload);
}

/**
 * يبعت نفس الإشعار لمجموعة مستخدمين، كل واحد على كل أجهزته، في multicast واحد
 * (مقسّم لدفعات 500 توكن كحد أقصى).
 */
export async function sendPushToUsers(userIds: string[], payload: PushPayload): Promise<void> {
  await dispatchToUsers(
    userIds,
    notificationTemplate(payload.title, payload.body, payload.data ?? {}, payload.imageUrl),
    "push",
  );
}

export interface CallPushOptions {
  callKey: string;
  callId?: string | null;
  phone: string;
  companyId?: string | null;
  extension?: string | null;
  customerName?: string | null;
  customerId?: string | null;
  chatId?: string | null;
  startedAt?: string | Date | null;
  ttlSec?: number;
  callType?: "EXTERNAL" | "INTERNAL";
  callerExtension?: string | null;
  callerName?: string | null;
  event: "INCOMING_CALL" | "CALL_ENDED";
}

/* ------------------------------ لوج push المكالمات ------------------------------ */

const CALL_PUSH_LOG_PREFIX = "[call-push]";

function formatFailureCodes(codes: Record<string, number>): string {
  const entries = Object.entries(codes).sort(([a], [b]) => a.localeCompare(b));
  return entries.length ? entries.map(([code, count]) => `${code}:${count}`).join(",") : "none";
}

function errorMessageOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, " ").trim() || "unknown";
}

/**
 * سطر واحد لكل مستخدم لكل حدث (مش لكل توكن): الحدث، المستخدم، عدد التوكنات،
 * نجاح/فشل الإرسال، وأكواد الفشل مع عددها. من غير أي توكن كامل.
 */
function callPushLogLine(p: {
  userId: string;
  opts: CallPushOptions;
  summary: PushDispatchSummary;
  error?: unknown;
}): string {
  const { userId, opts, summary } = p;
  const parts = [
    CALL_PUSH_LOG_PREFIX,
    `event=${opts.event}`,
    `userId=${userId}`,
    `callKey=${opts.callKey}`,
    `tokens=${summary.tokenCount}`,
    `sent=${summary.successCount}`,
    `failed=${summary.failureCount}`,
    `codes=${formatFailureCodes(summary.failureCodes)}`,
  ];
  if (summary.skipped) parts.push(`skip=${summary.skipped}`);
  if (p.error !== undefined) parts.push(`error=${errorMessageOf(p.error)}`);
  else if (summary.tokenCount === 0) parts.push("warning=no-device-tokens");
  return parts.join(" ");
}

function logCallPushOutcome(
  userId: string,
  opts: CallPushOptions,
  summary: PushDispatchSummary,
): void {
  const line = callPushLogLine({ userId, opts, summary });
  // مفيش توكنات = الحالة اللي كانت مخفية: التطبيق مش هيرن أصلاً
  if (summary.tokenCount === 0) console.warn(line);
  else console.log(line);
}

/** VoIP push (PushKit) لكل أجهزة iOS بتاعة المستخدم، والتوكنات الميتة بتتمسح */
async function dispatchVoipToUser(
  userId: string,
  data: Record<string, string>,
): Promise<{ tokenCount: number } & PushSendCounts> {
  const counts = emptySendCounts();
  try {
    const records = await prisma.deviceToken.findMany({
      where: { userId, platform: IOS_VOIP_PLATFORM },
      select: { token: true },
    });
    const tokens = Array.from(new Set(records.map((r) => r.token)));
    if (!tokens.length) return { tokenCount: 0, ...counts };

    const results = await sendVoipPush(tokens, { ...data, recipientUserId: userId }, CALL_PUSH_TTL_MS);
    if (!results) return { tokenCount: 0, ...counts };

    const stale: string[] = [];
    for (const [token, result] of results) {
      if (result.success) {
        counts.successCount += 1;
        continue;
      }
      const reason = result.reason ?? "unknown";
      countFailure(counts, `apns/${reason}`);
      if (APNS_INVALID_TOKEN_REASONS.has(reason)) stale.push(token);
      else console.error(`[APNs] VoIP push failed (status=${result.status ?? "-"} reason=${reason})`);
    }
    await deleteDeviceTokens(stale);
    return { tokenCount: tokens.length, ...counts };
  } catch (error) {
    console.error("[APNs] VoIP push dispatch failed:", error);
    return { tokenCount: 0, ...counts };
  }
}

async function userCanViewCustomerPhone(userId: string): Promise<boolean> {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { role: { select: { name: true, permissions: true } }, managedCompany: { select: { id: true } } },
    });
    return canViewCustomerPhone(user);
  } catch {
    return false;
  }
}

/**
 * data-only push عالي الأولوية، عشان الموبايل يرن أو يقفل شاشة الرنين والتطبيق مقفول.
 * INCOMING_CALL فيه callId (نفس id المكالمة في /calls) و CALL_ENDED فيه نفس callKey.
 */
export async function sendCallPushToUser(
  userId: string,
  opts: CallPushOptions,
): Promise<void> {
  const data: Record<string, string> = {
    type: opts.event,
    callKey: opts.callKey,
  };

  if (opts.event === "INCOMING_CALL") {
    data.callId = opts.callId?.trim() || opts.callKey;
    data.phone = opts.phone;
    data.callType = opts.callType ?? "EXTERNAL";
    if (opts.callType === "INTERNAL") {
      if (opts.callerExtension?.trim()) data.callerExtension = opts.callerExtension.trim();
      if (opts.callerName?.trim()) data.callerName = opts.callerName.trim();
    }
    if (opts.customerName?.trim()) data.customerName = opts.customerName.trim();
    if (opts.customerId) data.customerId = opts.customerId;
    if (opts.chatId) data.chatId = opts.chatId;
    if (opts.extension) data.extension = opts.extension;
    // phone is still needed to answer; the app shows customerName instead when hidePhone is "true"
    data.hidePhone = String(!(await userCanViewCustomerPhone(userId)));
    data.ttlSec = String(opts.ttlSec ?? Math.round(CALL_PUSH_TTL_MS / 1000));
  }

  // startedAt بيتبعت مع الحدثين: التطبيق بيقيس بيه إذا كان الرنين لسه طازة
  const startedAt =
    opts.startedAt instanceof Date
      ? opts.startedAt.toISOString()
      : opts.startedAt?.trim() || null;
  if (startedAt) data.startedAt = startedAt;

  try {
    const [summary, voip] = await Promise.all([
      dispatchToUsers(
        [userId],
        callTemplate(data),
        opts.event === "INCOMING_CALL" ? "incoming call push" : "call ended push",
      ),
      // iOS rings from a killed app only via PushKit; every VoIP push must show a
      // CallKit call, so CALL_ENDED is never sent as VoIP (FCM handles it).
      opts.event === "INCOMING_CALL" ? dispatchVoipToUser(userId, data) : null,
    ]);
    if (voip) {
      summary.tokenCount += voip.tokenCount;
      summary.successCount += voip.successCount;
      summary.failureCount += voip.failureCount;
      for (const [code, count] of Object.entries(voip.failureCodes)) {
        summary.failureCodes[code] = (summary.failureCodes[code] ?? 0) + count;
      }
      if (summary.skipped && voip.tokenCount > 0) delete summary.skipped;
    }
    logCallPushOutcome(userId, opts, summary);
  } catch (error) {
    console.error(
      callPushLogLine({ userId, opts, summary: { tokenCount: 0, ...emptySendCounts() }, error }),
    );
    throw error;
  }
}

/* ------------------------------- نصوص الرسائل ------------------------------- */

const MEDIA_PREVIEWS: Record<string, string> = {
  image: "📷 صورة",
  video: "🎥 فيديو",
  audio: "🎤 تسجيل صوتي",
  voice: "🎤 تسجيل صوتي",
  ptt: "🎤 تسجيل صوتي",
  document: "📄 مستند",
  sticker: "🎨 ملصق",
  location: "📍 موقع",
  contacts: "👤 جهة اتصال",
};

function truncatePushText(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= PUSH_BODY_MAX_LENGTH) return clean;
  return `${clean.slice(0, PUSH_BODY_MAX_LENGTH - 1)}…`;
}

/**
 * نص الإشعار: للصور والأصوات بنكتب الوصف العربي بدل اللينك، وللنصوص بنكتب النص.
 */
export function buildMessagePreview(
  type?: string | null,
  content?: string | null,
  caption?: string | null,
): string {
  const normalizedType = (type ?? "text").trim().toLowerCase();
  const media = MEDIA_PREVIEWS[normalizedType];
  if (media) {
    // A media message's caption is its text
    const mediaCaption = (caption ?? "").trim();
    return mediaCaption ? truncatePushText(mediaCaption) : media;
  }

  const text = (content ?? "").trim() || (caption ?? "").trim();
  return text ? truncatePushText(text) : "رسالة جديدة";
}

/* --------------------------- رسائل العملاء (واتساب) --------------------------- */

export interface CustomerMessagePushInput {
  /** روابط الميديا في الرسالة (filesURL)، أول واحد بيتعرض كصورة في الإشعار لو ستيكر/صورة */
  filesURL?: string[] | null;
  companyId: string;
  chatId: string;
  messageId: string;
  assignedTo?: string | null;
  teamId?: string | null;
  departmentId?: string | null;
  customerName?: string | null;
  from?: string | null;
  content?: string | null;
  caption?: string | null;
  type?: string | null;
  /** COMPANY_NUMBER_MESSAGE opens the company-numbers screen instead of the WhatsApp chats */
  pushType?: "CUSTOMER_MESSAGE" | "COMPANY_NUMBER_MESSAGE";
}

/**
 * Customer-message push goes only to the active assignee of that chat.
 * Having permission to view a wider set of chats does not subscribe an employee
 * to push notifications for conversations assigned to other people.
 */
export async function resolveCustomerMessageRecipients(
  input: Pick<CustomerMessagePushInput, "companyId" | "assignedTo">,
): Promise<string[]> {
  if (!input.assignedTo) return [];

  try {
    const users = await prisma.user.findMany({
      where: {
        id: input.assignedTo,
        isActive: true,
        OR: [
          { companyId: input.companyId },
          { department: { companyId: input.companyId } },
          { team: { department: { companyId: input.companyId } } },
        ],
      },
      select: { id: true },
    });
    return users.some((user) => user.id === input.assignedTo) ? [input.assignedTo] : [];
  } catch (error) {
    console.error("[FCM] Failed to resolve customer message recipients:", error);
    return [];
  }
}

/** أول رابط ميديا في الرسالة، بيتعرض كصورة جوه الإشعار */
function firstMediaUrl(filesURL?: string[] | null): string | null {
  if (!Array.isArray(filesURL)) return null;
  for (const url of filesURL) {
    const clean = typeof url === "string" ? url.trim() : "";
    if (clean) return clean;
  }
  return null;
}

/** اسم العميل من الشات لو الـ payload مش جايب اسمه، وبعدها الرقم كآخر حل */
async function resolveCustomerDisplayName(opts: CustomerMessagePushInput): Promise<string> {
  const provided = opts.customerName?.trim();
  if (provided) return provided;

  if (opts.chatId) {
    try {
      const chat = await prisma.chat.findUnique({
        where: { id: opts.chatId },
        select: { customer: { select: { name: true, whatsappUsername: true } } },
      });
      const name = chat?.customer?.name?.trim();
      if (name) return name;
      const username = chat?.customer?.whatsappUsername?.trim();
      if (username) return username.startsWith("@") ? username : `@${username}`;
    } catch (error) {
      console.error("[FCM] Failed to load customer name for push:", error);
    }
  }

  // Never the customer's number: some recipients may not see customers' phones
  return "رسالة واتساب جديدة";
}

/**
 * push لرسالة عميل واردة: العنوان اسم العميل، والنص نص الرسالة (أو وصف النوع).
 */
export async function notifyCustomerMessagePush(
  opts: CustomerMessagePushInput,
): Promise<void> {
  if (!opts.messageId || !opts.chatId) return;

  try {
    const recipients = await resolveCustomerMessageRecipients(opts);
    if (!recipients.length) return;

    // الاسم أهم من الرقم: بنجيبه من الشات لو مش جاي في الـ payload
    const title = await resolveCustomerDisplayName(opts);
    // الستيكر والصور: بنبعت رابط الميديا نفسه عشان الإشعار يعرضها، مش نص اللينك
    const mediaType = (opts.type ?? "").trim().toLowerCase();
    // WhatsApp Business keeps the image's link in content, not filesURL
    const contentUrl = /^https?:\/\//i.test(opts.content?.trim() ?? "") ? [opts.content!.trim()] : null;
    const imageUrl = ["sticker", "image"].includes(mediaType)
      ? firstMediaUrl(opts.filesURL) ?? firstMediaUrl(contentUrl)
      : null;

    await sendPushToUsers(recipients, {
      title,
      body: buildMessagePreview(opts.type, opts.content, opts.caption),
      imageUrl,
      data: {
        type: opts.pushType ?? "CUSTOMER_MESSAGE",
        id: opts.messageId,
        chatId: opts.chatId,
      },
    });
  } catch (error) {
    console.error("[FCM] Customer message push failed:", error);
  }
}

/* ------------------------------ رسائل الموردين ------------------------------ */

export interface SupplierMessagePushInput {
  chatId: string;
  messageId: string;
  supplierName?: string | null;
  content?: string | null;
  type?: string | null;
}

/**
 * push لرسالة مورد: في الشات المباشر العنوان اسم المورد،
 * وفي الجروب العنوان اسم الجروب والنص "اسم المرسل: النص".
 * قائمة المستلمين بتيجي جاهزة من الـ worker بعد استبعاد المتكتمين.
 */
export async function notifySupplierMessagePush(
  userIds: string[],
  opts: SupplierMessagePushInput,
): Promise<void> {
  if (!userIds.length || !opts.messageId || !opts.chatId) return;

  try {
    const chat = await prisma.supplierChat
      .findUnique({
        where: { id: opts.chatId },
        select: { type: true, subject: true },
      })
      .catch(() => null);

    const senderName = opts.supplierName?.trim() || null;
    const chatSubject = chat?.subject?.trim() || null;
    const isGroup = chat?.type === "GROUP";
    const preview = buildMessagePreview(opts.type, opts.content);

    const title = isGroup ? chatSubject || "مجموعة موردين" : senderName || chatSubject || "مورد";
    const body = isGroup && senderName ? `${senderName}: ${preview}` : preview;

    await sendPushToUsers(userIds, {
      title,
      body,
      data: {
        type: "SUPPLIER_MESSAGE",
        id: opts.messageId,
        supplierChatId: opts.chatId,
      },
    });
  } catch (error) {
    console.error("[FCM] Supplier message push failed:", error);
  }
}

/* --------------------------- رسائل جروبات الموظفين --------------------------- */

export interface GroupMessagePushInput {
  groupId: string;
  messageId: string;
  groupName?: string | null;
  senderName?: string | null;
  content?: string | null;
  type?: string | null;
  imageUrl?: string | null;
}

// FCM مش بيعرض SVG في الإشعار، فبنبعت الصورة بس لو مش SVG
function notificationImageUrl(url?: string | null): string | null {
  const clean = url?.trim();
  if (!clean) return null;
  return /\.svgz?(\?|#|$)|image\/svg/i.test(clean) ? null : clean;
}

/**
 * push لرسالة جروب: العنوان اسم الجروب، والنص "اسم المرسل: النص".
 */
export async function notifyGroupMessagePush(
  userIds: string[],
  opts: GroupMessagePushInput,
): Promise<void> {
  if (!userIds.length || !opts.messageId || !opts.groupId) return;

  try {
    const senderName = opts.senderName?.trim() || null;
    const preview = buildMessagePreview(opts.type, opts.content);

    await sendPushToUsers(userIds, {
      title: opts.groupName?.trim() || "جروب جديد",
      body: senderName ? `${senderName}: ${preview}` : preview,
      imageUrl: notificationImageUrl(opts.imageUrl),
      data: {
        type: "GROUP_MESSAGE",
        id: opts.messageId,
        groupId: opts.groupId,
      },
    });
  } catch (error) {
    console.error("[FCM] Group message push failed:", error);
  }
}

/* ---------------------------- الرسائل الخاصة (DM) ---------------------------- */

export interface DirectMessagePushInput {
  conversationId: string;
  messageId: string;
  senderName?: string | null;
  content?: string | null;
  kind?: string | null;
  imageUrl?: string | null;
}

/**
 * push للرسالة الخاصة: بيروح للطرف التاني بس، العنوان اسم الزميل والنص نص الرسالة.
 */
export async function notifyDirectMessagePush(
  recipientId: string,
  opts: DirectMessagePushInput,
): Promise<void> {
  if (!recipientId || !opts.messageId || !opts.conversationId) return;

  try {
    const kind = (opts.kind ?? "TEXT").trim().toUpperCase();
    const preview =
      kind === "TEXT" || kind === "EMOJI"
        ? buildMessagePreview("text", opts.content)
        : kind === "VOICE"
          ? "🎤 تسجيل صوتي"
          : kind === "STICKER"
            ? "🎨 ملصق"
            : opts.imageUrl
              ? "📷 صورة"
              : "📄 مرفق جديد";

    await sendPushToUser(recipientId, {
      title: opts.senderName?.trim() || "رسالة جديدة",
      body: preview,
      imageUrl: notificationImageUrl(opts.imageUrl),
      data: {
        type: "DIRECT_MESSAGE",
        id: opts.messageId,
        conversationId: opts.conversationId,
      },
    });
  } catch (error) {
    console.error("[FCM] Direct message push failed:", error);
  }
}
