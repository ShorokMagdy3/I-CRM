import { AppError } from "./appError.js";

export const NO_INTERNET_MESSAGE =
  "لا يوجد اتصال بالإنترنت، يرجى التحقق من الاتصال والمحاولة مرة أخرى";

const NETWORK_ERROR_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENETDOWN",
  "EHOSTDOWN",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNABORTED",
  "ERR_NETWORK",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  // Prisma connectivity error codes
  "P1001",
  "P1002",
  "P1017",
]);

const NETWORK_ERROR_MESSAGES = [
  "fetch failed",
  "network error",
  "getaddrinfo enotfound",
  "getaddrinfo eai_again",
  "can't reach database server",
  "socket hang up",
  "connect etimedout",
  "connect enetunreach",
  "connect ehostunreach",
  "connect econnrefused",
];

function checkNetworkError(err: unknown, visited: Set<unknown>): boolean {
  if (!err || typeof err !== "object" || visited.has(err)) {
    return false;
  }
  visited.add(err);

  if (err instanceof AppError) {
    return false;
  }

  const record = err as Record<string, unknown>;

  if (record.name === "PrismaClientInitializationError") {
    return true;
  }

  for (const field of ["code", "errno"] as const) {
    const val = record[field];
    if (typeof val === "string" && NETWORK_ERROR_CODES.has(val.toUpperCase())) {
      return true;
    }
  }

  if (typeof record.message === "string") {
    const lower = record.message.toLowerCase();
    if (NETWORK_ERROR_MESSAGES.some((pattern) => lower.includes(pattern))) {
      return true;
    }
  }

  if (record.cause && checkNetworkError(record.cause, visited)) {
    return true;
  }

  if (Array.isArray(record.errors)) {
    for (const nested of record.errors) {
      if (checkNetworkError(nested, visited)) {
        return true;
      }
    }
  }

  return false;
}

export function isNetworkError(err: unknown): boolean {
  return checkNetworkError(err, new Set());
}
