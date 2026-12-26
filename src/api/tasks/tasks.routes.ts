import express, { type Request } from "express";
import { authorize, protect } from "../../middlewares/protectRoutes.js";
import { prisma } from "../../lib/prisma.js";
import { Permissions } from "../../constants/permissions.js";
import { Roles } from "../../constants/roles.js";
import { errorResponse, successResponse } from "../../utils/responseHandler.js";
import { validate } from "../../middlewares/validate.js";
import { AppError } from "../../utils/appError.js";
import {
  createTaskSchema,
  updateTaskSchema,
  taskParamsSchema,
  taskListQuerySchema,
  updateTaskStatusSchema,
} from "./task.schema.js";
import {
  getAllTasks,
  getOneTask,
  getTaskById,
  getUserTasks,
} from "./task.services.js";
import { getActorCompanyId, getDepartmentUserIds, getReviewableUserIds } from "../../utils/scope.js";

const NO_COMPANY_SENTINEL = "__NO_COMPANY__";

const router = express.Router();

router.use(protect);

// [ ADMIN ] Get all tasks
router.get("/", validate({ query: taskListQuerySchema }), async (req: any, res) => {
  if (!req.user || !req.user.id || !req.user.role) {
    return res.status(401).json({ message: "غير مصرح به: المستخدم غير موجود" });
  }

  const user = req.user;
  const userId = req.user.id;
  const isAdmin = user.role.name === Roles.ADMIN;
  const isManager = user.role.name === Roles.MANAGER;
  const actorCompanyId = getActorCompanyId(user);
  const scopedCompanyId = isAdmin
    ? (typeof req.query.companyId === "string" && req.query.companyId.trim() ? req.query.companyId.trim() : null)
    : (actorCompanyId || NO_COMPANY_SENTINEL);

  if (user?.role.permissions.includes(Permissions.READ_ALL_TASKS)) {
    const deptUserIds = isAdmin || isManager ? null : await getDepartmentUserIds(user);
    const tasks = await getAllTasks(deptUserIds, scopedCompanyId);
    return successResponse(res, 200, "تم جلب جميع المهام بنجاح", tasks);
  } else {
    const reviewableUserIds = await getReviewableUserIds(user);
    if (reviewableUserIds.length > 0) {
      const allowedUserIds = Array.from(new Set([userId, ...reviewableUserIds]));
      const tasks = await getAllTasks(allowedUserIds, scopedCompanyId);
      return successResponse(res, 200, "تم جلب المهام بنجاح", tasks);
    }
    const tasks = await getUserTasks(userId, scopedCompanyId);
    return successResponse(
      res,
      200,
      "تم جلب المهام المعينة لي بنجاح",
      tasks,
    );
  }
});

// [ADMIN/USER] Get a specific task by ID (admin: any, user: only assigned)
router.get(
  "/:id",
  validate({ params: taskParamsSchema }),
  async (req: Request<{ id: string }>, res, next) => {
    const { id } = req.params;
    const userId = req.user?.id!;
    const userPermissions = req.user?.role.permissions;
    if (!userPermissions) {
      return next(new AppError("لا توجد صلاحيات لهذا المستخدم", 400));
    }
    const isAdmin = req.user?.role.name === Roles.ADMIN;
    const isManager = req.user?.role.name === Roles.MANAGER;
    const actorCompanyId = getActorCompanyId(req.user);
    const scopedCompanyId = isAdmin ? null : (actorCompanyId || NO_COMPANY_SENTINEL);
    const canReadAll = userPermissions.includes(Permissions.READ_ALL_TASKS);
    const deptUserIds = canReadAll && !isAdmin && !isManager ? await getDepartmentUserIds(req.user!) : null;
    const reviewableUserIds = canReadAll ? [] : await getReviewableUserIds(req.user!);

    const task = !canReadAll && reviewableUserIds.length > 0
      ? await getOneTask(true, userId, id, Array.from(new Set([userId, ...reviewableUserIds])), scopedCompanyId)
      : await getOneTask(canReadAll, userId, id, deptUserIds, scopedCompanyId);

    if (!task) {
      return next(
        new AppError(
          "المهمة غير موجودة أو أنت غير معين عليها",
          403,
        ),
      );
    }

    return successResponse(res, 200, "تم جلب المهمة بنجاح", task);
  },
);

