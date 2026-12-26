import { prisma } from "../../lib/prisma.js";
import { Roles } from "../../constants/roles.js";
import { AppError } from "../../utils/appError.js";
import type { LeaderboardQuery } from "./leaderboard.schema.js";

const NO_COMPANY_SENTINEL = "__NO_COMPANY__";
const CONFIRMED_DEAL_STATUSES = ["CONFIRMED", "WON"] as const;
const EXCLUDED_LEADERBOARD_ROLES = [Roles.ADMIN, Roles.MANAGER];
const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_REGEX = /^(\d{4})-(0[1-9]|1[0-2])$/;

export interface LeaderboardPeriodInfo {
  type: "current_month" | "month" | "all_time" | "custom";
  month: string | null;
  year: number | null;
  monthNumber: number | null;
  from: string | null;
  to: string | null;
}

export interface LeaderboardEntry {
  rank: number;
  companyRank: number;
  userId: string;
  name: string | null;
  profileImageUrl: string | null;
  role: { id: string; name: string } | null;
  company: { id: string; name: string } | null;
  department: { id: string; name: string } | null;
  team: { id: string; name: string } | null;
  confirmedClientsCount: number;
  confirmedDealsCount: number;
  month: string | null;
}

export interface LastTop1Info {
  month: string;
  year: number;
  monthNumber: number;
  confirmedClientsCount: number;
  confirmedDealsCount: number;
}

export interface DashboardTopSalesResult {
  period: LeaderboardPeriodInfo;
  top3: LeaderboardEntry[];
  myRank: LeaderboardEntry | null;
  totalRanked: number;
}

export interface LeaderboardResult {
  period: LeaderboardPeriodInfo;
  companyId: string | null;
  myRank: LeaderboardEntry | null;
  items: LeaderboardEntry[];
  pagination: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}

function formatYearMonth(date: Date): { month: string; year: number; monthNumber: number } {
  const year = date.getUTCFullYear();
  const monthNumber = date.getUTCMonth() + 1;
  const month = `${year}-${String(monthNumber).padStart(2, "0")}`;
  return { month, year, monthNumber };
}

function getMonthBoundsUtc(year: number, monthNumber: number): { from: Date; to: Date } {
  const from = new Date(Date.UTC(year, monthNumber - 1, 1, 0, 0, 0, 0));
  const to = new Date(Date.UTC(year, monthNumber, 0, 23, 59, 59, 999));
  return { from, to };
}

function parseDateParam(raw: string, isEnd: boolean): Date {
  const trimmed = raw.trim();
  const parsed = DATE_ONLY_REGEX.test(trimmed)
    ? new Date(`${trimmed}T${isEnd ? "23:59:59.999" : "00:00:00.000"}Z`)
    : new Date(trimmed);

  if (Number.isNaN(parsed.getTime())) {
    throw new AppError(isEnd ? "تاريخ النهاية غير صالح" : "تاريخ البداية غير صالح", 400);
  }
  return parsed;
}

