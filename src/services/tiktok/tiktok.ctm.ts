import axios from "axios";
import jwt from "jsonwebtoken";
import env from "../../env.js";
import { prisma } from "../../lib/prisma.js";
import { AppError } from "../../utils/appError.js";
import { notifyCompanyManager } from "../notification.service.js";

const TIKTOK_API_BASE = "https://business-api.tiktok.com/open_api/v1.3";
const DEFAULT_TIKTOK_REDIRECT_URI = "https://api.ichatey.com/api/companies/tiktok/callback";

export interface ResolvedTikTokApp {
  id: string | null;
  name: string;
  appId: string;
  appSecret: string;
  redirectUri: string;
}

interface TikTokOAuthStatePayload {
  companyId: string;
  tiktokAppId: string | null;
  purpose: "tiktok_oauth";
}

function getDefaultRedirectUri(): string {
  return env.TIKTOK_REDIRECT_URI || DEFAULT_TIKTOK_REDIRECT_URI;
}

function getEnvFallbackTikTokApp(): ResolvedTikTokApp | null {
  const appId = env.TIKTOK_APP_ID?.trim();
  const appSecret = env.TIKTOK_APP_SECRET?.trim();
  if (!appId || !appSecret) return null;

  return {
    id: null,
    name: "Default TikTok App",
    appId,
    appSecret,
    redirectUri: getDefaultRedirectUri(),
  };
}

/**
 * Resolves the TikTok App to use for a company:
 * 1. The company's explicitly assigned TikTokApp (must be active)
 * 2. The active default TikTokApp in the database
 * 3. Fallback to TIKTOK_APP_ID / TIKTOK_APP_SECRET in environment variables
 */
export async function resolveTikTokAppForCompany(companyId: string): Promise<ResolvedTikTokApp> {
  const company = await prisma.company.findUnique({
    where: { id: companyId },
    select: {
      id: true,
      tiktokApp: {
        select: {
          id: true,
          name: true,
          appId: true,
          appSecret: true,
          redirectUri: true,
          isActive: true,
        },
      },
    },
  });

  if (!company) {
    throw new AppError("الشركة غير موجودة", 404);
  }

  if (company.tiktokApp) {
    if (!company.tiktokApp.isActive) {
      throw new AppError(
        "تطبيق تيك توك المخصص لهذه الشركة غير مفعّل حالياً. يرجى التواصل مع المسؤول.",
        400
      );
    }

    return {
      id: company.tiktokApp.id,
      name: company.tiktokApp.name,
      appId: company.tiktokApp.appId,
      appSecret: company.tiktokApp.appSecret,
      redirectUri: company.tiktokApp.redirectUri || getDefaultRedirectUri(),
    };
  }

  const defaultApp = await prisma.tikTokApp.findFirst({
    where: { isDefault: true, isActive: true },
    select: {
      id: true,
      name: true,
      appId: true,
      appSecret: true,
      redirectUri: true,
    },
  });

  if (defaultApp) {
    return {
      id: defaultApp.id,
      name: defaultApp.name,
      appId: defaultApp.appId,
      appSecret: defaultApp.appSecret,
      redirectUri: defaultApp.redirectUri || getDefaultRedirectUri(),
    };
  }

  const envFallback = getEnvFallbackTikTokApp();
  if (envFallback) {
    return envFallback;
  }

  throw new AppError(
    "لم يتم إعداد أي تطبيق تيك توك مفعّل حالياً. يرجى إضافة تطبيق تيك توك أولاً.",
    400
  );
}

/**
 * Resolves a TikTok App by its DB id (or falls back to default/env if null).
 */
export async function resolveTikTokAppById(tiktokAppId: string | null): Promise<ResolvedTikTokApp> {
  if (tiktokAppId) {
    const app = await prisma.tikTokApp.findUnique({
      where: { id: tiktokAppId },
      select: {
        id: true,
        name: true,
        appId: true,
        appSecret: true,
        redirectUri: true,
        isActive: true,
      },
    });

    if (!app || !app.isActive) {
      throw new AppError(
        "تطبيق تيك توك المرتبط بعملية الربط غير موجود أو غير مفعّل.",
        400
      );
    }

    return {
      id: app.id,
      name: app.name,
      appId: app.appId,
      appSecret: app.appSecret,
      redirectUri: app.redirectUri || getDefaultRedirectUri(),
    };
  }

  const envFallback = getEnvFallbackTikTokApp();
  if (envFallback) {
    return envFallback;
  }

  const defaultApp = await prisma.tikTokApp.findFirst({
    where: { isDefault: true, isActive: true },
    select: {
      id: true,
      name: true,
      appId: true,
      appSecret: true,
      redirectUri: true,
    },
  });

  if (defaultApp) {
    return {
      id: defaultApp.id,
      name: defaultApp.name,
      appId: defaultApp.appId,
      appSecret: defaultApp.appSecret,
      redirectUri: defaultApp.redirectUri || getDefaultRedirectUri(),
    };
  }

  throw new AppError("تطبيق تيك توك غير موجود أو غير مهيأ.", 500);
}

