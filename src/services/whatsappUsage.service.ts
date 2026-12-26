import { MessageDirection, MessageStatus } from "../../generated/prisma/index.js";
import { prisma } from "../lib/prisma.js";
import { io } from "../socket.js";
import { Roles } from "../constants/roles.js";
import { getMetaPricingAnalytics } from "../utils/whatsapp.js";

export const FREE_SERVICE_TIER_LIMIT = 1000;
const ALERT_THRESHOLDS = [80, 100] as const;

const META_ANALYTICS_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const metaAnalyticsCache = new Map<
  string,
  { expiresAt: number; data: MetaPricingAnalyticsSummary }
>();
const sentThresholdAlerts = new Set<string>();

export interface CategoryBreakdownItem {
  total: number;
  free: number;
  billable: number;
}

export interface EmployeeUsageItem {
  senderId: string | null;
  senderName: string;
  totalMessages: number;
  billableMessages: number;
  freeFromAdsMessages: number;
}

export interface DailyUsageItem {
  date: string;
  total: number;
  freeService: number;
  freeFromAds: number;
  billable: number;
}

export interface MetaPricingAnalyticsSummary {
  available: boolean;
  currency: string;
  totalCost: number;
  totalVolume: number;
  byCategory: Record<string, { volume: number; cost: number }>;
  byCountry: Record<string, { volume: number; cost: number }>;
  daily: Array<{ date: string; volume: number; cost: number }>;
  reason?: string;
}

export interface WhatsAppUsageStatsResponse {
  companyId: string;
  companyName: string | null;
  phoneNumber: string | null;
  period: {
    month: string;
    startDate: string;
    endDate: string;
  };
  freeTier: {
    limit: number;
    used: number;
    remaining: number;
    percentage: number;
    exceeded: boolean;
  };
  summary: {
    totalOutgoingMessages: number;
    freeServiceMessages: number;
    freeFromAdsMessages: number;
    billableMessages: number;
    billableServiceMessages: number;
  };
  byCategory: Record<string, CategoryBreakdownItem>;
  byEmployee: EmployeeUsageItem[];
  dailyBreakdown: DailyUsageItem[];
  metaAnalytics: MetaPricingAnalyticsSummary;
}

export function resolveUsagePeriod(input?: {
  month?: string;
  startDate?: string;
  endDate?: string;
}): { month: string; start: Date; end: Date } {
  if (input?.startDate && input?.endDate) {
    const start = new Date(input.startDate);
    const end = new Date(input.endDate);
    if (!Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime()) && end > start) {
      const y = start.getUTCFullYear();
      const m = String(start.getUTCMonth() + 1).padStart(2, "0");
      return { month: `${y}-${m}`, start, end };
    }
  }

  let year: number;
  let monthIndex: number;
  if (input?.month && /^\d{4}-\d{2}$/.test(input.month)) {
    const [yStr, mStr] = input.month.split("-");
    year = Number(yStr);
    monthIndex = Number(mStr) - 1;
  } else {
    const now = new Date();
    year = now.getUTCFullYear();
    monthIndex = now.getUTCMonth();
  }

  const start = new Date(Date.UTC(year, monthIndex, 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(year, monthIndex + 1, 1, 0, 0, 0, 0));
  const month = `${year}-${String(monthIndex + 1).padStart(2, "0")}`;
  return { month, start, end };
}

