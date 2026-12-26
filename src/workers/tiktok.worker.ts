import { UnrecoverableError, Worker } from "bullmq";
import { connection, queuePrefix } from "../lib/redis.js";
import { TikTokEventError } from "../services/tiktok/tiktok.events.js";
import { tiktokEventProcessor } from "./processors/tiktokEvents.js";

/** TikTok events worker. Runs inside the API process like the other workers. */
new Worker(
  "tiktok-events",
  async (job) => {
    try {
      return await tiktokEventProcessor(job.data, {
        attempt: job.attemptsMade + 1,
        maxAttempts: job.opts.attempts ?? 3,
      });
    } catch (err) {
      if (err instanceof TikTokEventError && !err.retryable) {
        throw new UnrecoverableError(err.message);
      }
      throw err;
    }
  },
  {
    connection,
    prefix: queuePrefix,
    concurrency: 5,
    lockDuration: 60_000,
  },
);
