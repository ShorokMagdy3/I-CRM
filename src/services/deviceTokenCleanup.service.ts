import { prisma } from "../lib/prisma.js";

const CLEANUP_INTERVAL_MS = 15 * 60_000;
let cleanupStarted = false;
let cleanupRunning = false;

/** Remove FCM tokens whose owning auth session is revoked or expired. */
export async function cleanupOrphanedDeviceTokens(): Promise<number> {
  const activeSessions = await prisma.refreshToken.findMany({
    where: {
      sessionId: { not: null },
      revoked: false,
      expiresAt: { gt: new Date() },
    },
    distinct: ["sessionId"],
    select: { sessionId: true },
  });
  const sessionIds = activeSessions
    .map((row) => row.sessionId)
    .filter((id): id is string => Boolean(id));

  const result = await prisma.deviceToken.deleteMany({
    where: {
      OR: [
        { sessionId: null },
        { sessionId: sessionIds.length ? { notIn: sessionIds } : { not: null } },
      ],
    },
  });
  return result.count;
}

export function startDeviceTokenCleanupScheduler(): void {
  if (cleanupStarted) return;
  cleanupStarted = true;

  const run = async () => {
    if (cleanupRunning) return;
    cleanupRunning = true;
    try {
      const deleted = await cleanupOrphanedDeviceTokens();
      if (deleted) console.log(`[FCM] Removed ${deleted} tokens from inactive sessions`);
    } catch (error) {
      console.error("[FCM] Device-token session cleanup failed:", error);
    } finally {
      cleanupRunning = false;
    }
  };

  void run();
  setInterval(() => void run(), CLEANUP_INTERVAL_MS);
}
