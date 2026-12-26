import { prisma } from "../../lib/prisma.js";
import { sendPurchaseEvent, sendQualifiedLeadEvent } from "../../services/facebook/facebook.attribution.js";
import { sendTikTokPurchaseEvent } from "../../services/tiktok/tiktok.purchase.js";
import { AppError } from "../../utils/appError.js";
import { DEAL_STATUS, Permissions, type DealStatusType, type Permission } from "../../constants/permissions.js";
import { Roles } from "../../constants/roles.js";
import {
  getCompanyManagerIds,
  notifyCompanyManager,
  sendNotification,
} from "../../services/notification.service.js";
import { getReviewableUserIds } from "../../utils/scope.js";
import { expandRolePermissions } from "../../lib/authCache.js";
import { DEFAULT_COMPANY_TIMEZONE, isValidTimezone } from "../../utils/workingHours.js";

const SUBMISSION_ACTIONS = ["PROPOSAL_SUBMITTED", "CONFIRMATION_PROPOSAL_SUBMITTED", "QUALIFIED_NOT_INTERESTED"] as const;

async function getLatestSubmissionActivity(dealId: string) {
  return prisma.dealActivity.findFirst({
    where: {
      dealId,
      action: { in: [...SUBMISSION_ACTIONS] },
    },
    orderBy: { createdAt: "desc" },
    select: { userId: true, action: true },
  });
}

function computeDealActionFlags(
  deal: { status?: string | null; assignedToId?: string | null },
  user: any,
  lastSubmitterId?: string | null,
) {
  const isAdmin = user?.role?.name === Roles.ADMIN;
  const permissions = new Set<Permission>(
    expandRolePermissions((user?.role?.permissions ?? []) as Permission[]),
  );
  const isPendingClosing = deal.status === DEAL_STATUS.PENDING_APPROVAL;
  const isPendingConfirmation = deal.status === DEAL_STATUS.PENDING_CONFIRMATION;
  const isPendingLoss = deal.status === DEAL_STATUS.PENDING_LOSS_APPROVAL;
  const isPending = isPendingClosing || isPendingConfirmation || isPendingLoss;
  const isOwnSubmission =
    Boolean(user?.id) &&
    (deal.assignedToId === user.id || (Boolean(lastSubmitterId) && lastSubmitterId === user.id));

  const hasReviewPermission =
    isPending &&
    (permissions.has(Permissions.MANAGE_DEALS_STATUS) ||
      (isPendingClosing
        ? permissions.has(Permissions.APPROVE_DEAL_CLOSING) ||
          permissions.has(Permissions.REJECT_DEAL_CLOSING)
        : isPendingConfirmation
          ? permissions.has(Permissions.MANAGE_DEAL_CONFIRMATION)
          : isPendingLoss
            ? permissions.has(Permissions.APPROVE_CUSTOMER_LOSS) ||
              permissions.has(Permissions.REJECT_CUSTOMER_LOSS)
            : false));

  return {
    submittedById: lastSubmitterId ?? deal.assignedToId ?? null,
    canReview: isPending && hasReviewPermission && (isAdmin || !isOwnSubmission),
    canWithdraw: isPending && (isAdmin || isOwnSubmission),
  };
}

async function assertDealInScope(
  deal: { id: string; companyId?: string | null; teamId?: string | null; assignedToId?: string | null },
  user: any,
) {
  const roleName = user?.role?.name;
  if (roleName === Roles.ADMIN) return;

  const actorCompanyId = user?.companyId || user?.managedCompany?.id || null;
  if (actorCompanyId && deal.companyId && deal.companyId !== actorCompanyId) {
    throw new AppError("غير مصرح لك بالوصول لصفقة لا تنتمي لشركتك", 403);
  }

  if (roleName === Roles.MANAGER) return;

  if (roleName === Roles.HEAD_OF_DEPARTMENT) {
    const deptId = user?.headedDepartment?.id || user?.departmentId || null;
    if (deal.assignedToId === user?.id) return;
    if (deptId && deal.teamId) {
      const team = await prisma.team.findUnique({ where: { id: deal.teamId }, select: { departmentId: true } });
      if (team?.departmentId === deptId) return;
    }
    const reviewableUserIds = await getReviewableUserIds(user);
    if (deal.assignedToId && reviewableUserIds.includes(deal.assignedToId)) return;
    throw new AppError("غير مصرح لك بالوصول لصفقة خارج قسمك", 403);
  }

  if (roleName === Roles.TEAM_LEADER) {
    const leaderTeamId = user?.ledTeam?.id || user?.teamId || null;
    if (deal.assignedToId === user?.id) return;
    if (leaderTeamId && deal.teamId === leaderTeamId) return;
    const reviewableUserIds = await getReviewableUserIds(user);
    if (deal.assignedToId && reviewableUserIds.includes(deal.assignedToId)) return;
    throw new AppError("غير مصرح لك بالوصول لصفقة خارج فريقك", 403);
  }

  // Regular USER / Custom role (e.g. REVIEWER)
  if (deal.assignedToId === user?.id) return;
  const reviewableUserIds = await getReviewableUserIds(user);
  if (deal.assignedToId && reviewableUserIds.includes(deal.assignedToId)) return;
  throw new AppError("غير مصرح لك بالوصول لهذه الصفقة", 403);
}

async function assertCanReviewDeal(
  deal: { id: string; companyId?: string | null; teamId?: string | null; assignedToId?: string | null },
  reviewerUser: any,
) {
  if (reviewerUser?.role?.name === Roles.ADMIN) {
    return;
  }

  await assertDealInScope(deal, reviewerUser);

  if (deal.assignedToId && deal.assignedToId === reviewerUser?.id) {
    throw new AppError(
      "لا يمكنك اعتماد أو رفض طلب قمت بتقديمه بنفسك، يجب أن يقوم شخص آخر بمراجعته",
      403,
    );
  }

  const latestSubmission = await getLatestSubmissionActivity(deal.id);
  if (latestSubmission?.userId && latestSubmission.userId === reviewerUser?.id) {
    throw new AppError(
      "لا يمكنك اعتماد أو رفض طلب قمت بتقديمه بنفسك، يجب أن يقوم شخص آخر بمراجعته",
      403,
    );
  }

  const rawPermissions = (reviewerUser?.role?.permissions ?? []) as string[];
  const isPrivilegedRole =
    reviewerUser?.role?.name === Roles.MANAGER ||
    reviewerUser?.role?.name === Roles.TEAM_LEADER;

  if (!isPrivilegedRole && rawPermissions.includes(Permissions.REVIEW_USERS)) {
    const reviewableUserIds = await getReviewableUserIds(reviewerUser);
    if (!deal.assignedToId || !reviewableUserIds.includes(deal.assignedToId)) {
      throw new AppError("غير مصرح لك باعتماد أو رفض صفقات خارج نطاق مراجعتك", 403);
    }
  }
}

