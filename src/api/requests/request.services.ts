import type { AttributionType, Prisma } from "../../../generated/prisma/index.js";
import { prisma } from "../../lib/prisma.js";
import { io } from "../../socket.js";
import { AppError } from "../../utils/appError.js";
import { sendNotification } from "../../services/notification.service.js";
import { Roles } from "../../constants/roles.js";
import { getDepartmentUserIds, getReviewableUserIds } from "../../utils/scope.js";
import { invalidateAuthUserCache } from "../../lib/authCache.js";
import {
  DEFAULT_COMPANY_TIMEZONE,
  evaluateWorkingHours,
  getLastShiftEndAt,
  getWarmupQuotaCap,
  type WorkWindowEvaluation,
} from "../../utils/workingHours.js";

const DEFAULT_SETTINGS = {
  maxOpenPerAgent: 10,
  autoLoseAfterDays: 15,
  autoLoseWarningDays: 2,
  autoApprovePendingAfterDays: 30,
};

// Short-lived in-memory allocator cache per company to avoid serializing every brand-new
// incoming customer behind a company-wide pg_advisory_xact_lock on remote Postgres.
interface AllocatorAgentState {
  id: string;
  email: string;
  teamId: string | null;
  departmentId: string | null;
  onlineSinceMs: number;
  cap: number;
  assignedToday: number;
}

interface CompanyAllocatorSnapshot {
  expiresAt: number;
  isWithinWorkingHours: boolean;
  agents: AllocatorAgentState[];
}

const ALLOCATOR_CACHE_TTL_MS = 5_000;
const allocatorCache = new Map<string, CompanyAllocatorSnapshot>();
const allocatorInflight = new Map<string, Promise<CompanyAllocatorSnapshot>>();

export function invalidateCompanyAllocatorCache(companyId: string) {
  allocatorCache.delete(companyId);
}

async function getCompanyAllocatorSnapshot(companyId: string): Promise<CompanyAllocatorSnapshot> {
  const now = Date.now();
  const cached = allocatorCache.get(companyId);
  if (cached && cached.expiresAt > now) {
    return cached;
  }

  const inflight = allocatorInflight.get(companyId);
  if (inflight) {
    return inflight;
  }

  const loader = (async (): Promise<CompanyAllocatorSnapshot> => {
    const nowDate = new Date();
    const [workContext, agents, settings] = await Promise.all([
      getCompanyWorkContext(prisma as any, companyId, nowDate),
      getEligibleAgents(prisma as any, companyId),
      prisma.requestDistributionSettings.findUnique({ where: { companyId } }),
    ]);

    if (!workContext.isWithinWorkingHours || !agents || agents.length === 0) {
      const snap: CompanyAllocatorSnapshot = {
        expiresAt: Date.now() + ALLOCATOR_CACHE_TTL_MS,
        isWithinWorkingHours: workContext.isWithinWorkingHours,
        agents: [],
      };
      allocatorCache.set(companyId, snap);
      return snap;
    }

    const warmupCap = getWarmupQuotaCap(workContext.elapsedMinutes, false);
    const defaultDailyQuota = settings?.maxOpenPerAgent ?? DEFAULT_SETTINGS.maxOpenPerAgent;
    const dailyCounts = await getDailyAssignedCounts(
      prisma as any,
      companyId,
      agents.map((a) => a.id),
      workContext.dayStartAt,
    );

    const agentStates: AllocatorAgentState[] = agents.map((agent: any) => ({
      id: agent.id,
      email: agent.email ?? "",
      teamId: agent.teamId,
      departmentId: agent.departmentId ?? null,
      onlineSinceMs: agent.onlineSince?.getTime() ?? Number.MAX_SAFE_INTEGER,
      cap: getEffectiveAgentCap(agent.maxOpenRequests, defaultDailyQuota, warmupCap),
      assignedToday: dailyCounts.get(agent.id) ?? 0,
    }));

    const snap: CompanyAllocatorSnapshot = {
      expiresAt: Date.now() + ALLOCATOR_CACHE_TTL_MS,
      isWithinWorkingHours: true,
      agents: agentStates,
    };
    allocatorCache.set(companyId, snap);
    return snap;
  })().finally(() => {
    allocatorInflight.delete(companyId);
  });

  allocatorInflight.set(companyId, loader);
  return loader;
}

export interface SelectableAgent {
  id: string;
  assignedToday: number;
  cap: number;
  onlineSinceMs: number;
}

function getAgentPriorityTier(assignedToday: number, cap: number): number {
  if (assignedToday === 0) return 0; // Highest priority: received 0 requests today
  if (assignedToday * 2 < cap) return 1; // Below 50% of daily cap
  return 2; // At or above 50% of daily cap (proportional catch-up / fill)
}

/**
 * Selects the next eligible agent using tiered proportional fairness:
 * 1. Agents with 0 requests today first.
 * 2. Agents below 50% of their effective cap next.
 * 3. Within each tier, lowest utilization ratio (assignedToday / cap) so late joiners
 *    catch up to the rest and agents with different limits fill proportionally.
 * 4. Tie-breakers: fewest absolute requests, earliest onlineSince, deterministic id.
 */
export function selectNextAgent<T extends SelectableAgent>(agents: readonly T[]): T | null {
  let best: T | null = null;
  let bestTier = Number.MAX_SAFE_INTEGER;

  for (const agent of agents) {
    if (agent.cap <= 0 || agent.assignedToday >= agent.cap) continue;

    const tier = getAgentPriorityTier(agent.assignedToday, agent.cap);
    if (!best) {
      best = agent;
      bestTier = tier;
      continue;
    }

    if (tier !== bestTier) {
      if (tier < bestTier) {
        best = agent;
        bestTier = tier;
      }
      continue;
    }

    // Exact cross-multiplication for assignedToday / cap without floating-point drift
    const ratioDiff = agent.assignedToday * best.cap - best.assignedToday * agent.cap;
    if (ratioDiff !== 0) {
      if (ratioDiff < 0) {
        best = agent;
        bestTier = tier;
      }
      continue;
    }

    if (
      agent.assignedToday < best.assignedToday ||
      (agent.assignedToday === best.assignedToday &&
        (agent.onlineSinceMs < best.onlineSinceMs ||
          (agent.onlineSinceMs === best.onlineSinceMs && agent.id.localeCompare(best.id) < 0)))
    ) {
      best = agent;
      bestTier = tier;
    }
  }

  return best;
}

export async function pickAgentAtomicallyForNewCustomer(
  companyId: string,
): Promise<{ id: string; email: string; teamId: string | null; departmentId: string | null } | null> {
  const snap = await getCompanyAllocatorSnapshot(companyId);
  if (!snap.isWithinWorkingHours || snap.agents.length === 0) {
    return null;
  }

  const best = selectNextAgent(snap.agents);
  if (!best) return null;
  // Atomically reserve a slot in-memory so concurrent workers distribute cleanly without DB lock contention
  best.assignedToday += 1;
  return { id: best.id, email: best.email, teamId: best.teamId, departmentId: best.departmentId };
}

const OPEN_DEAL_STATUSES = [
  "IN_PROGRESS",
  "PENDING_APPROVAL",
  "PENDING_CONFIRMATION",
  "CONFIRMED",
  "PENDING_LOSS_APPROVAL",
] as const;
const REQUEST_QUEUE_BATCH_SIZE = 25;

type RequestTx = Prisma.TransactionClient;
type Actor = {
  id: string;
  name?: string | null;
  companyId?: string | null;
  departmentId?: string | null;
  teamId?: string | null;
  headedDepartment?: { id: string; canManageAllRequests?: boolean } | null;
  ledTeam?: { id: string } | null;
  managedCompany?: { id: string } | null;
  role?: { name?: string; permissions: string[] } | null;
};

type AssignmentAction =
  | "AUTO_ASSIGNED"
  | "MANUAL_CREATE"
  | "MANUAL_ASSIGNED"
  | "ASSIGNED_TO_TEAM"
  | "UNASSIGNED"
  | "PULL_APPROVED"
  | "REOPENED"
  | "BACKFILL"
  | "CLOSED";

export async function getScopedRequestUserIds(actor: Actor): Promise<string[] | null> {
  const roleName = actor.role?.name;
  if (roleName !== Roles.HEAD_OF_DEPARTMENT && roleName !== Roles.TEAM_LEADER) {
    return null;
  }
  const [scopedIds, reviewableIds] = await Promise.all([
    getDepartmentUserIds(actor as any),
    getReviewableUserIds(actor),
  ]);
  return Array.from(new Set([actor.id, ...(scopedIds ?? []), ...reviewableIds]));
}

async function getScopedTeamIds(
  txOrPrisma: typeof prisma | RequestTx,
  actor: Actor,
): Promise<string[] | null> {
  const roleName = actor.role?.name;
  if (roleName === Roles.TEAM_LEADER) {
    const teamId = actor.ledTeam?.id || actor.teamId || null;
    return teamId ? [teamId] : [];
  }
  if (roleName === Roles.HEAD_OF_DEPARTMENT) {
    const deptId = actor.headedDepartment?.id || actor.departmentId || null;
    if (!deptId) return [];
    const teams = await (txOrPrisma as any).team?.findMany?.({
      where: { departmentId: deptId },
      select: { id: true },
    });
    return (teams ?? []).map((t: { id: string }) => t.id);
  }
  return null;
}

async function canHeadManageAllRequests(
  txOrPrisma: typeof prisma | RequestTx,
  actor: Actor,
): Promise<boolean> {
  if (actor.role?.name !== Roles.HEAD_OF_DEPARTMENT) {
    return false;
  }
  if (typeof actor.headedDepartment?.canManageAllRequests === "boolean") {
    return actor.headedDepartment.canManageAllRequests;
  }
  const deptId = actor.headedDepartment?.id || actor.departmentId || null;
  if (!deptId) return false;
  const dept = await (txOrPrisma as any).department?.findUnique?.({
    where: { id: deptId },
    select: { canManageAllRequests: true },
  });
  return Boolean(dept?.canManageAllRequests);
}