export function signTikTokOAuthState(companyId: string, tiktokAppId: string | null): string {
  const payload: TikTokOAuthStatePayload = {
    companyId,
    tiktokAppId,
    purpose: "tiktok_oauth",
  };
  return jwt.sign(payload, env.JWT_SECRET, { expiresIn: "15m" });
}

export function verifyTikTokOAuthState(state: string): {
  companyId: string;
  tiktokAppId: string | null;
} {
  try {
    const decoded = jwt.verify(state, env.JWT_SECRET) as Partial<TikTokOAuthStatePayload>;
    if (decoded?.purpose !== "tiktok_oauth" || typeof decoded.companyId !== "string") {
      throw new Error("Invalid state payload");
    }
    return {
      companyId: decoded.companyId,
      tiktokAppId: typeof decoded.tiktokAppId === "string" ? decoded.tiktokAppId : null,
    };
  } catch {
    throw new AppError("رابط التصريح غير صالح أو منتهي الصلاحية. يرجى إعادة المحاولة.", 400);
  }
}

/**
 * Normalizes a phone number for TikTok API (e.g. +966 11 204 9610 -> 966112049610)
 */
export function normalizeTikTokPhone(phone: string): string {
  return phone.replace(/[^\d]/g, "");
}

/**
 * Retrieves the central TikTok access token from environment.
 */
function getTikTokAccessToken(): string {
  const token = env.TIKTOK_ACCESS_TOKEN || env.TIKTOK_EVENTS_ACCESS_TOKEN;
  if (!token) {
    throw new AppError(
      "TikTok Access Token is missing in environment variables (TIKTOK_ACCESS_TOKEN).",
      500
    );
  }
  return token;
}

export interface CtmEventSetResponse {
  event_set_id: number | string;
  event_set_id_str?: string;
  name: string;
  create_time?: number | string;
}

/**
 * Creates a new dedicated Message Event Set on TikTok
 */
export async function createMessageEventSet(
  advertiserId: string,
  name = "ichatey-whatsapp-eventset",
  customAccessToken?: string
): Promise<CtmEventSetResponse> {
  const token = customAccessToken || getTikTokAccessToken();

  try {
    const response = await axios.post(
      `${TIKTOK_API_BASE}/ctm/create/`,
      {
        advertiser_id: advertiserId,
        name,
      },
      {
        headers: {
          "Access-Token": token,
          "Content-Type": "application/json",
        },
        timeout: 15000,
      }
    );

    if (response.data?.code !== 0) {
      throw new Error(response.data?.message || "Failed to create CTM event set");
    }

    return response.data?.data?.event_set;
  } catch (error: any) {
    const msg = error?.response?.data?.message || error?.message;
    console.error("[TikTok CTM Create Error]:", msg);
    throw new AppError(`فشل في إنشاء Message Event Set على تيك توك: ${msg}`, 400);
  }
}

/**
 * Returns the message event set TikTok has bound to this WhatsApp number, or null when there is none.
 * Throws when the lookup fails, so a failed lookup is never mistaken for "no event set".
 */
export async function getMatchedMessageEventSet(
  advertiserId: string,
  phoneNumber: string,
  customAccessToken?: string
): Promise<{ id: string; name: string | null } | null> {
  const token = customAccessToken || getTikTokAccessToken();

  try {
    const response = await axios.get(
      `${TIKTOK_API_BASE}/ctm/message_event_set/get/`,
      {
        params: {
          advertiser_id: advertiserId,
          messaging_app_type: "WHATSAPP",
          messaging_app_account_id: normalizeTikTokPhone(phoneNumber),
        },
        headers: {
          "Access-Token": token,
        },
        timeout: 10000,
      }
    );

    if (response.data?.code === 40001) {
      throw new AppError(
        `الحساب الإعلاني ${advertiserId} غير موجود أو لم يتم منح الصلاحية له في هذا الـ Token. تأكد من تفعيل الصلاحية على الحساب أو إضافة الـ Business Center كـ Partner.`,
        400
      );
    }
    if (response.data?.code !== 0) {
      throw new Error(response.data?.message || "Error from TikTok API");
    }

    const matched = response.data?.data?.matched_event_set;
    if (!matched?.message_event_set_id) return null;
    return {
      id: String(matched.message_event_set_id),
      name: matched.message_event_name || null,
    };
  } catch (error: any) {
    if (error instanceof AppError) throw error;
    const msg = error?.response?.data?.message || error?.message;
    console.error("[TikTok CTM Get Error]:", msg);
    throw new AppError(`فشل في جلب الـ Event Set من تيك توك: ${msg}`, 400);
  }
}