export function resolveLeaderboardPeriod(
  user: UserWithRole,
  query: LeaderboardQuery = {},
  now: Date = new Date(),
): { period: LeaderboardPeriodInfo; fromDate: Date | null; toDate: Date | null } {
  const roleName = user.role?.name;
  const isAdminOrManager = roleName === Roles.ADMIN || roleName === Roles.MANAGER;

  const fromRaw = (query.from || query.startDate || "").trim() || null;
  const toRaw = (query.to || query.endDate || "").trim() || null;
  const monthRaw = (query.month || "").trim() || null;

  // 1. Explicit YYYY-MM month filter
  if (monthRaw) {
    const match = MONTH_REGEX.exec(monthRaw);
    if (!match) {
      throw new AppError("صيغة الشهر غير صالحة، استخدم YYYY-MM", 400);
    }
    const year = Number(match[1]);
    const monthNumber = Number(match[2]);
    const { from, to } = getMonthBoundsUtc(year, monthNumber);
    return {
      period: {
        type: "month",
        month: monthRaw,
        year,
        monthNumber,
        from: from.toISOString(),
        to: to.toISOString(),
      },
      fromDate: from,
      toDate: to,
    };
  }

  // 2. Explicit custom date range (from / to)
  if (fromRaw || toRaw) {
    const fromDate = fromRaw ? parseDateParam(fromRaw, false) : null;
    const toDate = toRaw ? parseDateParam(toRaw, true) : null;
    if (fromDate && toDate && fromDate > toDate) {
      throw new AppError("تاريخ البداية يجب أن يكون قبل أو مساوياً لتاريخ النهاية", 400);
    }
    return {
      period: {
        type: "custom",
        month: null,
        year: null,
        monthNumber: null,
        from: fromDate?.toISOString() ?? null,
        to: toDate?.toISOString() ?? null,
      },
      fromDate,
      toDate,
    };
  }

  // 3. Explicit period or role-based default:
  //    - ADMIN / MANAGER default to all_time
  //    - Everyone else defaults to current_month
  const effectivePeriod = query.period ?? (isAdminOrManager ? "all_time" : "current_month");

  if (effectivePeriod === "all_time") {
    return {
      period: {
        type: "all_time",
        month: null,
        year: null,
        monthNumber: null,
        from: null,
        to: null,
      },
      fromDate: null,
      toDate: null,
    };
  }

  const { month, year, monthNumber } = formatYearMonth(now);
  const { from, to } = getMonthBoundsUtc(year, monthNumber);
  return {
    period: {
      type: "current_month",
      month,
      year,
      monthNumber,
      from: from.toISOString(),
      to: to.toISOString(),
    },
    fromDate: from,
    toDate: to,
  };
}

function resolveLeaderboardCompanyId(
  user: UserWithRole,
  requestedCompanyId?: string | null,
): string | null {
  if (user.role?.name === Roles.ADMIN) {
    const trimmed = typeof requestedCompanyId === "string" ? requestedCompanyId.trim() : "";
    return trimmed || null;
  }
  return user.companyId || user.managedCompany?.id || NO_COMPANY_SENTINEL;
}

interface AggregatedSalesRow {
  userId: string;
  name: string | null;
  profileImageUrl: string | null;
  role: { id: string; name: string } | null;
  company: { id: string; name: string } | null;
  department: { id: string; name: string } | null;
  team: { id: string; name: string } | null;
  companyId: string | null;
  customerIds: Set<string>;
  confirmedDealsCount: number;
}

function compareSalesCounts(
  a: { confirmedClientsCount: number; confirmedDealsCount: number; name: string | null; userId: string },
  b: { confirmedClientsCount: number; confirmedDealsCount: number; name: string | null; userId: string },
): number {
  if (b.confirmedClientsCount !== a.confirmedClientsCount) {
    return b.confirmedClientsCount - a.confirmedClientsCount;
  }
  if (b.confirmedDealsCount !== a.confirmedDealsCount) {
    return b.confirmedDealsCount - a.confirmedDealsCount;
  }
  const nameCmp = (a.name ?? "").localeCompare(b.name ?? "");
  if (nameCmp !== 0) return nameCmp;
  return a.userId.localeCompare(b.userId);
}