async function notifyDealApprover(
  deal: { id: string; teamId?: string | null; companyId?: string | null },
  submitterId: string,
  requiredPermission: Permission,
  payload: { title: string; message: string; type: string; link: string },
) {
  try {
    let companyId = deal.companyId ?? null;

    // 1. Try Team Leader -> 2. Head of Department
    if (deal.teamId) {
      const team = await prisma.team.findUnique({
        where: { id: deal.teamId },
        select: {
          leaderId: true,
          department: { select: { headId: true, companyId: true } },
        },
      });

      if (team?.leaderId && team.leaderId !== submitterId) {
        await sendNotification({ userId: team.leaderId, ...payload });
        return;
      }

      if (team?.department?.headId && team.department.headId !== submitterId) {
        await sendNotification({ userId: team.department.headId, ...payload });
        return;
      }

      if (!companyId && team?.department?.companyId) {
        companyId = team.department.companyId;
      }
    }

    // 3. Escalate to Company Managers
    if (companyId) {
      const managerIds = (await getCompanyManagerIds(companyId)).filter(
        (mgrId) => mgrId !== submitterId,
      );

      if (managerIds.length > 0) {
        await Promise.all(
          managerIds.map((userId) => sendNotification({ userId, ...payload })),
        );
        return;
      }
    }

    // 4. Fallback: another approver in the same company or Super Admin
    const fallbackApprovers = await prisma.user.findMany({
      where: {
        id: { not: submitterId },
        OR: [
          { role: { name: Roles.ADMIN } },
          ...(companyId
            ? [
                {
                  companyId,
                  role: { permissions: { has: requiredPermission } },
                },
              ]
            : []),
        ],
      },
      select: { id: true },
      take: 10,
    });

    await Promise.all(
      fallbackApprovers.map((approver) =>
        sendNotification({ userId: approver.id, ...payload }),
      ),
    );
  } catch (err) {
    console.error("[NotifyDealApprover Error]:", err);
  }
}

async function runSideEffects(tasks: Array<Promise<unknown>>) {
  const promise = Promise.all(tasks).catch((err) => {
    console.error("[Deal side-effects error]:", err);
  });
  if (process.env.NODE_ENV === "test") {
    await promise;
  }
}

/**
 * Helper to log deal activities
 */
async function logDealActivity(
  dealId: string,
  userId: string | null,
  action: string,
  details?: Record<string, any>
) {
  try {
    await prisma.dealActivity.create({
      data: {
        dealId,
        userId,
        action,
        details: details ? (details as any) : undefined,
      },
    });
  } catch (err) {
    console.error("[DealActivity Error]:", err);
  }
}

/**
 * Gets deals scoped by user role & permissions
 */
export async function getDeals(user: any, filters: {
  status?: DealStatusType[] | undefined;
  companyId?: string | undefined;
  teamId?: string;
  stageId?: string;
  assignedToId?: string;
  customerId?: string;
  page?: number;
  limit?: number;
}) {
  const page = filters.page || 1;
  const limit = filters.limit || 20;
  const skip = (page - 1) * limit;

  const where: any = {};

  // Scope deals depending on role
  const isSuperAdmin = user.role?.name === Roles.ADMIN;
  const isManager = user.role?.name === Roles.MANAGER;
  const isDeptHead = user.role?.name === Roles.HEAD_OF_DEPARTMENT;
  const isLeader = user.role?.name === Roles.TEAM_LEADER;

  if (isSuperAdmin) {
    // Admin can view all deals
  } else if (isManager) {
    // Manager views their company's deals
    const managerCompanyId =
      user.companyId ||
      user.managedCompany?.id ||
      (await prisma.company.findFirst({ where: { managerId: user.id }, select: { id: true } }))?.id;

    where.companyId = managerCompanyId || "__NO_COMPANY__";
  } else if (isDeptHead) {
    const deptId = user.headedDepartment?.id || user.departmentId || null;
    const reviewableUserIds = await getReviewableUserIds(user);
    const allowedAssigneeIds = Array.from(new Set([user.id, ...reviewableUserIds]));
    const actorCompanyId = user.companyId || user.managedCompany?.id || null;
    if (actorCompanyId) where.companyId = actorCompanyId;
    if (deptId) {
      where.OR = [
        { team: { departmentId: deptId } },
        { assignedToId: { in: allowedAssigneeIds } },
      ];
    } else {
      where.assignedToId = { in: allowedAssigneeIds };
    }
  } else if (isLeader) {
    // Leader views their team's deals (+ any reviewable users' deals)
    const [leaderTeamId, reviewableUserIds] = await Promise.all([
      Promise.resolve(
        user.teamId ||
        user.ledTeam?.id ||
        prisma.team.findFirst({ where: { leaderId: user.id }, select: { id: true } }).then((t) => t?.id),
      ),
      getReviewableUserIds(user),
    ]);

    const allowedAssigneeIds = Array.from(new Set([user.id, ...reviewableUserIds]));

    if (leaderTeamId) {
      where.OR = [
        { teamId: leaderTeamId },
        { assignedToId: { in: allowedAssigneeIds } },
      ];
    } else if (allowedAssigneeIds.length > 1) {
      where.assignedToId = { in: allowedAssigneeIds };
    } else {
      where.assignedToId = user.id;
    }
  } else {
    // Sales rep / Reviewer views their own assigned deals (+ any reviewable users' deals)
    const reviewableUserIds = await getReviewableUserIds(user);
    if (reviewableUserIds.length > 0) {
      where.assignedToId = { in: Array.from(new Set([user.id, ...reviewableUserIds])) };
    } else {
      where.assignedToId = user.id;
    }
  }

  if (filters.companyId) {
    where.companyId =
      where.companyId && where.companyId !== filters.companyId
        ? "__NO_COMPANY__"
        : filters.companyId;
  }

  // Explicit filters
  if (filters.status?.length) {
    where.status = filters.status.length === 1 ? filters.status[0] : { in: filters.status };
  } else {
    // Default: active or closed deals only (no unassigned NEW deals)
    where.status = { not: "NEW" };
  }
  if (filters.stageId) where.stageId = filters.stageId;
  if (filters.customerId) where.customerId = filters.customerId;
  if (isSuperAdmin || isManager || isLeader) {
    if (filters.teamId) where.teamId = filters.teamId;
    if (filters.assignedToId) where.assignedToId = filters.assignedToId;
  } else if (filters.assignedToId) {
    // Non-privileged users can only filter within their own allowed assignee scope
    const allowedIds = Array.isArray(where.assignedToId?.in)
      ? where.assignedToId.in
      : [user.id];
    where.assignedToId = allowedIds.includes(filters.assignedToId)
      ? filters.assignedToId
      : "__NO_ACCESS__";
  }

  const [deals, total] = await Promise.all([
    prisma.deal.findMany({
      where,
      include: {
        customer: {
          select: {
            id: true,
            name: true,
            phone: true,
            chats: {
              select: {
                id: true,
                isArchived: true,
                assignedTo: true,
              },
              take: 1,
            },
          },
        },
        stage: { select: { id: true, name: true, order: true, color: true } },
        team: { select: { id: true, name: true } },
        assignedTo: { select: { id: true, name: true, email: true, profileImageUrl: true } },
        reviewedBy: { select: { id: true, name: true } },
        activities: {
          where: { action: { in: [...SUBMISSION_ACTIONS] } },
          orderBy: { createdAt: "desc" },
          take: 1,
          select: { userId: true, action: true },
        },
        _count: { select: { warnings: true } },
      },
      orderBy: { updatedAt: "desc" },
      skip,
      take: limit,
    }),
    prisma.deal.count({ where }),
  ]);

  const enrichedDeals = deals.map((deal: any) => {
    const lastSubmitterId = deal.activities?.[0]?.userId ?? null;
    const { activities: _activities, ...rest } = deal;
    return {
      ...rest,
      ...computeDealActionFlags(deal, user, lastSubmitterId),
    };
  });

  return {
    deals: enrichedDeals,
    total,
    page,
    totalPages: Math.ceil(total / limit),
  };
}

/**
 * Gets a single deal by ID with customer, chat messages, and activity audit trail.
 */