function normalizeMetaAnalytics(raw: any): MetaPricingAnalyticsSummary {
  const dataPoints: any[] =
    raw?.pricing_analytics?.data?.[0]?.data_points ??
    raw?.data?.[0]?.data_points ??
    raw?.data_points ??
    [];

  let totalCost = 0;
  let totalVolume = 0;
  const byCategory: Record<string, { volume: number; cost: number }> = {};
  const byCountry: Record<string, { volume: number; cost: number }> = {};
  const dailyMap = new Map<string, { volume: number; cost: number }>();

  for (const dp of dataPoints) {
    const vol = Number(dp?.volume ?? 0) || 0;
    const cost = Number(dp?.cost ?? 0) || 0;
    totalVolume += vol;
    totalCost += cost;

    const category = String(dp?.pricing_category ?? "UNKNOWN").toUpperCase();
    if (!byCategory[category]) byCategory[category] = { volume: 0, cost: 0 };
    byCategory[category].volume += vol;
    byCategory[category].cost = Number((byCategory[category].cost + cost).toFixed(6));

    const country = String(dp?.country ?? "UNKNOWN").toUpperCase();
    if (!byCountry[country]) byCountry[country] = { volume: 0, cost: 0 };
    byCountry[country].volume += vol;
    byCountry[country].cost = Number((byCountry[country].cost + cost).toFixed(6));

    if (dp?.start) {
      const dayKey = new Date(Number(dp.start) * 1000).toISOString().slice(0, 10);
      const prev = dailyMap.get(dayKey) ?? { volume: 0, cost: 0 };
      dailyMap.set(dayKey, {
        volume: prev.volume + vol,
        cost: Number((prev.cost + cost).toFixed(6)),
      });
    }
  }

  const daily = Array.from(dailyMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, val]) => ({ date, ...val }));

  return {
    available: true,
    currency: "USD",
    totalCost: Number(totalCost.toFixed(4)),
    totalVolume,
    byCategory,
    byCountry,
    daily,
  };
}

async function fetchCachedMetaAnalytics(
  company: {
    whatsappBusinessAccountId?: string | null;
    whatsappToken?: string | null;
  },
  start: Date,
  end: Date,
): Promise<MetaPricingAnalyticsSummary> {
  const wabaId = company.whatsappBusinessAccountId?.trim();
  if (!wabaId) {
    return {
      available: false,
      currency: "USD",
      totalCost: 0,
      totalVolume: 0,
      byCategory: {},
      byCountry: {},
      daily: [],
      reason: "لم يتم ربط معرف حساب واتساب للأعمال (WABA ID) لهذه الشركة",
    };
  }

  const startSec = Math.floor(start.getTime() / 1000);
  const endSec = Math.floor(Math.min(end.getTime(), Date.now()) / 1000);
  if (endSec <= startSec) {
    return {
      available: true,
      currency: "USD",
      totalCost: 0,
      totalVolume: 0,
      byCategory: {},
      byCountry: {},
      daily: [],
    };
  }

  const cacheKey = `${wabaId}:${startSec}:${Math.floor(endSec / 900)}`;
  if (process.env.NODE_ENV !== "test") {
    const cached = metaAnalyticsCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }
  }

  try {
    const raw = await getMetaPricingAnalytics(
      wabaId,
      { start: startSec, end: endSec, granularity: "DAILY" },
      company.whatsappToken ? { whatsappToken: company.whatsappToken } : undefined,
    );
    const normalized = normalizeMetaAnalytics(raw);
    if (process.env.NODE_ENV !== "test") {
      metaAnalyticsCache.set(cacheKey, {
        expiresAt: Date.now() + META_ANALYTICS_CACHE_TTL_MS,
        data: normalized,
      });
    }
    return normalized;
  } catch (err: any) {
    return {
      available: false,
      currency: "USD",
      totalCost: 0,
      totalVolume: 0,
      byCategory: {},
      byCountry: {},
      daily: [],
      reason:
        err?.response?.data?.error?.message ||
        err?.message ||
        "تعذر جلب بيانات التكلفة من Meta Graph API",
    };
  }
}

