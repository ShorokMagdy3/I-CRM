
import express, { type Request as ExpressRequest } from "express";
import { Permissions } from "../../constants/permissions.js";
import { Roles } from "../../constants/roles.js";
import { authorize, protect } from "../../middlewares/protectRoutes.js";
import { validate } from "../../middlewares/validate.js";
import { getUserCompanyId } from "../customers/customers.routes.js";
import { normalizePhoneNumber } from "../../utils/normalizePhone.js";
import { AppError } from "../../utils/appError.js";
import { successResponse } from "../../utils/responseHandler.js";
import { prisma } from "../../lib/prisma.js";
import type { Permission } from "../../constants/permissions.js";
import { getReviewableUserIds } from "../../utils/scope.js";
import {
  assignRequestManually,
  autoDistributeRequests,
  createManualRequest,
  createPullRequest,
  getDistributionSettings,
  getRequestById,
  getScopedRequestUserIds,
  listRequests,
  resolvePullRequest,
  unassignRequest,
  updateAgentRequestLimit,
  updateDistributionSettings,
} from "./request.services.js";
import {
  agentUserIdParamSchema,
  createRequestSchema,
  assignRequestSchema,
  approvePullRequestSchema,
  distributionSettingsSchema,
  listRequestsSchema,
  pullRequestSchema,
  requestIdSchema,
  unassignRequestSchema,
  updateAgentRequestLimitSchema,
} from "./request.schema.js";

const router = express.Router();
router.use(protect);

function hasPermission(
  user: NonNullable<Express.Request["user"]>,
  permission: Permission,
) {
  return user.role.permissions.includes(permission);
}

function authorizePullReviewer(
  req: ExpressRequest,
  res: express.Response,
  next: express.NextFunction,
) {
  const user = req.user;
  if (!user || !user.role) {
    return res.status(401).json({ message: "غير مصرح به" });
  }
  if (
    hasPermission(user, Permissions.ASSIGN_REQUESTS) ||
    hasPermission(user, Permissions.REVIEW_USERS)
  ) {
    return next();
  }
  return res.status(403).json({ message: "ممنوع: صلاحيات غير كافية" });
}

function authorizeAutoDistribute(
  req: ExpressRequest,
  res: express.Response,
  next: express.NextFunction,
) {
  const user = req.user;
  if (!user || !user.role) {
    return res.status(401).json({ message: "غير مصرح به" });
  }
  if (
    user.role.name === Roles.ADMIN ||
    hasPermission(user, Permissions.MANAGE_DISTRIBUTION_SETTINGS) ||
    hasPermission(user, Permissions.ASSIGN_REQUESTS)
  ) {
    return next();
  }
  return res.status(403).json({ message: "ممنوع: صلاحيات غير كافية" });
}

function canAccessAllCompanies(
  user: NonNullable<Express.Request["user"]>,
) {
  return user.role.name === Roles.ADMIN && hasPermission(user, Permissions.READ_ALL_REQUESTS);
}

async function companyForRequest(
  user: NonNullable<Express.Request["user"]>,
  requestedCompanyId?: string,
) {
  // Global super admins can access all companies or filter by a specific company.
  if (user.role.name === Roles.ADMIN) {
    if (requestedCompanyId) {
      const company = await prisma.company.findUnique({
        where: { id: requestedCompanyId },
        select: { id: true },
      });
      if (!company) throw new AppError("Company not found", 404);
      return requestedCompanyId;
    }
    return null;
  }

  const ownCompanyId = await getUserCompanyId(user);

  // Non-admin users (including company managers) MUST belong to a company
  // and are strictly scoped to that company.
  if (ownCompanyId) {
    if (requestedCompanyId && requestedCompanyId !== ownCompanyId) {
      throw new AppError("Access to another company is not allowed", 403);
    }
    return ownCompanyId;
  }

  if (canAccessAllCompanies(user)) {
    return null;
  }

  throw new AppError("User is not associated with a company", 400);
}

function companyOf(req: ExpressRequest) {
  const requested = (req.query.companyId ?? req.body?.companyId) as
    | string
    | undefined;

  return companyForRequest(req.user!, requested);
}

// Distribution settings
router.get(
  "/settings",
  authorize(Permissions.MANAGE_DISTRIBUTION_SETTINGS),
  async (req, res, next) => {
    try {
      const companyId = await companyOf(req);

      if (!companyId) {
        throw new AppError("يجب تحديد الشركة للوصول إلى الإعدادات", 400);
      }

      const settings = await getDistributionSettings(companyId);

      return successResponse(
        res,
        200,
        "تم جلب إعدادات توزيع الطلبات",
        settings,
      );
    } catch (error) {
      next(error);
    }
  },
);

router.patch(
  "/settings",
  authorize(Permissions.MANAGE_DISTRIBUTION_SETTINGS),
  validate({ body: distributionSettingsSchema }),
  async (req, res, next) => {
    try {
      const companyId = await companyOf(req);

      if (!companyId) {
        throw new AppError("يجب تحديد الشركة لتحديث الإعدادات", 400);
      }

      const settings = await updateDistributionSettings(
        companyId,
        req.body,
      );

      return successResponse(
        res,
        200,
        "تم تحديث إعدادات توزيع الطلبات",
        settings,
      );
    } catch (error) {
      next(error);
    }
  },
);

