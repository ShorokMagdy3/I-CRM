import express from 'express';
import crypto from 'crypto';
import env from '../../env.js';
import { prisma } from '../../lib/prisma.js';
import { Roles } from '../../constants/roles.js';
import { invalidateAuthSessionCache } from '../../lib/authCache.js';

export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_ACTIVE_SESSIONS = 2;
export const MAX_SESSIONS_PER_PLATFORM = 1;

const DEFAULT_PLATFORM = 'web';
const PLATFORM_PATTERN = /^[a-z0-9_-]{1,32}$/;
const DEVICE_ID_MAX_LENGTH = 255;
const USER_AGENT_MAX_LENGTH = 512;
const IP_MAX_LENGTH = 64;

// عميل Prisma أو عميل ترنزاكشن تفاعلي (prisma.$transaction)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SessionDb = any;

export async function deleteDeviceTokensForSessions(
    sessionIds: string[],
    userId?: string,
    db: SessionDb = prisma,
): Promise<void> {
    const ids = Array.from(new Set(sessionIds.filter(Boolean)));
    if (!ids.length || !db.deviceToken?.deleteMany) return;
    await db.deviceToken.deleteMany({
        where: {
            sessionId: { in: ids },
            ...(userId ? { userId } : {}),
        },
    });
}

export async function deleteDeviceTokensForUser(userId: string, db: SessionDb = prisma): Promise<void> {
    if (!db.deviceToken?.deleteMany) return;
    await db.deviceToken.deleteMany({ where: { userId } });
}

export async function deleteDeviceTokensForInactiveSession(
    userId: string,
    sessionId: string,
    db: SessionDb = prisma,
): Promise<void> {
    if (!db.deviceToken?.deleteMany || !db.refreshToken?.findFirst) return;
    const activeRefreshToken = await db.refreshToken.findFirst({
        where: {
            userId,
            sessionId,
            revoked: false,
            expiresAt: { gt: new Date() },
        },
        select: { id: true },
    });
    if (!activeRefreshToken) await deleteDeviceTokensForSessions([sessionId], userId, db);
}

export interface SessionMeta {
    platform?: string | null;
    deviceId?: string | null;
    userAgent?: string | null;
    ip?: string | null;
}

export const sendRefreshToken = (res: express.Response, token: string) => {
    res.cookie('refreshToken', token, {
        httpOnly: true,
        secure: false,
        sameSite: 'lax',
        maxAge: 30 * 24 * 60 * 60 * 1000
    })
}




export const getAdminUser = async (email: string) => {
    const user = await prisma.user.findFirst({
        where: {
            email: { equals: email, mode: 'insensitive' },
        },
        select: {
            id: true,
            password: true,
            name: true,
            email: true,
            role: {
                select: {
                    name: true,
                    permissions: true
                }
            },
            company: { select: { id: true, name: true, slug: true } },
            managedCompany: { select: { id: true, name: true, slug: true } },
            department: { select: { id: true, name: true } },
            team: { select: { id: true, name: true } },
        }

    });

    if (!user) return null;
    const { managedCompany, ...rest } = user;
    return {
        ...rest,
        company: user.company ?? managedCompany ?? null,
    };

}


export function normalizePlatform(value: unknown, fallback: string = DEFAULT_PLATFORM): string {
    if (typeof value !== 'string') return fallback;
    const normalized = value.trim().toLowerCase();
    return PLATFORM_PATTERN.test(normalized) ? normalized : fallback;
}

function sessionPlatformGroup(value: unknown): 'web' | 'app' {
    return normalizePlatform(value) === 'web' ? 'web' : 'app';
}

function pickString(value: unknown, maxLength: number): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
}

function pickHeader(value: string | string[] | undefined, maxLength: number): string | null {
    if (Array.isArray(value)) return pickString(value[0], maxLength);
    return pickString(value, maxLength);
}

/**
 * بيلتقط platform و deviceId من الـ body قبل الـ validate،
 * عشان الـ login schemas القديمة تفضل زي ما هي والفرونت يبعت الحقول الجديدة من غير أي تعديل.
 */
export const captureSessionMeta: express.RequestHandler = (req, _res, next) => {
    const body = (req.body ?? {}) as { platform?: unknown; deviceId?: unknown };
    (req as express.Request & { sessionMeta?: SessionMeta }).sessionMeta = {
        platform: normalizePlatform(body.platform),
        deviceId: pickString(body.deviceId, DEVICE_ID_MAX_LENGTH),
    };
    next();
};

/**
 * بيانات الجهاز اللي بتتخزن مع الجلسة: platform و deviceId و userAgent و ip.
 */
export function sessionMetaFromRequest(req: express.Request): SessionMeta {
    const captured = (req as express.Request & { sessionMeta?: SessionMeta }).sessionMeta;
    return {
        platform: normalizePlatform(captured?.platform),
        deviceId:
            pickString(captured?.deviceId, DEVICE_ID_MAX_LENGTH) ??
            pickHeader(req.headers['x-device-id'], DEVICE_ID_MAX_LENGTH),
        userAgent: pickHeader(req.headers['user-agent'], USER_AGENT_MAX_LENGTH),
        ip: pickString(req.ip, IP_MAX_LENGTH) ?? pickString(req.socket?.remoteAddress, IP_MAX_LENGTH),
    };
}