export async function getDealById(dealId: string, user: any) {
  const deal = await prisma.deal.findUnique({
    where: { id: dealId },
    include: {
      customer: {
        include: {
          deals: {
            where: { id: { not: dealId } },
            orderBy: { createdAt: "desc" },
            take: 10,
            include: {
              assignedTo: { select: { id: true, name: true, email: true } },
              reviewedBy: { select: { id: true, name: true } },
            },
          },
          chats: {
            include: {
              messages: {
                orderBy: { timestamp: "desc" },
                take: 50,
              },
            },
          },
        },
      },
      stage: true,
      pipeline: {
        include: {
          stages: { orderBy: { order: "asc" } },
        },
      },
      team: {
        include: {
          leader: { select: { id: true, name: true, email: true } },
        },
      },
      assignedTo: {
        select: { id: true, name: true, email: true, jobTitle: true, profileImageUrl: true },
      },
      reviewedBy: {
        select: { id: true, name: true, email: true },
      },
      activities: {
        orderBy: { createdAt: "desc" },
        include: {
          user: { select: { id: true, name: true, jobTitle: true } },
        },
      },
      warnings: {
        orderBy: { createdAt: "desc" },
        include: {
          employee: { select: { id: true, name: true, email: true } },
          author: { select: { id: true, name: true, email: true } },
        },
      },
    },
  });

  if (!deal) {
    throw new AppError("الصفقة غير موجودة", 404);
  }
  await assertDealInScope(deal, user);

  // Populate linked messages on warnings if present
  const allMsgIds = Array.from(new Set(deal.warnings.flatMap((w: any) => w.messageIds || [])));
  if (allMsgIds.length > 0) {
    const messages = await prisma.message.findMany({
      where: { id: { in: allMsgIds } },
      select: { id: true, content: true, caption: true, from: true, timestamp: true },
    });
    const msgMap = new Map(messages.map((m) => [m.id, m]));
    (deal as any).warnings = deal.warnings.map((w: any) => ({
      ...w,
      messages: (w.messageIds || []).map((id: string) => msgMap.get(id)).filter(Boolean),
    }));
  }

  const lastSubmission = (deal.activities || []).find((a: any) =>
    SUBMISSION_ACTIONS.includes(a.action),
  );

  return {
    ...deal,
    ...computeDealActionFlags(deal, user, lastSubmission?.userId ?? null),
  };
}

/**
 * Moves Deal between pipeline stages.
 */
export async function changeDealStage(dealId: string, stageId: string, user: any) {
  const [deal, stage] = await Promise.all([
    prisma.deal.findUnique({
      where: { id: dealId },
      include: { stage: true },
    }),
    prisma.dealStage.findUnique({ where: { id: stageId } }),
  ]);
  if (!deal) throw new AppError("الصفقة غير موجودة", 404);
  if (!stage) throw new AppError("المرحلة غير موجودة", 404);
  await assertDealInScope(deal, user);

  if (deal.pipelineId && stage.pipelineId !== deal.pipelineId) {
    throw new AppError("المرحلة لا تنتمي إلى خط مبيعات هذه الصفقة", 400);
  }

  if (deal.stage) {
    if (stage.id === deal.stage.id) {
      return deal;
    }
    if (stage.order < deal.stage.order) {
      throw new AppError("لا يمكن إرجاع الصفقة إلى مرحلة سابقة، يمكنك فقط التقدم لمرحلة لاحقة", 400);
    }
  }

  const [updatedDeal] = await Promise.all([
    prisma.deal.update({
      where: { id: dealId },
      data: { stageId: stage.id },
    }),
    logDealActivity(dealId, user.id, "STAGE_CHANGED", {
      fromStageName: deal.stage?.name ?? null,
      stageName: stage.name,
      stageId: stage.id,
    }),
  ]);

  return updatedDeal;
}


async function setCustomerStatus(customerId: string, status: "INTERESTED" | "CONFIRMED" | "COLD" | "NOT_INTERESTED", userId: string | null) {
  await prisma.customer.update({
    where: { id: customerId },
    data: { status, statusUpdatedAt: new Date(), statusUpdatedBy: userId },
  });
}

async function archiveCustomerChatsIfNoOpenDeal(
  customerId: string,
  excludeDealId?: string,
) {
  const openDealCount = await prisma.deal.count({
    where: {
      customerId,
      ...(excludeDealId ? { id: { not: excludeDealId } } : {}),
      status: {
        notIn: [
          DEAL_STATUS.WON,
          DEAL_STATUS.LOST,
        ],
      },
    },
  });

  if (openDealCount === 0) {
    await prisma.chat.updateMany({
      where: { customerId },
      data: { isArchived: true },
    });
  }
}

async function closeRequestsForDeal(dealId: string, companyId?: string | null) {
  const result = await prisma.request.updateMany({
    where: {
      dealId,
      status: { in: ["NEW", "ASSIGNED"] },
    },
    data: {
      status: "CLOSED",
      activeKey: null,
      closedAt: new Date(),
    },
  });

  if (result.count > 0 && companyId && process.env.NODE_ENV !== "test") {
    void import("../requests/request.services.js")
      .then(({ drainRequestQueue }) => drainRequestQueue(companyId))
      .catch((err) => {
        console.error("[Deal close] Failed to drain request queue:", err);
      });
  }
}

/**
 * Sales Rep submits a deal loss proposal (allowed at any open stage, before or after confirmation).
 * Does NOT alter customer interest status — customer keeps INTERESTED / NOT_INTERESTED independently.
 */
export async function submitDealLossProposal(dealId: string, lossReason: string, user: any) {
  const deal = await prisma.deal.findUnique({
    where: { id: dealId },
    include: { customer: true, team: true },
  });

  if (!deal) throw new AppError("الصفقة غير موجودة", 404);
  await assertDealInScope(deal, user);
  if (deal.status === DEAL_STATUS.WON) {
    throw new AppError("لا يمكن تحويل صفقة رابحة إلى صفقة خاسرة", 400);
  }
  if (deal.status === DEAL_STATUS.LOST) {
    throw new AppError("الصفقة مصنفة كخاسرة بالفعل", 400);
  }
  if (deal.status === DEAL_STATUS.PENDING_LOSS_APPROVAL) {
    throw new AppError("يوجد طلب اعتماد خسارة معلق لهذه الصفقة بالفعل", 400);
  }

  const updatedDeal = await prisma.deal.update({
    where: { id: dealId },
    data: {
      status: DEAL_STATUS.PENDING_LOSS_APPROVAL,
      lossReason,
    },
  });

  // Chat is archived only after a reviewer approves the loss (approveCustomerLoss)
  await runSideEffects([
    logDealActivity(dealId, user.id, "QUALIFIED_NOT_INTERESTED", {
      lossReason,
    }),
    notifyDealApprover(deal, user.id, Permissions.MANAGE_DEALS_STATUS, {
      title: "طلب اعتماد صفقة خاسرة",
      message: `قام المندوب ${user.name} بتقديم طلب اعتماد خسارة الصفقة للعميل ${deal.customer.name || deal.customer.phone} بالسبب: "${lossReason}". يرجى مراجعة المحادثة واعتماد أو رفض القرار.`,
      type: "LOSS_PENDING_APPROVAL",
      link: `/deals/${dealId}`,
    }),
  ]);

  return updatedDeal;
}

/**
 * Sales Rep marks customer Interested — updates customer.status ONLY without changing deal.status.
 */
