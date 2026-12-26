import { prisma } from "../../lib/prisma.js";
import { Permissions, type Permission } from "../../constants/permissions.js";
import { Roles } from "../../constants/roles.js";
import { expandRolePermissions } from "../../lib/authCache.js";
import { getReviewableUserIds } from "../../utils/scope.js";
import { getTikTokLeadStats } from "../../services/tiktok/tiktok.attribution.js";
import { getFacebookLeadStats } from "../../services/facebook/facebook.attribution.js";
import { getDashboardTopSales } from "./leaderboard.service.js";
import type { LeaderboardQuery } from "./leaderboard.schema.js";
import { getActiveQuranVerse } from "../quran-verses/quran-verse.service.js";
import { AppError } from "../../utils/appError.js";

export interface DashboardDateRange {
  gte?: Date;
  lte?: Date;
}

const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_ONLY_REGEX = /^\d{4}-(0[1-9]|1[0-2])$/;

function parseDateBound(raw: string, bound: "start" | "end"): Date {
  const trimmed = raw.trim();
  if (DATE_ONLY_REGEX.test(trimmed)) {
    const iso = bound === "start" ? `${trimmed}T00:00:00.000Z` : `${trimmed}T23:59:59.999Z`;
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) {
      throw new AppError("صيغة التاريخ غير صالحة، استخدم YYYY-MM-DD", 400);
    }
    return d;
  }
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) {
    throw new AppError("صيغة التاريخ غير صالحة، استخدم YYYY-MM-DD", 400);
  }
  return d;
}

export function resolveDashboardDateRange(input?: {
  date?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  startDate?: string | undefined;
  endDate?: string | undefined;
  month?: string | undefined;
}): DashboardDateRange | null {
  if (!input) return null;

  if (input.date?.trim()) {
    const trimmed = input.date.trim();
    return {
      gte: parseDateBound(trimmed, "start"),
      lte: parseDateBound(trimmed, "end"),
    };
  }

  const fromRaw = input.from?.trim() || input.startDate?.trim();
  const toRaw = input.to?.trim() || input.endDate?.trim();

  if (fromRaw || toRaw) {
    const range: DashboardDateRange = {};
    if (fromRaw) range.gte = parseDateBound(fromRaw, "start");
    if (toRaw) range.lte = parseDateBound(toRaw, "end");
    if (range.gte && range.lte && range.gte > range.lte) {
      throw new AppError("تاريخ البداية يجب أن يكون قبل أو مساوياً لتاريخ النهاية", 400);
    }
    return range;
  }

  if (input.month?.trim()) {
    const m = input.month.trim();
    if (!MONTH_ONLY_REGEX.test(m)) {
      throw new AppError("صيغة الشهر غير صالحة، استخدم YYYY-MM", 400);
    }
    const [yearStr, monthStr] = m.split("-");
    const year = Number(yearStr);
    const monthIdx = Number(monthStr) - 1;
    const gte = new Date(Date.UTC(year, monthIdx, 1, 0, 0, 0, 0));
    const lte = new Date(Date.UTC(year, monthIdx + 1, 0, 23, 59, 59, 999));
    return { gte, lte };
  }

  return null;
}

export function normalizeCompanyIdsInput(
  requested?: string | string[] | null,
): string[] {
  if (!requested) return [];
  const list = Array.isArray(requested) ? requested : [requested];
  return Array.from(
    new Set(
      list
        .flatMap((v) => (typeof v === "string" ? v.split(",") : []))
        .map((v) => v.trim())
        .filter(Boolean),
    ),
  );
}

export type DashboardScopeLevel =
  | "GLOBAL"
  | "COMPANY"
  | "DEPARTMENT"
  | "TEAM"
  | "PERSONAL";

export interface DashboardScope {
  level: DashboardScopeLevel;
  companyId: string | null;
  departmentId: string | null;
  teamId: string | null;
}

const NO_COMPANY_SENTINEL = "__NO_COMPANY__";

/**
 * Resolves the companyId filter for company-scoped endpoints such as
 * /tiktok/stats and /facebook/stats.
 * - ADMIN is always global (null = all companies), with optional ?companyId filter.
 * - Non-admin users are strictly restricted to their own company.
 */