// [ADMIN] Create a new task and assign to users
router.post(
  "/",
  authorize(Permissions.CREATE_TASK),
  validate({ body: createTaskSchema }),
  async (req, res, next) => {
    let { title, description, assignedTo, endDate, companyId: requestedCompanyId } = req.body;
    const isAdmin = req.user?.role.name === Roles.ADMIN;
    const actorCompanyId = getActorCompanyId(req.user);

    if (!isAdmin) {
      if (!actorCompanyId) {
        return next(new AppError("لا يمكن إنشاء مهمة بدون شركة مرتبطة بحسابك", 403));
      }
      if (requestedCompanyId && requestedCompanyId !== actorCompanyId) {
        return next(new AppError("غير مسموح بإنشاء مهمة في شركة أخرى", 403));
      }
    }

    const deptUserIds = await getDepartmentUserIds(req.user!);
    const normalizedAssignedTo = assignedTo
      ? (Array.isArray(assignedTo) ? assignedTo : [assignedTo])
      : [];

    if (deptUserIds && normalizedAssignedTo.length > 0) {
      const invalid = normalizedAssignedTo.filter((id: string) => !deptUserIds.includes(id));
      if (invalid.length > 0) {
        return next(new AppError("بعض المستخدمين المعينين ليسوا في قسمك", 400));
      }
    }

    let taskCompanyId: string | null = isAdmin ? (requestedCompanyId || null) : actorCompanyId;
    if (isAdmin && !taskCompanyId && normalizedAssignedTo.length > 0) {
      const firstAssignee = await prisma.user.findUnique({
        where: { id: normalizedAssignedTo[0] },
        select: { companyId: true, managedCompany: { select: { id: true } } },
      });
      taskCompanyId = firstAssignee?.companyId || firstAssignee?.managedCompany?.id || null;
    }

    const connectIds =
      normalizedAssignedTo.length > 0
        ? normalizedAssignedTo
        : deptUserIds !== null && req.user?.id
          ? [req.user.id]
          : [];

    const task = await prisma.task.create({
      data: {
        title,
        description,
        endDate,
        ...(taskCompanyId ? { companyId: taskCompanyId } : {}),
        assignedTo: {
          connect: connectIds.map((id: string) => ({ id })),
        },
      },
    });
    return successResponse(res, 201, "تم إنشاء المهمة", task);
  },
);