export async function markCustomerInterested(dealId: string, user: any) {
  const deal = await prisma.deal.findUnique({
    where: { id: dealId },
    include: { customer: true },
  });
  if (!deal) throw new AppError("الصفقة غير موجودة", 404);
  await assertDealInScope(deal, user);

  await Promise.all([
    setCustomerStatus(deal.customerId, "INTERESTED", user.id),
    logDealActivity(dealId, user.id, "QUALIFIED_INTERESTED"),
  ]);
  if (deal.companyId) void sendQualifiedLeadEvent(deal.customerId, deal.companyId);

  return {
    ...deal,
    customer: {
      ...deal.customer,
      status: "INTERESTED",
    },
  };
}

/**
 * Sales Rep marks customer Not Interested — updates customer.status ONLY without changing deal.status.
 */
export async function markCustomerNotInterested(dealId: string, user: any) {
  const deal = await prisma.deal.findUnique({
    where: { id: dealId },
    include: { customer: true },
  });
  if (!deal) throw new AppError("الصفقة غير موجودة", 404);
  await assertDealInScope(deal, user);

  await Promise.all([
    setCustomerStatus(deal.customerId, "NOT_INTERESTED", user.id),
    logDealActivity(dealId, user.id, "CUSTOMER_MARKED_NOT_INTERESTED"),
  ]);

  return {
    ...deal,
    customer: {
      ...deal.customer,
      status: "NOT_INTERESTED",
    },
  };
}

/**
 * Sales Rep submits deal closing details for approval.
 */
export async function submitDealProposal(
  dealId: string,
  data: { details?: string; notes?: string; value?: number; currency?: string },
  user: any
) {
  const deal = await prisma.deal.findUnique({
    where: { id: dealId },
    include: { customer: true, team: true },
  });

  if (!deal) throw new AppError("الصفقة غير موجودة", 404);
  await assertDealInScope(deal, user);
  if (deal.status !== DEAL_STATUS.CONFIRMED) {
    throw new AppError("يجب تأكيد الصفقة قبل طلب اعتماد إغلاقها كرابحة", 400);
  }

  const closingDetails = data.details || data.notes || null;

  const updatedDeal = await prisma.deal.update({
    where: { id: dealId },
    data: {
      notes: closingDetails,
      ...(data.value !== undefined ? { value: data.value } : {}),
      ...(data.currency ? { currency: data.currency } : {}),
      status: DEAL_STATUS.PENDING_APPROVAL,
    },
  });

  const detailSnippet = closingDetails ? `: "${closingDetails}"` : "";
  await runSideEffects([
    logDealActivity(dealId, user.id, "PROPOSAL_SUBMITTED", {
      details: closingDetails,
      notes: closingDetails,
      ...(data.value !== undefined ? { value: data.value, currency: data.currency || "EGP" } : {}),
    }),
    notifyDealApprover(deal, user.id, Permissions.APPROVE_DEAL_CLOSING, {
      title: "طلب اعتماد إغلاق صفقة رابحة",
      message: `قام المندوب ${user.name} بتقديم تفاصيل إغلاق الصفقة للعميل ${deal.customer.name || deal.customer.phone}${detailSnippet}. يرجى مراجعة التفاصيل والمحادثة للاعتماد.`,
      type: "DEAL_PENDING_APPROVAL",
      link: `/deals/${dealId}`,
    }),
  ]);

  return updatedDeal;
}

/** Sales submits required travel dates and optional notes for confirmation review. */
export async function submitDealConfirmationProposal(
  dealId: string,
  data: { travelDate: Date; returnDate: Date; notes?: string },
  user: any,
) {
  const deal = await prisma.deal.findUnique({
    where: { id: dealId },
    include: { customer: true, team: true },
  });

  if (!deal) throw new AppError("الصفقة غير موجودة", 404);
  await assertDealInScope(deal, user);
  if (deal.status !== DEAL_STATUS.IN_PROGRESS) {
    throw new AppError("يمكن طلب تأكيد الصفقة وهي قيد المتابعة فقط", 400);
  }

  const updatedDeal = await prisma.deal.update({
    where: { id: dealId },
    data: {
      travelDate: data.travelDate,
      returnDate: data.returnDate,
      confirmationNotes: data.notes || null,
      status: DEAL_STATUS.PENDING_CONFIRMATION,
    },
  });

  await runSideEffects([
    logDealActivity(dealId, user.id, "CONFIRMATION_PROPOSAL_SUBMITTED", {
      travelDate: data.travelDate,
      returnDate: data.returnDate,
      notes: data.notes ?? null,
    }),
    notifyDealApprover(deal, user.id, Permissions.MANAGE_DEAL_CONFIRMATION, {
      title: "طلب تأكيد صفقة",
      message: `قدم ${user.name} طلب تأكيد الصفقة للعميل ${deal.customer.name || deal.customer.phone}. موعد السفر: ${data.travelDate.toISOString().slice(0, 10)}، والعودة: ${data.returnDate.toISOString().slice(0, 10)}.`,
      type: "DEAL_CONFIRMATION_PENDING",
      link: `/deals/${dealId}`,
    }),
  ]);

  return updatedDeal;
}

/**
 * Submitter (or deal owner / Admin) withdraws a pending closing or loss request.
 */
export async function withdrawDealRequest(dealId: string, user: any) {
  const deal = await prisma.deal.findUnique({
    where: { id: dealId },
    include: { customer: true },
  });

  if (!deal) throw new AppError("الصفقة غير موجودة", 404);

  const isPendingClosing = deal.status === DEAL_STATUS.PENDING_APPROVAL;
  const isPendingLoss = deal.status === DEAL_STATUS.PENDING_LOSS_APPROVAL;
  const isPendingConfirmation = deal.status === DEAL_STATUS.PENDING_CONFIRMATION;
  if (!isPendingClosing && !isPendingConfirmation && !isPendingLoss) {
    throw new AppError("لا يوجد طلب معلق للتراجع عنه في هذه الصفقة", 400);
  }

  const isAdmin = user?.role?.name === Roles.ADMIN;
  if (!isAdmin && deal.assignedToId !== user?.id) {
    const latestSubmission = await getLatestSubmissionActivity(dealId);
    if (!latestSubmission?.userId || latestSubmission.userId !== user?.id) {
      throw new AppError("غير مسموح لك بالتراجع عن طلب لم تقم بتقديمه", 403);
    }
  }

  const previousStatus = deal.status;
  const updatedDeal = await prisma.deal.update({
    where: { id: dealId },
    data: {
      status: DEAL_STATUS.IN_PROGRESS,
      ...(isPendingLoss ? { lossReason: null } : {}),
    },
  });

  await Promise.all([
    isPendingLoss
      ? prisma.chat.updateMany({
          where: { customerId: deal.customerId },
          data: { isArchived: false },
        })
      : Promise.resolve(),
    logDealActivity(dealId, user.id, "REQUEST_WITHDRAWN", { previousStatus }),
  ]);

  return updatedDeal;
}

/**
 * Leader or Manager approves deal closing (WON).
 */
export async function approveDealClosing(dealId: string, leaderUser: any) {
  const deal = await prisma.deal.findUnique({
    where: { id: dealId },
    include: { customer: true },
  });

  if (!deal) throw new AppError("الصفقة غير موجودة", 404);
  if (deal.status !== DEAL_STATUS.PENDING_APPROVAL) {
    throw new AppError("لا يوجد طلب إغلاق معلق لهذه الصفقة", 400);
  }
  await assertCanReviewDeal(deal, leaderUser);

  const updatedDeal = await prisma.deal.update({
    where: { id: dealId },
    data: {
      status: DEAL_STATUS.WON,
      reviewedById: leaderUser.id,
      reviewedAt: new Date(),
    },
  });

  await finalizeClosingApproval(deal, { id: leaderUser.id, name: leaderUser.name });

  return updatedDeal;
}