async function computeRankedLeaderboard(
  user: UserWithRole,
  query: LeaderboardQuery = {},
  now: Date = new Date(),
): Promise<{
  period: LeaderboardPeriodInfo;
  companyId: string | null;
  entries: LeaderboardEntry[];
  myRank: LeaderboardEntry | null;
}> {
  const { period, fromDate, toDate } = resolveLeaderboardPeriod(user, query, now);
  const companyId = resolveLeaderboardCompanyId(user, query.companyId);

  if (companyId === NO_COMPANY_SENTINEL) {
    return {
      period,
      companyId: null,
      entries: [],
      myRank: null,
    };
  }

  const dateFilter =
    fromDate || toDate
      ? {
          ...(fromDate ? { gte: fromDate } : {}),
          ...(toDate ? { lte: toDate } : {}),
        }
      : undefined;

  const deals = await prisma.deal.findMany({
    where: {
      status: { in: CONFIRMED_DEAL_STATUSES as any },
      assignedToId: { not: null },
      ...(companyId ? { companyId } : {}),
      ...(dateFilter
        ? {
            OR: [
              { reviewedAt: dateFilter },
              { reviewedAt: null, updatedAt: dateFilter },
            ],
          }
        : {}),
      assignedTo: {
        role: {
          name: { notIn: EXCLUDED_LEADERBOARD_ROLES },
        },
      },
    },
    select: {
      customerId: true,
      companyId: true,
      assignedToId: true,
      assignedTo: {
        select: {
          id: true,
          name: true,
          profileImageUrl: true,
          companyId: true,
          role: { select: { id: true, name: true } },
          company: { select: { id: true, name: true } },
          department: { select: { id: true, name: true } },
          team: { select: { id: true, name: true } },
        },
      },
    },
  });

  const byUser = new Map<string, AggregatedSalesRow>();

  for (const deal of deals) {
    if (!deal.assignedToId || !deal.assignedTo) continue;
    const roleName = deal.assignedTo.role?.name;
    if (roleName && EXCLUDED_LEADERBOARD_ROLES.includes(roleName as any)) continue;

    let row = byUser.get(deal.assignedToId);
    if (!row) {
      row = {
        userId: deal.assignedTo.id,
        name: deal.assignedTo.name,
        profileImageUrl: deal.assignedTo.profileImageUrl ?? null,
        role: deal.assignedTo.role ?? null,
        company: deal.assignedTo.company ?? null,
        department: deal.assignedTo.department ?? null,
        team: deal.assignedTo.team ?? null,
        companyId: deal.assignedTo.companyId ?? deal.companyId ?? null,
        customerIds: new Set<string>(),
        confirmedDealsCount: 0,
      };
      byUser.set(deal.assignedToId, row);
    }

    if (deal.customerId) {
      row.customerIds.add(deal.customerId);
    }
    row.confirmedDealsCount += 1;
  }

  const sorted = Array.from(byUser.values())
    .map((row) => ({
      ...row,
      confirmedClientsCount: row.customerIds.size,
    }))
    .filter((row) => row.confirmedClientsCount > 0)
    .sort(compareSalesCounts);

  const companyRankCounters = new Map<string, number>();
  const entries: LeaderboardEntry[] = sorted.map((row, idx) => {
    const compKey = row.company?.id ?? row.companyId ?? "__GLOBAL__";
    const companyRank = (companyRankCounters.get(compKey) ?? 0) + 1;
    companyRankCounters.set(compKey, companyRank);

    return {
      rank: idx + 1,
      companyRank,
      userId: row.userId,
      name: row.name,
      profileImageUrl: row.profileImageUrl,
      role: row.role,
      company: row.company,
      department: row.department,
      team: row.team,
      confirmedClientsCount: row.confirmedClientsCount,
      confirmedDealsCount: row.confirmedDealsCount,
      month: period.month,
    };
  });

  const myRank = entries.find((e) => e.userId === user.id) ?? null;

  return {
    period,
    companyId,
    entries,
    myRank,
  };
}

/**
 * Full company-wide (or global for ADMIN) sales leaderboard with filtering & pagination.
 */
