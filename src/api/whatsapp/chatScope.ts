import { Permissions } from "../../constants/permissions.js";
import { Roles } from "../../constants/roles.js";
import { prisma } from "../../lib/prisma.js";
import { getDepartmentUserIds, getReviewableUserIds } from "../../utils/scope.js";

/**
 * Chats a user may see: admins see all, managers their company, department heads and
 * team leaders their people, everyone else the chats assigned to them (plus reviewees).
 * On the WhatsApp Business screen (`official`), READ_ALL_OFFICIAL_CHATS also gives the whole company.
 */
export async function buildChatScopeWhere(
  user: any,
  options: { screen?: "official" | "companyNumber" } = {},
): Promise<{ whereClause: any; isGlobalAdmin: boolean }> {
  const hasReadAllChats = user.role?.permissions?.includes(Permissions.READ_ALL_CHATS);
  const hasReadCompanyChats =
    user.role?.permissions?.includes(Permissions.READ_COMPANY_CHATS) ||
    (options.screen === "official" &&
      user.role?.permissions?.includes(Permissions.READ_ALL_OFFICIAL_CHATS));
  const hasReadTeamChats = user.role?.permissions?.includes(Permissions.READ_TEAM_CHATS);

  let whereClause: any;
  const actorCompanyId = user.companyId || user.managedCompany?.id || null;
  const isGlobalAdmin = user.role?.name === Roles.ADMIN;
  if (isGlobalAdmin) {
    whereClause = {};
  } else if (hasReadAllChats || hasReadCompanyChats || user.role?.name === Roles.MANAGER) {
    whereClause = actorCompanyId
      ? {
        OR: [
          { customer: { companyId: actorCompanyId } },
          { assignedTo: user.id },
        ],
      }
      : { assignedTo: user.id };
  } else if (user.role?.name === Roles.HEAD_OF_DEPARTMENT && (user.headedDepartment?.id || user.departmentId)) {
    const [deptUserIds, reviewableUserIds] = await Promise.all([
      getDepartmentUserIds(user),
      getReviewableUserIds(user),
    ]);
    const allowedIds = Array.from(new Set([...(deptUserIds ?? []), ...reviewableUserIds]));
    whereClause = allowedIds.length > 0
      ? {
        OR: [
          { userId: { in: allowedIds } },
          { assignedTo: { in: allowedIds } },
        ],
      }
      : { assignedTo: user.id };
  } else if ((hasReadTeamChats || user.role?.name === Roles.TEAM_LEADER) && (user.ledTeam?.id || user.teamId)) {
    const effectiveTeamId = user.ledTeam?.id || user.teamId;
    const [teamUsers, reviewableUserIds] = await Promise.all([
      prisma.user.findMany({
        where: { teamId: effectiveTeamId },
        select: { id: true },
      }),
      getReviewableUserIds(user),
    ]);
    const teamUserIds = Array.from(
      new Set([...teamUsers.map((u) => u.id), user.id, ...reviewableUserIds]),
    );
    whereClause = {
      OR: [
        { userId: { in: teamUserIds } },
        { assignedTo: { in: teamUserIds } },
      ],
    };
  } else {
    const reviewableUserIds = await getReviewableUserIds(user);
    if (reviewableUserIds.length > 0) {
      const allowedIds = Array.from(new Set([user.id, ...reviewableUserIds]));
      whereClause = {
        OR: [
          { assignedTo: { in: allowedIds } },
          { userId: { in: reviewableUserIds } },
        ],
      };
    } else {
      whereClause = { assignedTo: user.id };
    }
  }

  return { whereClause, isGlobalAdmin };
}
