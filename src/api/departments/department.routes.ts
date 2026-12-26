import express from 'express'
import { prisma } from '../../lib/prisma.js';
import { successResponse } from '../../utils/responseHandler.js';
import { validate } from '../../middlewares/validate.js';
import { AppError } from '../../utils/appError.js';
import { createDepartmentSchema, updateDepartmentSchema, departmentParamsSchema } from './department.schema.js';
import { authorize, protect } from '../../middlewares/protectRoutes.js';
import { Permissions } from '../../constants/permissions.js';
import { Roles } from '../../constants/roles.js';
import { departmentIdScope } from '../../utils/scope.js';

const router = express.Router()

router.use(protect)

import type { Prisma } from '../../../generated/prisma/index.js';
import { syncUserTeamGroup } from '../groups/group.service.js';

async function assignHeadRole(
  userId: string,
  departmentId: string,
  client: Prisma.TransactionClient,
): Promise<void> {
  const user = await client.user.findUnique({ where: { id: userId }, include: { role: true } });
  if (!user) return;
  const department = await client.department.findUnique({ where: { id: departmentId } });
  const data: any = {};
  if (user.role?.name !== Roles.ADMIN && user.role?.name !== Roles.MANAGER) {
    const headRole = await client.role.findUnique({ where: { name: Roles.HEAD_OF_DEPARTMENT } });
    if (headRole) data.roleId = headRole.id;
  }
  if (department) {
    data.departmentId = department.id;
    data.companyId = department.companyId || null;
  }
  data.teamId = null;
  await client.user.update({
    where: { id: userId },
    data,
  });
  await syncUserTeamGroup(client, userId, user.teamId, null);
}

async function revertHeadToUser(userId: string, client: any = prisma): Promise<void> {
  const user = await client.user.findUnique({ where: { id: userId }, include: { role: true } });
  if (!user) return;
  if (user.role?.name === Roles.ADMIN || user.role?.name === Roles.MANAGER) return;
  const otherDepts = await client.department.count({ where: { headId: userId } });
  if (otherDepts === 0) {
    const userRole = await client.role.findUnique({ where: { name: Roles.USER } });
    if (userRole) {
      await client.user.update({
        where: { id: userId },
        data: { roleId: userRole.id },
      });
    }
  }
}

const departmentInclude = {
  head: { select: { id: true, name: true, email: true } },
  teams: {
    select: {
      id: true,
      name: true,
      leader: { select: { id: true, name: true, email: true } },
      _count: { select: { users: true } },
    },
  },
  _count: { select: { users: true, teams: true } },
} as const;

function buildDepartmentWhere(user: Express.Request['user'], id?: string) {
  const roleName = user?.role?.name;
  const isAdmin = roleName === Roles.ADMIN;
  const actorCompanyId = user?.companyId || user?.managedCompany?.id || null;
  const base: any = id ? { id } : {};

  if (isAdmin) return base;

  const companyFilter = { companyId: actorCompanyId || '__NO_COMPANY__' };

  if (roleName === Roles.HEAD_OF_DEPARTMENT) {
    const deptId = user?.headedDepartment?.id || user?.departmentId || '__NO_DEPARTMENT__';
    return { ...base, ...companyFilter, id: id ? (id === deptId ? id : '__NO_DEPARTMENT__') : deptId };
  }

  if (roleName === Roles.TEAM_LEADER || roleName === Roles.USER) {
    const deptId = user?.departmentId || '__NO_DEPARTMENT__';
    return { ...base, ...companyFilter, id: id ? (id === deptId ? id : '__NO_DEPARTMENT__') : deptId };
  }

  return { ...base, ...companyFilter };
}

router
  .route('/')
  .get(authorize(Permissions.READ_DEPARTMENTS), async (req, res, next) => {
    const where = buildDepartmentWhere(req.user);

    const departments = await prisma.department.findMany({
      where,
      include: departmentInclude,
      orderBy: { createdAt: 'asc' },
    });
    return successResponse(res, 200, undefined, departments);
  })
  .post(authorize(Permissions.CREATE_DEPARTMENT), validate({ body: createDepartmentSchema }), async (req, res, next) => {
    let { name, companyId, headId, canManageAllRequests } = req.body;
    const isAdmin = req.user?.role?.name === Roles.ADMIN;

    if (!isAdmin) {
      const actorCompanyId = req.user?.companyId || req.user?.managedCompany?.id;
      if (!actorCompanyId) {
        return next(new AppError('لا يمكن إنشاء قسم بدون شركة مرتبطة بحسابك', 403));
      }
      if (companyId && companyId !== actorCompanyId) {
        return next(new AppError('غير مسموح بإنشاء قسم في شركة أخرى', 403));
      }
      companyId = actorCompanyId;
    }

    const existing = await prisma.department.findFirst({ where: { name, companyId: companyId || null } });
    if (existing) {
      return next(new AppError('قسم بنفس الاسم موجود بالفعل في هذه الشركة', 400));
    }

    if (companyId) {
      const company = await prisma.company.findUnique({ where: { id: companyId } });
      if (!company) {
        return next(new AppError('الشركة غير موجودة', 404));
      }
    }

    if (headId) {
      return next(new AppError('تعيين رئيس القسم يتم عبر نظام الدعوات (Invitations) فقط', 400));
    }

    const department = await prisma.$transaction(async (tx) => {
      const created = await tx.department.create({
        data: {
          name,
          companyId: companyId || null,
          headId: headId || null,
          ...(canManageAllRequests !== undefined ? { canManageAllRequests } : {}),
        },
        include: departmentInclude,
      });

      if (headId) {
        await assignHeadRole(headId, created.id, tx);
        if (created._count) {
          created._count.users = (created._count.users || 0) + 1;
        }
      }

      return created;
    });

    return successResponse(res, 201, 'تم إنشاء القسم بنجاح', department);
  });

