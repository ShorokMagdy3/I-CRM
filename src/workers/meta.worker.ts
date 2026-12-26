import { Worker } from "bullmq";
import { connection, queuePrefix } from "../lib/redis.js";
import { metaEventProcessor } from "./processors/metaEvents.js";

/** Worker أحداث Meta — بيشتغل مع الـ app زي باقي الـ workers */
new Worker(
  "meta-events",
  async (job) => {
    const maxAttempts = job.opts.attempts ?? 3;
    return metaEventProcessor(job.data, {
      attempt: job.attemptsMade + 1,
      maxAttempts,
    });
  },
  {
    connection,
    prefix: queuePrefix,
    concurrency: 5,
    lockDuration: 60_000,
  },
);