/**
 * Lists all CTM event sets for an advertiser.
 */
export async function listAdvertiserEventSets(advertiserId: string) {
  const token = getTikTokAccessToken();

  try {
    const response = await axios.get(`${TIKTOK_API_BASE}/ctm/list/`, {
      params: { advertiser_id: advertiserId },
      headers: { "Access-Token": token },
      timeout: 10000,
    });

    return response.data?.data?.event_sets || [];
  } catch (error: any) {
    const msg = error?.response?.data?.message || error?.message;
    console.error("[TikTok CTM List Error]:", msg);
    throw new AppError(`فشل في جلب قائمة الـ Event Sets: ${msg}`, 400);
  }
}

/**
 * Gets an existing Offline Event Set for the advertiser or creates one with auto_tracking=true.
 * Non-fatal helper used during TikTok OAuth setup so WhatsApp leads sync with high match rate.
 */
export async function getOrCreateOfflineEventSet(
  advertiserId: string,
  customAccessToken?: string,
  name = "iChatey-WhatsApp-Offline-Events"
): Promise<string | null> {
  const token = customAccessToken || getTikTokAccessToken();

  try {
    const listRes = await axios.get(`${TIKTOK_API_BASE}/offline/get/`, {
      params: { advertiser_id: advertiserId },
      headers: { "Access-Token": token },
      timeout: 10000,
    });

    if (listRes.data?.code === 0) {
      const sets: Array<{ event_set_id?: string | number; name?: string }> =
        listRes.data?.data?.event_set_list || [];
      const exact = sets.find((s) => s.name === name);
      const existing = exact || sets[0];
      if (existing?.event_set_id) {
        return String(existing.event_set_id);
      }
    }

    const createRes = await axios.post(
      `${TIKTOK_API_BASE}/offline/create/`,
      {
        advertiser_id: advertiserId,
        name,
        description: "Server-side WhatsApp inquiry & conversion events from iChatey CRM",
        auto_tracking: true,
      },
      {
        headers: {
          "Access-Token": token,
          "Content-Type": "application/json",
        },
        timeout: 15000,
      }
    );

    if (createRes.data?.code === 0 && createRes.data?.data?.event_set_id) {
      return String(createRes.data.data.event_set_id);
    }

    console.warn("[TikTok Offline Event Set] Could not create:", createRes.data?.message);
    return null;
  } catch (error: any) {
    console.warn(
      "[TikTok Offline Event Set] Non-fatal error:",
      error?.response?.data?.message || error?.message
    );
    return null;
  }
}

/**
 * Complete setup pipeline for a company:
 * 1. Validates company has a registered WhatsApp phone number.
 * 2. Reuses the Message Event Set bound to the phone number, or creates one.
 * 3. Saves the event_set_id, advertiserId, accessToken, and sync status to the database.
 */