async function buildRequestScopeFilter(actor: Actor): Promise<Prisma.RequestWhereInput> {
  const scopedLeadUserIds = await getScopedRequestUserIds(actor);
  if (scopedLeadUserIds !== null) {
    const [scopedTeamIds, headCanManageAll] = await Promise.all([
      getScopedTeamIds(prisma, actor),
      canHeadManageAllRequests(prisma, actor),
    ]);
    const orClauses: Prisma.RequestWhereInput[] = [
      { assignedToId: { in: scopedLeadUserIds } },
    ];
    if (scopedTeamIds && scopedTeamIds.length > 0) {
      orClauses.push({
        status: "NEW",
        assignedToId: null,
        teamId: { in: scopedTeamIds },
      });
    }
    if (headCanManageAll) {
      orClauses.push({
        status: "NEW",
        assignedToId: null,
        teamId: null,
      });
    }
    return { OR: orClauses };
  }

  const canReadAll = Boolean(actor.role?.permissions.includes("READ_ALL_REQUESTS"));
  if (canReadAll) {
    return {};
  }

  const reviewableUserIds = await getReviewableUserIds(actor);
  if (reviewableUserIds.length > 0) {
    return {
      assignedToId: { in: Array.from(new Set([actor.id, ...reviewableUserIds])) },
    };
  }

  return { assignedToId: actor.id };
}

