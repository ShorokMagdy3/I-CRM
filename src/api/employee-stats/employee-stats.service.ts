import { prisma } from "../../lib/prisma.js";
import { Permissions, type Permission } from "../../constants/permissions.js";
import { Roles } from "../../constants/roles.js";
import { getUserLastTop1Month } from "../dashboard/leaderboard.service.js";
import { AppError } from "../../utils/appError.js";
import { getActorCompanyId, getReviewableUserIds } from "../../utils/scope.js";
import type {
  EmployeeDetailQuery,
  EmployeeStatsSortField,
  ExportAllEmployeeStatsQuery,
  ExportEmployeeDetailQuery,
  ListEmployeeStatsQuery,
} from "./employee-stats.schema.js";

export interface DateRange {
  from: Date | null;
  to: Date | null;
  fromRaw: string | null;
  toRaw: string | null;
}

export interface EmployeeInfo {
  id: string;
  name: string | null;
  email: string;
  jobTitle: string | null;
  profileImageUrl: string | null;
  availability: string;
  role: { id: string; name: string } | null;
  company: { id: string; name: string } | null;
  department: { id: string; name: string } | null;
  team: { id: string; name: string } | null;
}

export interface EmployeeMetrics {
  requests: {
    total: number;
    new: number;
    assigned: number;
    closed: number;
    rejected: number;
    timedOut: number;
  };
  deals: {
    total: number;
    new: number;
    inProgress: number;
    pendingApproval: number;
    pendingConfirmation: number;
    confirmed: number;
    won: number;
    pendingLossApproval: number;
    lost: number;
    totalValue: number;
    wonValue: number;
    winRate: string;
    winRateNumeric: number;
  };
  customers: {
    totalHandled: number;
  };
  warnings: {
    notes: number;
    warnings: number;
    penalties: number;
    total: number;
    alertLevel: string;
  };
  tasks: {
    total: number;
    inProgress: number;
    completed: number;
    overdue: number;
  };
  chats: {
    total: number;
    active: number;
    archived: number;
    whatsapp: number;
    instagram: number;
  };
}

export interface EmployeeStatsRow {
  employee: EmployeeInfo;
  stats: EmployeeMetrics;
}

export interface EmployeeStatsTotals {
  employeesCount: number;
  requests: EmployeeMetrics["requests"];
  deals: EmployeeMetrics["deals"];
  customers: {
    totalHandled: number;
  };
  warnings: {
    notes: number;
    warnings: number;
    penalties: number;
    total: number;
  };
  tasks: EmployeeMetrics["tasks"];
  chats: EmployeeMetrics["chats"];
}

export interface UnifiedEmployeeRecord {
  recordType: "REQUEST_WITH_DEAL" | "REQUEST_ONLY" | "DEAL_ONLY";
  effectiveDate: Date;
  customer: {
    id: string;
    name: string | null;
    phone: string | null;
    status: string;
  } | null;
  channel: string | null;
  request: {
    id: string;
    status: string;
    assignedAt: Date | null;
    createdAt: Date;
    closedAt: Date | null;
    lastMessageAt: Date | null;
    assignments: Array<{
      id: string;
      action: string;
      createdAt: Date;
      assignedBy: { id: string; name: string | null } | null;
    }>;
  } | null;
  deal: {
    id: string;
    title: string | null;
    status: string;
    value: number | null;
    currency: string;
    notes: string | null;
    lossReason: string | null;
    leaderReviewNote: string | null;
    reviewedAt: Date | null;
    reviewedBy: { id: string; name: string | null } | null;
    createdAt: Date;
    updatedAt: Date;
    stage: { id: string; name: string; color: string | null; order: number } | null;
    pipeline: { id: string; name: string } | null;
    team: { id: string; name: string } | null;
    warningsCount: number;
    activitiesCount: number;
  } | null;
}

