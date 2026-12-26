import crypto from "crypto";
import type { AttributionType } from "../../../generated/prisma/index.js";
import { prisma } from "../../lib/prisma.js";

// Zero-Width invisible encoding markers (completely invisible to customers in WhatsApp)
const ZW_START = "\u200D\u2060";
const ZW_END = "\u2060\u200D";
const ZW_ZERO = "\u200B";
const ZW_ONE = "\u200C";
const ZW_TOKEN_REGEX = /\u200D\u2060([\u200B\u200C]+)\u2060\u200D/;
const ZW_TOKEN_GLOBAL_REGEX = /\s?\u200D\u2060[\u200B\u200C]+\u2060\u200D/g;

// TikTok's own hidden tracking ID: one long run (~350 chars) of zero-width characters that
// TikTok embeds in the prefilled ad message. Our tokens contain U+2060 and are shorter.
const TIKTOK_TRACKING_TOKEN_REGEX = /[\u200B\u200C\u200D\uFEFF]{64,}/;
const INVISIBLE_CHARS_REGEX = /[\u200B-\u200F\u2060\uFEFF]/g;

// Visible tracking code appended by redirect.routes.ts: [REF-<CHANNEL>-<clickToken>]
const VISIBLE_TOKEN_REGEX = /\[REF-[A-Z_]+-([a-z0-9]{3,12})\]/i;

// Probabilistic click-to-message matching window (3 minutes)
const PROBABILISTIC_CLICK_WINDOW_MS = 3 * 60 * 1000;

// In-memory cache for company attribution rules (30s TTL)
const RULES_CACHE_TTL_MS = 30_000;
type CachedRule = {
  id: string;
  name: string;
  channel: string;
  matchType: string;
  matchPattern: string;
  campaignId: string | null;
  campaignName: string | null;
  adId: string | null;
  priority: number;
};
const rulesCache = new Map<string, { rules: CachedRule[]; expiresAt: number }>();

export function invalidateCompanyAttributionRulesCache(companyId: string) {
  rulesCache.delete(companyId);
}

/**
 * Encodes a short ASCII token into invisible Zero-Width Unicode characters.
 */
export function encodeInvisibleToken(token: string): string {
  let bits = "";
  for (let i = 0; i < token.length; i++) {
    const code = token.charCodeAt(i);
    bits += code.toString(2).padStart(8, "0");
  }
  const encoded = bits
    .split("")
    .map((b) => (b === "0" ? ZW_ZERO : ZW_ONE))
    .join("");
  return `${ZW_START}${encoded}${ZW_END}`;
}

/**
 * Extracts a hidden Zero-Width tracking token from a message body, if present.
 */
export function extractInvisibleToken(text: string): string | null {
  if (!text) return null;
  const match = text.match(ZW_TOKEN_REGEX);
  if (!match?.[1]) return null;

  const bits = match[1]
    .split("")
    .map((ch) => (ch === ZW_ZERO ? "0" : "1"))
    .join("");

  if (bits.length === 0 || bits.length % 8 !== 0) return null;

  let decoded = "";
  for (let i = 0; i < bits.length; i += 8) {
    const byte = parseInt(bits.slice(i, i + 8), 2);
    if (byte < 32 || byte > 126) return null;
    decoded += String.fromCharCode(byte);
  }
  return decoded || null;
}

/**
 * Removes any invisible Zero-Width tracking token from message text so CRM chats stay clean.
 */
export function stripInvisibleToken(text: string): string {
  if (!text) return text;
  return text.replace(ZW_TOKEN_GLOBAL_REGEX, "").trimEnd();
}

export function hasInvisibleToken(text: string): boolean {
  if (!text) return false;
  return ZW_TOKEN_REGEX.test(text);
}

/**
 * True when the message carries TikTok's hidden ad tracking ID. The text must reach TikTok
 * unmodified, since this ID is what ties the conversation to the ad click.
 */
export function hasTikTokTrackingToken(text: string): boolean {
  return Boolean(text) && TIKTOK_TRACKING_TOKEN_REGEX.test(text);
}