// Per-employee daily request quota override (null resets to company default)
router.patch(
  "/agents/:userId/limit",
  authorize(Permissions.MANAGE_DISTRIBUTION_SETTINGS),
  validate({
    params: agentUserIdParamSchema,
    body: updateAgentRequestLimitSchema,
  }),
  async (req, res, next) => {
    try {
      const companyId = await companyOf(req);

      if (!companyId) {
        throw new AppError("يجب تحديد الشركة لتحديث حد الطلبات للموظف", 400);
      }

      const updated = await updateAgentRequestLimit(
        companyId,
        req.params.userId!,
        req.body.maxOpenRequests,
      );

      return successResponse(
        res,
        200,
        "تم تحديث الحد اليومي للطلبات للموظف بنجاح",
        updated,
      );
    } catch (error) {
      next(error);
    }
  },
);

// Auto-distribute endpoint (توزيع تلقائي): distributes immediately in fair round-robin
// to all ONLINE employees who have not yet completed their daily quota (bypasses first-2-hours pacing)
router.post(
  "/auto-distribute",
  authorizeAutoDistribute,
  async (req, res, next) => {
    try {
      const companyId = await companyOf(req);

      if (!companyId) {
        throw new AppError("يجب تحديد الشركة لتشغيل التوزيع التلقائي", 400);
      }

      const result = await autoDistributeRequests(companyId, req.user!);

      return successResponse(
        res,
        200,
        result.assignedCount > 0
          ? `تم التوزيع التلقائي بنجاح (${result.assignedCount} طلب)`
          : "لا توجد طلبات متاحة للتوزيع أو وصل جميع الموظفين المتصلين للحد اليومي",
        result,
      );
    } catch (error) {
      next(error);
    }
  },
);

// Pending pull requests
router.get(
  "/pulls",
  authorizePullReviewer,
  async (req, res, next) => {
    try {
      const companyId = await companyOf(req);

      if (!companyId) {
        throw new AppError("يجب تحديد الشركة لعرض طلبات النقل", 400);
      }

      const scopedLeadUserIds = await getScopedRequestUserIds(req.user!);
      const canAssignAll = hasPermission(req.user!, Permissions.ASSIGN_REQUESTS);
      const allowedRequesterIds =
        scopedLeadUserIds !== null
          ? scopedLeadUserIds
          : canAssignAll
            ? null
            : await getReviewableUserIds(req.user!);

      const pulls = await prisma.pullRequest.findMany({
        where: {
          companyId,
          status: "PENDING",
          ...(allowedRequesterIds !== null ? { requesterId: { in: allowedRequesterIds } } : {}),
        },
        orderBy: { createdAt: "asc" },
        include: {
          request: { include: { customer: true } },
          requester: { select: { id: true, name: true } },
        },
      });

      return successResponse(
        res,
        200,
        "تم جلب طلبات النقل",
        pulls,
      );
    } catch (error) {
      next(error);
    }
  },
);

// List requests
router.get(
  "/",
  validate({ query: listRequestsSchema }),
  async (req, res, next) => {
    try {
      const {
        page,
        limit,
        companyId: filterCompanyId,
        status,
        source,
        unassigned: unassignedQuery,
        assignedToId,
        assignedToIds,
        employeeId,
      } = listRequestsSchema.parse(req.query);

      const combinedEmployeeTokens = Array.from(
        new Set([
          ...(assignedToId ?? []),
          ...(assignedToIds ?? []),
          ...(employeeId ?? []),
        ]),
      );
      const unassignedFromQuery = unassignedQuery === true;
      const unassignedFromTokens = combinedEmployeeTokens.some(
        (v) => v.toLowerCase() === "unassigned" || v.toLowerCase() === "null",
      );
      const unassigned = unassignedFromQuery || unassignedFromTokens;
      const filteredEmployeeIds = unassignedFromQuery
        ? []
        : combinedEmployeeTokens.filter(
            (v) => v.toLowerCase() !== "unassigned" && v.toLowerCase() !== "null",
          );

      const companyId = await companyForRequest(
        req.user!,
        filterCompanyId,
      );

      const result = await listRequests(
        companyId,
        req.user!,
        page,
        limit,
        status,
        source,
        filteredEmployeeIds.length > 0 || unassigned
          ? { assignedToIds: filteredEmployeeIds, unassigned }
          : undefined,
      );

      return successResponse(
        res,
        200,
        "تم جلب الطلبات",
        result,
      );
    } catch (error) {
      next(error);
    }
  },
);