// Shared by manual review and the auto-approval scheduler (reviewer id null = system)
type ReviewedDeal = {
  id: string;
  customerId: string;
  companyId: string | null;
  assignedToId: string | null;
  customer: { name: string | null; phone: string | null };
};
type ReviewActor = { id: string | null; name: string; autoAfterDays?: number };

function reviewedByText(actor: ReviewActor) {
  return actor.autoAfterDays !== undefined
    ? `تلقائيًا لعدم مراجعة الطلب خلال ${actor.autoAfterDays} يوم`
    : `من قِبل ${actor.name}`;
}

async function finalizeClosingApproval(deal: ReviewedDeal, actor: ReviewActor) {
  if (deal.companyId) void sendQualifiedLeadEvent(deal.customerId, deal.companyId);
  void sendPurchaseEvent(deal.id);
  void sendTikTokPurchaseEvent(deal.id);

  await Promise.all([
    closeRequestsForDeal(deal.id, deal.companyId),
    setCustomerStatus(deal.customerId, "CONFIRMED", actor.id),
    archiveCustomerChatsIfNoOpenDeal(deal.customerId, deal.id),
  ]);
  const customerLabel = deal.customer.name || deal.customer.phone;
  await runSideEffects([
    logDealActivity(
      deal.id,
      actor.id,
      "DEAL_APPROVED",
      actor.autoAfterDays !== undefined ? { auto: true, afterDays: actor.autoAfterDays } : undefined,
    ),
    deal.assignedToId
      ? sendNotification({
        userId: deal.assignedToId,
        title: "تهانينا! تم اعتماد إغلاق الصفقة بنجاح 🎉",
        message: `تم اعتماد إغلاق الصفقة للعميل ${customerLabel} ${reviewedByText(actor)}.`,
        type: "DEAL_APPROVED",
        link: `/deals/${deal.id}`,
      })
      : Promise.resolve(),
    deal.companyId
      ? notifyCompanyManager(deal.companyId, {
          title: "تم إغلاق صفقة رابحة بنجاح 🎉",
          message: `تم اعتماد إغلاق الصفقة للعميل ${customerLabel} ${reviewedByText(actor)}.`,
          type: "DEAL_APPROVED",
          link: `/deals/${deal.id}`,
        })
      : Promise.resolve(),
  ]);
}

async function finalizeConfirmationApproval(deal: ReviewedDeal, actor: ReviewActor) {
  await setCustomerStatus(deal.customerId, "CONFIRMED", actor.id);

  await runSideEffects([
    logDealActivity(
      deal.id,
      actor.id,
      "DEAL_CONFIRMATION_APPROVED",
      actor.autoAfterDays !== undefined ? { auto: true, afterDays: actor.autoAfterDays } : undefined,
    ),
    deal.assignedToId
      ? sendNotification({
          userId: deal.assignedToId,
          title: "تم تأكيد الصفقة",
          message: `تم اعتماد تأكيد الصفقة للعميل ${deal.customer.name || deal.customer.phone} ${reviewedByText(actor)} وتحويل حالة العميل إلى مؤكد.`,
          type: "DEAL_CONFIRMATION_APPROVED",
          link: `/deals/${deal.id}`,
        })
      : Promise.resolve(),
  ]);
}

async function finalizeLossApproval(deal: ReviewedDeal, actor: ReviewActor) {
  await Promise.all([
    closeRequestsForDeal(deal.id, deal.companyId),
    archiveCustomerChatsIfNoOpenDeal(deal.customerId, deal.id),
  ]);
  await runSideEffects([
    logDealActivity(
      deal.id,
      actor.id,
      "LOSS_APPROVED",
      actor.autoAfterDays !== undefined ? { auto: true, afterDays: actor.autoAfterDays } : undefined,
    ),
    deal.assignedToId
      ? sendNotification({
        userId: deal.assignedToId,
        title: "تم اعتماد خسارة الصفقة",
        message: `تم اعتماد خسارة الصفقة للعميل ${deal.customer.name || deal.customer.phone} ${reviewedByText(actor)}.`,
        type: "LOSS_APPROVED",
        link: `/deals/${deal.id}`,
      })
      : Promise.resolve(),
  ]);
}

/**
 * Leader or Manager rejects deal closing (sends back to active sales with feedback).
 */
/** Reviewer approves the travel confirmation proposal and marks customer CONFIRMED. */
export async function approveDealConfirmation(dealId: string, reviewerUser: any) {
  const deal = await prisma.deal.findUnique({
    where: { id: dealId },
    include: { customer: true },
  });

  if (!deal) throw new AppError("الصفقة غير موجودة", 404);
  if (deal.status !== DEAL_STATUS.PENDING_CONFIRMATION) {
    throw new AppError("لا يوجد طلب تأكيد معلق لهذه الصفقة", 400);
  }
  await assertCanReviewDeal(deal, reviewerUser);

  const updatedDeal = await prisma.deal.update({
    where: { id: dealId },
    data: {
      status: DEAL_STATUS.CONFIRMED,
      reviewedById: reviewerUser.id,
      reviewedAt: new Date(),
    },
  });

  await finalizeConfirmationApproval(deal, { id: reviewerUser.id, name: reviewerUser.name });

  return updatedDeal;
}

/** Reviewer rejects the confirmation proposal and returns it to sales. */
export async function rejectDealConfirmation(dealId: string, reviewNote: string, reviewerUser: any) {
  const deal = await prisma.deal.findUnique({
    where: { id: dealId },
    include: { customer: true },
  });

  if (!deal) throw new AppError("الصفقة غير موجودة", 404);
  if (deal.status !== DEAL_STATUS.PENDING_CONFIRMATION) {
    throw new AppError("لا يوجد طلب تأكيد معلق لهذه الصفقة", 400);
  }
  await assertCanReviewDeal(deal, reviewerUser);

  const updatedDeal = await prisma.deal.update({
    where: { id: dealId },
    data: {
      status: DEAL_STATUS.IN_PROGRESS,
      leaderReviewNote: reviewNote,
      reviewedById: reviewerUser.id,
      reviewedAt: new Date(),
    },
  });

  await runSideEffects([
    logDealActivity(dealId, reviewerUser.id, "DEAL_CONFIRMATION_REJECTED", { reviewNote }),
    deal.assignedToId
      ? sendNotification({
          userId: deal.assignedToId,
          title: "تم رفض تأكيد الصفقة",
          message: `تم رفض طلب تأكيد الصفقة للعميل ${deal.customer.name || deal.customer.phone}: "${reviewNote}".`,
          type: "DEAL_CONFIRMATION_REJECTED",
          link: `/deals/${dealId}`,
        })
      : Promise.resolve(),
  ]);

  return updatedDeal;
}

export async function rejectDealClosing(dealId: string, reviewNote: string, leaderUser: any) {
  const deal = await prisma.deal.findUnique({
    where: { id: dealId },
    include: { customer: true },
  });

  if (!deal) throw new AppError("الصفقة غير موجودة", 404);
  if (deal.status !== DEAL_STATUS.PENDING_APPROVAL) {
    throw new AppError("لا يوجد طلب إغلاق معلق لهذه الصفقة", 400);
  }
  await assertCanReviewDeal(deal, leaderUser);

  const updatedDeal = await prisma.deal.update({
    where: { id: dealId },
    data: {
      status: DEAL_STATUS.IN_PROGRESS,
      leaderReviewNote: reviewNote,
      reviewedById: leaderUser.id,
      reviewedAt: new Date(),
    },
  });

  await runSideEffects([
    logDealActivity(dealId, leaderUser.id, "DEAL_REJECTED", { reviewNote }),
    deal.assignedToId
      ? sendNotification({
        userId: deal.assignedToId,
        title: "تم رفض اعتماد تفاصيل الصفقة وإعادتها إليك",
        message: `قام المشرف ${leaderUser.name} بإرجاع الصفقة للعميل ${deal.customer.name || deal.customer.phone} بالملاحظات التالية: "${reviewNote}".`,
        type: "DEAL_REJECTED",
        link: `/deals/${dealId}`,
      })
      : Promise.resolve(),
  ]);

  return updatedDeal;
}