const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export function parseDateRange(query: {
  from?: string | undefined;
  to?: string | undefined;
  startDate?: string | undefined;
  endDate?: string | undefined;
}): DateRange {
  const fromRaw = (query.from || query.startDate || "").trim() || null;
  const toRaw = (query.to || query.endDate || "").trim() || null;

  let from: Date | null = null;
  let to: Date | null = null;

  if (fromRaw) {
    from = DATE_ONLY_REGEX.test(fromRaw)
      ? new Date(`${fromRaw}T00:00:00.000Z`)
      : new Date(fromRaw);
    if (Number.isNaN(from.getTime())) {
      throw new AppError("تاريخ البداية غير صالح", 400);
    }
  }

  if (toRaw) {
    to = DATE_ONLY_REGEX.test(toRaw)
      ? new Date(`${toRaw}T23:59:59.999Z`)
      : new Date(toRaw);
    if (Number.isNaN(to.getTime())) {
      throw new AppError("تاريخ النهاية غير صالح", 400);
    }
  }

  if (from && to && from > to) {
    throw new AppError("تاريخ البداية يجب أن يكون قبل أو مساوياً لتاريخ النهاية", 400);
  }

  return { from, to, fromRaw, toRaw };
}

function buildDateFilter(range: DateRange) {
  if (!range.from && !range.to) return undefined;
  const filter: { gte?: Date; lte?: Date } = {};
  if (range.from) filter.gte = range.from;
  if (range.to) filter.lte = range.to;
  return filter;
}

function computeAlertLevel(notes: number, warnings: number, penalties: number): string {
  const total = notes + warnings + penalties;
  if (penalties >= 2 || total >= 5) return "مرتفع جداً (حرج)";
  if (warnings >= 2 || total >= 3) return "متوسط (يحتاج متابعة)";
  return "منخفض (مقبول)";
}

function formatWinRate(won: number, lost: number): { label: string; numeric: number } {
  const resolved = won + lost;
  if (resolved === 0) return { label: "0.0%", numeric: 0 };
  const numeric = Number(((won / resolved) * 100).toFixed(1));
  return { label: `${numeric.toFixed(1)}%`, numeric };
}

function emptyMetrics(): EmployeeMetrics {
  return {
    requests: { total: 0, new: 0, assigned: 0, closed: 0, rejected: 0, timedOut: 0 },
    deals: {
      total: 0,
      new: 0,
      inProgress: 0,
      pendingApproval: 0,
      pendingConfirmation: 0,
      confirmed: 0,
      won: 0,
      pendingLossApproval: 0,
      lost: 0,
      totalValue: 0,
      wonValue: 0,
      winRate: "0.0%",
      winRateNumeric: 0,
    },
    customers: { totalHandled: 0 },
    warnings: {
      notes: 0,
      warnings: 0,
      penalties: 0,
      total: 0,
      alertLevel: "منخفض (مقبول)",
    },
    tasks: { total: 0, inProgress: 0, completed: 0, overdue: 0 },
    chats: { total: 0, active: 0, archived: 0, whatsapp: 0, instagram: 0 },
  };
}

const employeeSelect = {
  id: true,
  name: true,
  email: true,
  jobTitle: true,
  profileImageUrl: true,
  availability: true,
  role: { select: { id: true, name: true } },
  company: { select: { id: true, name: true } },
  department: { select: { id: true, name: true } },
  team: { select: { id: true, name: true } },
} as const;

/**
 * Builds the Prisma `where` clause for employees visible to `actor`
 * in the Employee Stats module.
 */
