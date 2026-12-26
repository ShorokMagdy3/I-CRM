import express from 'express'
import { prisma } from '../../lib/prisma.js';
import { successResponse } from '../../utils/responseHandler.js';
import { validate } from '../../middlewares/validate.js';
import { AppError } from '../../utils/appError.js';
import { createTeamSchema, updateTeamSchema, teamParamsSchema } from './team.schema.js';
import { authorize, protect } from '../../middlewares/protectRoutes.js';
import { Permissions } from '../../constants/permissions.js';
import { Roles } from '../../constants/roles.js';
import { departmentScope } from '../../utils/scope.js';
import type { Prisma } from '../../../generated/prisma/index.js';
import { ensureTeamDefaultGroup, syncUserTeamGroup } from '../groups/group.service.js';
import { getOrCreateTeamPipeline } from '../pipelines/pipeline.services.js';

const router = express.Router()

router.use(protect)

async function syncUserOrgFromTeam(
  userId: string,
  teamId: string,
  teamDeptId: string,
  tx: Prisma.TransactionClient,
): Promise<void> {
  const user = await tx.user.findUnique({ where: { id: userId }, include: { role: true } });
  if (!user) return;
  const department = await tx.department.findUnique({ where: { id: teamDeptId } });
  const data: any = {};
  if (user.role?.name !== Roles.ADMIN && user.role?.name !== Roles.MANAGER) {
    const leaderRole = await tx.role.findUnique({ where: { name: Roles.TEAM_LEADER } });
    if (leaderRole) data.roleId = leaderRole.id;
  }
  if (department) {
    data.departmentId = department.id;
    data.companyId = department.companyId || null;
  }
  data.teamId = teamId;
  await tx.user.update({ where: { id: userId }, data });
  await syncUserTeamGroup(tx, userId, user.teamId, teamId);
}

async function revertToUser(
  userId: string,
  tx: Prisma.TransactionClient,
): Promise<void> {
  const userRole = await tx.role.findUnique({ where: { name: Roles.USER } });
  if (!userRole) return;
  const user = await tx.user.findUnique({ where: { id: userId }, include: { role: true } });
  if (!user) return;
  if (user.role?.name === Roles.ADMIN || user.role?.name === Roles.MANAGER) {
    await syncUserTeamGroup(tx, userId, user.teamId, user.teamId);
    return;
  }
  const otherTeams = await tx.team.count({ where: { leaderId: userId } });
  if (otherTeams === 0) {
    await tx.user.update({
      where: { id: userId },
      data: { roleId: userRole.id, teamId: null, departmentId: null, companyId: null },
    });
    await syncUserTeamGroup(tx, userId, user.teamId, null);
  } else {
    await syncUserTeamGroup(tx, userId, user.teamId, user.teamId);
  }
}

const teamInclude = {
  department: { select: { id: true, name: true } },
  leader: { select: { id: true, name: true, email: true } },
  _count: { select: { users: true } },
} as const;

