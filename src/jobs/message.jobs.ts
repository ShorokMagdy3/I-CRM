import { messageQueue, statusUpdateQueue } from "../queues/message.queue.js";

export async function addIncomingMessageJob(data: any) {
  const rawId = data?.waMessageId || data?.id;
  const safeJobId = rawId ? `in_${String(rawId).replace(/:/g, "_")}` : undefined;
  if (safeJobId && typeof messageQueue.getJob === "function") {
    try {
      const existing = await messageQueue.getJob(safeJobId);
      if (existing && (await existing.isFailed())) {
        await existing.remove();
      }
    } catch {
      // ignore lookup/remove errors and proceed to enqueue
    }
  }
  await messageQueue.add(
    "incoming-message",
    data,
    safeJobId ? { jobId: safeJobId } : undefined,
  );
}

export async function addSendMessageJob(data: any) {
  await messageQueue.add("send-message", data);
}

export async function addStatusUpdateJob(data: any) {
  await statusUpdateQueue.add("status-update", data);
}
