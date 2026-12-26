import { Queue } from "bullmq";
import { connection, queuePrefix } from "../lib/redis.js";

/** TikTok conversion events: 3 attempts with exponential backoff, like the Meta queue. */
export const tiktokEventsQueue = new Queue("tiktok-events", {
  connection,
  prefix: queuePrefix,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: "exponential", delay: 5000 },
    removeOnComplete: 100,
    // Removed so a FAILED event can be queued again under the same job ID
    removeOnFail: true,
  },
});

export async function addTikTokEventJob(data: { eventRowId: string; eventId: string }) {
  const safeJobId = `tiktok_${data.eventId}`.replace(/:/g, "_");
  await tiktokEventsQueue.add("tiktok-event", data, { jobId: safeJobId });
}