export async function setupCompanyTikTokCTM(
  companyId: string,
  advertiserId: string,
  accessToken?: string,
  tiktokAppId?: string | null,
  eventsAccessToken?: string | null
) {
  const company = await prisma.company.findUnique({
    where: { id: companyId },
  });

  if (!company) {
    throw new AppError("الشركة غير موجودة", 404);
  }

  if (!company.phoneNumber) {
    throw new AppError(
      "يجب تسجيل رقم الواتساب الخاص بالشركة أولاً قبل ربط إعلانات تيك توك.",
      400
    );
  }

  const cleanAdvertiserId = advertiserId.trim();
  const effectiveToken = accessToken?.trim() || company.tiktokAccessToken || undefined;

  // 1. Prefer the event set TikTok already bound to this number, then the one saved for the same
  // ad account. Binding a new one needs an approved Messaging Partner name, which we don't have,
  // so a newly created set must be selected manually in the ad group.
  let eventSet = await getMatchedMessageEventSet(
    cleanAdvertiserId,
    company.phoneNumber,
    effectiveToken
  );
  if (!eventSet && company.tiktokEventSetId && company.tiktokAdvertiserId === cleanAdvertiserId) {
    eventSet = { id: company.tiktokEventSetId, name: company.tiktokEventSetName };
  }
  if (!eventSet) {
    const created = await createMessageEventSet(cleanAdvertiserId, undefined, effectiveToken);
    const createdId = created?.event_set_id_str || created?.event_set_id;
    if (!createdId) {
      throw new AppError("لم يُرجع تيك توك رقم الـ Message Event Set.", 400);
    }
    eventSet = { id: String(createdId), name: created.name || null };
  }

  const eventSetIdStr = eventSet.id;
  const eventSetName = eventSet.name || "ichatey-whatsapp-eventset";

  // 2. Best-effort: get or create a real Offline Event Set with auto_tracking=true
  // so WhatsApp conversion events match via hashed E.164 phone using the OAuth token directly.
  const offlineEventSetId =
    (await getOrCreateOfflineEventSet(cleanAdvertiserId, effectiveToken)) ||
    (company as any).tiktokOfflineEventSetId ||
    null;

  // 3. Update company in database
  const updatedCompany = await prisma.company.update({
    where: { id: companyId },
    data: {
      ...(tiktokAppId !== undefined ? { tiktokAppId } : {}),
      ...(eventsAccessToken !== undefined ? { tiktokEventsAccessToken: eventsAccessToken } : {}),
      tiktokAccessToken: effectiveToken || null,
      tiktokAdvertiserId: cleanAdvertiserId,
      tiktokEventSetId: eventSetIdStr,
      tiktokEventSetName: eventSetName,
      tiktokOfflineEventSetId: offlineEventSetId,
      tiktokSyncStatus: "ACTIVE",
      tiktokSyncError: null,
      tiktokLastSyncedAt: new Date(),
    },
    select: {
      id: true,
      name: true,
      phoneNumber: true,
      tiktokAppId: true,
      tiktokAdvertiserId: true,
      tiktokEventSetId: true,
      tiktokEventSetName: true,
      tiktokOfflineEventSetId: true,
      tiktokSyncStatus: true,
      tiktokLastSyncedAt: true,
    },
  });

  return updatedCompany;
}

/**
 * Disconnects TikTok CTM integration for a company.
 */
export async function disconnectCompanyTikTokCTM(companyId: string) {
  return await prisma.company.update({
    where: { id: companyId },
    data: {
      tiktokAccessToken: null,
      tiktokEventsAccessToken: null,
      tiktokAdvertiserId: null,
      tiktokEventSetId: null,
      tiktokEventSetName: null,
      tiktokOfflineEventSetId: null,
      tiktokSyncStatus: "DISCONNECTED",
      tiktokSyncError: null,
      tiktokLastSyncedAt: new Date(),
    },
    select: {
      id: true,
      name: true,
      tiktokAppId: true,
      tiktokSyncStatus: true,
    },
  });
}

/**
 * Assigns or changes the TikTok App for a company.
 * If the company is currently connected and the app changed, automatically disconnects
 * TikTok and notifies the company manager(s) to reconnect.
 */
export async function assignCompanyTikTokApp(
  companyId: string,
  tiktokAppId: string | null
) {
  const company = await prisma.company.findUnique({
    where: { id: companyId },
    select: {
      id: true,
      name: true,
      tiktokAppId: true,
      tiktokSyncStatus: true,
      tiktokAccessToken: true,
    },
  });

  if (!company) {
    throw new AppError("الشركة غير موجودة", 404);
  }

  let targetApp: { id: string; name: string; appId: string; isActive: boolean; isDefault: boolean } | null = null;
  if (tiktokAppId !== null) {
    targetApp = await prisma.tikTokApp.findUnique({
      where: { id: tiktokAppId },
      select: { id: true, name: true, appId: true, isActive: true, isDefault: true },
    });

    if (!targetApp) {
      throw new AppError("تطبيق تيك توك غير موجود", 404);
    }

    if (!targetApp.isActive) {
      throw new AppError("لا يمكن ربط الشركة بتطبيق تيك توك غير مفعّل", 400);
    }
  }

  const isCurrentlyConnected =
    company.tiktokSyncStatus === "ACTIVE" || Boolean(company.tiktokAccessToken);
  const appChanged = company.tiktokAppId !== tiktokAppId;
  const shouldDisconnect = isCurrentlyConnected && appChanged;

  const updatedCompany = await prisma.company.update({
    where: { id: companyId },
    data: {
      tiktokAppId,
      ...(shouldDisconnect
        ? {
            tiktokAccessToken: null,
            tiktokEventsAccessToken: null,
            tiktokAdvertiserId: null,
            tiktokEventSetId: null,
            tiktokEventSetName: null,
            tiktokOfflineEventSetId: null,
            tiktokSyncStatus: "DISCONNECTED",
            tiktokSyncError: null,
            tiktokLastSyncedAt: new Date(),
          }
        : {}),
    },
    select: {
      id: true,
      name: true,
      tiktokAppId: true,
      tiktokApp: {
        select: {
          id: true,
          name: true,
          appId: true,
          isActive: true,
          isDefault: true,
        },
      },
      tiktokSyncStatus: true,
      tiktokLastSyncedAt: true,
    },
  });

  if (shouldDisconnect) {
    await notifyCompanyManager(companyId, {
      title: "تم فصل ربط تيك توك",
      message:
        "تم تغيير تطبيق تيك توك المخصص لشركتك وفصل الربط الحالي. يرجى إعادة ربط حساب تيك توك من صفحة التكاملات.",
      type: "TIKTOK_DISCONNECTED",
      link: "/settings/integrations",
    });
  }

  return {
    company: updatedCompany,
    disconnected: shouldDisconnect,
    notifiedManager: shouldDisconnect,
  };
}