// [ADMIN] Update a task (except status)
router.patch(
  "/:id",
  authorize(Permissions.UPDATE_TASK),
  validate({ params: taskParamsSchema, body: updateTaskSchema }),
  async (req: Request<{ id: string }>, res, next) => {
    const { id } = req.params;
    let { assignedTo, endDate, companyId: _ignoredCompanyId, ...rest } = req.body;
    const isAdmin = req.user?.role.name === Roles.ADMIN;
    const isManager = req.user?.role.name === Roles.MANAGER;
    const actorCompanyId = getActorCompanyId(req.user);
    const scopedCompanyId = isAdmin ? null : (actorCompanyId || NO_COMPANY_SENTINEL);
    const normalizedAssignedTo =
      assignedTo !== undefined
        ? (Array.isArray(assignedTo) ? assignedTo : [assignedTo])
        : undefined;

    const [deptUserIds, task] = await Promise.all([
      getDepartmentUserIds(req.user!),
      getTaskById(id),
    ]);
    if (!task) {
      return next(new AppError("المهمة غير موجودة", 404));
    }
    if (!isAdmin) {
      const taskInScope = await prisma.task.findFirst({
        where: {
          id,
          companyId: scopedCompanyId!,
          ...(!isManager && deptUserIds !== null ? { assignedTo: { some: { id: { in: deptUserIds } } } } : {}),
        },
        select: { id: true },
      });
      if (!taskInScope) {
        return next(new AppError("المهمة غير موجودة في نطاقك", 403));
      }
    }
    if (deptUserIds && normalizedAssignedTo) {
      const invalid = normalizedAssignedTo.filter((id: string) => !deptUserIds.includes(id));
      if (invalid.length > 0) {
        return next(new AppError("بعض المستخدمين المعينين ليسوا في قسمك", 400));
      }
    }

    const updatedTask = await prisma.task.update({
      where: { id },
      data: {
        ...rest,

        ...(endDate && {
          endDate,
        }),

        ...(normalizedAssignedTo && {
          assignedTo: {
            set: normalizedAssignedTo.map((userId: string) => ({ id: userId })),
          },
        }),
      },
      select: {
        id: true,
        title: true,
        description: true,
        status: true,
        endDate: true,
        companyId: true,
        assignedTo: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
    });
    return successResponse(res, 200, "تم تحديث المهمة بنجاح", updatedTask);
  },
);

// [USER] Update status of an assigned task
router.patch(
  "/status/:id",
  validate({ params: taskParamsSchema, body: updateTaskStatusSchema }),
  async (req: Request<{ id: string }>, res, next) => {
    const { id } = req.params;
    const data = req.body;

    if (!req.user || !req.user.id) {
      return res.status(401).json({ message: "غير مصرح به: المستخدم غير موجود" });
    }
    const userId = req.user.id;
    const isAdmin = req.user.role?.name === Roles.ADMIN;
    const isManager = req.user.role?.name === Roles.MANAGER;
    const actorCompanyId = getActorCompanyId(req.user);
    const scopedCompanyId = isAdmin ? null : (actorCompanyId || NO_COMPANY_SENTINEL);

    const task = await prisma.task.findFirst({
      where: {
        id,
        ...(scopedCompanyId ? { companyId: scopedCompanyId } : {}),
        assignedTo: {
          some: { id: userId },
        },
      },
    });
    if (!task) {
      if (req.user.role?.permissions.includes(Permissions.UPDATE_TASK)) {
        const deptUserIds = isAdmin || isManager ? null : await getDepartmentUserIds(req.user!);
        const existingTask = await prisma.task.findFirst({
          where: {
            id,
            ...(scopedCompanyId ? { companyId: scopedCompanyId } : {}),
            ...(deptUserIds !== null ? { assignedTo: { some: { id: { in: deptUserIds } } } } : {}),
          },
        });
        if (!existingTask) {
          return next(new AppError("المهمة غير موجودة", 404));
        }
      } else {
        return next(
          new AppError("أنت غير معين على هذه المهمة وأنت غير مدير", 403),
        );
      }
    }

    const updatedTask = await prisma.task.update({
      where: { id: id! },
      data: data,
      select: {
        id: true,
        title: true,
        description: true,
        status: true,
        startDate: true,
        endDate: true,
      },
    });
    return successResponse(res, 200, "تم تحديث حالة المهمة", updatedTask);
  },
);

// [ADMIN] Delete a task
router.delete(
  "/:id",
  authorize(Permissions.DELETE_TASK),
  validate({ params: taskParamsSchema }),
  async (req, res, next) => {
    const { id } = req.params;
    const isAdmin = req.user?.role.name === Roles.ADMIN;
    const isManager = req.user?.role.name === Roles.MANAGER;
    const actorCompanyId = getActorCompanyId(req.user);
    const scopedCompanyId = isAdmin ? null : (actorCompanyId || NO_COMPANY_SENTINEL);

    const deptUserIds = isAdmin || isManager ? null : await getDepartmentUserIds(req.user!);
    const where: any = {
      id: id!,
      ...(scopedCompanyId ? { companyId: scopedCompanyId } : {}),
      ...(deptUserIds ? { assignedTo: { some: { id: { in: deptUserIds } } } } : {}),
    };

    const task = await prisma.task.findFirst({ where });
    if (!task) {
      return next(new AppError("المهمة بهذا المعرف غير موجودة", 404));
    }

    await prisma.task.delete({ where: { id: id! } });
    return successResponse(res, 204, "تم حذف المهمة", undefined);
  },
);

export default router;