export async function buildScopedEmployeeWhere(
  actor: UserWithRole,
  filters: {
    companyId?: string | undefined;
    departmentId?: string | undefined;
    teamId?: string | undefined;
    search?: string | undefined;
    includeAll?: boolean | undefined;
  } = {},
): Promise<any> {
  const roleName = actor.role?.name;
  const actorCompanyId = getActorCompanyId(actor);
  const perms = new Set<Permission>(
    (actor.role?.permissions as Permission[] | undefined) ?? [],
  );

  const andClauses: any[] = [];

  if (roleName === Roles.ADMIN) {
    andClauses.push({ role: { name: { not: Roles.ADMIN } } });
    if (filters.companyId) {
      andClauses.push({ companyId: filters.companyId });
    }
  } else if (roleName === Roles.MANAGER) {
    if (!actorCompanyId) {
      return { id: "__NO_EMPLOYEES__" };
    }
    if (filters.companyId && filters.companyId !== actorCompanyId) {
      throw new AppError("غير مسموح بالوصول لبيانات شركة أخرى", 403);
    }
    andClauses.push({
      companyId: actorCompanyId,
      role: { name: { notIn: [Roles.ADMIN, Roles.MANAGER] } },
    });
  } else if (roleName === Roles.HEAD_OF_DEPARTMENT) {
    if (filters.companyId && actorCompanyId && filters.companyId !== actorCompanyId) {
      throw new AppError("غير مسموح بالوصول لبيانات شركة أخرى", 403);
    }
    const departmentId = actor.headedDepartment?.id || actor.departmentId || null;
    const reviewableIds = perms.has(Permissions.REVIEW_USERS)
      ? await getReviewableUserIds(actor)
      : [];

    if (!departmentId && reviewableIds.length === 0) {
      return { id: "__NO_EMPLOYEES__" };
    }

    const scopeOr: any[] = [];
    if (departmentId) {
      scopeOr.push({
        departmentId,
        ...(actorCompanyId ? { companyId: actorCompanyId } : {}),
        role: { name: { notIn: [Roles.ADMIN, Roles.MANAGER, Roles.HEAD_OF_DEPARTMENT] } },
      });
    }
    if (reviewableIds.length > 0) {
      scopeOr.push({
        id: { in: reviewableIds },
        ...(actorCompanyId ? { companyId: actorCompanyId } : {}),
      });
    }
    andClauses.push({ OR: scopeOr });
  } else if (roleName === Roles.TEAM_LEADER) {
    if (filters.companyId && actorCompanyId && filters.companyId !== actorCompanyId) {
      throw new AppError("غير مسموح بالوصول لبيانات شركة أخرى", 403);
    }
    const teamId = actor.ledTeam?.id || actor.teamId || null;
    const reviewableIds = perms.has(Permissions.REVIEW_USERS)
      ? await getReviewableUserIds(actor)
      : [];

    if (!teamId && reviewableIds.length === 0) {
      return { id: "__NO_EMPLOYEES__" };
    }

    const scopeOr: any[] = [];
    if (teamId) {
      scopeOr.push({
        teamId,
        ...(actorCompanyId ? { companyId: actorCompanyId } : {}),
        role: {
          name: {
            notIn: [Roles.ADMIN, Roles.MANAGER, Roles.HEAD_OF_DEPARTMENT, Roles.TEAM_LEADER],
          },
        },
      });
    }
    if (reviewableIds.length > 0) {
      scopeOr.push({
        id: { in: reviewableIds },
        ...(actorCompanyId ? { companyId: actorCompanyId } : {}),
      });
    }
    andClauses.push({ OR: scopeOr });
  } else {
    // Custom role with READ_EMPLOYEE_STATS
    if (filters.companyId && actorCompanyId && filters.companyId !== actorCompanyId) {
      throw new AppError("غير مسموح بالوصول لبيانات شركة أخرى", 403);
    }
    if (!actorCompanyId) {
      return { id: "__NO_EMPLOYEES__" };
    }
    const reviewableIds = perms.has(Permissions.REVIEW_USERS)
      ? await getReviewableUserIds(actor)
      : [];

    if (reviewableIds.length > 0) {
      andClauses.push({
        companyId: actorCompanyId,
        id: { in: reviewableIds },
      });
    } else {
      andClauses.push({
        companyId: actorCompanyId,
        role: { name: { notIn: [Roles.ADMIN, Roles.MANAGER] } },
      });
    }
  }

  // Default: only employees with RECEIVE_REQUESTS permission unless includeAll=true
  if (!filters.includeAll) {
    andClauses.push({
      role: {
        permissions: {
          has: Permissions.RECEIVE_REQUESTS,
        },
      },
    });
  }

  if (filters.departmentId) {
    andClauses.push({ departmentId: filters.departmentId });
  }
  if (filters.teamId) {
    andClauses.push({ teamId: filters.teamId });
  }
  if (filters.search) {
    andClauses.push({
      OR: [
        { name: { contains: filters.search, mode: "insensitive" } },
        { email: { contains: filters.search, mode: "insensitive" } },
        { jobTitle: { contains: filters.search, mode: "insensitive" } },
      ],
    });
  }

  return andClauses.length === 1 ? andClauses[0] : { AND: andClauses };
}

/**
 * Computes batched metrics for a set of user IDs within `range`.
 * - Requests are filtered by `assignedAt`
 * - Deals are filtered by `createdAt`
 * - Warnings are filtered by `createdAt`
 * - Tasks are filtered by `startDate`
 * - Chats are filtered by `createdAt`
 */