/**
 * Generates the official TikTok OAuth authorization URL for a company
 */
export async function generateTikTokAuthUrl(
  companyId: string,
  customRedirectUri?: string
): Promise<string> {
  const app = await resolveTikTokAppForCompany(companyId);
  const redirectUri = customRedirectUri || app.redirectUri;
  const state = signTikTokOAuthState(companyId, app.id);

  return `https://business-api.tiktok.com/portal/auth?app_id=${app.appId}&state=${encodeURIComponent(
    state
  )}&redirect_uri=${encodeURIComponent(redirectUri)}`;
}

/**
 * Exchanges the temporary auth_code for a permanent access token and list of advertiser IDs
 */
export async function exchangeAuthCodeForToken(
  authCode: string,
  credentials?: { appId: string; appSecret: string }
): Promise<{
  accessToken: string;
  advertiserIds: string[];
}> {
  const appId = credentials?.appId || env.TIKTOK_APP_ID;
  const secret = credentials?.appSecret || env.TIKTOK_APP_SECRET;

  if (!appId || !secret) {
    throw new AppError("TikTok App ID or Secret is missing.", 500);
  }

  try {
    const response = await axios.post(
      `${TIKTOK_API_BASE}/oauth2/access_token/`,
      {
        app_id: appId,
        secret,
        auth_code: authCode,
      },
      {
        headers: { "Content-Type": "application/json" },
        timeout: 15000,
      }
    );

    if (response.data?.code !== 0) {
      throw new Error(response.data?.message || "Failed to exchange auth_code");
    }

    const data = response.data?.data;
    const accessToken: string = data?.access_token;
    const rawAdvertiserIds = data?.advertiser_ids || [];
    const advertiserIds: string[] = Array.isArray(rawAdvertiserIds)
      ? rawAdvertiserIds.map(String)
      : [];

    return { accessToken, advertiserIds };
  } catch (error: any) {
    const msg = error?.response?.data?.message || error?.message;
    console.error("[TikTok OAuth Exchange Error]:", msg);
    throw new AppError(`فشل في استبدال كود التصريح بتوكن تيك توك: ${msg}`, 400);
  }
}

/**
 * Handles the complete OAuth callback automatically:
 * 1. Verifies signed state to recover companyId + tiktokAppId
 * 2. Loads the matching TikTokApp credentials
 * 3. Exchanges auth_code for accessToken + advertiserIds
 * 4. Runs setupCompanyTikTokCTM automatically
 */
export async function handleTikTokOAuthCallback(
  authCode: string,
  state: string,
  customAdvertiserId?: string
) {
  const { companyId, tiktokAppId } = verifyTikTokOAuthState(state);
  const app = await resolveTikTokAppById(tiktokAppId);

  const { accessToken, advertiserIds } = await exchangeAuthCodeForToken(authCode, {
    appId: app.appId,
    appSecret: app.appSecret,
  });

  const targetAdvertiserId =
    customAdvertiserId ||
    (advertiserIds.length > 0 ? advertiserIds[0] : null);

  if (!targetAdvertiserId) {
    throw new AppError(
      "لم يتم العثور على حساب إعلاني (Advertiser ID) مصرح به في هذا الـ Token. تأكد من تحديد الحساب الإعلاني أثناء التصريح.",
      400
    );
  }

  const company = await setupCompanyTikTokCTM(
    companyId,
    targetAdvertiserId,
    accessToken,
    app.id
  );

  return { companyId, company };
}