export async function getWhatsAppUsageStats(params: {
  companyId: string;
  month?: string;
  startDate?: string;
  endDate?: string;
}): Promise<WhatsAppUsageStatsResponse> {
  const { companyId } = params;
  const { month, start, end } = resolveUsagePeriod(params);

  const [company, messages] = await Promise.all([
    prisma.company.findUnique({
      where: { id: companyId },
      select: {
        id: true,
        name: true,
        phoneNumber: true,
        whatsappBusinessAccountId: true,
        whatsappToken: true,
      },
    }),
    prisma.message.findMany({
      where: {
        direction: MessageDirection.OUTGOING,
        status: {
          in: [MessageStatus.SENT, MessageStatus.DELIVERED, MessageStatus.READ],
        },
        createdAt: { gte: start, lt: end },
        chat: {
          channel: "WHATSAPP",
          customer: { companyId },
        },
      },
      select: {
        id: true,
        type: true,
        createdAt: true,
        senderId: true,
        senderName: true,
        pricingBillable: true,
        pricingCategory: true,
        pricingType: true,
        sender: {
          select: { id: true, name: true },
        },
      },
    }),
  ]);

  let freeServiceMessages = 0;
  let freeFromAdsMessages = 0;
  let billableMessages = 0;
  let billableServiceMessages = 0;

  const byCategory: Record<string, CategoryBreakdownItem> = {
    SERVICE: { total: 0, free: 0, billable: 0 },
    MARKETING: { total: 0, free: 0, billable: 0 },
    UTILITY: { total: 0, free: 0, billable: 0 },
    AUTHENTICATION: { total: 0, free: 0, billable: 0 },
    OTHER: { total: 0, free: 0, billable: 0 },
  };

  const employeeMap = new Map<string, EmployeeUsageItem>();
  const dailyMap = new Map<string, DailyUsageItem>();

  for (const msg of messages) {
    const pType = msg.pricingType?.toUpperCase() ?? null;
    const pCatRaw =
      msg.pricingCategory?.toUpperCase() ??
      (msg.type === "template" ? "MARKETING" : "SERVICE");
    const categoryKey = byCategory[pCatRaw] ? pCatRaw : "OTHER";

    const isFreeEntryPoint = pType === "FREE_ENTRY_POINT";
    const isExplicitFreeService = pType === "FREE_CUSTOMER_SERVICE";
    const isBillable = isFreeEntryPoint
      ? false
      : isExplicitFreeService
        ? false
        : typeof msg.pricingBillable === "boolean"
          ? msg.pricingBillable
          : categoryKey !== "SERVICE";

    const isFreeService =
      !isFreeEntryPoint && !isBillable && categoryKey === "SERVICE";

    if (isFreeEntryPoint) {
      freeFromAdsMessages++;
    } else if (isBillable) {
      billableMessages++;
      if (categoryKey === "SERVICE") {
        billableServiceMessages++;
      }
    } else if (isFreeService) {
      freeServiceMessages++;
    }

    byCategory[categoryKey]!.total++;
    if (isBillable) {
      byCategory[categoryKey]!.billable++;
    } else {
      byCategory[categoryKey]!.free++;
    }

    // Per-employee aggregation
    const empKey = msg.senderId ?? "system";
    const empName =
      msg.sender?.name || msg.senderName || (msg.senderId ? "موظف" : "النظام / رد تلقائي");
    const emp = employeeMap.get(empKey) ?? {
      senderId: msg.senderId ?? null,
      senderName: empName,
      totalMessages: 0,
      billableMessages: 0,
      freeFromAdsMessages: 0,
    };
    emp.totalMessages++;
    if (isBillable) emp.billableMessages++;
    if (isFreeEntryPoint) emp.freeFromAdsMessages++;
    employeeMap.set(empKey, emp);

    // Daily aggregation
    const dayKey = new Date(msg.createdAt).toISOString().slice(0, 10);
    const day = dailyMap.get(dayKey) ?? {
      date: dayKey,
      total: 0,
      freeService: 0,
      freeFromAds: 0,
      billable: 0,
    };
    day.total++;
    if (isFreeEntryPoint) day.freeFromAds++;
    else if (isBillable) day.billable++;
    else if (isFreeService) day.freeService++;
    dailyMap.set(dayKey, day);
  }

  // If messages exceeded 1,000 without explicit Meta pricingBillable yet, reflect the free-tier cap cleanly
  const totalServiceNonFep = freeServiceMessages + billableServiceMessages;
  const freeTierUsed = Math.min(totalServiceNonFep, FREE_SERVICE_TIER_LIMIT);
  const freeTierRemaining = Math.max(0, FREE_SERVICE_TIER_LIMIT - totalServiceNonFep);
  const freeTierPercentage = Math.min(
    100,
    Math.round((freeTierUsed / FREE_SERVICE_TIER_LIMIT) * 100),
  );

  const metaAnalytics = company
    ? await fetchCachedMetaAnalytics(company, start, end)
    : {
        available: false,
        currency: "USD",
        totalCost: 0,
        totalVolume: 0,
        byCategory: {},
        byCountry: {},
        daily: [],
        reason: "الشركة غير موجودة",
      };

  const byEmployee = Array.from(employeeMap.values()).sort(
    (a, b) => b.totalMessages - a.totalMessages,
  );
  const dailyBreakdown = Array.from(dailyMap.values()).sort((a, b) =>
    a.date.localeCompare(b.date),
  );

  return {
    companyId,
    companyName: company?.name ?? null,
    phoneNumber: company?.phoneNumber ?? null,
    period: {
      month,
      startDate: start.toISOString(),
      endDate: end.toISOString(),
    },
    freeTier: {
      limit: FREE_SERVICE_TIER_LIMIT,
      used: freeTierUsed,
      remaining: freeTierRemaining,
      percentage: freeTierPercentage,
      exceeded: totalServiceNonFep >= FREE_SERVICE_TIER_LIMIT,
    },
    summary: {
      totalOutgoingMessages: messages.length,
      freeServiceMessages,
      freeFromAdsMessages,
      billableMessages,
      billableServiceMessages,
    },
    byCategory,
    byEmployee,
    dailyBreakdown,
    metaAnalytics,
  };
}