export async function computeBatchEmployeeStats(
  userIds: string[],
  range: DateRange,
): Promise<{
  byUserId: Map<string, EmployeeMetrics>;
  totals: EmployeeStatsTotals;
}> {
  const byUserId = new Map<string, EmployeeMetrics>();
  for (const uid of userIds) {
    byUserId.set(uid, emptyMetrics());
  }

  const baseTotals: EmployeeStatsTotals = {
    employeesCount: userIds.length,
    requests: { total: 0, new: 0, assigned: 0, closed: 0, rejected: 0, timedOut: 0 },
    deals: {
      total: 0,
      new: 0,
      inProgress: 0,
      pendingApproval: 0,
      pendingConfirmation: 0,
      confirmed: 0,
      won: 0,
      pendingLossApproval: 0,
      lost: 0,
      totalValue: 0,
      wonValue: 0,
      winRate: "0.0%",
      winRateNumeric: 0,
    },
    customers: { totalHandled: 0 },
    warnings: { notes: 0, warnings: 0, penalties: 0, total: 0 },
    tasks: { total: 0, inProgress: 0, completed: 0, overdue: 0 },
    chats: { total: 0, active: 0, archived: 0, whatsapp: 0, instagram: 0 },
  };

  if (userIds.length === 0) {
    return { byUserId, totals: baseTotals };
  }

  const dateFilter = buildDateFilter(range);

  const requestWhere: any = {
    assignedToId: { in: userIds },
    ...(dateFilter ? { assignedAt: dateFilter } : {}),
  };

  const assignmentWhere: any = {
    userId: { in: userIds },
    action: { in: ["REJECTED", "TIMED_OUT"] },
    ...(dateFilter ? { createdAt: dateFilter } : {}),
  };

  const dealWhere: any = {
    assignedToId: { in: userIds },
    ...(dateFilter ? { createdAt: dateFilter } : {}),
  };

  const warningWhere: any = {
    employeeId: { in: userIds },
    ...(dateFilter ? { createdAt: dateFilter } : {}),
  };

  const taskWhere: any = {
    assignedTo: { some: { id: { in: userIds } } },
    ...(dateFilter ? { startDate: dateFilter } : {}),
  };

  const chatWhere: any = {
    OR: [{ userId: { in: userIds } }, { assignedTo: { in: userIds } }],
    ...(dateFilter ? { createdAt: dateFilter } : {}),
  };

  const [
    requestsGrouped,
    assignmentActionsGrouped,
    dealsGrouped,
    requestCustomers,
    dealCustomers,
    warningsGrouped,
    tasksRows,
    chatsRows,
  ] = await Promise.all([
    prisma.request.groupBy({
      by: ["assignedToId", "status"],
      where: requestWhere,
      _count: { _all: true },
    }),
    prisma.requestAssignment.groupBy({
      by: ["userId", "action"],
      where: assignmentWhere,
      _count: { _all: true },
    }),
    prisma.deal.groupBy({
      by: ["assignedToId", "status"],
      where: dealWhere,
      _count: { _all: true },
      _sum: { value: true },
    }),
    prisma.request.findMany({
      where: requestWhere,
      select: { assignedToId: true, customerId: true },
      distinct: ["assignedToId", "customerId"],
    }),
    prisma.deal.findMany({
      where: dealWhere,
      select: { assignedToId: true, customerId: true },
      distinct: ["assignedToId", "customerId"],
    }),
    prisma.dealWarning.groupBy({
      by: ["employeeId", "type"],
      where: warningWhere,
      _count: { _all: true },
    }),
    prisma.task.findMany({
      where: taskWhere,
      select: {
        id: true,
        status: true,
        assignedTo: {
          where: { id: { in: userIds } },
          select: { id: true },
        },
      },
    }),
    prisma.chat.findMany({
      where: chatWhere,
      select: {
        id: true,
        userId: true,
        assignedTo: true,
        channel: true,
        isArchived: true,
      },
    }),
  ]);

  // 1. Requests
  for (const row of requestsGrouped) {
    if (!row.assignedToId) continue;
    const m = byUserId.get(row.assignedToId);
    if (!m) continue;
    const count = row._count._all;
    m.requests.total += count;
    baseTotals.requests.total += count;
    if (row.status === "NEW") {
      m.requests.new += count;
      baseTotals.requests.new += count;
    } else if (row.status === "ASSIGNED") {
      m.requests.assigned += count;
      baseTotals.requests.assigned += count;
    } else if (row.status === "CLOSED") {
      m.requests.closed += count;
      baseTotals.requests.closed += count;
    }
  }

  for (const row of assignmentActionsGrouped) {
    if (!row.userId) continue;
    const m = byUserId.get(row.userId);
    if (!m) continue;
    const count = row._count._all;
    if (row.action === "REJECTED") {
      m.requests.rejected += count;
      baseTotals.requests.rejected += count;
    } else if (row.action === "TIMED_OUT") {
      m.requests.timedOut += count;
      baseTotals.requests.timedOut += count;
    }
  }

  // 2. Deals
  for (const row of dealsGrouped) {
    if (!row.assignedToId) continue;
    const m = byUserId.get(row.assignedToId);
    if (!m) continue;
    const count = row._count._all;
    const val = row._sum.value ? Number(row._sum.value) : 0;

    m.deals.total += count;
    m.deals.totalValue += val;
    baseTotals.deals.total += count;
    baseTotals.deals.totalValue += val;

    switch (row.status) {
      case "NEW":
        m.deals.new += count;
        baseTotals.deals.new += count;
        break;
      case "IN_PROGRESS":
        m.deals.inProgress += count;
        baseTotals.deals.inProgress += count;
        break;
      case "PENDING_APPROVAL":
        m.deals.pendingApproval += count;
        baseTotals.deals.pendingApproval += count;
        break;
      case "PENDING_CONFIRMATION":
        m.deals.pendingConfirmation += count;
        baseTotals.deals.pendingConfirmation += count;
        break;
      case "CONFIRMED":
        m.deals.confirmed += count;
        baseTotals.deals.confirmed += count;
        break;
      case "WON":
        m.deals.won += count;
        m.deals.wonValue += val;
        baseTotals.deals.won += count;
        baseTotals.deals.wonValue += val;
        break;
      case "PENDING_LOSS_APPROVAL":
        m.deals.pendingLossApproval += count;
        baseTotals.deals.pendingLossApproval += count;
        break;
      case "LOST":
        m.deals.lost += count;
        baseTotals.deals.lost += count;
        break;
    }
  }

  // 3. Unique handled customers
  const customersByUser = new Map<string, Set<string>>();
  const globalCustomers = new Set<string>();
  const recordCustomer = (uid: string | null, cid: string | null) => {
    if (!uid || !cid || !byUserId.has(uid)) return;
    let set = customersByUser.get(uid);
    if (!set) {
      set = new Set<string>();
      customersByUser.set(uid, set);
    }
    set.add(cid);
    globalCustomers.add(cid);
  };
  for (const r of requestCustomers) recordCustomer(r.assignedToId, r.customerId);
  for (const d of dealCustomers) recordCustomer(d.assignedToId, d.customerId);

  for (const [uid, set] of customersByUser.entries()) {
    const m = byUserId.get(uid);
    if (m) m.customers.totalHandled = set.size;
  }
  baseTotals.customers.totalHandled = globalCustomers.size;

  // 4. Warnings
  for (const row of warningsGrouped) {
    const m = byUserId.get(row.employeeId);
    if (!m) continue;
    const count = row._count._all;
    m.warnings.total += count;
    baseTotals.warnings.total += count;
    if (row.type === "NOTE") {
      m.warnings.notes += count;
      baseTotals.warnings.notes += count;
    } else if (row.type === "WARNING") {
      m.warnings.warnings += count;
      baseTotals.warnings.warnings += count;
    } else if (row.type === "PENALTY") {
      m.warnings.penalties += count;
      baseTotals.warnings.penalties += count;
    }
  }

  // 5. Tasks (deduplicated for global totals)
  for (const task of tasksRows) {
    baseTotals.tasks.total += 1;
    if (task.status === "IN_PROGRESS") baseTotals.tasks.inProgress += 1;
    else if (task.status === "COMPLETED") baseTotals.tasks.completed += 1;
    else if (task.status === "OVERDUE") baseTotals.tasks.overdue += 1;

    for (const assignee of task.assignedTo) {
      const m = byUserId.get(assignee.id);
      if (!m) continue;
      m.tasks.total += 1;
      if (task.status === "IN_PROGRESS") m.tasks.inProgress += 1;
      else if (task.status === "COMPLETED") m.tasks.completed += 1;
      else if (task.status === "OVERDUE") m.tasks.overdue += 1;
    }
  }

  // 6. Chats (deduplicated for global totals)
  const userIdSet = new Set(userIds);
  for (const chat of chatsRows) {
    baseTotals.chats.total += 1;
    if (chat.isArchived) baseTotals.chats.archived += 1;
    else baseTotals.chats.active += 1;
    if (chat.channel === "WHATSAPP") baseTotals.chats.whatsapp += 1;
    else if (chat.channel === "INSTAGRAM") baseTotals.chats.instagram += 1;

    const ownerId =
      chat.assignedTo && userIdSet.has(chat.assignedTo)
        ? chat.assignedTo
        : userIdSet.has(chat.userId)
          ? chat.userId
          : null;
    if (ownerId) {
      const m = byUserId.get(ownerId)!;
      m.chats.total += 1;
      if (chat.isArchived) m.chats.archived += 1;
      else m.chats.active += 1;
      if (chat.channel === "WHATSAPP") m.chats.whatsapp += 1;
      else if (chat.channel === "INSTAGRAM") m.chats.instagram += 1;
    }
  }

  // Finalize win rates & alert levels
  for (const m of byUserId.values()) {
    const wr = formatWinRate(m.deals.won, m.deals.lost);
    m.deals.winRate = wr.label;
    m.deals.winRateNumeric = wr.numeric;
    m.deals.totalValue = Number(m.deals.totalValue.toFixed(2));
    m.deals.wonValue = Number(m.deals.wonValue.toFixed(2));
    m.warnings.alertLevel = computeAlertLevel(
      m.warnings.notes,
      m.warnings.warnings,
      m.warnings.penalties,
    );
  }

  const totalWr = formatWinRate(baseTotals.deals.won, baseTotals.deals.lost);
  baseTotals.deals.winRate = totalWr.label;
  baseTotals.deals.winRateNumeric = totalWr.numeric;
  baseTotals.deals.totalValue = Number(baseTotals.deals.totalValue.toFixed(2));
  baseTotals.deals.wonValue = Number(baseTotals.deals.wonValue.toFixed(2));

  return { byUserId, totals: baseTotals };
}

