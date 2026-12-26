import "dotenv/config";
import { Redis, type RedisOptions } from "ioredis";
import { createHash } from "node:crypto";

const redisOptions: RedisOptions = {
  host: process.env.REDIS_HOST || "127.0.0.1",
  port: Number(process.env.REDIS_PORT || 6379),
  username: process.env.REDIS_USERNAME || "default",
  maxRetriesPerRequest: null,
  enableOfflineQueue: true,
};

if (process.env.REDIS_PASSWORD) {
  redisOptions.password = process.env.REDIS_PASSWORD;
}

if (process.env.REDIS_HOST && process.env.REDIS_HOST !== "127.0.0.1") {
  redisOptions.tls = {};
}

export const connection = new Redis(redisOptions);


/**
 * BullMQ key prefix, scoped to the database this process uses.
 * A worker running against another database (another env, stale process,
 * or another deployment sharing this Redis) can never consume our jobs.
 * Override with BULLMQ_PREFIX if needed.
 */
function buildQueuePrefix(): string {
  if (process.env.BULLMQ_PREFIX) return process.env.BULLMQ_PREFIX;
  const dbUrl = process.env.DATABASE_URL || "";
  let dbKey = dbUrl;
  try {
    const url = new URL(dbUrl);
    dbKey = `${url.hostname.replace("-pooler", "")}:${url.port}${url.pathname}`;
  } catch {
    // keep raw value
  }
  return `bull-${createHash("sha1").update(dbKey).digest("hex").slice(0, 10)}`;
}

export const queuePrefix = buildQueuePrefix();
