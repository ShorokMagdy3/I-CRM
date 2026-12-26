import { Permissions, type Permission } from "../constants/permissions.js";

interface CacheEntry {
  user: UserWithRole;
  expiresAt: number;
}

const AUTH_CACHE_TTL_MS = 10_000; // 10 seconds
const AUTH_CACHE_MAX_SIZE = 5_000;

const userCache = new Map<string, CacheEntry>();

interface SessionCacheEntry {
  active: boolean;
  userId: string;
  expiresAt: number;
}

const SESSION_CACHE_TTL_MS = 10_000; // 10 seconds
const SESSION_CACHE_MAX_SIZE = 10_000;

const sessionCache = new Map<string, SessionCacheEntry>();

function isCacheDisabled(): boolean {
  return process.env.NODE_ENV === "test";
}

export function getCachedAuthUser(userId: string): UserWithRole | null {
  if (isCacheDisabled()) return null;

  const entry = userCache.get(userId);
  if (!entry) return null;

  if (Date.now() > entry.expiresAt) {
    userCache.delete(userId);
    return null;
  }

  return entry.user;
}

export function setCachedAuthUser(userId: string, user: UserWithRole): void {
  if (isCacheDisabled()) return;

  if (userCache.size >= AUTH_CACHE_MAX_SIZE && !userCache.has(userId)) {
    const oldestKey = userCache.keys().next().value;
    if (oldestKey !== undefined) {
      userCache.delete(oldestKey);
    }
  }

  userCache.set(userId, {
    user,
    expiresAt: Date.now() + AUTH_CACHE_TTL_MS,
  });
}

export function invalidateAuthUserCache(userId?: string): void {
  if (!userId) {
    userCache.clear();
    return;
  }
  userCache.delete(userId);
}

export function getCachedSessionActive(sessionId: string): boolean | null {
  if (isCacheDisabled()) return null;

  const entry = sessionCache.get(sessionId);
  if (!entry) return null;

  if (Date.now() > entry.expiresAt) {
    sessionCache.delete(sessionId);
    return null;
  }

  return entry.active;
}

export function setCachedSessionActive(sessionId: string, userId: string, active: boolean): void {
  if (isCacheDisabled()) return;

  if (sessionCache.size >= SESSION_CACHE_MAX_SIZE && !sessionCache.has(sessionId)) {
    const oldestKey = sessionCache.keys().next().value;
    if (oldestKey !== undefined) {
      sessionCache.delete(oldestKey);
    }
  }

  sessionCache.set(sessionId, {
    active,
    userId,
    expiresAt: Date.now() + SESSION_CACHE_TTL_MS,
  });
}

export function invalidateAuthSessionsForUser(userId: string): void {
  for (const [sessionId, entry] of sessionCache.entries()) {
    if (entry.userId === userId) {
      sessionCache.delete(sessionId);
    }
  }
}

export function invalidateAuthSessionCache(sessionId?: string): void {
  if (!sessionId) {
    sessionCache.clear();
    return;
  }
  sessionCache.delete(sessionId);
}

export function invalidateAuthRoleCache(roleId?: string): void {
  if (!roleId) {
    userCache.clear();
    return;
  }
  for (const [uid, entry] of userCache.entries()) {
    if (entry.user.roleId === roleId || entry.user.role?.id === roleId) {
      userCache.delete(uid);
    }
  }
}

export function expandRolePermissions(permissions: readonly Permission[] | undefined | null): Permission[] {
  const expanded = new Set<Permission>(permissions ?? []);

  if (expanded.has(Permissions.READ_WRITE_WHATSAPP)) {
    expanded.add(Permissions.READ_WHATSAPP);
  }
  if (expanded.has(Permissions.MANAGE_SUPPLIER_WHATSAPP)) {
    expanded.add(Permissions.READ_SUPPLIER_CHATS);
    expanded.add(Permissions.READ_WRITE_SUPPLIER_CHATS);
    expanded.add(Permissions.CREATE_SUPPLIER_GROUP);
    expanded.add(Permissions.UPDATE_SUPPLIER_GROUP);
  }
  if (
    expanded.has(Permissions.READ_WRITE_SUPPLIER_CHATS) ||
    expanded.has(Permissions.CREATE_SUPPLIER_GROUP) ||
    expanded.has(Permissions.UPDATE_SUPPLIER_GROUP)
  ) {
    expanded.add(Permissions.READ_SUPPLIER_CHATS);
  }
  if (expanded.has(Permissions.READ_ALL_CHATS)) {
    expanded.add(Permissions.READ_USERS);
  }
  if (expanded.has(Permissions.CREATE_USER)) {
    expanded.add(Permissions.READ_ROLES);
    expanded.add(Permissions.READ_USERS);
  }
  if (expanded.has(Permissions.REVIEW_USERS)) {
    expanded.add(Permissions.READ_WHATSAPP);
    expanded.add(Permissions.READ_DEALS);
    expanded.add(Permissions.READ_DEAL_WARNINGS);
    expanded.add(Permissions.CREATE_DEAL_WARNING);
    expanded.add(Permissions.MANAGE_DEALS_STATUS);
  }

  // Backward-compatible expansion for simplified deal permissions:
  // 1. Any legacy deal-review permission implies MANAGE_DEALS_STATUS (and vice versa)
  const legacyDealReviewPermissions: Permission[] = [
    Permissions.MANAGE_DEAL_CONFIRMATION,
    Permissions.APPROVE_DEAL_CLOSING,
    Permissions.REJECT_DEAL_CLOSING,
    Permissions.APPROVE_CUSTOMER_LOSS,
    Permissions.REJECT_CUSTOMER_LOSS,
  ];
  if (
    expanded.has(Permissions.MANAGE_DEALS_STATUS) ||
    legacyDealReviewPermissions.some((p) => expanded.has(p))
  ) {
    expanded.add(Permissions.MANAGE_DEALS_STATUS);
    for (const p of legacyDealReviewPermissions) {
      expanded.add(p);
    }
  }

  // 2. RECEIVE_REQUESTS, UPDATE_DEAL, or any legacy sales deal action grants full own-deal actions
  const legacySalesDealPermissions: Permission[] = [
    Permissions.MARK_CUSTOMER_INTERESTED,
    Permissions.MARK_CUSTOMER_NOT_INTERESTED,
    Permissions.SUBMIT_DEAL_CONFIRMATION,
    Permissions.SUBMIT_DEAL_PROPOSAL,
  ];
  if (
    expanded.has(Permissions.RECEIVE_REQUESTS) ||
    expanded.has(Permissions.UPDATE_DEAL) ||
    legacySalesDealPermissions.some((p) => expanded.has(p))
  ) {
    expanded.add(Permissions.UPDATE_DEAL);
    for (const p of legacySalesDealPermissions) {
      expanded.add(p);
    }
  }

  return Array.from(expanded);
}
