import { prisma } from "../lib/prisma.js";
import { Roles } from "../constants/roles.js";
import { sendPushToUser } from "./fcm.service.js";

export interface SendNotificationParams {
  userId: string;
  title: string;
  message: string;
  type: string;
  link?: string;
  dealId?: string;
  customerId?: string;
}

// Lazy cached getter for socket.io to avoid circular import dependency with app.ts
let cachedIO: Awaited<typeof import("../socket.js")>["io"] | null = null;
async function getIO() {
  if (cachedIO) return cachedIO;
  try {
    const socketModule = await import("../socket.js");
    cachedIO = socketModule.io;
    return cachedIO;
  } catch {
    return null;
  }
}

/**
 * Creates a persistent notification for a user and emits it via WebSocket.
 */
export async function sendNotification({
  userId,
  title,
  message,
  type,
  link,
  dealId,
  customerId,
}: SendNotificationParams) {
  try {
    const notification = await prisma.notification.create({
      data: {
        userId,
        title,
        message,
        type,
        link: link || null,
      },
    });

    const io = await getIO();
    if (io) {
      io.to(`user:${userId}`).emit("notification", notification);
    }

    // push بنفس شكل الإشعار: link لو موجود، وإلا dealId/customerId، وإلا التطبيق يفتح صفحة الإشعارات.
    void sendPushToUser(userId, {
      title,
      body: message,
      data: {
        type: "NOTIFICATION",
        id: notification.id,
        ...(link ? { link } : {}),
        ...(dealId ? { dealId } : {}),
        ...(customerId ? { customerId } : {}),
      },
    });

    return notification;
  } catch (error) {
    console.error(`[Notification Error] Failed to notify user ${userId}:`, error);
    return null;
  }
}

/**
 * Broadcasts a notification to all Admin users.
 */
export async function notifyAllAdmins(params: Omit<SendNotificationParams, "userId">) {
  try {
    const adminRole = await prisma.role.findUnique({
      where: { name: Roles.ADMIN },
      include: { users: { select: { id: true } } },
    });

    if (!adminRole || !adminRole.users.length) return;

    await Promise.all(
      adminRole.users.map((admin) =>
        sendNotification({
          userId: admin.id,
          ...params,
        }),
      ),
    );

    const io = await getIO();
    if (io) {
      io.to("admins").emit("adminNotification", params);
    }
  } catch (error) {
    console.error("[Notification Error] Failed to notify admins:", error);
  }
}

/**
 * Returns deduplicated IDs of all managers of a company
 * (both designated company.managerId and any user with MANAGER role in that company).
 */
export async function getCompanyManagerIds(companyId: string): Promise<string[]> {
  const [company, companyManagers] = await Promise.all([
    prisma.company.findUnique({
      where: { id: companyId },
      select: { managerId: true },
    }),
    prisma.user.findMany({
      where: {
        companyId,
        role: { name: Roles.MANAGER },
      },
      select: { id: true },
    }),
  ]);

  const managerUserIds = new Set<string>();

  if (company?.managerId) {
    managerUserIds.add(company.managerId);
  }

  for (const m of companyManagers) {
    managerUserIds.add(m.id);
  }

  return Array.from(managerUserIds);
}

/**
 * Notifies all managers of a company (both designated company.managerId and any user with MANAGER role in that company).
 */
export async function notifyCompanyManager(
  companyId: string,
  params: Omit<SendNotificationParams, "userId">
) {
  try {
    const managerUserIds = await getCompanyManagerIds(companyId);

    await Promise.all(
      managerUserIds.map((managerUserId) =>
        sendNotification({
          userId: managerUserId,
          ...params,
        }),
      ),
    );
  } catch (error) {
    console.error(`[Notification Error] Failed to notify manager of company ${companyId}:`, error);
  }
}

/**
 * Notifies the leader of a team.
 */
export async function notifyTeamLeader(
  teamId: string,
  params: Omit<SendNotificationParams, "userId">
) {
  try {
    const team = await prisma.team.findUnique({
      where: { id: teamId },
      select: { leaderId: true },
    });

    if (team?.leaderId) {
      await sendNotification({
        userId: team.leaderId,
        ...params,
      });
    }
  } catch (error) {
    console.error(`[Notification Error] Failed to notify leader of team ${teamId}:`, error);
  }
}