/**
 * Leader or Manager approves customer loss (LOST, chat remains archived).
 */
export async function approveCustomerLoss(dealId: string, leaderUser: any) {
  const deal = await prisma.deal.findUnique({
    where: { id: dealId },
    include: { customer: true },
  });

  if (!deal) throw new AppError("الصفقة غير موجودة", 404);
  if (deal.status !== DEAL_STATUS.PENDING_LOSS_APPROVAL) {
    throw new AppError("لا يوجد طلب اعتماد خسارة معلق لهذه الصفقة", 400);
  }
  await assertCanReviewDeal(deal, leaderUser);

  const updatedDeal = await prisma.deal.update({
    where: { id: dealId },
    data: {
      status: DEAL_STATUS.LOST,
      reviewedById: leaderUser.id,
      reviewedAt: new Date(),
    },
  });

  await finalizeLossApproval(deal, { id: leaderUser.id, name: leaderUser.name });

  return updatedDeal;
}

/**
 * Leader or Manager rejects customer loss (unarchives chat and sends back to sales).
 */
export async function rejectCustomerLoss(dealId: string, reviewNote: string, leaderUser: any) {
  const deal = await prisma.deal.findUnique({
    where: { id: dealId },
    include: { customer: true },
  });

  if (!deal) throw new AppError("الصفقة غير موجودة", 404);
  if (deal.status !== DEAL_STATUS.PENDING_LOSS_APPROVAL) {
    throw new AppError("لا يوجد طلب اعتماد خسارة معلق لهذه الصفقة", 400);
  }
  await assertCanReviewDeal(deal, leaderUser);

  const updatedDeal = await prisma.deal.update({
    where: { id: dealId },
    data: {
      status: DEAL_STATUS.IN_PROGRESS,
      leaderReviewNote: reviewNote,
      reviewedById: leaderUser.id,
      reviewedAt: new Date(),
    },
  });

  // UNARCHIVE the chat before returning; log & notify in background
  await prisma.chat.updateMany({
    where: { customerId: deal.customerId },
    data: { isArchived: false },
  });
  await runSideEffects([
    logDealActivity(dealId, leaderUser.id, "LOSS_REJECTED", { reviewNote }),
    deal.assignedToId
      ? sendNotification({
        userId: deal.assignedToId,
        title: "تم رفض أرشفة العميل وإعادته للمتابعة النشطة!",
        message: `قام المشرف ${leaderUser.name} بمراجعة المحادثة ورفض تصنيف العميل كـ غير مهتم. توجيه المشرف: "${reviewNote}". تم إلغاء الأرشفة، يرجى استئناف التواصل.`,
        type: "LOSS_REJECTED",
        link: `/deals/${dealId}`,
      })
      : Promise.resolve(),
  ]);

  return updatedDeal;
}