function getSortValue(row: EmployeeStatsRow, sortBy: EmployeeStatsSortField): number | string {
  switch (sortBy) {
    case "name":
      return (row.employee.name || row.employee.email || "").toLowerCase();
    case "totalRequests":
      return row.stats.requests.total;
    case "activeRequests":
      return row.stats.requests.assigned;
    case "closedRequests":
      return row.stats.requests.closed;
    case "totalDeals":
      return row.stats.deals.total;
    case "wonDeals":
      return row.stats.deals.won;
    case "lostDeals":
      return row.stats.deals.lost;
    case "wonValue":
      return row.stats.deals.wonValue;
    case "totalValue":
      return row.stats.deals.totalValue;
    case "winRate":
      return row.stats.deals.winRateNumeric;
    case "totalHandledCustomers":
      return row.stats.customers.totalHandled;
    case "totalWarnings":
      return row.stats.warnings.total;
    case "totalTasks":
      return row.stats.tasks.total;
    case "completedTasks":
      return row.stats.tasks.completed;
    case "overdueTasks":
      return row.stats.tasks.overdue;
    case "chatsCount":
      return row.stats.chats.total;
    default:
      return row.stats.deals.won;
  }
}

export async function getAllEmployeesStats(
  actor: UserWithRole,
  query: ListEmployeeStatsQuery | ExportAllEmployeeStatsQuery,
  options: { paginate?: boolean } = { paginate: true },
) {
  const range = parseDateRange(query);
  const where = await buildScopedEmployeeWhere(actor, {
    companyId: query.companyId,
    departmentId: query.departmentId,
    teamId: query.teamId,
    search: query.search,
    includeAll: query.includeAll,
  });

  const employees = await prisma.user.findMany({
    where,
    select: employeeSelect,
    orderBy: { name: "asc" },
  });

  const userIds = employees.map((u) => u.id);
  const { byUserId, totals } = await computeBatchEmployeeStats(userIds, range);

  const rows: EmployeeStatsRow[] = employees.map((emp) => ({
    employee: emp,
    stats: byUserId.get(emp.id) ?? emptyMetrics(),
  }));

  const sortBy = query.sortBy ?? "wonDeals";
  const sortOrder = query.sortOrder ?? "desc";
  const dir = sortOrder === "asc" ? 1 : -1;

  rows.sort((a, b) => {
    const va = getSortValue(a, sortBy);
    const vb = getSortValue(b, sortBy);
    if (typeof va === "string" && typeof vb === "string") {
      return va.localeCompare(vb, "ar") * dir;
    }
    return ((va as number) - (vb as number)) * dir;
  });

  const total = rows.length;

  if (!options.paginate) {
    return {
      period: {
        from: range.from?.toISOString() ?? null,
        to: range.to?.toISOString() ?? null,
      },
      totals,
      employees: rows,
    };
  }

  const page = "page" in query && query.page ? query.page : 1;
  const limit = "limit" in query && query.limit ? query.limit : 20;
  const start = (page - 1) * limit;
  const paginatedRows = rows.slice(start, start + limit);

  return {
    period: {
      from: range.from?.toISOString() ?? null,
      to: range.to?.toISOString() ?? null,
    },
    totals,
    employees: paginatedRows,
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

/**
 * Verifies that `targetUserId` exists and falls within `actor`'s allowed scope.
 */
async function assertAccessibleEmployee(
  actor: UserWithRole,
  targetUserId: string,
): Promise<EmployeeInfo> {
  const target = await prisma.user.findUnique({
    where: { id: targetUserId },
    select: employeeSelect,
  });

  if (!target) {
    throw new AppError("الموظف غير موجود", 404);
  }

  if (actor.id === targetUserId) {
    return target;
  }

  const scopeWhere = await buildScopedEmployeeWhere(actor, { includeAll: true });
  const allowed = await prisma.user.findFirst({
    where: {
      AND: [{ id: targetUserId }, scopeWhere],
    },
    select: { id: true },
  });

  if (!allowed) {
    throw new AppError("غير مسموح بعرض إحصائيات هذا الموظف", 403);
  }

  return target;
}

/**
 * Detailed view for a single employee:
 * - Employee profile & KPI stats for the selected date range
 * - Unified table linking each Request directly with its Deal (plus standalone Deals)
 *   filtered by `assignedAt` for requests and `createdAt` for standalone deals.
 */
export async function getEmployeeStatsDetail(
  actor: UserWithRole,
  targetUserId: string,
  query: EmployeeDetailQuery | ExportEmployeeDetailQuery,
  options: { paginate?: boolean } = { paginate: true },
) {
  const range = parseDateRange(query);
  const employee = await assertAccessibleEmployee(actor, targetUserId);

  const dateFilter = buildDateFilter(range);

  // Build request filter (filtered by assignedAt)
  const requestWhere: any = {
    assignedToId: targetUserId,
    ...(dateFilter ? { assignedAt: dateFilter } : {}),
    ...(query.requestStatus ? { status: query.requestStatus } : {}),
  };

  if (query.dealStatus || query.stageId) {
    requestWhere.deal = {
      ...(query.dealStatus ? { status: query.dealStatus } : {}),
      ...(query.stageId ? { stageId: query.stageId } : {}),
    };
  }

  if (query.search) {
    requestWhere.OR = [
      { customer: { name: { contains: query.search, mode: "insensitive" } } },
      { customer: { phone: { contains: query.search, mode: "insensitive" } } },
      { deal: { title: { contains: query.search, mode: "insensitive" } } },
    ];
  }

  // Standalone deals (deals without a linked request, filtered by createdAt)
  // Skip standalone deals if user explicitly filtered by requestStatus
  const includeStandaloneDeals = !query.requestStatus;
  const standaloneDealWhere: any = {
    assignedToId: targetUserId,
    request: { is: null },
    ...(dateFilter ? { createdAt: dateFilter } : {}),
    ...(query.dealStatus ? { status: query.dealStatus } : {}),
    ...(query.stageId ? { stageId: query.stageId } : {}),
    ...(query.search
      ? {
          OR: [
            { title: { contains: query.search, mode: "insensitive" } },
            { customer: { name: { contains: query.search, mode: "insensitive" } } },
            { customer: { phone: { contains: query.search, mode: "insensitive" } } },
          ],
        }
      : {}),
  };

  const [batchResult, requests, standaloneDeals] = await Promise.all([
    computeBatchEmployeeStats([targetUserId], range),
    prisma.request.findMany({
      where: requestWhere,
      include: {
        customer: { select: { id: true, name: true, phone: true, status: true } },
        chat: { select: { channel: true } },
        assignments: {
          orderBy: { createdAt: "desc" },
          take: 10,
          select: {
            id: true,
            action: true,
            createdAt: true,
            assignedBy: { select: { id: true, name: true } },
          },
        },
        deal: {
          include: {
            stage: { select: { id: true, name: true, color: true, order: true } },
            pipeline: { select: { id: true, name: true } },
            team: { select: { id: true, name: true } },
            reviewedBy: { select: { id: true, name: true } },
            _count: { select: { warnings: true, activities: true } },
          },
        },
      },
      orderBy: [{ assignedAt: "desc" }, { createdAt: "desc" }],
    }),
    includeStandaloneDeals
      ? prisma.deal.findMany({
          where: standaloneDealWhere,
          include: {
            customer: { select: { id: true, name: true, phone: true, status: true } },
            stage: { select: { id: true, name: true, color: true, order: true } },
            pipeline: { select: { id: true, name: true } },
            team: { select: { id: true, name: true } },
            reviewedBy: { select: { id: true, name: true } },
            _count: { select: { warnings: true, activities: true } },
          },
          orderBy: { createdAt: "desc" },
        })
      : Promise.resolve([]),
  ]);

  const records: UnifiedEmployeeRecord[] = [];

  for (const req of requests) {
    const d = req.deal;
    records.push({
      recordType: d ? "REQUEST_WITH_DEAL" : "REQUEST_ONLY",
      effectiveDate: req.assignedAt ?? req.createdAt,
      customer: req.customer ?? null,
      channel: req.chat?.channel ?? null,
      request: {
        id: req.id,
        status: req.status,
        assignedAt: req.assignedAt,
        createdAt: req.createdAt,
        closedAt: req.closedAt,
        lastMessageAt: req.lastMessageAt,
        assignments: req.assignments,
      },
      deal: d
        ? {
            id: d.id,
            title: d.title,
            status: d.status,
            value: d.value ? Number(d.value) : null,
            currency: d.currency,
            notes: d.notes,
            lossReason: d.lossReason,
            leaderReviewNote: d.leaderReviewNote,
            reviewedAt: d.reviewedAt,
            reviewedBy: d.reviewedBy,
            createdAt: d.createdAt,
            updatedAt: d.updatedAt,
            stage: d.stage,
            pipeline: d.pipeline,
            team: d.team,
            warningsCount: d._count.warnings,
            activitiesCount: d._count.activities,
          }
        : null,
    });
  }

  for (const d of standaloneDeals) {
    records.push({
      recordType: "DEAL_ONLY",
      effectiveDate: d.createdAt,
      customer: d.customer ?? null,
      channel: null,
      request: null,
      deal: {
        id: d.id,
        title: d.title,
        status: d.status,
        value: d.value ? Number(d.value) : null,
        currency: d.currency,
        notes: d.notes,
        lossReason: d.lossReason,
        leaderReviewNote: d.leaderReviewNote,
        reviewedAt: d.reviewedAt,
        reviewedBy: d.reviewedBy,
        createdAt: d.createdAt,
        updatedAt: d.updatedAt,
        stage: d.stage,
        pipeline: d.pipeline,
        team: d.team,
        warningsCount: d._count.warnings,
        activitiesCount: d._count.activities,
      },
    });
  }

  records.sort((a, b) => b.effectiveDate.getTime() - a.effectiveDate.getTime());

  const stats = batchResult.byUserId.get(targetUserId) ?? emptyMetrics();
  const lastTop1 = await getUserLastTop1Month(
    targetUserId,
    employee.company?.id ?? null,
    employee.role?.name ?? null,
  );
  const employeeWithRank = {
    ...employee,
    lastTop1,
    lastTop1Month: lastTop1?.month ?? null,
  };
  const total = records.length;

  if (!options.paginate) {
    return {
      period: {
        from: range.from?.toISOString() ?? null,
        to: range.to?.toISOString() ?? null,
      },
      employee: employeeWithRank,
      stats,
      records,
    };
  }

  const page = "page" in query && query.page ? query.page : 1;
  const limit = "limit" in query && query.limit ? query.limit : 20;
  const start = (page - 1) * limit;
  const paginatedRecords = records.slice(start, start + limit);

  return {
    period: {
      from: range.from?.toISOString() ?? null,
      to: range.to?.toISOString() ?? null,
    },
    employee: employeeWithRank,
    stats,
    records: paginatedRecords,
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}