export async function getSalesLeaderboard(
  user: UserWithRole,
  query: LeaderboardQuery = {},
  now: Date = new Date(),
): Promise<LeaderboardResult> {
  const { period, companyId, entries, myRank } = await computeRankedLeaderboard(user, query, now);

  const page = query.page ?? 1;
  const limit = query.limit ?? 50;
  const total = entries.length;
  const start = (page - 1) * limit;
  const items = entries.slice(start, start + limit);

  return {
    period,
    companyId,
    myRank,
    items,
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

/**
 * Top 3 sales performers across the entire company (or globally for ADMIN) for the dashboard.
 */
export async function getDashboardTopSales(
  user: UserWithRole,
  query: LeaderboardQuery = {},
  now: Date = new Date(),
): Promise<DashboardTopSalesResult> {
  const { period, entries, myRank } = await computeRankedLeaderboard(user, query, now);

  return {
    period,
    top3: entries.slice(0, 3),
    myRank,
    totalRanked: entries.length,
  };
}

/**
 * Returns the most recent month (YYYY-MM) in which `userId` ranked #1 in their company
 * by confirmed clients (`CONFIRMED` + `WON`), or `null` if never #1.
 */
export async function getUserLastTop1Month(
  userId: string,
  companyId?: string | null,
  roleName?: string | null,
): Promise<LastTop1Info | null> {
  if (!companyId) return null;
  if (roleName && EXCLUDED_LEADERBOARD_ROLES.includes(roleName as any)) {
    return null;
  }

  const deals = await prisma.deal.findMany({
    where: {
      companyId,
      status: { in: CONFIRMED_DEAL_STATUSES as any },
      assignedToId: { not: null },
      assignedTo: {
        role: {
          name: { notIn: EXCLUDED_LEADERBOARD_ROLES },
        },
      },
    },
    select: {
      customerId: true,
      assignedToId: true,
      reviewedAt: true,
      updatedAt: true,
      assignedTo: {
        select: {
          id: true,
          name: true,
        },
      },
    },
  });

  if (deals.length === 0) return null;

  // Bucket deals by YYYY-MM -> userId -> { customerIds, confirmedDealsCount, name }
  const byMonth = new Map<
    string,
    {
      year: number;
      monthNumber: number;
      users: Map<
        string,
        {
          userId: string;
          name: string | null;
          customerIds: Set<string>;
          confirmedDealsCount: number;
        }
      >;
    }
  >();

  for (const deal of deals) {
    if (!deal.assignedToId || !deal.assignedTo) continue;
    const effectiveDate = deal.reviewedAt ?? deal.updatedAt;
    if (!effectiveDate) continue;

    const { month, year, monthNumber } = formatYearMonth(new Date(effectiveDate));
    let monthBucket = byMonth.get(month);
    if (!monthBucket) {
      monthBucket = { year, monthNumber, users: new Map() };
      byMonth.set(month, monthBucket);
    }

    let userEntry = monthBucket.users.get(deal.assignedToId);
    if (!userEntry) {
      userEntry = {
        userId: deal.assignedTo.id,
        name: deal.assignedTo.name,
        customerIds: new Set<string>(),
        confirmedDealsCount: 0,
      };
      monthBucket.users.set(deal.assignedToId, userEntry);
    }

    if (deal.customerId) {
      userEntry.customerIds.add(deal.customerId);
    }
    userEntry.confirmedDealsCount += 1;
  }

  // Sort months descending (most recent first)
  const sortedMonths = Array.from(byMonth.entries()).sort(([a], [b]) => b.localeCompare(a));

  for (const [month, bucket] of sortedMonths) {
    const ranked = Array.from(bucket.users.values())
      .map((u) => ({
        userId: u.userId,
        name: u.name,
        confirmedClientsCount: u.customerIds.size,
        confirmedDealsCount: u.confirmedDealsCount,
      }))
      .filter((u) => u.confirmedClientsCount > 0)
      .sort(compareSalesCounts);

    const top = ranked[0];
    if (top && top.userId === userId) {
      return {
        month,
        year: bucket.year,
        monthNumber: bucket.monthNumber,
        confirmedClientsCount: top.confirmedClientsCount,
        confirmedDealsCount: top.confirmedDealsCount,
      };
    }
  }

  return null;
}
