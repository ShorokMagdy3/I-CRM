import { prisma } from "../lib/prisma.js";
import type { Role, User } from "../../generated/prisma/index.js";
import { Roles } from "../constants/roles.js";
import { Permissions } from "../constants/permissions.js";
import { AppError } from "./appError.js";

export type UserWithScope = User & {
  role: Role;
  headedDepartment?: { id: string } | null;
  ledTeam?: { id: string } | null;
  managedCompany?: { id: string } | null;
};

export function userScope(user: UserWithScope): any {
  const companyId = user.companyId || user.managedCompany?.id || null;

  if (user.role.name === Roles.ADMIN) {
    return {
      role: {
        name: { not: Roles.ADMIN },
      },
    };
  }

  if (user.role.name === Roles.MANAGER) {
    if (companyId) {
      return {
        companyId,
        role: {
          name: {
            notIn: [Roles.ADMIN, Roles.MANAGER],
          },
        },
      };
    }
    return { companyId: '__NO_COMPANY__' };
  }

  if (user.role.name === Roles.HEAD_OF_DEPARTMENT) {
    const departmentId = user.headedDepartment?.id || user.departmentId || null;
    if (!departmentId) {
      return { id: '__NO_SUBORDINATES__' };
    }
    return {
      ...(companyId ? { companyId } : {}),
      departmentId,
      role: {
        name: {
          notIn: [Roles.ADMIN, Roles.MANAGER, Roles.HEAD_OF_DEPARTMENT],
        },
      },
    };
  }

  if (user.role.name === Roles.TEAM_LEADER) {
    const teamId = user.ledTeam?.id || user.teamId || null;
    if (!teamId) {
      return { id: '__NO_SUBORDINATES__' };
    }
    return {
      ...(companyId ? { companyId } : {}),
      teamId,
      role: {
        name: {
          notIn: [Roles.ADMIN, Roles.MANAGER, Roles.HEAD_OF_DEPARTMENT, Roles.TEAM_LEADER],
        },
      },
    };
  }

  if (user.role.name === Roles.USER) {
    return { id: '__NO_SUBORDINATES__' };
  }

  // Custom roles (e.g., QA / Reviewer) with READ_USERS see non-management users in their company
  if (companyId) {
    return {
      companyId,
      ...(user.id ? { id: { not: user.id } } : {}),
      role: {
        name: {
          notIn: [Roles.ADMIN, Roles.MANAGER, Roles.HEAD_OF_DEPARTMENT, Roles.TEAM_LEADER],
        },
      },
    };
  }

  return { id: '__NO_SUBORDINATES__' };
}

function getDepartmentFromUser(user: UserWithScope): { departmentId?: string } | {} {
  if (user.role.name === Roles.ADMIN) return {};
  if (user.role.name === Roles.MANAGER) return {};
  if (user.role.name === Roles.HEAD_OF_DEPARTMENT && user.headedDepartment) {
    return { departmentId: user.headedDepartment.id };
  }
  return {};
}

function getDepartmentIdFromUser(user: UserWithScope): { id?: string } | {} {
  if (user.role.name === Roles.ADMIN) return {};
  if (user.role.name === Roles.MANAGER) return {};
  if (user.role.name === Roles.HEAD_OF_DEPARTMENT && user.headedDepartment) {
    return { id: user.headedDepartment.id };
  }
  return {};
}

export function departmentScope(user: UserWithScope): { departmentId?: string } | {} {
  return getDepartmentFromUser(user);
}

export function departmentIdScope(user: UserWithScope): { id?: string } | {} {
  return getDepartmentIdFromUser(user);
}

export function getActorCompanyId(
  user?: {
    companyId?: string | null;
    managedCompany?: { id: string } | null;
  } | null,
): string | null {
  return user?.companyId || user?.managedCompany?.id || null;
}

/**
 * The company a request acts on. Only ADMIN may name a company other than their own.
 * Returns null when there is none; the caller decides whether that is an error.
 */