router
  .route('/')
  .get(authorize(Permissions.READ_TEAMS), async (req, res, next) => {
    const { departmentId } = req.query as { departmentId?: string };
    const roleName = req.user?.role?.name;
    const isAdmin = roleName === Roles.ADMIN;
    const isManager = roleName === Roles.MANAGER;
    const isDeptHead = roleName === Roles.HEAD_OF_DEPARTMENT;
    const actorCompanyId = req.user?.companyId || req.user?.managedCompany?.id || null;
    const userTeamId = req.user?.teamId || req.user?.ledTeam?.id || null;
    const isTeamScoped =
      !isAdmin &&
      !isManager &&
      !isDeptHead &&
      (Boolean(userTeamId) || roleName === Roles.TEAM_LEADER || roleName === Roles.USER);

    const scope = departmentScope(req.user!);
    const where: any = {
      ...scope,
      ...(departmentId ? { departmentId } : {}),
      ...(!isAdmin
        ? { department: { companyId: actorCompanyId || '__NO_COMPANY__' } }
        : {}),
      ...(isTeamScoped ? { id: userTeamId || '__NO_TEAM__' } : {}),
    };

    const teams = await prisma.team.findMany({
      where,
      include: teamInclude,
      orderBy: { createdAt: 'asc' },
    });
    return successResponse(res, 200, undefined, teams);
  })
  .post(authorize(Permissions.CREATE_TEAM), validate({ body: createTeamSchema }), async (req, res, next) => {
    let { name, departmentId, leaderId } = req.body;
    const isAdmin = req.user?.role?.name === Roles.ADMIN;
    const actorCompanyId = req.user?.companyId || req.user?.managedCompany?.id || null;

    const department = await prisma.department.findUnique({ where: { id: departmentId } });
    if (!department) {
      return next(new AppError('القسم غير موجود', 404));
    }
    if (!isAdmin) {
      if (!actorCompanyId || department.companyId !== actorCompanyId) {
        return next(new AppError('غير مسموح بإنشاء فريق في شركة أخرى', 403));
      }
      if (req.user?.role?.name === Roles.HEAD_OF_DEPARTMENT) {
        const headedDeptId = req.user.headedDepartment?.id || req.user.departmentId;
        if (headedDeptId && department.id !== headedDeptId) {
          return next(new AppError('غير مسموح بإنشاء فريق خارج قسمك', 403));
        }
      }
    }

    const existing = await prisma.team.findUnique({ where: { name_departmentId: { name, departmentId } } });
    if (existing) {
      return next(new AppError('فريق بنفس الاسم موجود بالفعل في هذا القسم', 400));
    }

    if (leaderId) {
      return next(new AppError('تعيين قائد الفريق يتم عبر نظام الدعوات (Invitations) فقط', 400));
    }

    const team = await prisma.$transaction(async (tx) => {
      const created = await tx.team.create({
        data: { name, departmentId, leaderId: leaderId || null },
        include: teamInclude,
      });
      await ensureTeamDefaultGroup(tx, created.id);
      if (leaderId) {
        await syncUserOrgFromTeam(leaderId, created.id, departmentId, tx);
      }
      return tx.team.findUniqueOrThrow({
        where: { id: created.id },
        include: teamInclude,
      });
    });

    await getOrCreateTeamPipeline(team.id);

    return successResponse(res, 201, 'تم إنشاء الفريق بنجاح', team);
  });