async function lockCompany(tx: RequestTx, companyId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${companyId}))`;
}

function userCompanyFilter(companyId: string): Prisma.UserWhereInput {
  return {
    OR: [
      { companyId },
      { managedCompany: { is: { id: companyId } } },
    ],
  };
}

async function getEffectiveUserCompanyId(tx: RequestTx, userId: string, companyId: string | null) {
  if (companyId) return companyId;
  const managedCompany = await tx.company.findFirst({
    where: { managerId: userId },
    select: { id: true },
  });
  return managedCompany?.id ?? null;
}

async function getCompanyWorkContext(
  tx: RequestTx,
  companyId: string,
  now = new Date(),
): Promise<WorkWindowEvaluation> {
  const company = await tx.company.findUnique({
    where: { id: companyId },
    select: {
      timezone: true,
      workingHours: {
        orderBy: { dayOfWeek: "asc" },
        select: {
          dayOfWeek: true,
          isWorkingDay: true,
          startTime: true,
          endTime: true,
        },
      },
    },
  });

  return evaluateWorkingHours(
    company?.workingHours ?? [],
    company?.timezone || DEFAULT_COMPANY_TIMEZONE,
    now,
  );
}

function getEffectiveAgentCap(
  agentMaxOverride: number | null | undefined,
  companyDefaultMax: number,
  warmupCap: number | null,
): number {
  const dailyQuota = agentMaxOverride ?? companyDefaultMax;
  return warmupCap !== null ? Math.min(dailyQuota, warmupCap) : dailyQuota;
}

async function getDailyAssignedCounts(
  tx: RequestTx,
  companyId: string,
  agentIds: string[],
  dayStartAt: Date,
): Promise<Map<string, number>> {
  if (agentIds.length === 0) return new Map();
  const counts = await tx.request.groupBy({
    by: ["assignedToId"],
    where: {
      companyId,
      assignedToId: { in: agentIds },
      assignedAt: { gte: dayStartAt },
    },
    _count: { _all: true },
  });
  return new Map(
    (counts ?? [])
      .filter((row): row is typeof row & { assignedToId: string } => Boolean(row.assignedToId))
      .map((row) => [row.assignedToId, row._count._all]),
  );
}

export async function getDistributionSettings(companyId: string) {
  const settings = await prisma.requestDistributionSettings.findUnique({
    where: { companyId },
  });
  return { ...DEFAULT_SETTINGS, ...settings };
}

function emitCompany(companyId: string, event: string, payload: unknown) {
  io.to(`company:${companyId}`).emit(event, payload);
}

function emitUser(userId: string | null | undefined, event: string, payload: unknown) {
  if (userId) io.to(`user:${userId}`).emit(event, payload);
}

function emitChatAssigned(
  companyId: string,
  userId: string,
  payload: { chatId: string; requestId: string; assignedToId: string; customerId: string; teamId?: string | null; departmentId?: string | null },
) {
  emitUser(userId, "chatAssigned", payload);
  // Welcome from the assignee's company number (loaded lazily: keeps the Redis queue out of this module).
  void import("../../services/companyWaNumbers/welcome.js")
    .then(({ queueCompanyNumberWelcome }) => queueCompanyNumberWelcome(payload.chatId, payload.assignedToId))
    .catch(() => {});
  io.to(`reviewers:user:${userId}`).emit("chatAssigned", payload);
  if (payload.teamId) {
    io.to(`team-leaders:${payload.teamId}`).emit("chatAssigned", payload);
  }
  if (payload.departmentId) {
    io.to(`department-heads:${payload.departmentId}`).emit("chatAssigned", payload);
  }
  emitCompany(companyId, "chatAssigned", payload);
  io.to("admins").emit("chatAssigned", payload);
  io.to("readonly").emit("chatAssigned", payload);
}

async function assignCustomerChat(
  tx: RequestTx,
  chatId: string | null | undefined,
  customerId: string,
  userId: string,
) {
  await tx.chat.updateMany({
    where: chatId ? { id: chatId } : { customerId },
    data: { userId, assignedTo: userId, assignedAt: new Date(), isArchived: false },
  });
}

async function writeAssignment(
  tx: RequestTx,
  requestId: string,
  userId: string | null,
  action: AssignmentAction,
  assignedById?: string,
  details?: Prisma.InputJsonObject,
) {
  await tx.requestAssignment.create({
    data: {
      requestId,
      userId,
      action,
      ...(assignedById ? { assignedById } : {}),
      ...(details ? { details } : {}),
    },
  });
}

async function getEligibleAgents(tx: RequestTx, companyId: string) {
  return tx.user.findMany({
    where: {
      ...userCompanyFilter(companyId),
      availability: "ONLINE",
      role: { permissions: { has: "RECEIVE_REQUESTS" } },
    },
    select: { id: true, email: true, onlineSince: true, teamId: true, departmentId: true, maxOpenRequests: true },
  });
}

async function findStickyPreviousAgent(
  tx: RequestTx,
  companyId: string,
  customerId: string,
): Promise<{
  id: string;
  teamId: string | null;
  availability: string;
  wasWonCustomer: boolean;
} | null> {
  // Run sticky lookups in parallel to minimize lock hold time
  const [lastWonDeal, lastDeal, lastRequest] = await Promise.all([
    tx.deal.findFirst({
      where: {
        customerId,
        companyId,
        status: "WON",
        assignedToId: { not: null },
      },
      orderBy: { createdAt: "desc" },
      select: { assignedToId: true },
    }),
    tx.deal.findFirst({
      where: {
        customerId,
        companyId,
        assignedToId: { not: null },
      },
      orderBy: { createdAt: "desc" },
      select: { assignedToId: true },
    }),
    tx.request.findFirst({
      where: {
        customerId,
        companyId,
        assignedToId: { not: null },
      },
      orderBy: { createdAt: "desc" },
      select: { assignedToId: true },
    }),
  ]);

  const wasWonCustomer = Boolean(lastWonDeal?.assignedToId);
  const previousAgentId =
    lastWonDeal?.assignedToId ?? lastDeal?.assignedToId ?? lastRequest?.assignedToId ?? null;

  if (!previousAgentId) return null;

  // Assign even if employee is OFFLINE or BUSY (as long as still in company & has RECEIVE_REQUESTS)
  const agent = await tx.user.findFirst({
    where: {
      AND: [
        { id: previousAgentId },
        userCompanyFilter(companyId),
        { role: { permissions: { has: "RECEIVE_REQUESTS" } } },
      ],
    },
    select: { id: true, teamId: true, availability: true },
  });

  if (!agent) return null;

  return {
    id: agent.id,
    teamId: agent.teamId,
    availability: agent.availability ?? "OFFLINE",
    wasWonCustomer,
  };
}

export type DrainQueueOptions = {
  bypassWarmup?: boolean;
  bypassWorkingHours?: boolean;
  now?: Date;
};

export async function drainRequestQueue(
  companyId: string,
  options: DrainQueueOptions = {},
) {
  const assigned: Array<{ requestId: string; userId: string }> = [];
  const now = options.now ?? new Date();

  let hasMore = true;
  while (hasMore) {
    const batchAssigned: Array<{ requestId: string; userId: string }> = [];
    hasMore = await prisma.$transaction(async (tx) => {
      await lockCompany(tx, companyId);

      const workContext = await getCompanyWorkContext(tx, companyId, now);
      if (!options.bypassWorkingHours && !workContext.isWithinWorkingHours) {
        return false;
      }

      const warmupCap = getWarmupQuotaCap(
        workContext.elapsedMinutes,
        options.bypassWarmup ?? false,
      );

      const [settings, queue, agents] = await Promise.all([
        tx.requestDistributionSettings.findUnique({
          where: { companyId },
        }),
        tx.request.findMany({
          where: {
            companyId,
            status: "NEW",
            assignedToId: null,
            teamId: null,
            isManualPool: false,
          },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          take: REQUEST_QUEUE_BATCH_SIZE,
        }),
        getEligibleAgents(tx, companyId),
      ]);
      const defaultDailyQuota = settings?.maxOpenPerAgent ?? DEFAULT_SETTINGS.maxOpenPerAgent;
      if (!queue.length) return false;
      if (!agents.length) return false;

      const missingDealCustomerIds = [
        ...new Set(queue.filter((r) => !r.dealId).map((r) => r.customerId)),
      ];
      const [dailyCounts, customers] = await Promise.all([
        getDailyAssignedCounts(
          tx,
          companyId,
          agents.map((agent) => agent.id),
          workContext.dayStartAt,
        ),
        missingDealCustomerIds.length > 0
          ? tx.customer.findMany({
            where: { id: { in: missingDealCustomerIds } },
            select: { id: true, name: true, phone: true },
          })
          : Promise.resolve([]),
      ]);
      const customerById = new Map(customers.map((c) => [c.id, c]));

      // Tiered proportional fairness: prioritize 0-request & <50% agents, then lowest utilization ratio
      for (const queuedRequest of queue) {
        const candidate = selectNextAgent(
          agents.map((agent) => ({
            ...agent,
            assignedToday: dailyCounts.get(agent.id) ?? 0,
            cap: getEffectiveAgentCap(agent.maxOpenRequests, defaultDailyQuota, warmupCap),
            onlineSinceMs: agent.onlineSince?.getTime() ?? Number.MAX_SAFE_INTEGER,
          })),
        );
        if (!candidate) break;

        let dealId = queuedRequest.dealId;
        if (!dealId) {
          const customer = customerById.get(queuedRequest.customerId);
          const deal = await tx.deal.create({
            data: {
              title: `صفقة: ${customer?.name || customer?.phone || "عميل"}`,
              customerId: queuedRequest.customerId,
              companyId,
              assignedToId: candidate.id,
              teamId: candidate.teamId,
              status: "IN_PROGRESS",
            },
          });
          dealId = deal.id;
        } else {
          await tx.deal.update({
            where: { id: dealId },
            data: { assignedToId: candidate.id, teamId: candidate.teamId, status: "IN_PROGRESS" },
          });
        }

        const update = await tx.request.updateMany({
          where: {
            id: queuedRequest.id,
            companyId,
            status: "NEW",
            assignedToId: null,
          },
          data: {
            dealId,
            teamId: candidate.teamId,
            isManualPool: false,
            status: "ASSIGNED",
            assignedToId: candidate.id,
            assignedAt: now,
          },
        });
        if (!update.count) continue;

        await assignCustomerChat(tx, queuedRequest.chatId, queuedRequest.customerId, candidate.id);
        await writeAssignment(tx, queuedRequest.id, candidate.id, "AUTO_ASSIGNED");
        dailyCounts.set(candidate.id, (dailyCounts.get(candidate.id) ?? 0) + 1);
        batchAssigned.push({ requestId: queuedRequest.id, userId: candidate.id });
      }

      return queue.length === REQUEST_QUEUE_BATCH_SIZE && batchAssigned.length > 0;
    }, { timeout: 20000, maxWait: 10000 });
    assigned.push(...batchAssigned);
  }

  if (assigned.length > 0) {
    const requests = (await prisma.request.findMany({
      where: { id: { in: assigned.map((a) => a.requestId) } },
      include: { customer: true, deal: true },
    })) ?? [];
    const requestById = new Map(requests.map((r) => [r.id, r]));

    await Promise.all(
      assigned.map((assignment) => {
        const request = requestById.get(assignment.requestId);
        if (!request) return Promise.resolve();
        const payload = { request, assignedToId: assignment.userId };
        emitUser(assignment.userId, "requestAssigned", payload);
        emitCompany(request.companyId, "requestUpdated", payload);
        if (request.chatId) {
          emitChatAssigned(request.companyId, assignment.userId, {
            chatId: request.chatId,
            requestId: request.id,
            assignedToId: assignment.userId,
            customerId: request.customerId,
          });
        }
        return sendNotification({
          userId: assignment.userId,
          title: "تم إسناد طلب جديد إليك",
          message: `تم إسناد طلب العميل ${request.customer?.name || request.customer?.phone || ""} إليك.`,
          type: "REQUEST_ASSIGNED",
          link: `/requests/${request.id}`,
        });
      }),
    );
  }
  return assigned;
}

export async function autoDistributeRequests(companyId: string, _actor: Actor) {
  const assignments = await drainRequestQueue(companyId, {
    bypassWarmup: true,
    bypassWorkingHours: true,
  });
  return {
    assignedCount: assignments.length,
    assignments,
  };
}

async function createRequestForCustomer(input: {
  companyId: string;
  customerId: string;
  chatId: string | null;
  customerName: string | null;
  isNewCustomer?: boolean;
  source?: string | null;
  sourceCampaignId?: string | null;
  sourceCampaignName?: string | null;
  sourceAdId?: string | null;
  sourceAttributionType?: AttributionType | null;
  isFreshAttribution?: boolean;
}) {
  const resolvedSource = (input.source || "WHATSAPP").toUpperCase();
  const sourceFields = {
    source: resolvedSource,
    sourceCampaignId: input.sourceCampaignId ?? null,
    sourceCampaignName: input.sourceCampaignName ?? null,
    sourceAdId: input.sourceAdId ?? null,
    sourceAttributionType: input.sourceAttributionType ?? null,
  };
  let created = false;
  let shouldDrainAfter = false;
  let assignedUser: {
    id: string;
    teamId: string | null;
    sticky: boolean;
    wasWonCustomer?: boolean;
    wasOffline?: boolean;
  } | null = null;
  const now = new Date();

  // Fast lock-free path for brand-new customers: avoids serializing all concurrent
  // inbound leads behind a company-wide pg_advisory_xact_lock on remote Postgres.
  if (input.isNewCustomer && process.env.NODE_ENV !== "test") {
    const picked = await pickAgentAtomicallyForNewCustomer(input.companyId);
    try {
      let createdReq: any;
      let createdDeal: any = null;

      if (picked) {
        createdDeal = await prisma.deal.create({
          data: {
            title: `صفقة: ${input.customerName || "عميل"}`,
            customerId: input.customerId,
            companyId: input.companyId,
            assignedToId: picked.id,
            teamId: picked.teamId,
            status: "IN_PROGRESS",
          },
        });

        createdReq = await prisma.request.create({
          data: {
            companyId: input.companyId,
            customerId: input.customerId,
            dealId: createdDeal.id,
            chatId: input.chatId,
            teamId: picked.teamId,
            assignedToId: picked.id,
            status: "ASSIGNED",
            ...sourceFields,
            isManualPool: false,
            assignedAt: now,
            activeKey: input.customerId,
            lastMessageAt: now,
          },
        });

        await Promise.all([
          assignCustomerChat(prisma as any, input.chatId, input.customerId, picked.id),
          writeAssignment(prisma as any, createdReq.id, picked.id, "AUTO_ASSIGNED"),
        ]);
      } else {
        createdReq = await prisma.request.create({
          data: {
            companyId: input.companyId,
            customerId: input.customerId,
            dealId: null,
            chatId: input.chatId,
            teamId: null,
            ...sourceFields,
            isManualPool: false,
            activeKey: input.customerId,
            lastMessageAt: now,
            status: "NEW",
            assignedToId: null,
          },
        });
      }

      const socketReq = {
        ...createdReq,
        deal: createdDeal,
        customer: { id: input.customerId, name: input.customerName, deals: createdDeal ? [createdDeal] : [] },
      };
      emitCompany(input.companyId, "requestCreated", socketReq);

      if (picked) {
        const payload = { request: socketReq, assignedToId: picked.id };
        emitUser(picked.id, "requestAssigned", payload);
        emitCompany(input.companyId, "requestUpdated", payload);
        if (createdReq.chatId) {
          emitChatAssigned(input.companyId, picked.id, {
            chatId: createdReq.chatId,
            requestId: createdReq.id,
            assignedToId: picked.id,
            customerId: createdReq.customerId,
            teamId: picked.teamId,
          });
        }
        void sendNotification({
          userId: picked.id,
          title: "تم إسناد طلب جديد إليك",
          message: `تم إسناد طلب العميل ${input.customerName || "عميل"} إليك.`,
          type: "REQUEST_ASSIGNED",
          link: `/requests/${createdReq.id}`,
        }).catch((err) => {
          console.error("[sendNotification Error]:", err?.message || err);
        });
      }

      return { request: socketReq, created: true };
    } catch (err: any) {
      // If activeKey unique constraint hit (rare simultaneous duplicate), fall through to locked path
      if (err?.code !== "P2002") {
        throw err;
      }
    }
  }

  const request = await prisma.$transaction(async (tx) => {
    await lockCompany(tx, input.companyId);

    if (!input.isNewCustomer) {
      const open = await tx.request.findFirst({
        where: {
          companyId: input.companyId,
          customerId: input.customerId,
          status: { in: ["NEW", "ASSIGNED"] },
        },
      });
      if (open) {
        const updateData: Prisma.RequestUpdateInput = {};
        if (input.chatId && open.chatId !== input.chatId) {
          updateData.chat = { connect: { id: input.chatId } };
        }
        if (
          input.isFreshAttribution &&
          resolvedSource !== "WHATSAPP" &&
          open.source === "WHATSAPP"
        ) {
          updateData.source = resolvedSource;
          updateData.sourceCampaignId = input.sourceCampaignId ?? null;
          updateData.sourceCampaignName = input.sourceCampaignName ?? null;
          updateData.sourceAdId = input.sourceAdId ?? null;
          updateData.sourceAttributionType = input.sourceAttributionType ?? null;
        }
        if (Object.keys(updateData).length > 0) {
          return tx.request.update({
            where: { id: open.id },
            data: updateData,
          });
        }
        return open;
      }
    }

    // Customer has no open request: A new request will be created!
    created = true;

    let candidate: {
      id: string;
      teamId: string | null;
      sticky: boolean;
      wasWonCustomer?: boolean;
      wasOffline?: boolean;
    } | null = null;

    // 1. Returning customer / sticky routing (HIGHEST PRIORITY: even if offline or outside working hours)
    if (!input.isNewCustomer) {
      const stickyAgent = await findStickyPreviousAgent(tx, input.companyId, input.customerId);
      if (stickyAgent) {
        candidate = {
          id: stickyAgent.id,
          teamId: stickyAgent.teamId,
          sticky: true,
          wasWonCustomer: stickyAgent.wasWonCustomer,
          wasOffline: stickyAgent.availability !== "ONLINE",
        };
      }
    }

    // 2. If new customer (no sticky agent), only auto-assign immediately if within working hours
    if (!candidate) {
      const [workContext, agents, settings] = await Promise.all([
        getCompanyWorkContext(tx, input.companyId, now),
        getEligibleAgents(tx, input.companyId),
        tx.requestDistributionSettings.findUnique({
          where: { companyId: input.companyId },
        }),
      ]);

      if (workContext.isWithinWorkingHours) {
        shouldDrainAfter = true;
        const warmupCap = getWarmupQuotaCap(workContext.elapsedMinutes, false);
        const eligibleAgents = agents ?? [];
        if (eligibleAgents.length > 0) {
          const dailyCounts = await getDailyAssignedCounts(
            tx,
            input.companyId,
            eligibleAgents.map((a) => a.id),
            workContext.dayStartAt,
          );
          const defaultDailyQuota = settings?.maxOpenPerAgent ?? DEFAULT_SETTINGS.maxOpenPerAgent;

          const picked = selectNextAgent(
            eligibleAgents.map((agent) => ({
              ...agent,
              assignedToday: dailyCounts.get(agent.id) ?? 0,
              cap: getEffectiveAgentCap(agent.maxOpenRequests, defaultDailyQuota, warmupCap),
              onlineSinceMs: agent.onlineSince?.getTime() ?? Number.MAX_SAFE_INTEGER,
            })),
          );

          if (picked) {
            candidate = { id: picked.id, teamId: picked.teamId, sticky: false };
          }
        }
      }
    }

    if (candidate) {
      assignedUser = candidate;
      const deal = await tx.deal.create({
        data: {
          title: `صفقة: ${input.customerName || "عميل"}`,
          customerId: input.customerId,
          companyId: input.companyId,
          assignedToId: candidate.id,
          teamId: candidate.teamId,
          status: "IN_PROGRESS",
        },
      });

      const newRequest = await tx.request.create({
        data: {
          companyId: input.companyId,
          customerId: input.customerId,
          dealId: deal.id,
          chatId: input.chatId,
          teamId: candidate.teamId,
          assignedToId: candidate.id,
          status: "ASSIGNED",
          ...sourceFields,
          isManualPool: false,
          assignedAt: now,
          activeKey: input.customerId,
          lastMessageAt: now,
        },
      });

      await Promise.all([
        assignCustomerChat(tx, input.chatId, input.customerId, candidate.id),
        writeAssignment(
          tx,
          newRequest.id,
          candidate.id,
          "AUTO_ASSIGNED",
          undefined,
          candidate.sticky
            ? {
              sticky: true,
              wasWonCustomer: Boolean(candidate.wasWonCustomer),
              wasOffline: Boolean(candidate.wasOffline),
            }
            : undefined,
        ),
      ]);
      return newRequest;
    }

    // Otherwise, create a clean unassigned Request in the queue (dealId: null, status: NEW)
    const newRequest = await tx.request.create({
      data: {
        companyId: input.companyId,
        customerId: input.customerId,
        dealId: null,
        chatId: input.chatId,
        teamId: null,
        ...sourceFields,
        isManualPool: false,
        activeKey: input.customerId,
        lastMessageAt: now,
        status: "NEW",
        assignedToId: null,
      },
    });

    return newRequest;
  }, { timeout: 30000, maxWait: 30000 });

  let currentRecord: any = null;
  if (created && request?.id) {
    currentRecord = await prisma.request.findUnique({
      where: { id: request.id },
      include: {
        customer: {
          include: {
            attribution: true,
            deals: {
              orderBy: { createdAt: "desc" },
              take: 5,
              include: {
                assignedTo: { select: { id: true, name: true } },
              },
            },
          },
        },
        deal: true,
      },
    });
    if (currentRecord) emitCompany(input.companyId, "requestCreated", currentRecord);

    if (assignedUser) {
      const assigned = assignedUser as {
        id: string;
        teamId: string | null;
        sticky: boolean;
      };
      const payload = { request: currentRecord, assignedToId: assigned.id };
      emitUser(assigned.id, "requestAssigned", payload);
      emitCompany(input.companyId, "requestUpdated", payload);
      if (currentRecord?.chatId) {
        emitChatAssigned(input.companyId, assigned.id, {
          chatId: currentRecord.chatId,
          requestId: currentRecord.id,
          assignedToId: assigned.id,
          customerId: currentRecord.customerId,
          teamId: assigned.teamId,
        });
      }
      void sendNotification({
        userId: assigned.id,
        title: assigned.sticky ? "عميل سابق عاد للتواصل مجدداً 🎉" : "تم إسناد طلب جديد إليك",
        message: assigned.sticky
          ? `تم إسناد العميل السابق ${input.customerName || "عميل"} إليك تلقائياً وبدء صفقة جديدة معك.`
          : `تم إسناد طلب العميل ${input.customerName || "عميل"} إليك.`,
        type: assigned.sticky ? "STICKY_REQUEST_ASSIGNED" : "REQUEST_ASSIGNED",
        link: `/requests/${request.id}`,
      }).catch((err) => {
        console.error("[sendNotification Error]:", err?.message || err);
      });
    }
  }

  // Only drain queue if the request was not assigned AND we are within working hours
  if (!assignedUser && shouldDrainAfter) {
    await drainRequestQueue(input.companyId);
  }

  if (currentRecord) {
    return { request: currentRecord, created };
  }

  const finalRecord = await prisma.request.findUnique({
    where: { id: request.id },
    include: {
      customer: {
        include: {
          deals: {
            orderBy: { createdAt: "desc" },
            take: 5,
            include: {
              assignedTo: { select: { id: true, name: true } },
            },
          },
        },
      },
      deal: true,
    },
  });

  return { request: finalRecord || request, created };
}

export async function resolveChatRequestId(chatId: string): Promise<string | null> {
  try {
    const active = await prisma.request.findFirst({
      where: { chatId, status: { in: ["NEW", "ASSIGNED"] } },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    if (active?.id) return active.id;

    const latest = await prisma.request.findFirst({
      where: { chatId },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    return latest?.id ?? null;
  } catch {
    return null;
  }
}

export async function attachIncomingMessageToRequest(input: {
  companyId: string;
  customerId: string;
  chatId: string;
  customerName: string | null;
  isNewCustomer?: boolean;
  source?: string | null;
  sourceCampaignId?: string | null;
  sourceCampaignName?: string | null;
  sourceAdId?: string | null;
  sourceAttributionType?: AttributionType | null;
  isFreshAttribution?: boolean;
}) {
  const { request, created } = await createRequestForCustomer(input);
  if (!request) throw new AppError("تعذر إنشاء طلب للعميل", 500);
  if (created) {
    return {
      id: request.id,
      assignedToId: request.assignedToId ?? null,
      teamId: request.teamId ?? null,
      isNewRequest: true,
    };
  }
  const updated = await prisma.request.update({
    where: { id: request.id },
    data: { lastMessageAt: new Date() },
    select: { id: true, assignedToId: true, teamId: true },
  });
  return { ...updated, isNewRequest: false };
}

export async function listRequests(
  companyId: string | null,
  actor: Actor,
  page: number,
  limit: number,
  status?: "NEW" | "ASSIGNED" | "CLOSED",
  source?: string,
  employeeFilter?: { assignedToIds?: string[]; unassigned?: boolean },
) {
  const assigneeFilter = await buildRequestScopeFilter(actor);

  const requestedIds = employeeFilter?.assignedToIds?.filter(Boolean) ?? [];
  const wantsUnassigned = Boolean(employeeFilter?.unassigned);

  let requestedAssigneeWhere: Prisma.RequestWhereInput | null = null;
  if (requestedIds.length > 0 && wantsUnassigned) {
    requestedAssigneeWhere = {
      OR: [
        { assignedToId: { in: requestedIds } },
        { assignedToId: null },
      ],
    };
  } else if (requestedIds.length === 1) {
    requestedAssigneeWhere = { assignedToId: requestedIds[0]! };
  } else if (requestedIds.length > 1) {
    requestedAssigneeWhere = { assignedToId: { in: requestedIds } };
  } else if (wantsUnassigned) {
    requestedAssigneeWhere = { assignedToId: null };
  }

  const hasScopeFilter = Object.keys(assigneeFilter).length > 0;
  const where: Prisma.RequestWhereInput = {
    ...(companyId ? { companyId } : {}),
    ...(status ? { status } : {}),
    ...(source ? { source: source.toUpperCase() } : {}),
    ...(requestedAssigneeWhere
      ? hasScopeFilter
        ? { AND: [assigneeFilter, requestedAssigneeWhere] }
        : requestedAssigneeWhere
      : assigneeFilter),
  };
  const [requests, total] = await Promise.all([
    prisma.request.findMany({
      where,
      orderBy: [{ lastMessageAt: "desc" }, { createdAt: "desc" }],
      skip: (page - 1) * limit,
      take: limit,
      include: {
        customer: {
          include: {
            attribution: true,
          },
        },
        deal: true,
        team: { select: { id: true, name: true } },
        assignedTo: { select: { id: true, name: true, availability: true } },
        chat: { select: { id: true, channel: true } },
      },
    }),
    prisma.request.count({ where }),
  ]);
  return { requests, total, page, limit, totalPages: Math.ceil(total / limit) };
}

async function requestVisibility(companyId: string, actor: Actor): Promise<Prisma.RequestWhereInput> {
  const scopeFilter = await buildRequestScopeFilter(actor);
  return {
    companyId,
    ...scopeFilter,
  };
}

export async function getRequestById(id: string, companyId: string, actor: Actor) {
  const visibility = await requestVisibility(companyId, actor);
  const request = await prisma.request.findFirst({
    where: { id, ...visibility },
    include: {
      customer: {
        include: {
          attribution: true,
          deals: {
            orderBy: { createdAt: "desc" },
            take: 10,
            include: {
              assignedTo: { select: { id: true, name: true, email: true } },
              reviewedBy: { select: { id: true, name: true } },
            },
          },
        },
      },
      deal: true,
      team: { select: { id: true, name: true } },
      chat: { include: { messages: { orderBy: { timestamp: "asc" }, take: 100 } } },
      assignedTo: { select: { id: true, name: true, availability: true } },
      assignments: { orderBy: { createdAt: "desc" }, include: { user: { select: { id: true, name: true } } } },
      pullRequests: { orderBy: { createdAt: "desc" }, take: 20 },
    },
  });
  if (!request) throw new AppError("الطلب غير موجود", 404);
  return request;
}

export async function createManualRequest(
  input: {
    companyId: string;
    phone?: string;
    customerId?: string;
    name?: string;
    assignedToId?: string;
  },
  actor: Actor,
) {
  const now = new Date();
  const result = await prisma.$transaction(async (tx) => {
    await lockCompany(tx, input.companyId);
    let customer = input.customerId
      ? await tx.customer.findFirst({ where: { id: input.customerId, companyId: input.companyId } })
      : null;
    if (input.customerId && !customer) throw new AppError("العميل غير موجود في شركتك", 404);

    if (!customer && input.phone) {
      customer = await tx.customer.findUnique({
        where: { companyId_phone: { companyId: input.companyId, phone: input.phone } },
      });
    }
    if (!customer) {
      if (!input.phone) throw new AppError("رقم الهاتف مطلوب لإنشاء عميل جديد", 400);
      customer = await tx.customer.create({
        data: {
          companyId: input.companyId,
          phone: input.phone,
          ...(input.name ? { name: input.name } : {}),
        },
      });
    }

    const open = await tx.request.findFirst({
      where: {
        companyId: input.companyId,
        customerId: customer.id,
        status: { in: ["NEW", "ASSIGNED"] },
      },
      select: { id: true },
    });
    if (open) throw new AppError("يوجد طلب مفتوح لهذا العميل بالفعل", 409);

    let assignedUser: {
      id: string;
      name: string | null;
      teamId: string | null;
      maxOpenRequests: number | null;
    } | null = null;
    if (input.assignedToId) {
      const scopedLeadUserIds = await getScopedRequestUserIds(actor);
      if (scopedLeadUserIds !== null && !scopedLeadUserIds.includes(input.assignedToId)) {
        throw new AppError("غير مصرح لك بإسناد الطلب لموظف خارج نطاقك", 403);
      }

      assignedUser = await tx.user.findFirst({
        where: {
          AND: [
            { id: input.assignedToId },
            userCompanyFilter(input.companyId),
            { role: { permissions: { has: "RECEIVE_REQUESTS" } } },
          ],
        },
        select: { id: true, name: true, teamId: true, maxOpenRequests: true },
      });
      if (!assignedUser) {
        throw new AppError("المستخدم غير موجود في شركتك أو لا يملك صلاحية استقبال الطلبات", 403);
      }

      const [settings, workContext] = await Promise.all([
        tx.requestDistributionSettings.findUnique({
          where: { companyId: input.companyId },
        }),
        getCompanyWorkContext(tx, input.companyId, now),
      ]);
      const max = assignedUser.maxOpenRequests ?? settings?.maxOpenPerAgent ?? DEFAULT_SETTINGS.maxOpenPerAgent;
      const dailyCount = await tx.request.count({
        where: {
          companyId: input.companyId,
          assignedToId: assignedUser.id,
          assignedAt: { gte: workContext.dayStartAt },
        },
      });
      if (dailyCount >= max) {
        throw new AppError("وصل هذا المستخدم للحد الأقصى اليومي من الطلبات", 409);
      }
    }

    let chat = await tx.chat.findFirst({
      where: { customerId: customer.id },
      orderBy: { createdAt: "desc" },
    });
    if (!chat) {
      chat = await tx.chat.create({
        data: {
          customerId: customer.id,
          userId: assignedUser ? assignedUser.id : actor.id,
          ...(assignedUser ? { assignedTo: assignedUser.id } : {}),
        },
      });
    }

    let deal: any = null;
    if (assignedUser) {
      deal = await tx.deal.create({
        data: {
          title: `صفقة: ${customer.name || customer.phone || "عميل"}`,
          customerId: customer.id,
          companyId: input.companyId,
          assignedToId: assignedUser.id,
          teamId: assignedUser.teamId,
          status: "IN_PROGRESS",
        },
      });
    }

    const request = await tx.request.create({
      data: {
        companyId: input.companyId,
        customerId: customer.id,
        dealId: deal?.id ?? null,
        chatId: chat.id,
        source: "MANUAL",
        activeKey: customer.id,
        ...(assignedUser
          ? {
            teamId: assignedUser.teamId,
            assignedToId: assignedUser.id,
            status: "ASSIGNED",
            assignedAt: now,
          }
          : {}),
      },
      include: { customer: { include: { attribution: true } }, deal: true, assignedTo: true },
    });
    await tx.chat.updateMany({
      where: { id: chat.id },
      data: {
        ...(assignedUser ? { userId: assignedUser.id } : {}),
        assignedTo: assignedUser?.id ?? null,
        isArchived: false,
      },
    });
    await writeAssignment(tx, request.id, null, "MANUAL_CREATE", actor.id);
    if (assignedUser) {
      await writeAssignment(tx, request.id, assignedUser.id, "MANUAL_ASSIGNED", actor.id);
    }
    return request;
  }, { timeout: 15000, maxWait: 10000 });

  emitCompany(input.companyId, "requestCreated", result);
  if (result.assignedToId) {
    emitUser(result.assignedToId, "requestAssigned", result);
    if (result.chatId) {
      emitChatAssigned(input.companyId, result.assignedToId, {
        chatId: result.chatId,
        requestId: result.id,
        assignedToId: result.assignedToId,
        customerId: result.customerId,
      });
    }
    await sendNotification({
      userId: result.assignedToId,
      title: "تم إسناد طلب جديد إليك",
      message: `تم إسناد طلب العميل ${result.customer.name || result.customer.phone || ""} إليك.`,
      type: "REQUEST_ASSIGNED",
      link: `/requests/${result.id}`,
    });
  } else {
    await drainRequestQueue(input.companyId);
  }
  return await prisma.request.findUnique({
    where: { id: result.id },
    include: { customer: true, deal: true, assignedTo: true },
  }) ?? result;
}

export async function assignRequestManually(
  requestId: string,
  companyId: string,
  actor: Actor,
  target: string | { userId?: string; teamId?: string },
) {
  const targetUserId = typeof target === "string" ? target : target.userId;
  const targetTeamId = typeof target === "string" ? undefined : target.teamId;

  if (!targetUserId && !targetTeamId) {
    throw new AppError("يجب تحديد موظف أو فريق لإسناد الطلب", 400);
  }

  // Case 1: Assign to a Team (Manager / Admin OR authorized Department Head routes request to a Team -> Team Leader assigns to member)
  if (targetTeamId && !targetUserId) {
    const scopedLeadUserIds = await getScopedRequestUserIds(actor);
    const headCanManageAll =
      scopedLeadUserIds !== null ? await canHeadManageAllRequests(prisma, actor) : false;
    if (scopedLeadUserIds !== null && !headCanManageAll) {
      throw new AppError("فقط مدير الشركة أو رئيس القسم المخوّل يمكنه توجيه الطلبات إلى فريق", 403);
    }

    const { request, team } = await prisma.$transaction(async (tx) => {
      await lockCompany(tx, companyId);
      const current = await tx.request.findFirst({
        where: {
          id: requestId,
          companyId,
          status: "NEW",
          assignedToId: null,
        },
      });
      if (!current) {
        throw new AppError("الطلب غير موجود أو مسند بالفعل (قم بفك الإسناد أولاً)", 404);
      }

      if (headCanManageAll) {
        const scopedTeamIds = await getScopedTeamIds(tx, actor);
        if (current.teamId && !scopedTeamIds?.includes(current.teamId)) {
          throw new AppError("غير مصرح لك بتوجيه طلب خارج نطاق قسمك", 403);
        }
        if (!scopedTeamIds?.includes(targetTeamId)) {
          throw new AppError("غير مصرح لك بتوجيه الطلب لفريق خارج قسمك", 403);
        }
      }

      const foundTeam = await tx.team.findFirst({
        where: {
          id: targetTeamId,
          department: { companyId },
        },
        select: { id: true, name: true, leaderId: true },
      });
      if (!foundTeam) {
        throw new AppError("الفريق المحدد غير موجود في شركتك", 404);
      }

      const updated = await tx.request.update({
        where: { id: current.id },
        data: {
          teamId: foundTeam.id,
          isManualPool: true,
        },
        include: {
          customer: true,
          deal: true,
          team: { select: { id: true, name: true } },
        },
      });

      await writeAssignment(tx, current.id, null, "ASSIGNED_TO_TEAM", actor.id, {
        teamId: foundTeam.id,
        teamName: foundTeam.name,
      });

      return { request: updated, team: foundTeam };
    }, { timeout: 15000, maxWait: 10000 });

    const payload = { request, teamId: team.id };
    emitCompany(companyId, "requestUpdated", payload);
    if (team.leaderId) {
      emitUser(team.leaderId, "requestAssignedToTeam", payload);
      await sendNotification({
        userId: team.leaderId,
        title: "تم توجيه طلب جديد لفريقك",
        message: `تم توجيه طلب العميل ${request.customer?.name || request.customer?.phone || ""} لفريق ${team.name} لتوزيعه على أحد الأعضاء.`,
        type: "REQUEST_ASSIGNED_TO_TEAM",
        link: `/requests/${request.id}`,
      });
    }
    return request;
  }

  // Case 2: Assign directly to a User (Manager directly OR Team Leader/HOD from their team pool)
  const resolvedUserId = targetUserId!;
  const request = await prisma.$transaction(async (tx) => {
    await lockCompany(tx, companyId);
    const current = await tx.request.findFirst({
      where: {
        id: requestId,
        companyId,
        status: { in: ["NEW", "ASSIGNED"] },
      },
    });
    if (!current) throw new AppError("الطلب غير موجود أو لا يمكن إسناده", 404);

    const scopedLeadUserIds = await getScopedRequestUserIds(actor);
    if (scopedLeadUserIds !== null) {
      const [scopedTeamIds, headCanManageAll] = await Promise.all([
        getScopedTeamIds(tx, actor),
        canHeadManageAllRequests(tx, actor),
      ]);
      const isWithinCompanyPool = Boolean(
        headCanManageAll &&
        current.status === "NEW" &&
        !current.assignedToId &&
        !current.teamId,
      );
      const isWithinTeamPool = Boolean(
        current.status === "NEW" &&
        !current.assignedToId &&
        current.teamId &&
        scopedTeamIds?.includes(current.teamId),
      );
      const isWithinUserScope = Boolean(
        current.assignedToId && scopedLeadUserIds.includes(current.assignedToId),
      );
      if (!isWithinCompanyPool && !isWithinTeamPool && !isWithinUserScope) {
        throw new AppError("غير مصرح لك بإسناد طلب خارج نطاق فريقك أو قسمك", 403);
      }
      if (!scopedLeadUserIds.includes(resolvedUserId)) {
        throw new AppError("غير مصرح لك بإسناد الطلب لموظف خارج نطاقك", 403);
      }
    }

    const targetUser = await tx.user.findFirst({
      where: {
        AND: [{ id: resolvedUserId }, userCompanyFilter(companyId)],
        role: { permissions: { has: "RECEIVE_REQUESTS" } },
      },
      select: { id: true, teamId: true },
    });
    if (!targetUser) {
      throw new AppError("المستخدم المحدد غير مؤهل لاستقبال الطلبات في شركتك", 400);
    }

    const assignedAt = new Date();
    let dealId = current.dealId;
    if (!dealId) {
      const customer = await tx.customer.findUnique({
        where: { id: current.customerId },
        select: { name: true, phone: true },
      });
      const deal = await tx.deal.create({
        data: {
          title: `صفقة: ${customer?.name || customer?.phone || "عميل"}`,
          customerId: current.customerId,
          companyId,
          assignedToId: targetUser.id,
          teamId: targetUser.teamId,
          status: "IN_PROGRESS",
        },
      });
      dealId = deal.id;
    } else {
      await tx.deal.update({
        where: { id: dealId },
        data: { assignedToId: targetUser.id, teamId: targetUser.teamId, status: "IN_PROGRESS" },
      });
    }

    await assignCustomerChat(tx, current.chatId, current.customerId, targetUser.id);
    await writeAssignment(tx, current.id, targetUser.id, "MANUAL_ASSIGNED", actor.id);
    return tx.request.update({
      where: { id: current.id },
      data: {
        dealId,
        teamId: targetUser.teamId ?? current.teamId,
        isManualPool: false,
        assignedToId: targetUser.id,
        status: "ASSIGNED",
        assignedAt,
      },
      include: { customer: true, deal: true, team: { select: { id: true, name: true } } },
    });
  }, { timeout: 15000, maxWait: 10000 });

  const payload = { request, assignedToId: resolvedUserId };
  emitUser(resolvedUserId, "requestAssigned", payload);
  emitCompany(companyId, "requestUpdated", payload);
  if (request.chatId) {
    emitChatAssigned(companyId, resolvedUserId, {
      chatId: request.chatId,
      requestId: request.id,
      assignedToId: resolvedUserId,
      customerId: request.customerId,
    });
  }
  await sendNotification({
    userId: resolvedUserId,
    title: "تم إسناد طلب جديد إليك",
    message: `تم إسناد طلب العميل ${request.customer.name || request.customer.phone || ""} إليك.`,
    type: "REQUEST_ASSIGNED",
    link: `/requests/${request.id}`,
  });
  return request;
}

export async function unassignRequest(
  requestId: string,
  companyId: string,
  actor: Actor,
  options: { clearTeam?: boolean } = {},
) {
  const { request, previousAssignedToId } = await prisma.$transaction(async (tx) => {
    await lockCompany(tx, companyId);
    const current = await tx.request.findFirst({
      where: {
        id: requestId,
        companyId,
        status: "ASSIGNED",
      },
    });
    if (!current) {
      throw new AppError("الطلب غير موجود أو غير مسند حالياً", 404);
    }

    const scopedLeadUserIds = await getScopedRequestUserIds(actor);
    if (scopedLeadUserIds !== null) {
      if (!current.assignedToId || !scopedLeadUserIds.includes(current.assignedToId)) {
        throw new AppError("غير مصرح لك بفك إسناد طلب خارج نطاق فريقك أو قسمك", 403);
      }
    }

    const prevAssignee = current.assignedToId;
    let nextTeamId: string | null = current.teamId ?? null;
    if (scopedLeadUserIds === null) {
      // Keep the request in its team pool by default so the team can redistribute it;
      // only clear teamId when clearTeam === true is explicitly requested.
      nextTeamId = options.clearTeam === true ? null : current.teamId ?? null;
    } else if (actor.role?.name === Roles.TEAM_LEADER) {
      // Team Leader unassigning: keep inside their team pool so they can reassign to another team member
      nextTeamId = current.teamId ?? actor.ledTeam?.id ?? actor.teamId ?? null;
    }

    if (current.dealId) {
      await tx.deal.update({
        where: { id: current.dealId },
        data: { assignedToId: null, teamId: nextTeamId, status: "NEW" },
      });
    }

    await tx.chat.updateMany({
      where: current.chatId ? { id: current.chatId } : { customerId: current.customerId },
      data: { assignedTo: null, assignedAt: null },
    });

    const updated = await tx.request.update({
      where: { id: current.id },
      data: {
        status: "NEW",
        assignedToId: null,
        assignedAt: null,
        teamId: nextTeamId,
        isManualPool: true,
      },
      include: {
        customer: true,
        deal: true,
        team: { select: { id: true, name: true } },
      },
    });

    await writeAssignment(tx, current.id, prevAssignee, "UNASSIGNED", actor.id, {
      previousAssignedToId: prevAssignee,
      nextTeamId,
    });

    return { request: updated, previousAssignedToId: prevAssignee };
  }, { timeout: 15000, maxWait: 10000 });

  const payload = { request, previousAssignedToId };
  emitCompany(companyId, "requestUnassigned", payload);
  emitCompany(companyId, "requestUpdated", payload);
  if (previousAssignedToId) {
    emitUser(previousAssignedToId, "requestUnassigned", payload);
    await sendNotification({
      userId: previousAssignedToId,
      title: "تم فك إسناد طلب منك",
      message: `تم فك إسناد طلب العميل ${request.customer?.name || request.customer?.phone || ""} عنك.`,
      type: "REQUEST_UNASSIGNED",
      link: `/requests/${request.id}`,
    });
  }

  return request;
}

export async function closeRequest(requestId: string, companyId: string, actor: Actor) {
  const existing = await prisma.request.findFirst({
    where: {
      id: requestId,
      companyId,
      assignedToId: actor.id,
      status: { in: ["NEW", "ASSIGNED"] },
    },
  });
  if (!existing) throw new AppError("الطلب غير موجود أو لا يمكن إغلاقه", 404);
  const request = await prisma.$transaction(async (tx) => {
    await lockCompany(tx, companyId);
    const closed = await tx.request.update({
      where: { id: existing.id },
      data: { status: "CLOSED", activeKey: null, closedAt: new Date() },
    });
    if (existing.dealId) {
      const currentDeal = await tx.deal.findUnique({
        where: { id: existing.dealId },
        select: { status: true },
      });
      if (currentDeal && currentDeal.status !== "WON") {
        await tx.deal.update({
          where: { id: existing.dealId },
          data: { status: "LOST" },
        });
      }
    }
    const openDealCount = await tx.deal.count({
      where: {
        customerId: existing.customerId,
        ...(existing.dealId ? { id: { not: existing.dealId } } : {}),
        status: { notIn: ["WON", "LOST", "PENDING_LOSS_APPROVAL"] },
      },
    });
    if (openDealCount === 0) {
      await tx.chat.updateMany({
        where: existing.chatId
          ? { id: existing.chatId }
          : { customerId: existing.customerId },
        data: { isArchived: true },
      });
    }
    await writeAssignment(tx, existing.id, existing.assignedToId, "CLOSED", actor.id);
    return closed;
  }, { timeout: 15000, maxWait: 10000 });
  emitCompany(companyId, "requestClosed", request);
  await drainRequestQueue(companyId);
  return request;
}

/**
 * Marks an inactive IN_PROGRESS deal as LOST and closes its open request (freeing activeKey,
 * so the customer's next message opens a new request). Runs under the company lock and
 * re-checks inactivity there, so a customer message racing the scheduler wins.
 * Returns false when the deal is no longer eligible.
 */
export async function autoLoseInactiveDeal(input: {
  companyId: string;
  dealId: string;
  requestId: string;
  inactiveSince: Date; // activity at or after this instant cancels the auto-loss
  lossReason: string;
  now?: Date;
}): Promise<boolean> {
  const now = input.now ?? new Date();
  const closed = await prisma.$transaction(async (tx) => {
    await lockCompany(tx, input.companyId);

    const [deal, request] = await Promise.all([
      tx.deal.findUnique({
        where: { id: input.dealId },
        select: { status: true, updatedAt: true, customerId: true },
      }),
      tx.request.findFirst({
        where: {
          id: input.requestId,
          companyId: input.companyId,
          dealId: input.dealId,
          status: { in: ["NEW", "ASSIGNED"] },
        },
      }),
    ]);
    if (!deal || deal.status !== "IN_PROGRESS" || !request) return null;

    const lastMessage = request.chatId
      ? await tx.message.findFirst({
          where: { chatId: request.chatId, isInternal: false },
          orderBy: { createdAt: "desc" },
          select: { createdAt: true },
        })
      : null;
    const activityTimes = [
      deal.updatedAt,
      request.assignedAt,
      request.lastMessageAt,
      lastMessage?.createdAt,
    ].filter((d): d is Date => d instanceof Date);
    if (activityTimes.some((d) => d >= input.inactiveSince)) return null;

    await tx.deal.update({
      where: { id: input.dealId },
      data: { status: "LOST", lossReason: input.lossReason, reviewedAt: now },
    });
    const closedRequest = await tx.request.update({
      where: { id: request.id },
      data: { status: "CLOSED", activeKey: null, closedAt: now },
    });

    const openDealCount = await tx.deal.count({
      where: {
        customerId: deal.customerId,
        id: { not: input.dealId },
        status: { notIn: ["WON", "LOST", "PENDING_LOSS_APPROVAL"] },
      },
    });
    if (openDealCount === 0) {
      await tx.chat.updateMany({
        where: request.chatId ? { id: request.chatId } : { customerId: deal.customerId },
        data: { isArchived: true },
      });
    }
    await writeAssignment(tx, request.id, request.assignedToId, "CLOSED", undefined, {
      auto: true,
      reason: "DEAL_INACTIVE",
    });
    return closedRequest;
  }, { timeout: 15000, maxWait: 10000 });

  if (!closed) return false;
  emitCompany(input.companyId, "requestClosed", closed);
  await drainRequestQueue(input.companyId);
  return true;
}

export async function createPullRequest(
  companyId: string,
  actor: Actor,
  reason?: string,
) {
  const { pull, isOutOfHours, requesterTeamLeaderId } = await prisma.$transaction(async (tx) => {
    await lockCompany(tx, companyId);
    const requester = await tx.user.findFirst({
      where: {
        AND: [
          { id: actor.id },
          userCompanyFilter(companyId),
          { availability: "ONLINE" },
          { role: { permissions: { has: "RECEIVE_REQUESTS" } } },
        ],
      },
      select: {
        id: true,
        team: { select: { leaderId: true } },
      },
    });
    if (!requester) {
      throw new AppError("يجب أن تكون متصلاً ومخولاً لاستقبال الطلبات", 403);
    }

    const existing = await tx.pullRequest.findFirst({
      where: { requesterId: actor.id, status: "PENDING" },
    });
    if (existing) throw new AppError("لديك طلب للحصول على طلب قيد المراجعة بالفعل", 409);

    const workContext = await getCompanyWorkContext(tx, companyId);
    const outOfHours = !workContext.isWithinWorkingHours;

    const createdPull = await tx.pullRequest.create({
      data: {
        companyId,
        requesterId: requester.id,
        isOutOfHours: outOfHours,
        pendingKey: `pull:${requester.id}`,
        ...(reason ? { reason } : {}),
      },
    });

    return {
      pull: createdPull,
      isOutOfHours: outOfHours,
      requesterTeamLeaderId: requester.team?.leaderId ?? null,
    };
  });

  const payload = { pull, isOutOfHours };
  const reviewers = await prisma.user.findMany({
    where: {
      ...userCompanyFilter(companyId),
      role: { permissions: { has: "ASSIGN_REQUESTS" } },
    },
    select: { id: true },
  });

  const reviewerIds = new Set(reviewers.map((r) => r.id));
  if (requesterTeamLeaderId && requesterTeamLeaderId !== actor.id) {
    reviewerIds.add(requesterTeamLeaderId);
  }
  reviewerIds.delete(actor.id);

  emitCompany(companyId, "pullRequestCreated", payload);
  await Promise.all(
    Array.from(reviewerIds).map((reviewerId) => sendNotification({
      userId: reviewerId,
      title: isOutOfHours
        ? "طلب الحصول على طلب خارج مواعيد الدوام"
        : "طلب الحصول على طلب جديد",
      message: isOutOfHours
        ? `طلب ${actor.name || "مستخدم"} إسناد طلب جديد إليه خارج مواعيد العمل الرسمية.`
        : `طلب ${actor.name || "مستخدم"} إسناد طلب جديد إليه.`,
      type: isOutOfHours ? "OUT_OF_HOURS_PULL_REQUEST" : "PULL_REQUEST",
      link: "/requests",
    })),
  );
  return pull;
}

export async function resolvePullRequest(
  pullRequestId: string,
  companyId: string,
  actor: Actor,
  decision: "APPROVED" | "REJECTED",
  overrideLimit = false,
) {
  if (overrideLimit && !actor.role?.permissions.includes("ASSIGN_REQUESTS")) {
    throw new AppError("لا تملك صلاحية تجاوز الحد الأقصى للطلبات", 403);
  }

  const now = new Date();
  const result = await prisma.$transaction(async (tx) => {
    await lockCompany(tx, companyId);
    const pull = await tx.pullRequest.findFirst({
      where: { id: pullRequestId, companyId, status: "PENDING" },
    });
    if (!pull) throw new AppError("طلب الحصول على طلب غير موجود أو تمت معالجته", 404);

    const scopedLeadUserIds = await getScopedRequestUserIds(actor);
    if (scopedLeadUserIds !== null) {
      if (!scopedLeadUserIds.includes(pull.requesterId)) {
        throw new AppError("غير مصرح لك بمراجعة طلبات موظف خارج نطاقك", 403);
      }
    } else if (
      !actor.role?.permissions.includes("ASSIGN_REQUESTS") &&
      actor.role?.permissions.includes("REVIEW_USERS")
    ) {
      const reviewableUserIds = await getReviewableUserIds(actor);
      if (!reviewableUserIds.includes(pull.requesterId)) {
        throw new AppError("غير مصرح لك بمراجعة طلبات هذا الموظف", 403);
      }
    }

    if (decision === "APPROVED" && pull.requesterId === actor.id) {
      throw new AppError("A requester cannot approve their own pull request", 403);
    }

    let assignedRequest: Prisma.RequestGetPayload<{ include: { customer: true; deal: true } }> | null = null;
    if (decision === "APPROVED") {
      const requester = await tx.user.findFirst({
        where: {
          AND: [
            { id: pull.requesterId },
            userCompanyFilter(companyId),
            { availability: "ONLINE" },
            { role: { permissions: { has: "RECEIVE_REQUESTS" } } },
          ],
        },
        select: { id: true, teamId: true, maxOpenRequests: true },
      });
      if (!requester) throw new AppError("مقدم الطلب غير متصل أو غير مخول لاستقبال الطلبات", 409);

      const [scopedTeamIds, headCanManageAll] = await Promise.all([
        getScopedTeamIds(tx, actor),
        canHeadManageAllRequests(tx, actor),
      ]);
      const teamPoolFilter: Prisma.RequestWhereInput =
        scopedTeamIds === null
          ? {}
          : headCanManageAll
            ? scopedTeamIds.length > 0
              ? { OR: [{ teamId: { in: scopedTeamIds } }, { teamId: null }] }
              : { teamId: null }
            : { teamId: { in: scopedTeamIds } };
      const queuedRequest = await tx.request.findFirst({
        where: {
          companyId,
          status: "NEW",
          assignedToId: null,
          ...teamPoolFilter,
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      if (!queuedRequest) throw new AppError("لا توجد طلبات في الانتظار", 409);

      const [settings, workContext] = await Promise.all([
        tx.requestDistributionSettings.findUnique({ where: { companyId } }),
        getCompanyWorkContext(tx, companyId, now),
      ]);
      const dailyLimit =
        requester.maxOpenRequests ?? settings?.maxOpenPerAgent ?? DEFAULT_SETTINGS.maxOpenPerAgent;
      const currentDailyCount = await tx.request.count({
        where: {
          companyId,
          assignedToId: requester.id,
          assignedAt: { gte: workContext.dayStartAt },
        },
      });
      if (!overrideLimit && currentDailyCount >= dailyLimit) {
        throw new AppError("وصل مقدم الطلب إلى الحد الأقصى اليومي للطلبات", 409);
      }

      let dealId = queuedRequest.dealId;
      if (!dealId) {
        const customer = await tx.customer.findUnique({
          where: { id: queuedRequest.customerId },
          select: { name: true, phone: true },
        });
        const deal = await tx.deal.create({
          data: {
            title: `صفقة: ${customer?.name || customer?.phone || "عميل"}`,
            customerId: queuedRequest.customerId,
            companyId,
            assignedToId: requester.id,
            teamId: requester.teamId,
            status: "IN_PROGRESS",
          },
        });
        dealId = deal.id;
      } else {
        await tx.deal.update({
          where: { id: dealId },
          data: { assignedToId: requester.id, teamId: requester.teamId, status: "IN_PROGRESS" },
        });
      }

      await assignCustomerChat(tx, queuedRequest.chatId, queuedRequest.customerId, requester.id);
      await writeAssignment(
        tx,
        queuedRequest.id,
        requester.id,
        "PULL_APPROVED",
        actor.id,
        overrideLimit || pull.isOutOfHours
          ? {
            ...(overrideLimit ? { overrideLimit: true } : {}),
            ...(pull.isOutOfHours ? { isOutOfHours: true } : {}),
          }
          : undefined,
      );
      assignedRequest = await tx.request.update({
        where: { id: queuedRequest.id },
        data: {
          dealId,
          teamId: requester.teamId,
          isManualPool: false,
          status: "ASSIGNED",
          assignedToId: requester.id,
          assignedAt: now,
        },
        include: { customer: true, deal: true },
      });
    }

    const updatedPull = await tx.pullRequest.update({
      where: { id: pull.id },
      data: {
        status: decision,
        pendingKey: null,
        reviewerId: actor.id,
        resolvedAt: now,
      },
    });
    return { pull: updatedPull, request: assignedRequest };
  }, { timeout: 15000, maxWait: 10000 });

  const event = decision === "APPROVED" ? "pullRequestApproved" : "pullRequestRejected";
  emitCompany(companyId, event, result);
  emitUser(result.pull.requesterId, event, result);
  if (decision === "APPROVED" && result.request?.chatId) {
    emitChatAssigned(companyId, result.pull.requesterId, {
      chatId: result.request.chatId,
      requestId: result.request.id,
      assignedToId: result.pull.requesterId,
      customerId: result.request.customerId,
    });
  }
  await sendNotification({
    userId: result.pull.requesterId,
    title: decision === "APPROVED" ? "تمت الموافقة على طلبك" : "تم رفض طلبك",
    message: decision === "APPROVED" ? "تم إسناد طلب جديد إليك." : "تم رفض طلب الحصول على طلب جديد.",
    type: event.toUpperCase(),
    link: result.request ? `/requests/${result.request.id}` : "/requests",
  });
  return result.pull;
}

export async function updateDistributionSettings(
  companyId: string,
  input: { [K in keyof typeof DEFAULT_SETTINGS]?: number | undefined },
) {
  const values: Partial<typeof DEFAULT_SETTINGS> = {};
  for (const key of Object.keys(DEFAULT_SETTINGS) as Array<keyof typeof DEFAULT_SETTINGS>) {
    const value = input[key];
    if (value !== undefined) values[key] = value;
  }
  const settings = await prisma.$transaction(async (tx) => {
    await lockCompany(tx, companyId);
    const current = await tx.requestDistributionSettings.findUnique({ where: { companyId } });
    const merged = { ...DEFAULT_SETTINGS, ...current, ...values };
    if (merged.autoLoseAfterDays > 0 && merged.autoLoseWarningDays >= merged.autoLoseAfterDays) {
      throw new AppError("مدة التنبيه يجب أن تكون أقل من مدة الإغلاق التلقائي للصفقة", 400);
    }
    if (
      merged.autoApprovePendingAfterDays > 0 &&
      merged.autoLoseWarningDays >= merged.autoApprovePendingAfterDays
    ) {
      throw new AppError("مدة التنبيه يجب أن تكون أقل من مدة الاعتماد التلقائي للطلبات المعلقة", 400);
    }
    return tx.requestDistributionSettings.upsert({
      where: { companyId },
      create: { companyId, ...DEFAULT_SETTINGS, ...values },
      update: values,
    });
  });
  invalidateCompanyAllocatorCache(companyId);
  emitCompany(companyId, "requestDistributionSettingsUpdated", settings);
  await drainRequestQueue(companyId);
  return settings;
}

export async function updateAgentRequestLimit(
  companyId: string,
  targetUserId: string,
  maxOpenRequests: number | null,
) {
  const updated = await prisma.$transaction(async (tx) => {
    await lockCompany(tx, companyId);
    const user = await tx.user.findFirst({
      where: {
        AND: [{ id: targetUserId }, userCompanyFilter(companyId)],
      },
      select: { id: true },
    });
    if (!user) {
      throw new AppError("المستخدم غير موجود في شركتك", 404);
    }

    return tx.user.update({
      where: { id: user.id },
      data: { maxOpenRequests },
      select: {
        id: true,
        name: true,
        email: true,
        maxOpenRequests: true,
      },
    });
  });

  invalidateCompanyAllocatorCache(companyId);
  emitCompany(companyId, "agentRequestLimitUpdated", updated);
  await drainRequestQueue(companyId);
  return updated;
}

export async function updateAvailability(
  userId: string,
  availability: "ONLINE" | "BUSY" | "OFFLINE",
) {
  const result = await prisma.$transaction(async (tx) => {
    let current = await tx.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        companyId: true,
        availability: true,
        onlineSince: true,
        lastOfflineAt: true,
        role: { select: { permissions: true } },
      },
    });
    if (!current) throw new AppError("المستخدم غير موجود", 404);
    const initialCompanyId = await getEffectiveUserCompanyId(tx, userId, current.companyId);
    if (initialCompanyId) await lockCompany(tx, initialCompanyId);
    current = await tx.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        companyId: true,
        availability: true,
        onlineSince: true,
        lastOfflineAt: true,
        role: { select: { permissions: true } },
      },
    });
    if (!current) throw new AppError("المستخدم غير موجود", 404);
    const effectiveCompanyId = await getEffectiveUserCompanyId(tx, userId, current.companyId);
    if (effectiveCompanyId && effectiveCompanyId !== initialCompanyId) {
      await lockCompany(tx, effectiveCompanyId);
    }
    const now = new Date();
    const receivesRequests = current.role?.permissions.includes("RECEIVE_REQUESTS") ?? false;
    const onlineSince = receivesRequests
      ? availability === "ONLINE"
        ? current.availability === "ONLINE" && current.onlineSince
          ? current.onlineSince
          : now
        : current.onlineSince
      : current.onlineSince;
    const lastOfflineAt = receivesRequests && availability === "OFFLINE" && current.availability !== "OFFLINE"
      ? now
      : current.lastOfflineAt;
    const updated = await tx.user.update({
      where: { id: userId },
      data: { availability, onlineSince, lastOfflineAt },
      select: { id: true, companyId: true, availability: true, onlineSince: true, lastOfflineAt: true },
    });
    return { current, updated, companyId: effectiveCompanyId };
  }, { timeout: 15000, maxWait: 10000 });
  if (result.companyId) {
    invalidateCompanyAllocatorCache(result.companyId);
  }
  invalidateAuthUserCache(userId);
  if (result.current.availability !== availability) {
    const payload = {
      userId,
      availability,
      onlineSince: result.updated.onlineSince,
      lastOfflineAt: result.updated.lastOfflineAt,
      companyId: result.companyId,
    };
    emitUser(userId, "availabilityChanged", payload);
    if (result.companyId) emitCompany(result.companyId, "availabilityChanged", payload);
    if (result.companyId) {
      await drainRequestQueue(result.companyId);
    }
  } else if (availability === "ONLINE" && result.companyId) {
    await drainRequestQueue(result.companyId);
  }
  return result.updated;
}

/**
 * Automatically switches any non-OFFLINE employees to OFFLINE once their company
 * is outside its configured working hours, and broadcasts real-time socket updates.
 */
export async function enforceWorkingHoursOffline(now = new Date()): Promise<number> {
  const companies = await prisma.company.findMany({
    where: {
      workingHours: { some: {} },
      employees: { some: { availability: { not: "OFFLINE" } } },
    },
    select: {
      id: true,
      timezone: true,
      workingHours: {
        orderBy: { dayOfWeek: "asc" },
        select: {
          dayOfWeek: true,
          isWorkingDay: true,
          startTime: true,
          endTime: true,
        },
      },
      employees: {
        where: { availability: { not: "OFFLINE" } },
        select: {
          id: true,
          onlineSince: true,
          lastOfflineAt: true,
          role: { select: { permissions: true } },
        },
      },
    },
  });

  let switchedCount = 0;

  for (const company of companies) {
    if (!company.employees.length) continue;

    const workWindow = evaluateWorkingHours(
      company.workingHours,
      company.timezone || DEFAULT_COMPANY_TIMEZONE,
      now,
    );
    if (!workWindow.configured || workWindow.isWithinWorkingHours) continue;

    // Preserve employees who manually switched ONLINE after the last shift ended
    // (e.g. remote employees in other timezones waiting for manual auto-distribute).
    const lastShiftEndAt = getLastShiftEndAt(
      company.workingHours,
      company.timezone || DEFAULT_COMPANY_TIMEZONE,
      now,
    );

    const employeesToSwitchOffline = company.employees.filter((emp) => {
      if (!emp.onlineSince) return true;
      if (!lastShiftEndAt) return false;
      return emp.onlineSince.getTime() < lastShiftEndAt.getTime();
    });
    if (!employeesToSwitchOffline.length) continue;

    const requestReceiverIds: string[] = [];
    const otherUserIds: string[] = [];

    for (const emp of employeesToSwitchOffline) {
      if (emp.role?.permissions.includes("RECEIVE_REQUESTS")) {
        requestReceiverIds.push(emp.id);
      } else {
        otherUserIds.push(emp.id);
      }
    }

    if (requestReceiverIds.length > 0) {
      await prisma.user.updateMany({
        where: { id: { in: requestReceiverIds }, availability: { not: "OFFLINE" } },
        data: { availability: "OFFLINE", lastOfflineAt: now },
      });
    }
    if (otherUserIds.length > 0) {
      await prisma.user.updateMany({
        where: { id: { in: otherUserIds }, availability: { not: "OFFLINE" } },
        data: { availability: "OFFLINE" },
      });
    }

    invalidateCompanyAllocatorCache(company.id);

    for (const emp of employeesToSwitchOffline) {
      invalidateAuthUserCache(emp.id);
      const isReceiver = emp.role?.permissions.includes("RECEIVE_REQUESTS") ?? false;
      const payload = {
        userId: emp.id,
        availability: "OFFLINE" as const,
        onlineSince: emp.onlineSince,
        lastOfflineAt: isReceiver ? now : emp.lastOfflineAt,
        companyId: company.id,
        reason: "OUTSIDE_WORKING_HOURS",
      };
      emitUser(emp.id, "availabilityChanged", payload);
      emitCompany(company.id, "availabilityChanged", payload);
    }

    switchedCount += employeesToSwitchOffline.length;
  }

  return switchedCount;
}

export async function drainPendingQueues() {
  const pending = await prisma.request.findMany({
    where: {
      status: "NEW",
      assignedToId: null,
      teamId: null,
      isManualPool: false,
    },
    select: { companyId: true },
    distinct: ["companyId"],
  });
  await Promise.all(pending.map(({ companyId }) => drainRequestQueue(companyId)));
}

export function startRequestQueueScheduler() {
  let missingSchemaWarningShown = false;
  let schemaVerified = false;
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void (async () => {
      if (!schemaVerified) {
        const [schema] = await prisma.$queryRaw<Array<{ requestTableExists: boolean }>>`
          SELECT to_regclass('public."Request"') IS NOT NULL AS "requestTableExists"
        `;
        if (!schema?.requestTableExists) {
          if (!missingSchemaWarningShown) {
            console.warn(
              "[Request queue scheduler] Request tables are missing; apply the Prisma migrations to enable queue draining.",
            );
            missingSchemaWarningShown = true;
          }
          return;
        }
        schemaVerified = true;
        missingSchemaWarningShown = false;
      }

      await enforceWorkingHoursOffline();
      await drainPendingQueues();
    })()
      .catch((error: unknown) => {
        console.error("[Request queue scheduler] Failed to drain pending requests:", error);
      })
      .finally(() => {
        running = false;
      });
  }, 30_000);
  timer.unref();
  return timer;
}