export function resolveStatsCompanyId(
  user: UserWithRole,
  requestedCompanyId?: string | null,
): string | null {
  if (user.role?.name === Roles.ADMIN) {
    const trimmed = typeof requestedCompanyId === "string" ? requestedCompanyId.trim() : "";
    return trimmed || null;
  }
  return user.companyId || user.managedCompany?.id || NO_COMPANY_SENTINEL;
}

export function resolveDashboardScope(
  user: UserWithRole,
  permissions: Set<Permission>,
  requestedCompanyId?: string | null,
): DashboardScope {
  const roleName = user.role?.name;

  // ADMIN is always GLOBAL (optionally filtered by ?companyId=...)
  if (roleName === Roles.ADMIN) {
    const trimmed = typeof requestedCompanyId === "string" ? requestedCompanyId.trim() : "";
    return {
      level: "GLOBAL",
      companyId: trimmed || null,
      departmentId: null,
      teamId: null,
    };
  }

  // Non-admins can NEVER override their companyId
  const userCompanyId = user.companyId || user.managedCompany?.id || null;
  const departmentId = user.headedDepartment?.id ?? user.departmentId ?? null;
  const teamId = user.ledTeam?.id ?? user.teamId ?? null;

  // Department head: strictly scoped to their department (within their company)
  if (roleName === Roles.HEAD_OF_DEPARTMENT) {
    if (departmentId) {
      return {
        level: "DEPARTMENT",
        companyId: userCompanyId,
        departmentId,
        teamId: null,
      };
    }
    return {
      level: "PERSONAL",
      companyId: userCompanyId,
      departmentId: null,
      teamId: null,
    };
  }

  // Team leader: strictly scoped to their team (within their company)
  if (roleName === Roles.TEAM_LEADER) {
    if (teamId) {
      return {
        level: "TEAM",
        companyId: userCompanyId,
        departmentId: null,
        teamId,
      };
    }
    return {
      level: "PERSONAL",
      companyId: userCompanyId,
      departmentId: null,
      teamId: null,
    };
  }

  // Company manager or user with company-wide chat permissions: strictly their company
  if (
    roleName === Roles.MANAGER ||
    permissions.has(Permissions.READ_COMPANY_CHATS) ||
    permissions.has(Permissions.READ_ALL_CHATS)
  ) {
    return {
      level: "COMPANY",
      companyId: userCompanyId ?? NO_COMPANY_SENTINEL,
      departmentId: null,
      teamId: null,
    };
  }

  // Custom role / user with team chat permission
  if (permissions.has(Permissions.READ_TEAM_CHATS) && teamId) {
    return {
      level: "TEAM",
      companyId: userCompanyId,
      departmentId: null,
      teamId,
    };
  }

  // Default: personal scope (still bounded by their company if linked)
  return {
    level: "PERSONAL",
    companyId: userCompanyId,
    departmentId: null,
    teamId: null,
  };
}