export async function checkWhatsAppUsageThresholds(
  companyId: string | null | undefined,
): Promise<void> {
  if (!companyId) return;

  const { month, start, end } = resolveUsagePeriod();
  const serviceCount = await prisma.message.count({
    where: {
      direction: MessageDirection.OUTGOING,
      status: {
        in: [MessageStatus.SENT, MessageStatus.DELIVERED, MessageStatus.READ],
      },
      createdAt: { gte: start, lt: end },
      NOT: { pricingType: "FREE_ENTRY_POINT" },
      OR: [
        { pricingCategory: "SERVICE" },
        { pricingCategory: null, type: { not: "template" } },
      ],
      chat: {
        channel: "WHATSAPP",
        customer: { companyId },
      },
    },
  });

  const percentage = Math.floor((serviceCount / FREE_SERVICE_TIER_LIMIT) * 100);

  for (const threshold of ALERT_THRESHOLDS) {
    if (percentage < threshold) continue;
    const dedupKey = `${companyId}:${month}:${threshold}`;
    if (sentThresholdAlerts.has(dedupKey)) continue;

    const notifType = `WHATSAPP_USAGE_${threshold}`;
    const alreadySent = await prisma.notification.findFirst({
      where: {
        type: notifType,
        createdAt: { gte: start, lt: end },
        user: {
          OR: [{ companyId }, { managedCompany: { id: companyId } }],
        },
      },
      select: { id: true },
    });

    if (alreadySent) {
      sentThresholdAlerts.add(dedupKey);
      continue;
    }

    const recipients = await prisma.user.findMany({
      where: {
        isActive: true,
        OR: [
          { managedCompany: { id: companyId } },
          { companyId, role: { name: Roles.MANAGER } },
          { role: { name: Roles.ADMIN } },
        ],
      },
      select: { id: true },
    });

    const title =
      threshold >= 100
        ? "تم استهلاك 100% من رسائل واتساب المجانية"
        : `تنبيه: تم استهلاك ${threshold}% من رسائل واتساب المجانية`;
    const body =
      threshold >= 100
        ? `تم استهلاك ${serviceCount} من أصل ${FREE_SERVICE_TIER_LIMIT} رسالة مجانية في شهر ${month}. الرسائل التالية خارج إعلانات Meta ستُحسب بتكلفة.`
        : `تم استهلاك ${serviceCount} من أصل ${FREE_SERVICE_TIER_LIMIT} رسالة مجانية في شهر ${month} (متبقي ${Math.max(0, FREE_SERVICE_TIER_LIMIT - serviceCount)} رسالة مجانية).`;

    for (const recipient of recipients) {
      const notif = await prisma.notification
        .create({
          data: {
            userId: recipient.id,
            title,
            message: body,
            type: notifType,
            link: "/whatsapp/usage",
          },
        })
        .catch(() => null);
      if (notif) {
        io.to(`user:${recipient.id}`).emit("newNotification", notif);
      }
    }

    sentThresholdAlerts.add(dedupKey);
  }
}