// Create manual request
router.post(
  "/",
  authorize(Permissions.CREATE_REQUEST),
  validate({ body: createRequestSchema }),
  async (req, res, next) => {
    try {
      const companyId = await companyForRequest(
        req.user!,
        req.body.companyId,
      );

      if (!companyId) {
        throw new AppError("يجب تحديد الشركة لإنشاء الطلب", 400);
      }

      if (
        req.body.assignedToId &&
        !hasPermission(req.user!, Permissions.ASSIGN_REQUESTS)
      ) {
        throw new AppError("لا تملك صلاحية إسناد الطلبات", 403);
      }

      const phone = req.body.phone
        ? normalizePhoneNumber(req.body.phone)
        : undefined;

      const created = await createManualRequest(
        {
          companyId,
          ...(phone ? { phone } : {}),
          ...(req.body.customerId
            ? { customerId: req.body.customerId }
            : {}),
          ...(req.body.name ? { name: req.body.name } : {}),
          ...(req.body.assignedToId
            ? { assignedToId: req.body.assignedToId }
            : {}),
        },
        req.user!,
      );

      return successResponse(
        res,
        201,
        "تم إنشاء الطلب بنجاح",
        created,
      );
    } catch (error) {
      next(error);
    }
  },
);

// Request to pull a new request
router.post(
  "/pull",
  authorize(Permissions.RECEIVE_REQUESTS),
  validate({ body: pullRequestSchema }),
  async (req, res, next) => {
    try {
      const companyId = await companyOf(req);

      if (!companyId) {
        throw new AppError("يجب تحديد الشركة", 400);
      }

      const pull = await createPullRequest(
        companyId,
        req.user!,
        req.body.reason,
      );

      return successResponse(
        res,
        201,
        "تم إرسال طلب الحصول على طلب جديد للمراجعة",
        pull,
      );
    } catch (error) {
      next(error);
    }
  },
);

// Approve pull request
router.post(
  "/pull/:id/approve",
  authorizePullReviewer,
  validate({
    params: requestIdSchema,
    body: approvePullRequestSchema,
  }),
  async (req, res, next) => {
    try {
      const companyId = await companyOf(req);

      if (!companyId) {
        throw new AppError("يجب تحديد الشركة", 400);
      }

      const pull = await resolvePullRequest(
        req.params.id!,
        companyId,
        req.user!,
        "APPROVED",
        req.body.overrideLimit ?? false,
      );

      return successResponse(
        res,
        200,
        "تمت الموافقة على طلب الحصول على طلب جديد",
        pull,
      );
    } catch (error) {
      next(error);
    }
  },
);

// Reject pull request
router.post(
  "/pull/:id/reject",
  authorizePullReviewer,
  validate({ params: requestIdSchema }),
  async (req, res, next) => {
    try {
      const companyId = await companyOf(req);

      if (!companyId) {
        throw new AppError("يجب تحديد الشركة", 400);
      }

      const pull = await resolvePullRequest(
        req.params.id!,
        companyId,
        req.user!,
        "REJECTED",
      );

      return successResponse(
        res,
        200,
        "تم رفض طلب الحصول على طلب جديد",
        pull,
      );
    } catch (error) {
      next(error);
    }
  },
);

// Get request details
router.get(
  "/:id",
  validate({ params: requestIdSchema }),
  async (req, res, next) => {
    try {
      const companyId = await companyOf(req);

      if (!companyId) {
        throw new AppError("يجب تحديد الشركة لعرض الطلب", 400);
      }

      const request = await getRequestById(
        req.params.id!,
        companyId,
        req.user!,
      );

      return successResponse(
        res,
        200,
        "تم جلب بيانات الطلب",
        request,
      );
    } catch (error) {
      next(error);
    }
  },
);

// Assign request manually (to a specific user OR to a specific team)
router.post(
  "/:id/assign",
  authorize(Permissions.ASSIGN_REQUESTS),
  validate({
    params: requestIdSchema,
    body: assignRequestSchema,
  }),
  async (req, res, next) => {
    try {
      const companyId = await companyOf(req);

      if (!companyId) {
        throw new AppError("يجب تحديد الشركة لإسناد الطلب", 400);
      }

      const request = await assignRequestManually(
        req.params.id!,
        companyId,
        req.user!,
        req.body.teamId
          ? { teamId: req.body.teamId }
          : { userId: req.body.userId },
      );

      return successResponse(
        res,
        200,
        req.body.teamId
          ? "تم توجيه الطلب للفريق بنجاح"
          : "تم إسناد الطلب بنجاح",
        request,
      );
    } catch (error) {
      next(error);
    }
  },
);

// Unassign request (فك الإسناد)
router.post(
  "/:id/unassign",
  authorize(Permissions.ASSIGN_REQUESTS),
  validate({
    params: requestIdSchema,
    body: unassignRequestSchema,
  }),
  async (req, res, next) => {
    try {
      const companyId = await companyOf(req);

      if (!companyId) {
        throw new AppError("يجب تحديد الشركة لفك إسناد الطلب", 400);
      }

      const request = await unassignRequest(
        req.params.id!,
        companyId,
        req.user!,
        { clearTeam: req.body.clearTeam },
      );

      return successResponse(
        res,
        200,
        "تم فك إسناد الطلب بنجاح",
        request,
      );
    } catch (error) {
      next(error);
    }
  },
);

export default router;