function extractVisibleToken(text: string): string | null {
  return text.match(VISIBLE_TOKEN_REGEX)?.[1]?.toLowerCase() ?? null;
}

/**
 * Normalizes Arabic diacritics/hamzas and collapses whitespace for reliable matching.
 */
export function normalizeForMatching(text: string): string {
  return text
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "") // Arabic diacritics & tatweel
    .replace(/[أإآ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export interface ParsedTikTokMessage {
  channel: "TIKTOK";
  campaignId: string | null;
  adId: string | null;
  tiktokUsername: string | null;
  method: "TIKTOK_REF_CODE" | "TIKTOK_CTW_DEFAULT";
}

/**
 * Detects TikTok Click-to-WhatsApp messages automatically:
 * 1. Explicit ref codes: REF-TK-<campaign>-<ad>, TK_<campaign>-<ad>, REF-TK, TK_
 * 2. TikTok's built-in Arabic/English Click-to-WhatsApp default greeting messages:
 *    - "معرّف TikTok: @_user4455304459038_ ... مرحبًا! صادفتُ إعلانك على TikTok وأود معرفة المزيد."
 *    - "TikTok ID: @username ... Hi! I came across your ad on TikTok..."
 * 3. TikTok's hidden tracking ID, which survives any customized greeting text
 */
export function parseTikTokMessage(rawText: string): ParsedTikTokMessage | null {
  if (!rawText || !rawText.trim()) return null;

  // 1. Explicit ref codes
  const refMatch = rawText.match(/(?:REF-TK-|TK_)(?<campaignId>\d+)-(?<adId>\d+)/i);
  if (refMatch?.groups) {
    return {
      channel: "TIKTOK",
      campaignId: refMatch.groups.campaignId ?? null,
      adId: refMatch.groups.adId ?? null,
      tiktokUsername: extractTikTokUsername(rawText),
      method: "TIKTOK_REF_CODE",
    };
  }

  if (/REF-TK|TK_/i.test(rawText)) {
    return {
      channel: "TIKTOK",
      campaignId: null,
      adId: null,
      tiktokUsername: extractTikTokUsername(rawText),
      method: "TIKTOK_REF_CODE",
    };
  }

  // 2. Built-in TikTok Click-to-WhatsApp default templates (Arabic & English)
  const tiktokUsername = extractTikTokUsername(rawText);
  const normalized = normalizeForMatching(rawText.replace(INVISIBLE_CHARS_REGEX, ""));

  const isDefaultTikTokGreeting =
    hasTikTokTrackingToken(rawText) ||
    Boolean(tiktokUsername) ||
    /معرف\s*(?:tiktok|تيك\s*توك)\s*:/i.test(normalized) ||
    /tiktok\s*(?:id|username)\s*:/i.test(normalized) ||
    /(?:صادفت|شفت|رايت)\s*اعلانك(?:م)?\s*(?:علي|في)\s*(?:tiktok|تيك\s*توك)/i.test(normalized) ||
    /(?:came across|saw|found)\s+your\s+ad\s+on\s+tiktok/i.test(normalized) ||
    /from\s+(?:your\s+)?tiktok\s+ad/i.test(normalized);

  if (isDefaultTikTokGreeting) {
    return {
      channel: "TIKTOK",
      campaignId: null,
      adId: null,
      tiktokUsername,
      method: "TIKTOK_CTW_DEFAULT",
    };
  }

  return null;
}

export function extractTikTokUsername(rawText: string): string | null {
  if (!rawText) return null;
  // Matches: "معرّف TikTok: @_user4455304459038_" or "TikTok ID: @username"
  // TikTok's hidden tracking ID sits inside the word "معرّف", so match on a readable copy.
  const match = rawText.replace(INVISIBLE_CHARS_REGEX, "").match(
    /(?:معر[\u064B-\u065F]*ف\s*(?:TikTok|تيك\s*توك)|TikTok\s*(?:ID|Username))\s*[:：]\s*(@?[A-Za-z0-9._-]+)/i,
  );
  if (!match?.[1]) return null;
  const handle = match[1].trim();
  return handle.startsWith("@") ? handle : `@${handle}`;
}

/**
 * Fast synchronous check used by batchReceiveMessage to avoid micro-batching
 * messages that carry TikTok/ad markers or invisible tracking tokens.
 */
export function looksLikeAttributedMessage(rawText: string): boolean {
  if (!rawText) return false;
  if (hasInvisibleToken(rawText)) return true;
  if (extractVisibleToken(rawText)) return true;
  if (parseTikTokMessage(rawText)) return true;
  if (/REF-(?:TK|FB|IG|SC|GG|SNAP|GOOG)|(?:TK|FB|IG|SC|GG)_/i.test(rawText)) return true;
  return false;
}

async function getActiveCompanyRules(companyId: string): Promise<CachedRule[]> {
  const now = Date.now();
  const cached = rulesCache.get(companyId);
  if (cached && cached.expiresAt > now) {
    return cached.rules;
  }

  const rules = await prisma.attributionRule.findMany({
    where: { companyId, isActive: true },
    orderBy: [{ priority: "desc" }, { createdAt: "asc" }],
    select: {
      id: true,
      name: true,
      channel: true,
      matchType: true,
      matchPattern: true,
      campaignId: true,
      campaignName: true,
      adId: true,
      priority: true,
    },
  });

  rulesCache.set(companyId, { rules, expiresAt: now + RULES_CACHE_TTL_MS });
  return rules;
}

export async function companyHasActiveAttributionSignals(companyId: string): Promise<boolean> {
  const rules = await getActiveCompanyRules(companyId);
  if (rules.length > 0) return true;

  const cutoff = new Date(Date.now() - PROBABILISTIC_CLICK_WINDOW_MS);
  const recentClick = await prisma.trackingClick.findFirst({
    where: {
      companyId,
      convertedAt: null,
      createdAt: { gte: cutoff },
    },
    select: { id: true },
  });
  return Boolean(recentClick);
}

function matchesRule(rawText: string, rule: CachedRule): boolean {
  if (!rawText || !rule.matchPattern) return false;
  const normText = normalizeForMatching(rawText);
  const normPattern = normalizeForMatching(rule.matchPattern);

  switch (rule.matchType.toUpperCase()) {
    case "EXACT":
      return normText === normPattern;
    case "STARTS_WITH":
      return normText.startsWith(normPattern);
    case "REGEX":
      try {
        return new RegExp(rule.matchPattern, "i").test(rawText);
      } catch {
        return false;
      }
    case "CONTAINS":
    default:
      return normText.includes(normPattern);
  }
}

export interface ResolvedAttribution {
  channel: string;
  attributionType: AttributionType;
  campaignId: string | null;
  campaignName: string | null;
  adId: string | null;
  ttclid: string | null;
  tiktokUsername: string | null;
  isFreshAttribution: boolean;
  cleanedText: string;
}

async function upsertCustomerAttributionRecord(data: {
  customerId: string;
  channel: string;
  attributionType: AttributionType;
  campaignId?: string | null;
  campaignName?: string | null;
  adId?: string | null;
  ttclid?: string | null;
  tiktokUsername?: string | null;
  rawMessage?: string | null;
}) {
  await prisma.customerAttribution.upsert({
    where: { customerId: data.customerId },
    create: {
      customerId: data.customerId,
      channel: data.channel.toUpperCase(),
      attributionType: data.attributionType,
      campaignId: data.campaignId ?? null,
      campaignName: data.campaignName ?? null,
      adId: data.adId ?? null,
      ttclid: data.ttclid ?? null,
      tiktokUsername: data.tiktokUsername ?? null,
      rawPrefilledMsg: data.rawMessage ?? null,
    },
    update: {
      channel: data.channel.toUpperCase(),
      attributionType: data.attributionType,
      ...(data.campaignId !== undefined ? { campaignId: data.campaignId } : {}),
      ...(data.campaignName !== undefined ? { campaignName: data.campaignName } : {}),
      ...(data.adId !== undefined ? { adId: data.adId } : {}),
      ...(data.ttclid ? { ttclid: data.ttclid } : {}),
      ...(data.tiktokUsername ? { tiktokUsername: data.tiktokUsername } : {}),
      ...(data.rawMessage ? { rawPrefilledMsg: data.rawMessage } : {}),
    },
  });
}

/**
 * Resolves attribution for an incoming WhatsApp message across all supported sources:
 * 1. Meta referral (already resolved via handleFacebookAttribution)
 * 2. Invisible Zero-Width Tracking Link token (100% deterministic)
 * 3. Company custom AttributionRules (for TikTok Click-to-WhatsApp custom greetings, etc.)
 * 4. Built-in TikTok Click-to-WhatsApp default message / REF-TK auto-detection
 * 5. Probabilistic Tracking Click fallback (recent click within 3 min for new customers)
 * 6. Existing customer attribution (for returning customers)
 */
export async function resolveIncomingMessageAttribution(input: {
  companyId: string;
  customerId: string;
  isNewCustomer: boolean;
  rawText: string;
  fbAttribution?: {
    channel: string;
    campaignId?: string | null;
    adId?: string | null;
    headline?: string | null;
  } | null;
}): Promise<ResolvedAttribution | null> {
  const cleanedText = stripInvisibleToken(input.rawText);

  // 1. Meta CTWA referral (highest priority)
  if (input.fbAttribution) {
    return {
      channel: input.fbAttribution.channel,
      attributionType: "DETERMINISTIC",
      campaignId: input.fbAttribution.campaignId ?? null,
      campaignName: input.fbAttribution.headline ?? null,
      adId: input.fbAttribution.adId ?? null,
      ttclid: null,
      tiktokUsername: null,
      isFreshAttribution: true,
      cleanedText,
    };
  }

  // 2. Tracking Link token (invisible, or the visible [REF-<CHANNEL>-<token>] code)
  const linkToken = extractInvisibleToken(input.rawText) ?? extractVisibleToken(input.rawText);
  if (linkToken) {
    const click = await prisma.trackingClick.findUnique({
      where: { clickToken: linkToken },
      include: { trackingLink: true },
    });

    if (click && click.companyId === input.companyId) {
      const link = click.trackingLink;
      const channel = (link.channel || click.utmSource || "TIKTOK").toUpperCase();
      const campaignId = link.campaignId || click.utmCampaign || null;
      const campaignName = link.campaignName || link.name || null;
      const adId = link.adId || click.utmContent || null;

      await Promise.all([
        !click.convertedAt
          ? prisma.trackingClick.update({
              where: { id: click.id },
              data: { convertedAt: new Date(), customerId: input.customerId },
            })
          : Promise.resolve(),
        !click.convertedAt
          ? prisma.trackingLink.update({
              where: { id: link.id },
              data: { conversionsCount: { increment: 1 } },
            })
          : Promise.resolve(),
        upsertCustomerAttributionRecord({
          customerId: input.customerId,
          channel,
          attributionType: "DETERMINISTIC",
          campaignId,
          campaignName,
          adId,
          ttclid: click.ttclid,
          rawMessage: cleanedText || null,
        }),
      ]);

      return {
        channel,
        attributionType: "DETERMINISTIC",
        campaignId,
        campaignName,
        adId,
        ttclid: click.ttclid ?? null,
        tiktokUsername: null,
        isFreshAttribution: true,
        cleanedText,
      };
    }
  }

  // 3. Company custom AttributionRules (e.g. Arabic/English greeting phrases)
  if (cleanedText) {
    const rules = await getActiveCompanyRules(input.companyId);
    const matchedRule = rules.find((rule) => matchesRule(cleanedText, rule));
    if (matchedRule) {
      const channel = matchedRule.channel.toUpperCase();
      const tiktokUsername = channel === "TIKTOK" ? extractTikTokUsername(cleanedText) : null;

      await upsertCustomerAttributionRecord({
        customerId: input.customerId,
        channel,
        attributionType: "DETERMINISTIC",
        campaignId: matchedRule.campaignId,
        campaignName: matchedRule.campaignName || matchedRule.name,
        adId: matchedRule.adId,
        tiktokUsername,
        rawMessage: cleanedText,
      });

      return {
        channel,
        attributionType: "DETERMINISTIC",
        campaignId: matchedRule.campaignId ?? null,
        campaignName: matchedRule.campaignName || matchedRule.name,
        adId: matchedRule.adId ?? null,
        ttclid: null,
        tiktokUsername,
        isFreshAttribution: true,
        cleanedText,
      };
    }
  }

  // 4. Built-in TikTok Click-to-WhatsApp default greeting & REF-TK detection
  const tiktokParsed = parseTikTokMessage(cleanedText);
  if (tiktokParsed) {
    await upsertCustomerAttributionRecord({
      customerId: input.customerId,
      channel: "TIKTOK",
      attributionType: "DETERMINISTIC",
      campaignId: tiktokParsed.campaignId,
      adId: tiktokParsed.adId,
      tiktokUsername: tiktokParsed.tiktokUsername,
      rawMessage: cleanedText,
    });

    return {
      channel: "TIKTOK",
      attributionType: "DETERMINISTIC",
      campaignId: tiktokParsed.campaignId,
      campaignName: null,
      adId: tiktokParsed.adId,
      ttclid: null,
      tiktokUsername: tiktokParsed.tiktokUsername,
      isFreshAttribution: true,
      cleanedText,
    };
  }

  // 5. Probabilistic Tracking Click fallback (when customer deleted pre-filled message)
  if (input.isNewCustomer) {
    const cutoff = new Date(Date.now() - PROBABILISTIC_CLICK_WINDOW_MS);
    const recentClick = await prisma.trackingClick.findFirst({
      where: {
        companyId: input.companyId,
        convertedAt: null,
        createdAt: { gte: cutoff },
      },
      orderBy: { createdAt: "desc" },
      include: { trackingLink: true },
    });

    if (recentClick) {
      const link = recentClick.trackingLink;
      const channel = (link.channel || recentClick.utmSource || "TIKTOK").toUpperCase();
      const campaignId = link.campaignId || recentClick.utmCampaign || null;
      const campaignName = link.campaignName || link.name || null;
      const adId = link.adId || recentClick.utmContent || null;

      await Promise.all([
        prisma.trackingClick.update({
          where: { id: recentClick.id },
          data: { convertedAt: new Date(), customerId: input.customerId },
        }),
        prisma.trackingLink.update({
          where: { id: link.id },
          data: { conversionsCount: { increment: 1 } },
        }),
        upsertCustomerAttributionRecord({
          customerId: input.customerId,
          channel,
          attributionType: "PROBABILISTIC",
          campaignId,
          campaignName,
          adId,
          ttclid: recentClick.ttclid,
          rawMessage: cleanedText || null,
        }),
      ]);

      return {
        channel,
        attributionType: "PROBABILISTIC",
        campaignId,
        campaignName,
        adId,
        ttclid: recentClick.ttclid ?? null,
        tiktokUsername: null,
        isFreshAttribution: true,
        cleanedText,
      };
    }
  }

  // 6. Existing attribution for returning customers
  if (!input.isNewCustomer) {
    const existing = await prisma.customerAttribution.findUnique({
      where: { customerId: input.customerId },
      select: {
        channel: true,
        attributionType: true,
        campaignId: true,
        campaignName: true,
        adId: true,
        ttclid: true,
        tiktokUsername: true,
      },
    });
    if (existing) {
      return {
        channel: existing.channel,
        attributionType: existing.attributionType,
        campaignId: existing.campaignId,
        campaignName: existing.campaignName,
        adId: existing.adId,
        ttclid: existing.ttclid,
        tiktokUsername: existing.tiktokUsername,
        isFreshAttribution: false,
        cleanedText,
      };
    }
  }

  return null;
}

/**
 * Generates a short URL-safe random token for tracking clicks or link slugs.
 */
export function generateShortToken(length = 8): string {
  return crypto
    .randomBytes(Math.ceil((length * 3) / 4))
    .toString("base64url")
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(0, length)
    .toLowerCase();
}