export async function getDashboardStats(
  user: UserWithRole,
  requestedCompanyId?: string | string[] | null,
  leaderboardQuery?: Omit<LeaderboardQuery, "companyId" | "page" | "limit"> & {
    date?: string;
  },
) {
  const perms = new Set<Permission>(
    expandRolePermissions(user.role?.permissions as Permission[] | undefined),
  );
  const normalizedRequestedIds = normalizeCompanyIdsInput(requestedCompanyId);
  const singleRequestedCompanyId =
    normalizedRequestedIds.length === 1 ? normalizedRequestedIds[0]! : null;
  const scope = resolveDashboardScope(user, perms, singleRequestedCompanyId);
  const { level, companyId, departmentId, teamId } = scope;
  const isGlobal = level === "GLOBAL";
  const isCompany = level === "COMPANY";
  const isDepartment = level === "DEPARTMENT";
  const isTeam = level === "TEAM";
  const isPersonal = level === "PERSONAL";

  // Multi-company filter (ADMIN only); single company keeps exact string match
  const effectiveCompanyIds =
    isGlobal && normalizedRequestedIds.length > 1
      ? normalizedRequestedIds
      : companyId
        ? [companyId]
        : [];
  const companyFilter: string | { in: string[] } | undefined =
    effectiveCompanyIds.length === 1
      ? effectiveCompanyIds[0]!
      : effectiveCompanyIds.length > 1
        ? { in: effectiveCompanyIds }
        : undefined;

  const dateRange = resolveDashboardDateRange(leaderboardQuery);
  const createdAtFilter = dateRange ? { createdAt: dateRange } : {};
  const taskDateFilter = dateRange ? { startDate: dateRange } : {};

  // Resolve scoped user IDs for DEPARTMENT / TEAM / PERSONAL levels
  let scopedUserIds: string[] = [];
  if (isDepartment || isTeam || isPersonal) {
    const [groupUsers, reviewableUserIds] = await Promise.all([
      isDepartment && departmentId
        ? prisma.user.findMany({
            where: {
              departmentId,
              ...(companyId ? { companyId } : {}),
              role: { name: { not: Roles.ADMIN } },
            },
            select: { id: true },
          })
        : isTeam && teamId
          ? prisma.user.findMany({
              where: {
                teamId,
                ...(companyId ? { companyId } : {}),
                role: { name: { not: Roles.ADMIN } },
              },
              select: { id: true },
            })
          : Promise.resolve([]),
      perms.has(Permissions.REVIEW_USERS)
        ? getReviewableUserIds(user)
        : Promise.resolve([]),
    ]);

    const idSet = new Set<string>([
      user.id,
      ...groupUsers.map((u) => u.id),
      ...reviewableUserIds,
    ]);
    scopedUserIds = Array.from(idSet);
  }

  // Permission flags
  const canReadUsers = perms.has(Permissions.READ_USERS);
  const canReadCompanies = isGlobal && perms.has(Permissions.READ_COMPANIES);
  const canReadDepartments =
    perms.has(Permissions.READ_DEPARTMENTS) ||
    perms.has(Permissions.READ_ORG_STRUCTURES);
  const canReadTeams =
    perms.has(Permissions.READ_TEAMS) ||
    perms.has(Permissions.READ_ORG_STRUCTURES);
  const canReadChats =
    perms.has(Permissions.READ_WHATSAPP) ||
    perms.has(Permissions.READ_WRITE_WHATSAPP) ||
    perms.has(Permissions.READ_TEAM_CHATS) ||
    perms.has(Permissions.READ_COMPANY_CHATS) ||
    perms.has(Permissions.READ_ALL_CHATS);
  const canReadChatsPerUser =
    canReadChats &&
    canReadUsers &&
    (!isPersonal || scopedUserIds.length > 1);
  const canReadCustomers = perms.has(Permissions.READ_CUSTOMERS);
  const canReadTikTok = perms.has(Permissions.READ_TIKTOK);
  const canReadFacebook =
    perms.has(Permissions.READ_TIKTOK) || perms.has(Permissions.MANAGE_META_ADS);
  const canReadDeals = perms.has(Permissions.READ_DEALS);
  const canReadAllTasks = perms.has(Permissions.READ_ALL_TASKS);
  const canReadRequests =
    perms.has(Permissions.RECEIVE_REQUESTS) ||
    perms.has(Permissions.READ_ALL_REQUESTS) ||
    perms.has(Permissions.ASSIGN_REQUESTS);

  // Build scoped WHERE clauses
  const userWhere: any = isGlobal
    ? companyFilter
      ? { companyId: companyFilter }
      : {}
    : isCompany
      ? { companyId, role: { name: { not: Roles.ADMIN } } }
      : isDepartment
        ? {
            departmentId,
            ...(companyId ? { companyId } : {}),
            role: { name: { not: Roles.ADMIN } },
          }
        : isTeam
          ? {
              teamId,
              ...(companyId ? { companyId } : {}),
              role: { name: { not: Roles.ADMIN } },
            }
          : {
              id: { in: scopedUserIds },
              ...(companyId ? { companyId } : {}),
            };

  const departmentWhere: any = isGlobal
    ? companyFilter
      ? { companyId: companyFilter }
      : {}
    : isCompany
      ? { companyId }
      : isDepartment && departmentId
        ? { id: departmentId, ...(companyId ? { companyId } : {}) }
        : {
            id: user.departmentId || "__NO_DEPARTMENT__",
            ...(companyId ? { companyId } : {}),
          };

  const teamWhere: any = isGlobal
    ? companyFilter
      ? { department: { companyId: companyFilter } }
      : {}
    : isCompany
      ? { department: { companyId } }
      : isDepartment && departmentId
        ? { departmentId, ...(companyId ? { department: { companyId } } : {}) }
        : isTeam && teamId
          ? { id: teamId, ...(companyId ? { department: { companyId } } : {}) }
          : {
              id: user.teamId || "__NO_TEAM__",
              ...(companyId ? { department: { companyId } } : {}),
            };

  const chatWhere: any = isGlobal
    ? {
        ...(companyFilter ? { customer: { companyId: companyFilter } } : {}),
        ...createdAtFilter,
      }
    : isCompany
      ? { customer: { companyId }, ...createdAtFilter }
      : {
          ...(companyId ? { customer: { companyId } } : {}),
          ...createdAtFilter,
          OR: [
            { userId: { in: scopedUserIds } },
            { assignedTo: { in: scopedUserIds } },
          ],
        };

  const customerWhere: any = isGlobal
    ? {
        ...(companyFilter ? { companyId: companyFilter } : {}),
        ...createdAtFilter,
      }
    : isCompany
      ? { companyId, ...createdAtFilter }
      : {
          ...(companyId ? { companyId } : {}),
          ...createdAtFilter,
          OR: [
            {
              chats: {
                some: {
                  OR: [
                    { userId: { in: scopedUserIds } },
                    { assignedTo: { in: scopedUserIds } },
                  ],
                },
              },
            },
            {
              deals: {
                some: {
                  assignedToId: { in: scopedUserIds },
                },
              },
            },
          ],
        };

  const dealWhere: any = isGlobal
    ? {
        ...(companyFilter ? { companyId: companyFilter } : {}),
        ...createdAtFilter,
      }
    : isCompany
      ? { companyId, ...createdAtFilter }
      : isDepartment && departmentId
        ? {
            ...(companyId ? { companyId } : {}),
            ...createdAtFilter,
            OR: [
              { team: { departmentId } },
              { assignedToId: { in: scopedUserIds } },
            ],
          }
        : isTeam && teamId
          ? {
              ...(companyId ? { companyId } : {}),
              ...createdAtFilter,
              OR: [
                { teamId },
                { assignedToId: { in: scopedUserIds } },
              ],
            }
          : {
              ...(companyId ? { companyId } : {}),
              ...createdAtFilter,
              assignedToId: { in: scopedUserIds },
            };

  const taskWhere: any = !canReadAllTasks
    ? {
        ...(companyId ? { companyId } : {}),
        ...taskDateFilter,
        assignedTo: { some: { id: user.id } },
      }
    : isGlobal
      ? {
          ...(companyFilter ? { companyId: companyFilter } : {}),
          ...taskDateFilter,
        }
      : isCompany
        ? { companyId, ...taskDateFilter }
        : {
            ...(companyId ? { companyId } : {}),
            ...taskDateFilter,
            assignedTo: { some: { id: { in: scopedUserIds } } },
          };

  const hasWideRequestsPerm =
    perms.has(Permissions.READ_ALL_REQUESTS) ||
    perms.has(Permissions.ASSIGN_REQUESTS) ||
    user.role?.name === Roles.MANAGER;

  const requestWhere: any = isGlobal
    ? {
        ...(companyFilter ? { companyId: companyFilter } : {}),
        ...createdAtFilter,
      }
    : isCompany && hasWideRequestsPerm
      ? { companyId, ...createdAtFilter }
      : (isDepartment || isTeam) && hasWideRequestsPerm
        ? {
            ...(companyId ? { companyId } : {}),
            ...createdAtFilter,
            assignedToId: { in: scopedUserIds },
          }
        : {
            ...(companyId ? { companyId } : {}),
            ...createdAtFilter,
            assignedToId: user.id,
          };

  // Attribution stats company filter (never global for non-admins)
  const attributionCompanyFilter: string | string[] | null = isGlobal
    ? effectiveCompanyIds.length === 1
      ? effectiveCompanyIds[0]!
      : effectiveCompanyIds.length > 1
        ? effectiveCompanyIds
        : null
    : companyId ?? NO_COMPANY_SENTINEL;

  const chatsPerUserCountWhere =
    companyFilter || dateRange
      ? {
          where: {
            ...(companyFilter ? { customer: { companyId: companyFilter } } : {}),
            ...createdAtFilter,
          },
        }
      : true;

  const effectiveLeaderboardQuery = leaderboardQuery?.date
    ? {
        ...leaderboardQuery,
        from: leaderboardQuery.date,
        to: leaderboardQuery.date,
      }
    : leaderboardQuery;

  // Execute only permitted queries in parallel
  const [
    usersByAvailability,
    companiesCount,
    departmentsCount,
    teamsCount,
    customersByStatus,
    chatsByChannelAndArchive,
    chatsPerUserRows,
    latestChatsRows,
    dealsByStatus,
    tasksByStatus,
    requestsByStatus,
    tiktokStats,
    facebookStats,
    topSales,
    quranVerse,
  ] = await Promise.all([
    canReadUsers
      ? prisma.user.groupBy({
          by: ["availability"],
          where: userWhere,
          _count: { _all: true },
        })
      : Promise.resolve(null),

    canReadCompanies
      ? prisma.company.count(companyFilter ? { where: { id: companyFilter } } : undefined)
      : Promise.resolve(null),

    canReadDepartments
      ? prisma.department.count({ where: departmentWhere })
      : Promise.resolve(null),

    canReadTeams
      ? prisma.team.count({ where: teamWhere })
      : Promise.resolve(null),

    canReadCustomers
      ? prisma.customer.groupBy({
          by: ["status"],
          where: customerWhere,
          _count: { _all: true },
        })
      : Promise.resolve(null),

    canReadChats
      ? prisma.chat.groupBy({
          by: ["channel", "isArchived"],
          where: chatWhere,
          _count: { _all: true },
        })
      : Promise.resolve(null),

    canReadChatsPerUser
      ? prisma.user.findMany({
          where: userWhere,
          select: {
            id: true,
            name: true,
            _count: {
              select: {
                chats: chatsPerUserCountWhere,
              },
            },
          },
          orderBy: {
            chats: { _count: "desc" },
          },
        })
      : Promise.resolve(null),

    canReadChats
      ? prisma.chat.findMany({
          where: chatWhere,
          orderBy: { createdAt: "desc" },
          take: 10,
          select: {
            id: true,
            channel: true,
            customer: { select: { name: true, phone: true } },
            user: { select: { name: true } },
            createdAt: true,
          },
        })
      : Promise.resolve(null),

    canReadDeals
      ? prisma.deal.groupBy({
          by: ["status"],
          where: dealWhere,
          _count: { _all: true },
          _sum: { value: true },
        })
      : Promise.resolve(null),

    prisma.task.groupBy({
      by: ["status"],
      where: taskWhere,
      _count: { _all: true },
    }),

    canReadRequests
      ? prisma.request.groupBy({
          by: ["status"],
          where: requestWhere,
          _count: { _all: true },
        })
      : Promise.resolve(null),

    canReadTikTok
      ? dateRange
        ? getTikTokLeadStats(attributionCompanyFilter, dateRange)
        : getTikTokLeadStats(attributionCompanyFilter)
      : Promise.resolve(null),

    canReadFacebook
      ? dateRange
        ? getFacebookLeadStats(attributionCompanyFilter, dateRange)
        : getFacebookLeadStats(attributionCompanyFilter)
      : Promise.resolve(null),

    // Company-wide Top 3 sales leaderboard visible to ALL users regardless of scope
    getDashboardTopSales(user, {
      ...effectiveLeaderboardQuery,
      ...(singleRequestedCompanyId ? { companyId: singleRequestedCompanyId } : {}),
    }),

    // Global Quran verse visible to ALL users (pinned or daily rotated)
    getActiveQuranVerse(),
  ]);

  // Assemble backward-compatible + enriched response
  const counts: Record<string, number> = {};
  const result: Record<string, any> = {
    scope: {
      level,
      companyId: companyId === NO_COMPANY_SENTINEL ? null : companyId,
      ...(effectiveCompanyIds.length > 1 ? { companyIds: effectiveCompanyIds } : {}),
      departmentId,
      teamId,
    },
    ...(dateRange
      ? {
          dateRange: {
            from: dateRange.gte?.toISOString() ?? null,
            to: dateRange.lte?.toISOString() ?? null,
          },
        }
      : {}),
    counts,
  };

  if (usersByAvailability) {
    const availabilityMap = { ONLINE: 0, BUSY: 0, OFFLINE: 0 };
    let total = 0;
    for (const row of usersByAvailability) {
      const count = row._count._all;
      total += count;
      if (row.availability in availabilityMap) {
        availabilityMap[row.availability as keyof typeof availabilityMap] = count;
      }
    }
    counts.users = total;
    result.usersStats = {
      total,
      online: availabilityMap.ONLINE,
      busy: availabilityMap.BUSY,
      offline: availabilityMap.OFFLINE,
    };
  }

  if (companiesCount !== null) {
    counts.companies = companiesCount;
  }

  if (departmentsCount !== null) {
    counts.departments = departmentsCount;
  }

  if (teamsCount !== null) {
    counts.teams = teamsCount;
  }

  if (customersByStatus) {
    const byStatus: Record<string, number> = {
      NEW: 0,
      INTERESTED: 0,
      CONFIRMED: 0,
      COLD: 0,
      NOT_INTERESTED: 0,
    };
    let total = 0;
    for (const row of customersByStatus) {
      const count = row._count._all;
      total += count;
      byStatus[row.status] = count;
    }
    counts.customers = total;
    result.customersStats = {
      total,
      byStatus,
    };
  }

  if (chatsByChannelAndArchive) {
    let total = 0;
    let active = 0;
    let archived = 0;
    const byChannel: Record<string, number> = {
      WHATSAPP: 0,
      INSTAGRAM: 0,
    };
    for (const row of chatsByChannelAndArchive) {
      const count = row._count._all;
      total += count;
      if (row.isArchived) {
        archived += count;
      } else {
        active += count;
      }
      byChannel[row.channel] = (byChannel[row.channel] ?? 0) + count;
    }
    counts.chats = total;
    result.chatsStats = {
      total,
      active,
      archived,
      byChannel,
    };
  }

  if (dealsByStatus) {
    const byStatus: Record<string, number> = {
      NEW: 0,
      IN_PROGRESS: 0,
      PENDING_APPROVAL: 0,
      PENDING_CONFIRMATION: 0,
      CONFIRMED: 0,
      WON: 0,
      PENDING_LOSS_APPROVAL: 0,
      LOST: 0,
    };
    let total = 0;
    let totalValue = 0;
    let wonValue = 0;
    for (const row of dealsByStatus) {
      const count = row._count._all;
      const sumVal = row._sum.value ? Number(row._sum.value) : 0;
      total += count;
      totalValue += sumVal;
      byStatus[row.status] = count;
      if (row.status === "WON") {
        wonValue += sumVal;
      }
    }
    counts.deals = total;
    result.dealsStats = {
      total,
      totalValue,
      wonValue,
      byStatus,
    };
  }

  if (tasksByStatus) {
    const statusMap = { IN_PROGRESS: 0, COMPLETED: 0, OVERDUE: 0 };
    let total = 0;
    for (const row of tasksByStatus) {
      const count = row._count._all;
      total += count;
      if (row.status in statusMap) {
        statusMap[row.status as keyof typeof statusMap] = count;
      }
    }
    counts.tasks = total;
    result.tasksStats = {
      total,
      inProgress: statusMap.IN_PROGRESS,
      completed: statusMap.COMPLETED,
      overdue: statusMap.OVERDUE,
    };
  }

  if (requestsByStatus) {
    const statusMap = { NEW: 0, ASSIGNED: 0, CLOSED: 0 };
    let total = 0;
    for (const row of requestsByStatus) {
      const count = row._count._all;
      total += count;
      if (row.status in statusMap) {
        statusMap[row.status as keyof typeof statusMap] = count;
      }
    }
    counts.requests = total;
    result.requestsStats = {
      total,
      new: statusMap.NEW,
      assigned: statusMap.ASSIGNED,
      closed: statusMap.CLOSED,
    };
  }

  if (tiktokStats) {
    counts.tiktokLeads = tiktokStats.totalTikTokLeads;
    result.tiktokStats = tiktokStats;
  }

  if (facebookStats) {
    counts.facebookLeads = facebookStats.totalFacebookLeads;
    result.facebookStats = facebookStats;
  }

  if (chatsPerUserRows) {
    result.chatsPerUser = chatsPerUserRows.map((u) => ({
      userId: u.id,
      name: u.name,
      chatsCount: u._count.chats,
    }));
  }

  if (latestChatsRows) {
    result.latestChats = latestChatsRows.map((c) => ({
      chatId: c.id,
      channel: c.channel,
      customer: c.customer,
      assignedTo: c.user,
      createdAt: c.createdAt,
    }));
  }

  result.topSales = topSales;
  result.quranVerse = quranVerse;

  return result;
}