export function isSessionLimitExempt(userId: string): boolean {
    const raw = env.SESSION_LIMIT_EXEMPT_USER_IDS;
    if (!raw) return false;
    return raw.split(',').some((id) => id.trim() === userId);
}

export async function revokeExcessSessions(
    db: SessionDb,
    userId: string,
    keepSessionId: string,
): Promise<string[]> {
    if (isSessionLimitExempt(userId)) return [];

    const activeRows = await db.refreshToken.findMany({
        where: {
            userId,
            revoked: false,
            expiresAt: { gt: new Date() },
            sessionId: { not: null },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { sessionId: true, platform: true, createdAt: true },
    });

    // Token rotation creates several rows per session. Keep one entry per session.
    const sessionInfo = new Map<string, { startedAt: number; platform: 'web' | 'app' }>();
    for (const row of activeRows) {
        if (!row.sessionId) continue;
        const startedAt = new Date(row.createdAt).getTime();
        const current = sessionInfo.get(row.sessionId);
        if (!current) {
            sessionInfo.set(row.sessionId, { startedAt, platform: sessionPlatformGroup(row.platform) });
        } else {
            current.startedAt = Math.min(current.startedAt, startedAt);
        }
    }

    const sessionsByPlatform = new Map<'web' | 'app', Array<{ sessionId: string; startedAt: number }>>();
    for (const [sessionId, info] of sessionInfo) {
        const sessions = sessionsByPlatform.get(info.platform) ?? [];
        sessions.push({ sessionId, startedAt: info.startedAt });
        sessionsByPlatform.set(info.platform, sessions);
    }

    const keepPlatform = sessionInfo.get(keepSessionId)?.platform;
    const revokedSessionIds: string[] = [];
    for (const [platform, sessions] of sessionsByPlatform) {
        sessions.sort((a, b) => b.startedAt - a.startedAt);
        const preferred = platform === keepPlatform
            ? sessions.find((session) => session.sessionId === keepSessionId)
            : undefined;
        const survivors = preferred ? [preferred] : sessions.slice(0, MAX_SESSIONS_PER_PLATFORM);
        for (const session of sessions) {
            if (!survivors.some((survivor) => survivor.sessionId === session.sessionId)) {
                revokedSessionIds.push(session.sessionId);
            }
        }
    }

    if (revokedSessionIds.length === 0) return [];

    await db.refreshToken.updateMany({
        where: { userId, sessionId: { in: revokedSessionIds }, revoked: false },
        data: { revoked: true, revokedAt: new Date(), updatedAt: new Date() },
    });

    await deleteDeviceTokensForSessions(revokedSessionIds, userId, db);

    for (const sessionId of revokedSessionIds) {
        invalidateAuthSessionCache(sessionId);
    }

    return revokedSessionIds;
}

/**
 * Creates a session and enforces one active web session plus one active app session.
 * بيرجع الـ sessionId اللي بيتحط في الـ sid جوه الـ access token.
 */
export async function createSessionInDb(
    db: SessionDb,
    userId: string,
    hashedToken: string,
    meta: SessionMeta = {},
    expiresAt: Date = new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
): Promise<{ sessionId: string }> {
    const sessionId = crypto.randomUUID();

    await db.refreshToken.create({
        data: {
            userId,
            token: hashedToken,
            expiresAt,
            sessionId,
            platform: normalizePlatform(meta.platform),
            deviceId: pickString(meta.deviceId, DEVICE_ID_MAX_LENGTH),
            userAgent: pickString(meta.userAgent, USER_AGENT_MAX_LENGTH),
            ip: pickString(meta.ip, IP_MAX_LENGTH),
            lastUsedAt: new Date(),
        },
    });

    await revokeExcessSessions(db, userId, sessionId);

    return { sessionId };
}

export const createRefreshTokenInDb = async (
    userId: string,
    hashedToken: string,
    meta: SessionMeta = {},
): Promise<{ sessionId: string }> => {
    return createSessionInDb(prisma, userId, hashedToken, meta);
};




export const getUserByMagicToken = async (magicToken: string) => {

    const user = await prisma.user.findFirst({
        where: {
            magicToken,
            magicTokenExpiry: { gt: new Date() }
        },
        select: {
            id: true,
            name: true,
            email: true,
            role: {
                select: {
                    name: true,
                    permissions: true
                }
            },
            company: { select: { id: true, name: true, slug: true } },
            managedCompany: { select: { id: true, name: true, slug: true } },
            department: { select: { id: true, name: true } },
            team: { select: { id: true, name: true } },
        }
    });

    if (!user) return null;
    const { managedCompany, ...rest } = user;
    return {
        ...rest,
        company: user.company ?? managedCompany ?? null,
    };

}
