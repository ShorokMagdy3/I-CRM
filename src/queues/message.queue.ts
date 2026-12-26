
import { Queue } from "bullmq";
import { connection, queuePrefix } from "../lib/redis.js";

export const messageQueue = new Queue("messages", {
  connection,
  prefix: queuePrefix,
  defaultJobOptions: {
    attempts: 5,
    backoff: { type: "exponential", delay: 2000 },
    removeOnComplete: 100,
    removeOnFail: 500,
  },
});
export const statusUpdateQueue = new Queue("status-update", {
  connection,
  prefix: queuePrefix,
  defaultJobOptions: {
    attempts: 5,
    backoff: { type: "exponential", delay: 2000 },
    removeOnComplete: 100,
    removeOnFail: 500,
  },
});

export const broadcastQueue = new Queue("broadcast", {
  connection,
  prefix: queuePrefix,
  defaultJobOptions: {
    attempts: 5,
    backoff: { type: "exponential", delay: 2000 },
    removeOnComplete: 100,
    removeOnFail: 500,
  },
});

export const maintenanceQueue = new Queue("maintenance", { connection, prefix: queuePrefix });