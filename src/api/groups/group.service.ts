import type { Prisma } from "../../../generated/prisma/index.js";
import { AppError } from "../../utils/appError.js";

export async function ensureTeamDefaultGroup(
  tx: Prisma.TransactionClient,
  teamId: string,
) {
  const team = await tx.team.findUnique({
    where: { id: teamId },
    select: {
      id: true,
      name: true,
      department: { select: { companyId: true } },
    },
  });
  if (!team) {
    throw new AppError("الفريق غير موجود", 404);
  }

  return tx.group.upsert({
    where: { teamId },
    create: {
      name: team.name,
      description: `Default group for team ${team.name}`,
      isDefault: true,
      companyId: team.department.companyId,
      teamId,
    },
    update: {
      name: team.name,
      companyId: team.department.companyId,
      isDefault: true,
    },
  });
}

export async function syncUserTeamGroup(
  tx: Prisma.TransactionClient,
  userId: string,
  oldTeamId: string | null,
  newTeamId: string | null,
): Promise<void> {
  if (oldTeamId === newTeamId && !newTeamId) {
    return;
  }

  if (oldTeamId && oldTeamId !== newTeamId) {
    const oldGroup = await tx.group.findUnique({
      where: { teamId: oldTeamId },
      select: { id: true, isDefault: true },
    });
    if (oldGroup?.isDefault) {
      await tx.groupMember.deleteMany({
        where: { groupId: oldGroup.id, userId },
      });
    }
  }

  if (!newTeamId) {
    return;
  }

  const team = await tx.team.findUnique({
    where: { id: newTeamId },
    select: { leaderId: true },
  });
  if (!team) {
    throw new AppError("الفريق غير موجود", 404);
  }

  const group = await ensureTeamDefaultGroup(tx, newTeamId);
  await tx.groupMember.upsert({
    where: { groupId_userId: { groupId: group.id, userId } },
    create: {
      groupId: group.id,
      userId,
      role: team.leaderId === userId ? "ADMIN" : "MEMBER",
    },
    update:
      oldTeamId === newTeamId && team.leaderId !== userId
        ? {}
        : { role: team.leaderId === userId ? "ADMIN" : "MEMBER" },
  });
}
