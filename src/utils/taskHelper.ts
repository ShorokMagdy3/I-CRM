import { TaskStatus } from '../../generated/prisma/index.js';
import { prisma } from '../lib/prisma.js';


export async function updateOverdueTasks() {
  const now = new Date();

  return await prisma.task.updateMany({
    where: {
      endDate: { lte: now },
      status: TaskStatus.IN_PROGRESS
    },
    data: {
      status: TaskStatus.OVERDUE
    }
  });
}

export function startOverdueTasksScheduler(intervalMs = 60_000) {
  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    void updateOverdueTasks()
      .catch((error: unknown) => console.error("[Overdue tasks scheduler] Failed:", error))
      .finally(() => {
        running = false;
      });
  };
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return timer;
}