import express from 'express';
import { prisma } from '../../lib/prisma.js';
import { successResponse } from '../../utils/responseHandler.js';
import { protect, authorize } from '../../middlewares/protectRoutes.js';
import { Roles } from '../../constants/roles.js';
import { Permissions } from '../../constants/permissions.js';

const router = express.Router();

export const getOrganizationalStructure = async (req: any, res: any, next: any) => {
  try {
    const roleName = req.user?.role?.name;
    const isSuperAdmin = roleName === Roles.ADMIN;
    const isManager = roleName === Roles.MANAGER;
    const isDeptHead = roleName === Roles.HEAD_OF_DEPARTMENT;
    const userCompanyId = req.user?.companyId || req.user?.managedCompany?.id;
    const userDeptId = req.user?.headedDepartment?.id || req.user?.departmentId || null;
    const userTeamId = req.user?.ledTeam?.id || req.user?.teamId || null;
    const isTeamScoped =
      !isSuperAdmin &&
      !isManager &&
      !isDeptHead &&
      (Boolean(userTeamId) || roleName === Roles.TEAM_LEADER || roleName === Roles.USER);

    const companyFilter: any = {};
    if (!isSuperAdmin) {
      companyFilter.id = userCompanyId || '__NO_COMPANY__';
    } else if (req.query.companyId) {
      companyFilter.id = String(req.query.companyId);
    }

    const departmentWhere: any = isDeptHead
      ? { id: userDeptId || '__NO_DEPARTMENT__' }
      : isTeamScoped
        ? { teams: { some: { id: userTeamId || '__NO_TEAM__' } } }
        : undefined;

    const teamWhere: any = isTeamScoped
      ? { id: userTeamId || '__NO_TEAM__' }
      : undefined;

    const userSelect = {
      id: true,
      name: true,
      email: true,
      jobTitle: true,
      profileImageUrl: true,
      availability: true,
      onlineSince: true,
      lastOfflineAt: true,
      role: { select: { id: true, name: true } },
    } as const;

    const companies = await prisma.company.findMany({
      where: companyFilter,
      include: {
        manager: { select: userSelect },
        departments: {
          ...(departmentWhere ? { where: departmentWhere } : {}),
          include: {
            head: { select: userSelect },
            teams: {
              ...(teamWhere ? { where: teamWhere } : {}),
              include: {
                leader: { select: userSelect },
                users: { where: { isActive: true }, select: userSelect },
              },
              orderBy: { createdAt: 'asc' },
            },
            users: {
              where: isTeamScoped ? { id: '__NONE__' } : { teamId: null, isActive: true },
              select: userSelect,
            },
          },
          orderBy: { createdAt: 'asc' },
        },
        employees: {
          where: isDeptHead || isTeamScoped ? { id: '__NONE__' } : { departmentId: null, isActive: true },
          select: userSelect,
        },
        _count: {
          select: {
            employees: { where: { isActive: true } },
            departments: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    const companyIds = companies.map((c) => c.id);
    const companyRoleManagers = companyIds.length > 0
      ? await prisma.user.findMany({
        where: {
          companyId: { in: companyIds },
          isActive: true,
          role: { name: Roles.MANAGER },
        },
        select: {
          ...userSelect,
          companyId: true,
          managedCompany: { select: { id: true } },
        },
        orderBy: { createdAt: 'asc' },
      })
      : [];

    const roleManagersByCompany = new Map<string, any[]>();
    for (const { companyId, managedCompany, ...mgr } of companyRoleManagers) {
      if (!companyId) continue;
      if (managedCompany?.id && managedCompany.id !== companyId) continue;
      const list = roleManagersByCompany.get(companyId) ?? [];
      list.push(mgr);
      roleManagersByCompany.set(companyId, list);
    }

    const formattedCompanies = companies.map((comp) => {
      let totalTeams = 0;

      const managersMap = new Map<string, any>();
      if (comp.manager) {
        managersMap.set(comp.manager.id, comp.manager);
      }
      const roleManagers = roleManagersByCompany.get(comp.id) ?? [];
      for (const mgr of roleManagers) {
        if (!managersMap.has(mgr.id)) {
          managersMap.set(mgr.id, mgr);
        }
      }
      const managers = Array.from(managersMap.values());
      const managerIdsSet = new Set(managersMap.keys());

      // Count how many managers are included in comp._count.employees (i.e. have companyId === comp.id)
      const managersCountedAsEmployees = new Set<string>(roleManagers.map((m) => m.id));
      if (comp.manager && comp.employees.some((e) => e.id === comp.manager!.id)) {
        managersCountedAsEmployees.add(comp.manager.id);
      }
      const totalEmployeesCount = Math.max(0, comp._count.employees - managersCountedAsEmployees.size);

      const departments = comp.departments.map((dept) => {
        totalTeams += dept.teams.length;
        const teamMembersCount = dept.teams.reduce((acc, t) => acc + t.users.length, 0);
        const directEmployeesCount = dept.users.length;
        const totalDeptEmployees = teamMembersCount + directEmployeesCount;

        return {
          id: dept.id,
          name: dept.name,
          createdAt: dept.createdAt,
          head: dept.head,
          stats: {
            teamsCount: dept.teams.length,
            employeesCount: totalDeptEmployees,
          },
          teams: dept.teams.map((team) => ({
            id: team.id,
            name: team.name,
            createdAt: team.createdAt,
            leader: team.leader,
            stats: {
              membersCount: team.users.length,
            },
            members: team.users,
          })),
          directEmployees: dept.users,
        };
      });

      const unassignedEmployees = comp.employees.filter(
        (emp) => !managerIdsSet.has(emp.id) && emp.role?.name !== Roles.MANAGER,
      );

      return {
        id: comp.id,
        name: comp.name,
        tradeName: comp.tradeName,
        logoUrl: comp.logoUrl,
        email: comp.email,
        phoneNumber: comp.phoneNumber,
        address: comp.address,
        createdAt: comp.createdAt,
        manager: comp.manager ?? managers[0] ?? null,
        managers,
        stats: {
          totalDepartmentsCount: comp.departments.length,
          totalTeamsCount: totalTeams,
          totalManagersCount: managers.length,
          totalEmployeesCount,
        },
        departments,
        unassignedEmployees,
      };
    });

    const responseData = {
      user: {
        id: req.user?.id,
        name: req.user?.name,
        email: req.user?.email,
        jobTitle: req.user?.jobTitle,
        profileImageUrl: req.user?.profileImageUrl,
        role: req.user?.role?.name,
      },
      companies: formattedCompanies,
    };

    return successResponse(res, 200, 'تم جلب الهيكل التنظيمي بنجاح', responseData);
  } catch (err) {
    next(err);
  }
};

router.get('/', protect, authorize(Permissions.READ_ORG_STRUCTURES), getOrganizationalStructure);

export default router;