function formatLocalIsoDate(date: Date, timeZone: string): string {
  const safeTz = isValidTimezone(timeZone) ? timeZone : DEFAULT_COMPANY_TIMEZONE;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: safeTz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const year = parts.find((p) => p.type === "year")?.value ?? "1970";
  const month = parts.find((p) => p.type === "month")?.value ?? "01";
  const day = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${year}-${month}-${day}`;
}

/**
 * Checks all CONFIRMED deals whose travelDate has arrived (in the company's timezone)
 * and notifies the assigned rep, team leader, department head, and any reviewers
 * (excluding company managers, who are notified upon deal closing).
 */
export async function processTravelDateReminders(now = new Date()): Promise<number> {
  const deals = await prisma.deal.findMany({
    where: {
      status: DEAL_STATUS.CONFIRMED,
      travelDate: { not: null },
      activities: {
        none: { action: "TRAVEL_DATE_REMINDER_SENT" },
      },
    },
    select: {
      id: true,
      companyId: true,
      teamId: true,
      assignedToId: true,
      travelDate: true,
      customer: { select: { name: true, phone: true } },
      company: { select: { timezone: true } },
      team: {
        select: {
          leaderId: true,
          department: { select: { headId: true } },
        },
      },
    },
  });

  let remindedCount = 0;

  for (const deal of deals) {
    if (!deal.travelDate) continue;
    const travelIso = deal.travelDate.toISOString().slice(0, 10);
    const todayLocalIso = formatLocalIsoDate(
      now,
      deal.company?.timezone || DEFAULT_COMPANY_TIMEZONE,
    );
    if (travelIso > todayLocalIso) continue;

    // Record activity first to prevent duplicate notifications
    await logDealActivity(deal.id, null, "TRAVEL_DATE_REMINDER_SENT", {
      travelDate: travelIso,
    });

    const recipientIds = new Set<string>();
    if (deal.assignedToId) recipientIds.add(deal.assignedToId);
    if (deal.team?.leaderId) recipientIds.add(deal.team.leaderId);
    if (deal.team?.department?.headId) recipientIds.add(deal.team.department.headId);

    const [userReviewers, teamReviewers] = await Promise.all([
      deal.assignedToId
        ? prisma.userReviewTarget.findMany({
            where: { targetUserId: deal.assignedToId },
            select: { reviewerId: true },
          })
        : Promise.resolve([]),
      deal.teamId
        ? prisma.teamReviewTarget.findMany({
            where: { teamId: deal.teamId },
            select: { reviewerId: true },
          })
        : Promise.resolve([]),
    ]);

    for (const r of userReviewers) recipientIds.add(r.reviewerId);
    for (const r of teamReviewers) recipientIds.add(r.reviewerId);

    const customerName = deal.customer.name || deal.customer.phone;
    await Promise.all(
      Array.from(recipientIds).map((userId) =>
        sendNotification({
          userId,
          title: "موعد سفر العميل اليوم ✈️",
          message: `العميل ${customerName} موعد سفره اليوم — يمكنك إغلاق الصفقة إذا انتهيت من المتابعة معه.`,
          type: "DEAL_TRAVEL_DATE_REMINDER",
          link: `/deals/${deal.id}`,
        }),
      ),
    );

    remindedCount++;
  }

  return remindedCount;
}

export function startDealTravelReminderScheduler() {
  let running = false;
  const runTick = () => {
    if (running) return;
    running = true;
    void processTravelDateReminders()
      .catch((error: unknown) => {
        console.error("[Deal travel reminder scheduler] Failed:", error);
      })
      .finally(() => {
        running = false;
      });
  };
  const timer = setInterval(runTick, 15 * 60_000);
  timer.unref();
  return timer;
}

// ─── Automatic loss of inactive deals ───────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;
export const AUTO_LOSS_WARNING_ACTION = "AUTO_LOSS_WARNING_SENT";
export const AUTO_LOST_ACTION = "AUTO_LOST";

type InactiveDealRow = {
  dealId: string;
  requestId: string;
  companyId: string;
  assignedToId: string | null;
  teamId: string | null;
  customerName: string | null;
  customerPhone: string | null;
  lastActivityAt: Date;
  afterDays: number;
  warnDays: number;
};

function formatUtcDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * IN_PROGRESS deals with an open request and no activity (deal update, assignment,
 * customer or agent message) for `autoLoseAfterDays - autoLoseWarningDays` days.
 * Timestamps are stored as UTC `timestamp(3)`, so `now` is passed as a UTC wall-clock string.
 */
async function findInactiveDeals(now: Date): Promise<InactiveDealRow[]> {
  const nowUtc = now.toISOString();
  return prisma.$queryRaw<InactiveDealRow[]>`
    SELECT * FROM (
      SELECT
        d."id"            AS "dealId",
        r."id"            AS "requestId",
        r."companyId"     AS "companyId",
        d."assignedToId"  AS "assignedToId",
        d."teamId"        AS "teamId",
        c."name"          AS "customerName",
        c."phone"         AS "customerPhone",
        GREATEST(d."updatedAt", r."assignedAt", r."lastMessageAt", m."lastAt") AS "lastActivityAt",
        COALESCE(s."autoLoseAfterDays", 15)::int   AS "afterDays",
        COALESCE(s."autoLoseWarningDays", 2)::int  AS "warnDays"
      FROM "Deal" d
      JOIN "Request" r ON r."dealId" = d."id" AND r."status" IN ('NEW', 'ASSIGNED')
      JOIN "Customer" c ON c."id" = d."customerId"
      LEFT JOIN "RequestDistributionSettings" s ON s."companyId" = r."companyId"
      LEFT JOIN LATERAL (
        SELECT max(msg."createdAt") AS "lastAt"
        FROM "Message" msg
        WHERE msg."chatId" = r."chatId" AND msg."isInternal" = false
      ) m ON true
      WHERE d."status" = 'IN_PROGRESS'
    ) t
    WHERE t."afterDays" > 0
      AND t."lastActivityAt" < ${nowUtc}::timestamp - make_interval(days => GREATEST(t."afterDays" - t."warnDays", 0))
  `;
}

async function notifyDealAutoLost(row: InactiveDealRow, customerLabel: string) {
  const recipients = new Set<string>();
  if (row.assignedToId) recipients.add(row.assignedToId);
  if (row.teamId) {
    const team = await prisma.team.findUnique({
      where: { id: row.teamId },
      select: { leaderId: true },
    });
    if (team?.leaderId) recipients.add(team.leaderId);
  }
  await Promise.all(
    Array.from(recipients).map((userId) =>
      sendNotification({
        userId,
        title: "تم إغلاق الصفقة كخاسرة تلقائيًا",
        message: `تم تحويل صفقة العميل ${customerLabel} إلى خاسرة تلقائيًا لعدم وجود أي نشاط لمدة ${row.afterDays} يوم. إذا تواصل العميل مرة أخرى سيتم فتح طلب جديد.`,
        type: "DEAL_AUTO_LOST",
        link: `/deals/${row.dealId}`,
      }),
    ),
  );
}

/**
 * Warns the assignee `autoLoseWarningDays` before an inactive IN_PROGRESS deal is lost,
 * then marks it LOST (closing its request) once `autoLoseAfterDays` of inactivity have passed.
 * A deal is never lost without a warning that is at least `autoLoseWarningDays` old, so
 * deals that were already stale when this shipped get the full warning period first.
 */
export async function processInactiveDeals(
  now = new Date(),
): Promise<{ warned: number; lost: number }> {
  const rows = await findInactiveDeals(now);
  if (rows.length === 0) return { warned: 0, lost: 0 };

  const warnings = await prisma.dealActivity.findMany({
    where: { dealId: { in: rows.map((r) => r.dealId) }, action: AUTO_LOSS_WARNING_ACTION },
    orderBy: { createdAt: "desc" },
    select: { dealId: true, createdAt: true },
  });
  const latestWarningAt = new Map<string, Date>();
  for (const w of warnings) {
    if (!latestWarningAt.has(w.dealId)) latestWarningAt.set(w.dealId, w.createdAt);
  }

  let warned = 0;
  let lost = 0;
  for (const row of rows) {
    try {
      const lastActivityAt = new Date(row.lastActivityAt);
      const customerLabel = row.customerName || row.customerPhone || "عميل";
      const warningAt = latestWarningAt.get(row.dealId);
      const warnedForThisIdlePeriod = warningAt !== undefined && warningAt > lastActivityAt;

      if (!warnedForThisIdlePeriod) {
        const loseAt = new Date(
          Math.max(
            lastActivityAt.getTime() + row.afterDays * DAY_MS,
            now.getTime() + row.warnDays * DAY_MS,
          ),
        );
        // Record first so a failing notification never causes duplicate warnings
        await logDealActivity(row.dealId, null, AUTO_LOSS_WARNING_ACTION, {
          lastActivityAt: lastActivityAt.toISOString(),
          loseAt: loseAt.toISOString(),
        });
        if (row.assignedToId) {
          await sendNotification({
            userId: row.assignedToId,
            title: "تنبيه: الصفقة ستُغلق كخاسرة قريبًا",
            message: `لا يوجد أي نشاط على صفقة العميل ${customerLabel} منذ ${formatUtcDate(lastActivityAt)}. سيتم تحويلها إلى خاسرة تلقائيًا يوم ${formatUtcDate(loseAt)} ما لم يتم التواصل مع العميل أو تحديث الصفقة.`,
            type: "DEAL_AUTO_LOSS_WARNING",
            link: `/deals/${row.dealId}`,
          });
        }
        warned++;
        continue;
      }

      const idleLongEnough = now.getTime() - lastActivityAt.getTime() >= row.afterDays * DAY_MS;
      const warnedLongEnough = now.getTime() - warningAt.getTime() >= row.warnDays * DAY_MS;
      if (!idleLongEnough || !warnedLongEnough) continue;

      const { autoLoseInactiveDeal } = await import("../requests/request.services.js");
      const didLose = await autoLoseInactiveDeal({
        companyId: row.companyId,
        dealId: row.dealId,
        requestId: row.requestId,
        // Anything newer than the activity we measured means the deal is alive again
        inactiveSince: new Date(lastActivityAt.getTime() + 1),
        lossReason: `إغلاق تلقائي: لا يوجد نشاط لمدة ${row.afterDays} يوم`,
        now,
      });
      if (!didLose) continue;

      await logDealActivity(row.dealId, null, AUTO_LOST_ACTION, {
        lastActivityAt: lastActivityAt.toISOString(),
        afterDays: row.afterDays,
      });
      await notifyDealAutoLost(row, customerLabel);
      lost++;
    } catch (err) {
      console.error(`[Deal auto-loss] Failed for deal ${row.dealId}:`, err);
    }
  }

  return { warned, lost };
}

// ─── Automatic approval of pending submissions nobody reviewed ──────────────

export const AUTO_APPROVE_WARNING_ACTION = "AUTO_APPROVE_WARNING_SENT";

type PendingStatus = "PENDING_LOSS_APPROVAL" | "PENDING_CONFIRMATION" | "PENDING_APPROVAL";

const PENDING_AUTO_APPROVAL: Record<
  PendingStatus,
  {
    target: "LOST" | "CONFIRMED" | "WON";
    permission: Permission;
    label: string; // what was submitted, for messages
    outcome: string; // what will happen, for messages
  }
> = {
  PENDING_LOSS_APPROVAL: {
    target: "LOST",
    permission: Permissions.MANAGE_DEALS_STATUS,
    label: "طلب اعتماد الخسارة",
    outcome: "اعتماد الصفقة كخاسرة",
  },
  PENDING_CONFIRMATION: {
    target: "CONFIRMED",
    permission: Permissions.MANAGE_DEAL_CONFIRMATION,
    label: "طلب تأكيد الصفقة",
    outcome: "تأكيد الصفقة",
  },
  PENDING_APPROVAL: {
    target: "WON",
    permission: Permissions.APPROVE_DEAL_CLOSING,
    label: "طلب اعتماد إغلاق الصفقة كرابحة",
    outcome: "اعتماد الصفقة كرابحة",
  },
};

type PendingDealRow = {
  dealId: string;
  status: PendingStatus;
  companyId: string | null;
  teamId: string | null;
  assignedToId: string | null;
  customerId: string;
  customerName: string | null;
  customerPhone: string | null;
  dealUpdatedAt: Date;
  submittedAt: Date;
  afterDays: number;
  warnDays: number;
};

/**
 * Pending deals whose latest submission (the activity that put them in their pending
 * status) is older than `autoApprovePendingAfterDays - autoLoseWarningDays` days.
 */
async function findStalePendingDeals(now: Date): Promise<PendingDealRow[]> {
  const nowUtc = now.toISOString();
  return prisma.$queryRaw<PendingDealRow[]>`
    SELECT * FROM (
      SELECT
        d."id"            AS "dealId",
        d."status"::text  AS "status",
        d."companyId"     AS "companyId",
        d."teamId"        AS "teamId",
        d."assignedToId"  AS "assignedToId",
        d."customerId"    AS "customerId",
        c."name"          AS "customerName",
        c."phone"         AS "customerPhone",
        d."updatedAt"     AS "dealUpdatedAt",
        COALESCE(a."submittedAt", d."updatedAt") AS "submittedAt",
        COALESCE(s."autoApprovePendingAfterDays", 30)::int AS "afterDays",
        COALESCE(s."autoLoseWarningDays", 2)::int          AS "warnDays"
      FROM "Deal" d
      JOIN "Customer" c ON c."id" = d."customerId"
      LEFT JOIN "RequestDistributionSettings" s ON s."companyId" = d."companyId"
      LEFT JOIN LATERAL (
        SELECT max(da."createdAt") AS "submittedAt"
        FROM "DealActivity" da
        WHERE da."dealId" = d."id"
          AND da."action" = CASE d."status"::text
            WHEN 'PENDING_LOSS_APPROVAL' THEN 'QUALIFIED_NOT_INTERESTED'
            WHEN 'PENDING_CONFIRMATION'  THEN 'CONFIRMATION_PROPOSAL_SUBMITTED'
            ELSE 'PROPOSAL_SUBMITTED'
          END
      ) a ON true
      WHERE d."status" IN ('PENDING_LOSS_APPROVAL', 'PENDING_CONFIRMATION', 'PENDING_APPROVAL')
    ) t
    WHERE t."afterDays" > 0
      AND t."submittedAt" < ${nowUtc}::timestamp - make_interval(days => GREATEST(t."afterDays" - t."warnDays", 0))
  `;
}

/**
 * Warns the reviewers and the agent `autoLoseWarningDays` before a pending loss /
 * confirmation / win submission is approved automatically, then approves it once
 * `autoApprovePendingAfterDays` have passed since the submission — with the same
 * effects as a manual approval (LOST / CONFIRMED / WON incl. ad conversion events).
 * Like the inactivity rule, nothing is approved without a warning old enough.
 */
export async function processStalePendingDeals(
  now = new Date(),
): Promise<{ warned: number; approved: number }> {
  const rows = await findStalePendingDeals(now);
  if (rows.length === 0) return { warned: 0, approved: 0 };

  const warnings = await prisma.dealActivity.findMany({
    where: { dealId: { in: rows.map((r) => r.dealId) }, action: AUTO_APPROVE_WARNING_ACTION },
    orderBy: { createdAt: "desc" },
    select: { dealId: true, createdAt: true },
  });
  const latestWarningAt = new Map<string, Date>();
  for (const w of warnings) {
    if (!latestWarningAt.has(w.dealId)) latestWarningAt.set(w.dealId, w.createdAt);
  }

  let warned = 0;
  let approved = 0;
  for (const row of rows) {
    try {
      const rule = PENDING_AUTO_APPROVAL[row.status];
      if (!rule) continue;
      const submittedAt = new Date(row.submittedAt);
      const customerLabel = row.customerName || row.customerPhone || "عميل";
      const warningAt = latestWarningAt.get(row.dealId);
      const warnedForThisSubmission = warningAt !== undefined && warningAt > submittedAt;

      if (!warnedForThisSubmission) {
        const actAt = new Date(
          Math.max(
            submittedAt.getTime() + row.afterDays * DAY_MS,
            now.getTime() + row.warnDays * DAY_MS,
          ),
        );
        await logDealActivity(row.dealId, null, AUTO_APPROVE_WARNING_ACTION, {
          status: row.status,
          submittedAt: submittedAt.toISOString(),
          actAt: actAt.toISOString(),
        });
        const payload = {
          title: `تنبيه: ${rule.label} لم تتم مراجعته`,
          message: `${rule.label} للعميل ${customerLabel} معلق منذ ${formatUtcDate(submittedAt)} دون مراجعة. سيتم ${rule.outcome} تلقائيًا يوم ${formatUtcDate(actAt)} ما لم تتم المراجعة قبل ذلك.`,
          type: "DEAL_AUTO_APPROVE_WARNING",
          link: `/deals/${row.dealId}`,
        };
        await Promise.all([
          row.assignedToId
            ? sendNotification({ userId: row.assignedToId, ...payload })
            : Promise.resolve(),
          // Reviewers: team leader -> department head -> company managers -> fallback approvers
          notifyDealApprover(
            { id: row.dealId, teamId: row.teamId, companyId: row.companyId },
            row.assignedToId ?? "",
            rule.permission,
            payload,
          ),
        ]);
        warned++;
        continue;
      }

      const pendingLongEnough = now.getTime() - submittedAt.getTime() >= row.afterDays * DAY_MS;
      const warnedLongEnough = now.getTime() - warningAt.getTime() >= row.warnDays * DAY_MS;
      if (!pendingLongEnough || !warnedLongEnough) continue;

      // Guarded update: skips if a reviewer acted, the agent withdrew/resubmitted,
      // or the deal changed in any way since it was read.
      const result = await prisma.deal.updateMany({
        where: { id: row.dealId, status: row.status, updatedAt: row.dealUpdatedAt },
        data: { status: rule.target, reviewedById: null, reviewedAt: now },
      });
      if (result.count === 0) continue;

      const deal: ReviewedDeal = {
        id: row.dealId,
        customerId: row.customerId,
        companyId: row.companyId,
        assignedToId: row.assignedToId,
        customer: { name: row.customerName, phone: row.customerPhone },
      };
      const actor: ReviewActor = { id: null, name: "النظام", autoAfterDays: row.afterDays };
      if (rule.target === "LOST") await finalizeLossApproval(deal, actor);
      else if (rule.target === "CONFIRMED") await finalizeConfirmationApproval(deal, actor);
      else await finalizeClosingApproval(deal, actor);
      approved++;
    } catch (err) {
      console.error(`[Deal auto-approval] Failed for deal ${row.dealId}:`, err);
    }
  }

  return { warned, approved };
}

export function startDealAutoLossScheduler() {
  let running = false;
  const runTick = () => {
    if (running) return;
    running = true;
    void (async () => {
      await processInactiveDeals().catch((error: unknown) => {
        console.error("[Deal auto-loss scheduler] Failed:", error);
      });
      await processStalePendingDeals().catch((error: unknown) => {
        console.error("[Deal auto-approval scheduler] Failed:", error);
      });
    })().finally(() => {
      running = false;
    });
  };
  const timer = setInterval(runTick, 60 * 60_000);
  timer.unref();
  return timer;
}