router
  .route('/:id')
  .get(authorize(Permissions.READ_DEPARTMENTS), validate({ params: departmentParamsSchema }), async (req, res, next) => {
    const { id } = req.params;
    const where = buildDepartmentWhere(req.user, id);

    const department = await prisma.department.findFirst({
      where,
      include: {
        ...departmentInclude,
        users: {
          select: { id: true, name: true, email: true, role: { select: { id: true, name: true } } },
        },
      },
    });

    if (!department) {
      return next(new AppError('القسم غير موجود', 404));
    }

    return successResponse(res, 200, undefined, department);
  })
  .patch(authorize(Permissions.UPDATE_DEPARTMENT), validate({ params: departmentParamsSchema, body: updateDepartmentSchema }), async (req, res, next) => {
    const { id } = req.params;
    let { name, companyId, headId, canManageAllRequests } = req.body;

    const isAdmin = req.user?.role?.name === Roles.ADMIN;
    const isManager = req.user?.role?.name === Roles.MANAGER;
    if (canManageAllRequests !== undefined && !isAdmin && !isManager) {
      return next(new AppError('فقط المدير أو الأدمن يمكنه تعديل صلاحية استقبال كل الطلبات للقسم', 403));
    }
    const actorCompanyId = req.user?.companyId || req.user?.managedCompany?.id || null;
    const where = buildDepartmentWhere(req.user, id);

    const department = await prisma.department.findFirst({ where });
    if (!department) {
      return next(new AppError('القسم غير موجود', 404));
    }

    if (companyId !== undefined && department.companyId && companyId !== department.companyId) {
      return next(new AppError('لا يمكن نقل القسم إلى شركة أخرى', 400));
    }
    if (!isAdmin && companyId !== undefined && companyId !== actorCompanyId) {
      return next(new AppError('غير مسموح بنقل القسم إلى شركة أخرى', 403));
    }

    if (name !== undefined && name !== department.name) {
      const deptCompanyId = companyId !== undefined ? companyId : department.companyId;
      const existing = await prisma.department.findFirst({ where: { name, companyId: deptCompanyId, NOT: { id } } });
      if (existing) {
        return next(new AppError('قسم بنفس الاسم موجود بالفعل في هذه الشركة', 400));
      }
    }

    if (companyId !== undefined) {
      if (companyId) {
        const company = await prisma.company.findUnique({ where: { id: companyId } });
        if (!company) {
          return next(new AppError('الشركة غير موجودة', 404));
        }
      }
    }

    if (headId !== undefined && headId !== null) {
      return next(new AppError('تعيين رئيس القسم يتم عبر نظام الدعوات أو ترقية موظف داخل نفس الشركة فقط (يمكن إرسال null للإزالة فقط)', 400));
    }

    const data: any = {};
    if (name !== undefined) data.name = name;
    if (companyId !== undefined) data.companyId = companyId;
    if (headId !== undefined) data.headId = headId;
    if (canManageAllRequests !== undefined) data.canManageAllRequests = canManageAllRequests;

    const oldHeadId = department.headId;

    const updated = await prisma.$transaction(async (tx) => {
      const dept = await tx.department.update({
        where: { id },
        data,
        include: departmentInclude,
      });

      if (headId && headId !== oldHeadId) {
        await assignHeadRole(headId, id, tx);
      }
      if (oldHeadId && headId !== undefined && headId !== oldHeadId) {
        await revertHeadToUser(oldHeadId, tx);
      }

      return dept;
    });

    return successResponse(res, 200, 'تم تحديث القسم بنجاح', updated);
  })
  .delete(authorize(Permissions.DELETE_DEPARTMENT), validate({ params: departmentParamsSchema }), async (req, res, next) => {
    const { id } = req.params;
    const where = buildDepartmentWhere(req.user, id);

    const department = await prisma.department.findFirst({
      where,
    });
    if (!department) {
      return next(new AppError('القسم غير موجود', 404));
    }

    await prisma.$transaction(async (tx) => {
      const teams = await tx.team.findMany({
        where: { departmentId: id },
        select: { id: true },
      });
      const teamIds = teams.map((team) => team.id);
      if (teamIds.length > 0) {
        const users = await tx.user.findMany({
          where: { teamId: { in: teamIds } },
          select: { id: true, teamId: true },
        });
        for (const user of users) {
          if (user.teamId) {
            await syncUserTeamGroup(tx, user.id, user.teamId, null);
          }
        }
      }
      await tx.department.delete({ where: { id } });
      if (department.headId) {
        await revertHeadToUser(department.headId, tx);
      }
    });

    return successResponse(res, 200, 'تم حذف القسم والفرق التابعة له بنجاح', undefined);
  });

export default router
