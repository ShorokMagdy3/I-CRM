import { Queue } from "bullmq";
import { connection, queuePrefix } from "../lib/redis.js";

/** طابور أحداث Meta: 3 محاولات بـ exponential backoff زي باقي الطوابير */
export const metaEventsQueue = new Queue("meta-events", {
  connection,
  prefix: queuePrefix,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: "exponential", delay: 5000 },
    removeOnComplete: 100,
    removeOnFail: 500,
  },
});

export async function addMetaEventJob(data: { eventRowId: string; eventId: string }) {
  const safeJobId = `meta_${data.eventId}`.replace(/:/g, "_");
  await metaEventsQueue.add("meta-event", data, { jobId: safeJobId });
}