router
  .route('/:id')
  .get(authorize(Permissions.READ_TEAMS), validate({ params: teamParamsSchema }), async (req, res, next) => {
    const { id } = req.params;
    const roleName = req.user?.role?.name;
    const isAdmin = roleName === Roles.ADMIN;
    const isManager = roleName === Roles.MANAGER;
    const isDeptHead = roleName === Roles.HEAD_OF_DEPARTMENT;
    const actorCompanyId = req.user?.companyId || req.user?.managedCompany?.id || null;
    const userTeamId = req.user?.teamId || req.user?.ledTeam?.id || null;
    const isTeamScoped =
      !isAdmin &&
      !isManager &&
      !isDeptHead &&
      (Boolean(userTeamId) || roleName === Roles.TEAM_LEADER || roleName === Roles.USER);

    const scope = departmentScope(req.user!);
    const where: any = {
      id: isTeamScoped && userTeamId !== id ? '__NO_TEAM__' : id,
      ...scope,
      ...(!isAdmin && (isManager || (!isTeamScoped && !isDeptHead))
        ? { department: { companyId: actorCompanyId || '__NO_COMPANY__' } }
        : {}),
    };
    const team = await prisma.team.findFirst({
      where,
      include: {
        ...teamInclude,
        users: {
          select: { id: true, name: true, email: true, role: { select: { id: true, name: true } } },
        },
      },
    });

    if (!team) {
      return next(new AppError('الفريق غير موجود', 404));
    }

    return successResponse(res, 200, undefined, team);
  })
  .patch(authorize(Permissions.UPDATE_TEAM), validate({ params: teamParamsSchema, body: updateTeamSchema }), async (req, res, next) => {
    const { id } = req.params;
    let { name, departmentId, leaderId } = req.body;
    const isAdmin = req.user?.role?.name === Roles.ADMIN;
    const actorCompanyId = req.user?.companyId || req.user?.managedCompany?.id || null;

    const scope = departmentScope(req.user!);
    const team = await prisma.team.findFirst({
      where: {
        id,
        ...scope,
        ...(!isAdmin ? { department: { companyId: actorCompanyId || '__NO_COMPANY__' } } : {}),
      },
      include: { department: { select: { companyId: true } } },
    });
    if (!team) {
      return next(new AppError('الفريق غير موجود', 404));
    }

    if (departmentId) {
      const department = await prisma.department.findUnique({ where: { id: departmentId } });
      if (!department) {
        return next(new AppError('القسم غير موجود', 404));
      }
      if (team.department?.companyId && department.companyId !== team.department.companyId) {
        return next(new AppError('لا يمكن نقل الفريق إلى شركة أخرى', 400));
      }
      if (!isAdmin && (!actorCompanyId || department.companyId !== actorCompanyId)) {
        return next(new AppError('غير مسموح بنقل الفريق إلى شركة أخرى', 403));
      }
    }

    if (name !== undefined) {
      const deptId = departmentId || team.departmentId;
      const existing = await prisma.team.findUnique({ where: { name_departmentId: { name, departmentId: deptId } } });
      if (existing && existing.id !== id) {
        return next(new AppError('فريق بنفس الاسم موجود بالفعل في هذا القسم', 400));
      }
    }

    if (leaderId !== undefined && leaderId !== null) {
      return next(new AppError('تعيين قائد الفريق يتم عبر نظام الدعوات أو ترقية موظف داخل نفس الشركة فقط (يمكن إرسال null للإزالة فقط)', 400));
    }

    const data: any = {};
    if (name !== undefined) data.name = name;
    if (departmentId !== undefined) data.departmentId = departmentId;
    if (leaderId !== undefined) data.leaderId = leaderId;

    const effectiveDeptId = departmentId || team.departmentId;
    const oldLeaderId = team.leaderId;
    const updated = await prisma.$transaction(async (tx) => {
      await tx.team.update({
        where: { id },
        data,
        include: teamInclude,
      });
      await ensureTeamDefaultGroup(tx, id);

      if (leaderId && leaderId !== oldLeaderId) {
        if (oldLeaderId) {
          await revertToUser(oldLeaderId, tx);
          const defaultGroup = await tx.group.findUnique({
            where: { teamId: id },
            select: { id: true },
          });
          if (defaultGroup) {
            await tx.groupMember.updateMany({
              where: {
                groupId: defaultGroup.id,
                userId: oldLeaderId,
                role: 'ADMIN',
              },
              data: { role: 'MEMBER' },
            });
          }
        }
        await syncUserOrgFromTeam(leaderId, id, effectiveDeptId, tx);
      } else if (leaderId === null && oldLeaderId) {
        await revertToUser(oldLeaderId, tx);
        const defaultGroup = await tx.group.findUnique({
          where: { teamId: id },
          select: { id: true },
        });
        if (defaultGroup) {
          await tx.groupMember.updateMany({
            where: {
              groupId: defaultGroup.id,
              userId: oldLeaderId,
              role: 'ADMIN',
            },
            data: { role: 'MEMBER' },
          });
        }
      } else if (oldLeaderId && departmentId && departmentId !== team.departmentId) {
        await syncUserOrgFromTeam(oldLeaderId, id, effectiveDeptId, tx);
      }

      return tx.team.findUniqueOrThrow({ where: { id }, include: teamInclude });
    });

    return successResponse(res, 200, 'تم تحديث الفريق بنجاح', updated);
  })
  .delete(authorize(Permissions.DELETE_TEAM), validate({ params: teamParamsSchema }), async (req, res, next) => {
    const { id } = req.params;
    const isAdmin = req.user?.role?.name === Roles.ADMIN;
    const actorCompanyId = req.user?.companyId || req.user?.managedCompany?.id || null;

    const scope = departmentScope(req.user!);
    const team = await prisma.team.findFirst({
      where: {
        id,
        ...scope,
        ...(!isAdmin ? { department: { companyId: actorCompanyId || '__NO_COMPANY__' } } : {}),
      },
      include: { _count: { select: { users: true } } },
    });
    if (!team) {
      return next(new AppError('الفريق غير موجود', 404));
    }
    if (team._count.users > 0) {
      return next(new AppError('لا يمكن حذف الفريق لأن لديه أعضاء', 400));
    }

    await prisma.team.delete({ where: { id } });

    return successResponse(res, 200, 'تم حذف الفريق بنجاح', undefined);
  });

export default router