export function resolveTargetCompanyId(
  user: { role?: { name: string } | null } | null | undefined,
  ownCompanyId: string | null,
  requestedCompanyId?: string | null,
): string | null {
  if (user?.role?.name === Roles.ADMIN) return requestedCompanyId || ownCompanyId;
  if (ownCompanyId && requestedCompanyId && requestedCompanyId !== ownCompanyId) {
    throw new AppError("غير مسموح بالوصول لبيانات شركة أخرى", 403);
  }
  return ownCompanyId;
}

export async function getDepartmentUserIds(user: UserWithScope): Promise<string[] | null> {
  if (user.role.name === Roles.ADMIN) return null;
  const companyId = getActorCompanyId(user);
  if (user.role.name === Roles.MANAGER) {
    if (!companyId) return [];
    const users = await prisma.user.findMany({
      where: {
        OR: [{ companyId }, { managedCompany: { is: { id: companyId } } }],
      },
      select: { id: true },
    });
    return users.map((u) => u.id);
  }
  if (user.role.name === Roles.HEAD_OF_DEPARTMENT) {
    const deptId = user.headedDepartment?.id || user.departmentId || null;
    if (!deptId) return [user.id];
    const users = await prisma.user.findMany({
      where: {
        ...(companyId ? { companyId } : {}),
        OR: [
          { departmentId: deptId },
          { team: { departmentId: deptId } },
          { ledTeam: { departmentId: deptId } },
        ],
      },
      select: { id: true },
    });
    return Array.from(new Set([...users.map((u) => u.id), user.id]));
  }
  if (user.role.name === Roles.TEAM_LEADER) {
    const teamId = user.ledTeam?.id || user.teamId || null;
    if (!teamId) return [user.id];
    const users = await prisma.user.findMany({
      where: { teamId, ...(companyId ? { companyId } : {}) },
      select: { id: true },
    });
    return Array.from(new Set([...users.map((u) => u.id), user.id]));
  }
  if (companyId) {
    const users = await prisma.user.findMany({
      where: { companyId },
      select: { id: true },
    });
    return users.map((u) => u.id);
  }
  return [];
}

export async function departmentUserFilter(user: UserWithScope): Promise<{ userId?: { in: string[] } } | {}> {
  if (user.role.name === Roles.ADMIN) return {};
  if (user.role.name === Roles.MANAGER) return {};
  if (user.role.name === Roles.HEAD_OF_DEPARTMENT && user.headedDepartment) {
    const ids = await getDepartmentUserIds(user);
    if (ids && ids.length > 0) return { userId: { in: ids } };
    return { userId: { in: [] } };
  }
  return {};
}

export function invalidateReviewScopeCache(_reviewerId?: string): void {
  // No-op: review scope is always read fresh from DB so team/permission changes apply immediately.
}

export async function getReviewableUserIds(
  user?: {
    id: string;
    companyId?: string | null;
    managedCompany?: { id: string } | null;
    role?: { permissions?: readonly string[] } | null;
  } | null,
): Promise<string[]> {
  if (!user?.id || !user.role?.permissions?.includes(Permissions.REVIEW_USERS)) {
    return [];
  }

  const reviewerCompanyId = user.companyId || user.managedCompany?.id || null;

  const [directTargets, teamTargets] = await Promise.all([
    prisma.userReviewTarget.findMany({
      where: {
        reviewerId: user.id,
        ...(reviewerCompanyId ? { targetUser: { companyId: reviewerCompanyId } } : {}),
      },
      select: { targetUserId: true },
    }),
    prisma.teamReviewTarget.findMany({
      where: {
        reviewerId: user.id,
        ...(reviewerCompanyId ? { team: { department: { companyId: reviewerCompanyId } } } : {}),
      },
      select: {
        team: {
          select: {
            leaderId: true,
            users: {
              ...(reviewerCompanyId ? { where: { companyId: reviewerCompanyId } } : {}),
              select: { id: true },
            },
          },
        },
      },
    }),
  ]);

  const ids = new Set<string>(directTargets.map((row) => row.targetUserId));
  for (const row of teamTargets) {
    if (row.team?.leaderId) {
      ids.add(row.team.leaderId);
    }
    for (const member of row.team?.users ?? []) {
      ids.add(member.id);
    }
  }

  ids.delete(user.id);
  return Array.from(ids);
}
