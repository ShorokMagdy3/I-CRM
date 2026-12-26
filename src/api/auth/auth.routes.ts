import express, { type Request } from 'express'
import crypto from 'crypto'
import { prisma } from '../../lib/prisma.js';
import { generateToken } from '../../lib/generateToken.js';
import { Email } from '../../utils/email.js';
import { generateRefreshToken, generateSignToken, hashToken } from '../../utils/jwt.js';
import { AppError } from '../../utils/appError.js';
import { isNetworkError } from '../../utils/networkError.js';
import { authorize, getSessionId, protect, restrictTo } from '../../middlewares/protectRoutes.js';
import {
  expandRolePermissions,
  invalidateAuthSessionCache,
  invalidateAuthSessionsForUser,
  invalidateAuthUserCache,
} from '../../lib/authCache.js';
import { validate } from '../../middlewares/validate.js';
import {
  acceptInvitationSchema,
  forgetPasswordSchema,
  invitationTokenSchema,
  refreshTokenSchema,
  resetPasswordParamsSchema,
} from './auth.schema.js';
import env from '../../env.js';
import { isSessionOnline } from '../../services/auth/sessionPresence.js';
import {
  captureSessionMeta,
  createSessionInDb,
  deleteDeviceTokensForSessions,
  deleteDeviceTokensForInactiveSession,
  deleteDeviceTokensForUser,
  getUserByMagicToken,
  MAX_ACTIVE_SESSIONS,
  normalizePlatform,
  sendRefreshToken,
  sessionMetaFromRequest,
} from './auth.service.js';
import {
  qrApproveSchema,
  qrCodeParamsSchema,
  qrRedeemSchema,
  sessionParamsSchema,
  sessionTeamQuerySchema,
} from './session.schema.js';
import { successResponse } from '../../utils/responseHandler.js';
import jwt from 'jsonwebtoken';
import { Socket } from 'socket.io';
import { hashPassword } from '../../utils/password.js';
import { syncUserTeamGroup } from '../groups/group.service.js';
import { Roles } from '../../constants/roles.js';
import { Permissions, type Permission } from '../../constants/permissions.js';

const router = express.Router()

function buildFlutterInvitationUrl(baseUrl: string, token: string): string {
  const trimmed = baseUrl.trim();
  const normalizedBase = trimmed.endsWith('://')
    ? trimmed
    : `${trimmed.replace(/\/+$/, '')}/`;
  return `${normalizedBase}signup?invitationToken=${encodeURIComponent(token)}`;
}

function getInvitationError(
  invitation: { acceptedAt: Date | null; expiresAt: Date } | null,
  now: Date,
): AppError | null {
  if (!invitation) {
    return new AppError('الدعوة غير صالحة', 400);
  }
  if (invitation.acceptedAt) {
    return new AppError('تم استخدام هذه الدعوة بالفعل', 400);
  }
  if (invitation.expiresAt <= now) {
    return new AppError('انتهت صلاحية الدعوة، يرجى طلب دعوة جديدة', 400);
  }
  return null;
}

router.get(
  '/invitations/open/:token',
  validate({ params: invitationTokenSchema }),
  async (req: Request<{ token: string }>, res) => {
    const { token } = req.params;
    const redirectUrl = buildFlutterInvitationUrl(env.FLUTTER_URL, token);
    return res.redirect(302, redirectUrl);
  },
);

router.get(
  '/invitations/:token',
  validate({ params: invitationTokenSchema }),
  async (req: Request<{ token: string }>, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    const now = new Date();
    const invitation = await prisma.invitation.findFirst({
      where: {
        tokenHash: hashToken(req.params.token),
      },
      include: {
        company: { select: { id: true, name: true, slug: true, managerId: true } },
        department: { select: { id: true, name: true, headId: true } },
        team: { select: { id: true, name: true, leaderId: true } },
        role: { select: { id: true, name: true } },
      },
    });

    const invitationError = getInvitationError(invitation, now);
    if (invitationError || !invitation) {
      return next(invitationError ?? new AppError('الدعوة غير صالحة', 400));
    }

    if (invitation.role?.name === Roles.HEAD_OF_DEPARTMENT) {
      if (!invitation.departmentId) {
        return next(new AppError('القسم مطلوب لدعوة رئيس القسم', 400));
      }
      if (invitation.department?.headId) {
        return next(new AppError('هذا القسم لديه رئيس قسم بالفعل', 400));
      }
    }

    if (invitation.role?.name === Roles.TEAM_LEADER) {
      if (!invitation.departmentId || !invitation.teamId) {
        return next(new AppError('القسم والفريق مطلوبان لدعوة قائد الفريق', 400));
      }
      if (invitation.team?.leaderId) {
        return next(new AppError('هذا الفريق لديه قائد بالفعل', 400));
      }
    }

    res.setHeader('Cache-Control', 'no-store');
    return successResponse(res, 200, undefined, {
      email: invitation.email,
      expiresAt: invitation.expiresAt,
      company: {
        id: invitation.company.id,
        name: invitation.company.name,
        slug: invitation.company.slug,
      },
      department: invitation.department,
      team: invitation.team
        ? { id: invitation.team.id, name: invitation.team.name }
        : null,
      role: invitation.role,
    });
  },
);

router.post(
  '/invitations/accept',
  captureSessionMeta,
  validate({ body: acceptInvitationSchema }),
  async (req, res, next) => {
    const { token, name, email, password } = req.body;
    const now = new Date();
    const tokenHash = hashToken(token);
    const pendingInvitation = await prisma.invitation.findFirst({
      where: {
        tokenHash,
      },
      include: {
        role: { select: { name: true } },
        company: { select: { id: true, managerId: true } },
        department: { select: { id: true, headId: true } },
        team: { select: { id: true, leaderId: true } },
      },
    });
    const pendingInvitationError = getInvitationError(pendingInvitation, now);
    if (pendingInvitationError || !pendingInvitation) {
      return next(pendingInvitationError ?? new AppError('الدعوة غير صالحة', 400));
    }
    if (pendingInvitation.email !== email) {
      return next(new AppError('البريد الإلكتروني لا يطابق الدعوة', 400));
    }
    if (pendingInvitation.role?.name === Roles.HEAD_OF_DEPARTMENT) {
      if (!pendingInvitation.departmentId) {
        return next(new AppError('القسم مطلوب لدعوة رئيس القسم', 400));
      }
      if (pendingInvitation.department?.headId) {
        return next(new AppError('هذا القسم لديه رئيس قسم بالفعل', 400));
      }
    }
    if (pendingInvitation.role?.name === Roles.TEAM_LEADER) {
      if (!pendingInvitation.departmentId || !pendingInvitation.teamId) {
        return next(new AppError('القسم والفريق مطلوبان لدعوة قائد الفريق', 400));
      }
      if (pendingInvitation.team?.leaderId) {
        return next(new AppError('هذا الفريق لديه قائد بالفعل', 400));
      }
    }

    const existingUser = await prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
      select: { id: true },
    });
    if (existingUser) {
      return next(new AppError('يوجد مستخدم بهذا البريد الإلكتروني بالفعل', 400));
    }

    const hashedPassword = await hashPassword(password);
    const result = await prisma.$transaction(async (transaction) => {
      const invitation = await transaction.invitation.findFirst({
        where: {
          tokenHash,
        },
        include: {
          role: { select: { name: true } },
          company: { select: { id: true, managerId: true } },
          department: { select: { id: true, headId: true } },
          team: { select: { id: true, leaderId: true } },
        },
      });
      const invitationError = getInvitationError(invitation, now);
      if (invitationError || !invitation) {
        throw invitationError ?? new AppError('الدعوة غير صالحة', 400);
      }
      if (invitation.email !== email) {
        throw new AppError('البريد الإلكتروني لا يطابق الدعوة', 400);
      }
      if (invitation.role?.name === Roles.HEAD_OF_DEPARTMENT) {
        if (!invitation.departmentId) {
          throw new AppError('القسم مطلوب لدعوة رئيس القسم', 400);
        }
        if (invitation.department?.headId) {
          throw new AppError('هذا القسم لديه رئيس قسم بالفعل', 400);
        }
      }

      if (invitation.role?.name === Roles.TEAM_LEADER) {
        if (!invitation.departmentId || !invitation.teamId) {
          throw new AppError('القسم والفريق مطلوبان لدعوة قائد الفريق', 400);
        }
        if (invitation.team?.leaderId) {
          throw new AppError('هذا الفريق لديه قائد بالفعل', 400);
        }
      }

      const existingUser = await transaction.user.findFirst({
        where: { email: { equals: email, mode: 'insensitive' } },
        select: { id: true },
      });
      if (existingUser) {
        throw new AppError('يوجد مستخدم بهذا البريد الإلكتروني بالفعل', 400);
      }

      const claimedInvitation = await transaction.invitation.updateMany({
        where: { id: invitation.id, acceptedAt: null, expiresAt: { gt: now } },
        data: { acceptedAt: now },
      });
      if (claimedInvitation.count !== 1) {
        if (new Date() >= invitation.expiresAt) {
          throw new AppError('انتهت صلاحية الدعوة، يرجى طلب دعوة جديدة', 400);
        }
        throw new AppError('تم استخدام هذه الدعوة بالفعل', 400);
      }

      const user = await transaction.user.create({
        data: {
          email: invitation.email,
          name,
          password: hashedPassword,
          roleId: invitation.roleId,
          companyId: invitation.companyId,
          departmentId: invitation.departmentId,
          teamId: invitation.teamId,
        },
        select: {
          id: true,
          name: true,
          email: true,
          role: { select: { id: true, name: true, permissions: true } },
          company: { select: { id: true, name: true, slug: true } },
          department: { select: { id: true, name: true } },
          team: { select: { id: true, name: true } },
        },
      });

      if (invitation.role?.name === Roles.MANAGER) {
        await transaction.company.updateMany({
          where: {
            id: invitation.companyId,
            managerId: null,
          },
          data: {
            managerId: user.id,
          },
        });
      }

      if (invitation.role?.name === Roles.HEAD_OF_DEPARTMENT) {
        const assignedHead = await transaction.department.updateMany({
          where: {
            id: invitation.departmentId!,
            headId: null,
          },
          data: {
            headId: user.id,
          },
        });
        if (assignedHead.count !== 1) {
          throw new AppError('هذا القسم لديه رئيس قسم بالفعل', 400);
        }
      }

      if (invitation.role?.name === Roles.TEAM_LEADER) {
        const assignedLeader = await transaction.team.updateMany({
          where: {
            id: invitation.teamId!,
            leaderId: null,
          },
          data: {
            leaderId: user.id,
          },
        });
        if (assignedLeader.count !== 1) {
          throw new AppError('هذا الفريق لديه قائد بالفعل', 400);
        }
      }

      await syncUserTeamGroup(
        transaction,
        user.id,
        null,
        invitation.teamId,
      );

      const refreshToken = generateRefreshToken({ id: user.id });
      const session = await createSessionInDb(
        transaction,
        user.id,
        hashToken(refreshToken),
        sessionMetaFromRequest(req),
      );
      const accessToken = generateSignToken({ id: user.id, sid: session.sessionId });

      return { user, accessToken, refreshToken };
    });

    return successResponse(res, 201, 'تم إنشاء الحساب وقبول الدعوة بنجاح', {
      user: result.user,
      token: result.accessToken,
      refreshToken: result.refreshToken,
    });
  },
);


const MAGIC_LOGIN_DISABLED_MESSAGE =
  'تم إيقاف تسجيل الدخول بالرابط السحري، يرجى تسجيل الدخول بالبريد الإلكتروني وكلمة المرور';

router.get('/login/:token', (_req, res) => {
  return res.status(410).json({
    status: 'fail',
    message: MAGIC_LOGIN_DISABLED_MESSAGE,
  });
});

router.post('/login/:token', (_req, res) => {
  return res.status(410).json({
    status: 'fail',
    message: MAGIC_LOGIN_DISABLED_MESSAGE,
  });
});

router.post('/login', (_req, res) => {
  return res.status(410).json({
    status: 'fail',
    message: MAGIC_LOGIN_DISABLED_MESSAGE,
  });
});










router.post("/refresh",validate({ body: refreshTokenSchema }), async (req, res) => {
  const { refreshToken } = req.body;

  if (!refreshToken) {
    return res
      .status(401)
      .json({ message: "لا يوجد رمز تحديث، يرجى تسجيل الدخول" });
  }

  let decoded: jwt.JwtPayload & { id: string };

  try {
    decoded = jwt.verify(
      refreshToken,
      env.JWT_REFRESH_SECRET
    ) as jwt.JwtPayload & { id: string };
  } catch {
    return res
      .status(401)
      .json({ message: "رمز تحديث غير صالح أو منتهي الصلاحية" });
  }

  const { id: userId } = decoded;

  const hashedRefreshToken = hashToken(refreshToken);

  const dbToken = await prisma.refreshToken.findUnique({
    where: { token: hashedRefreshToken },
  });

  if (!dbToken || dbToken.userId !== userId) {
    return res.status(401).json({
      message: "الرمز غير موجود أو لا يخصك",
    });
  }

  const tokenOwner = await prisma.user.findUnique({
    where: { id: userId },
    select: { isActive: true },
  });
  if (!tokenOwner || tokenOwner.isActive === false) {
    return res.status(403).json({
      message: "تم تعطيل هذا الحساب، يرجى التواصل مع الإدارة",
    });
  }

  // Detect refresh token reuse
  if (dbToken.revoked) {
    const REUSE_GRACE_PERIOD = 5000;

    const justRevoked =
    Date.now() - dbToken.updatedAt.getTime() <
    REUSE_GRACE_PERIOD;

    if (!justRevoked) {
      await prisma.refreshToken.updateMany({
        where: { userId },
        data: {
          revoked: true,
          revokedAt: new Date(),
          updatedAt: new Date(),
        },
      });
      await deleteDeviceTokensForUser(userId);
      invalidateAuthSessionsForUser(userId);

      console.log(
        "تم اكتشاف استخدام مشبوه لرمز التحديث. تم تسجيل الخروج من جميع الجلسات."
      );

      return res.status(403).json({
        message:
          "تم اكتشاف استخدام مشبوه لرمز التحديث. تم تسجيل الخروج من جميع الجلسات.",
      });
    }
  }

  // Expired
  if (dbToken.expiresAt < new Date()) {
    await prisma.refreshToken.delete({
      where: { token: hashedRefreshToken },
    });
    if (dbToken.sessionId) {
      await deleteDeviceTokensForInactiveSession(userId, dbToken.sessionId);
      invalidateAuthSessionCache(dbToken.sessionId);
    } else {
      await deleteDeviceTokensForUser(userId);
    }

    return res.status(401).json({
      message: "انتهت صلاحية رمز التحديث. يرجى تسجيل الدخول مرة أخرى.",
    });
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
  });

  if (!user) {
    return res
      .status(401)
      .json({ message: "المستخدم غير موجود" });
  }

  const accessToken = generateSignToken({
    id: user.id,
    ...(dbToken.sessionId ? { sid: dbToken.sessionId } : {}),
  });

  const newRefreshToken = generateRefreshToken({
    id: user.id,
  });

  const hashedNewRefreshToken =
    hashToken(newRefreshToken);

  // 7 أيام (غيريها حسب مشروعك)
  const refreshExpiresAt = new Date(
    Date.now() + 7 * 24 * 60 * 60 * 1000
  );

  await prisma.$transaction([
    // A token reused inside the grace period is already revoked: touching it again would
    // move updatedAt and keep the grace period open for as long as it is reused.
    ...(dbToken.revoked
      ? []
      : [
          prisma.refreshToken.update({
            where: {
              token: hashedRefreshToken,
            },
            data: {
              revoked: true,
              revokedAt: new Date(),
              updatedAt: new Date(),
            },
          }),
        ]),

    prisma.refreshToken.create({
      data: {
        userId: user.id,
        token: hashedNewRefreshToken,
        expiresAt: refreshExpiresAt,
        // نفس الجلسة بالظبط: الصف الجديد بياخد نفس الـ sessionId
        sessionId: dbToken.sessionId,
        platform: dbToken.platform,
        deviceId: dbToken.deviceId,
        userAgent: dbToken.userAgent,
        ip: dbToken.ip,
        lastUsedAt: new Date(),
      },
    }),
  ]);

  // لو Web App استخدمي Cookie بدلاً من إرجاعه في الـ JSON
  // sendRefreshToken(res, newRefreshToken);

  return successResponse(
    res,
    200,
    "تم تحديث الرمز بنجاح",
    {
      accessToken,
      refreshToken: newRefreshToken,
    }
  );
});






router.post("/logout", protect, validate({ body: refreshTokenSchema }), async (req, res) => {
  const { refreshToken } = req.body;

  const hashedRefreshToken = hashToken(refreshToken);

  if (!req.user) {
    return res.status(401).json({ message: "المستخدم غير موجود" });
  }

  const session = await prisma.refreshToken.findFirst({
    where: { token: hashedRefreshToken, userId: req.user.id },
    select: { sessionId: true },
  });
  const currentSessionId = getSessionId(req) ?? session?.sessionId ?? null;

  await Promise.all([
    prisma.refreshToken.updateMany({
      where: currentSessionId
        ? { userId: req.user.id, sessionId: currentSessionId, revoked: false }
        : { token: hashedRefreshToken, userId: req.user.id, revoked: false },
      data: {
        revoked: true,
        revokedAt: new Date(),
        updatedAt: new Date(),
      },
    }),
    ...(!currentSessionId
      ? [
          prisma.user.update({
            where: { id: req.user.id },
            data: { lastLogout: new Date() },
          }),
        ]
      : []),
    currentSessionId
      ? deleteDeviceTokensForSessions([currentSessionId], req.user.id)
      : deleteDeviceTokensForUser(req.user.id),
  ]);

  if (currentSessionId) invalidateAuthSessionCache(currentSessionId);
  invalidateAuthUserCache(req.user.id);

  return res.status(200).json({ message: "تم تسجيل الخروج بنجاح" });

});





router.post("/logout-all", protect, async (req, res) => {
  if (!req.user) {
    return res.status(401).json({ message: "المستخدم غير موجود" });
  }

  await Promise.all([
    prisma.refreshToken.updateMany({
      where: {
        userId: req.user.id,
        revoked: false,
      },
      data: {
        revoked: true,
        revokedAt: new Date(),
        updatedAt: new Date(),
      },
    }),
    prisma.user.update({
      where: { id: req.user.id },
      data: { lastLogout: new Date() },
    }),
    deleteDeviceTokensForUser(req.user.id),
  ]);

  invalidateAuthSessionsForUser(req.user.id);
  invalidateAuthUserCache(req.user.id);

  return res.status(200).json({ message: "تم تسجيل الخروج من جميع الأجهزة" });
});




// ───────────────────────── الجلسات (الأجهزة) ─────────────────────────

router.get('/sessions', protect, async (req, res) => {
  if (!req.user) {
    return res.status(401).json({ message: 'المستخدم غير موجود' });
  }

  const currentSessionId = getSessionId(req);

  const rows = await prisma.refreshToken.findMany({
    where: {
      userId: req.user.id,
      revoked: false,
      expiresAt: { gt: new Date() },
    },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      sessionId: true,
      platform: true,
      deviceId: true,
      userAgent: true,
      ip: true,
      createdAt: true,
      lastUsedAt: true,
    },
  });

  // الجلسة ممكن يكون ليها أكتر من صف (التدوير بيعمل صف جديد)، فبنجمعهم بالـ sessionId
  const sessions = new Map<string, {
    id: string;
    sessionId: string | null;
    platform: string;
    deviceId: string | null;
    userAgent: string | null;
    ip: string | null;
    createdAt: Date;
    lastUsedAt: Date;
  }>();

  for (const row of rows) {
    const key = row.sessionId ?? row.id;
    const existing = sessions.get(key);

    if (!existing) {
      sessions.set(key, {
        id: key,
        sessionId: row.sessionId,
        platform: row.platform,
        deviceId: row.deviceId,
        userAgent: row.userAgent,
        ip: row.ip,
        createdAt: row.createdAt,
        lastUsedAt: row.lastUsedAt,
      });
      continue;
    }

    // أحدث صف هو اللي بيوصف الجهاز، وأقدم صف هو بداية الجلسة
    if (row.createdAt < existing.createdAt) {
      existing.createdAt = row.createdAt;
    }
    if (row.lastUsedAt > existing.lastUsedAt) {
      existing.lastUsedAt = row.lastUsedAt;
      existing.platform = row.platform;
      existing.deviceId = row.deviceId;
      existing.userAgent = row.userAgent;
      existing.ip = row.ip;
    }
  }

  const list = Array.from(sessions.values())
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .map((session) => ({
      id: session.id,
      platform: session.platform,
      onlineNow: isSessionOnline(session.sessionId),
      deviceId: session.deviceId,
      userAgent: session.userAgent,
      ip: session.ip,
      createdAt: session.createdAt,
      lastUsedAt: session.lastUsedAt,
      current: session.sessionId !== null && session.sessionId === currentSessionId,
    }));

  return successResponse(res, 200, undefined, {
    maxActiveSessions: MAX_ACTIVE_SESSIONS,
    sessions: list,
  });
});

// ───────────────────────── جلسات الفريق (صلاحيات + نطاق من الداتا، من غير أسماء أدوار) ─────────────────────────

type SessionRow = {
  id: string;
  sessionId: string | null;
  platform: string;
  deviceId: string | null;
  userAgent: string | null;
  ip: string | null;
  createdAt: Date;
  lastUsedAt: Date;
};

type SessionScope =
  | { kind: 'all' }
  | { kind: 'company'; companyId: string }
  | { kind: 'department'; departmentId: string }
  | { kind: 'team'; teamId: string };

// نفس اللي authorize بيعمله: الصلاحيات بعد التوسيع
function callerPermissions(user: UserWithRole): Set<Permission> {
  return new Set<Permission>(expandRolePermissions(user.role?.permissions as Permission[]));
}

/**
 * النطاق بيتحدد من الصلاحيات والعلاقات في الداتا، مش من اسم الدور:
 * الأدوار في المشروع بتتعمل مخصصة، فمطابقة الاسم بتغلط مع أي دور جديد.
 */
function resolveSessionScope(user: UserWithRole): SessionScope | null {
  const permissions = callerPermissions(user);

  // 1) اللي عنده صلاحية على الشركات بيشوف كل المستخدمين
  if (permissions.has(Permissions.READ_COMPANIES) || permissions.has(Permissions.CREATE_COMPANY)) {
    return { kind: 'all' };
  }

  // 2) مدير شركة: الشركة اللي بيديرها
  if (user.managedCompany?.id) {
    return { kind: 'company', companyId: user.managedCompany.id };
  }

  // 3) رئيس قسم: القسم اللي هو headId بتاعه
  if (user.headedDepartment?.id) {
    return { kind: 'department', departmentId: user.headedDepartment.id };
  }

  // 4) قائد فريق: الفريق اللي هو leaderId بتاعه
  if (user.ledTeam?.id) {
    return { kind: 'team', teamId: user.ledTeam.id };
  }

  // 5) غير كده: مفيش نطاق
  return null;
}

// فلتر المستخدمين اللي جوه نطاق المستدعي، مع استبعاد المستدعي نفسه
function sessionScopeWhere(scope: SessionScope, callerId: string, companyId?: string): any {
  const excludeSelf = { id: { not: callerId } };

  switch (scope.kind) {
    case 'all':
      return companyId ? { ...excludeSelf, companyId } : excludeSelf;
    case 'company':
      return { ...excludeSelf, companyId: scope.companyId };
    case 'department':
      return { ...excludeSelf, departmentId: scope.departmentId };
    case 'team':
      return { ...excludeSelf, teamId: scope.teamId };
  }
}

/**
 * نفس تجميع GET /auth/sessions بالظبط: الصفوف اللي ليها نفس الـ sessionId
 * (بسبب التدوير) بتتحول لجلسة واحدة، وأحدث صف هو اللي بيوصف الجهاز.
 */
function collapseSessionRows(rows: SessionRow[]) {
  const sessions = new Map<string, SessionRow>();

  for (const row of rows) {
    const key = row.sessionId ?? row.id;
    const existing = sessions.get(key);

    if (!existing) {
      sessions.set(key, { ...row, id: key });
      continue;
    }

    // أحدث صف هو اللي بيوصف الجهاز، وأقدم صف هو بداية الجلسة
    if (row.createdAt < existing.createdAt) {
      existing.createdAt = row.createdAt;
    }
    if (row.lastUsedAt > existing.lastUsedAt) {
      existing.lastUsedAt = row.lastUsedAt;
      existing.platform = row.platform;
      existing.deviceId = row.deviceId;
      existing.userAgent = row.userAgent;
      existing.ip = row.ip;
    }
  }

  return Array.from(sessions.values())
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .map((session) => ({
      id: session.id,
      platform: session.platform,
      onlineNow: isSessionOnline(session.sessionId),
      deviceId: session.deviceId,
      userAgent: session.userAgent,
      ip: session.ip,
      createdAt: session.createdAt,
      lastUsedAt: session.lastUsedAt,
    }));
}

router.get(
  '/sessions/team',
  protect,
  authorize(Permissions.READ_USERS),
  validate({ query: sessionTeamQuerySchema }),
  async (req, res) => {
    if (!req.user) {
      return res.status(401).json({ message: 'المستخدم غير موجود' });
    }

    const scope = resolveSessionScope(req.user);
    if (!scope) {
      return res.status(403).json({ message: 'ممنوع: مفيش صلاحية على جلسات حد تاني' });
    }

    // فلتر الشركة متاح للي بيشوف الكل بس؛ غيره نطاقه محدد أصلاً
    const companyId =
      scope.kind === 'all' && typeof req.query.companyId === 'string' && req.query.companyId.trim()
        ? req.query.companyId.trim()
        : undefined;

    const users = await prisma.user.findMany({
      where: sessionScopeWhere(scope, req.user.id, companyId),
      select: {
        id: true,
        name: true,
        email: true,
        role: { select: { name: true } },
      },
      orderBy: [{ name: 'asc' }],
    });

    const rows = users.length === 0
      ? []
      : await prisma.refreshToken.findMany({
          where: {
            userId: { in: users.map((user) => user.id) },
            revoked: false,
            expiresAt: { gt: new Date() },
          },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            userId: true,
            sessionId: true,
            platform: true,
            deviceId: true,
            userAgent: true,
            ip: true,
            createdAt: true,
            lastUsedAt: true,
          },
        });

    const rowsByUser = new Map<string, SessionRow[]>();
    for (const row of rows) {
      const list = rowsByUser.get(row.userId);
      if (list) {
        list.push(row);
      } else {
        rowsByUser.set(row.userId, [row]);
      }
    }

    return successResponse(res, 200, undefined, {
      users: users.map((user) => ({
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role?.name ?? null,
        },
        sessions: collapseSessionRows(rowsByUser.get(user.id) ?? []),
      })),
    });
  },
);

router.delete(
  '/sessions/:id',
  protect,
  validate({ params: sessionParamsSchema }),
  async (req: Request<{ id: string }>, res) => {
    if (!req.user) {
      return res.status(401).json({ message: 'المستخدم غير موجود' });
    }

    const { id } = req.params;

    // id هنا ممكن يكون sessionId أو id صف جلسة قديمة (sessionId = null)
    const target = await prisma.refreshToken.findFirst({
      where: {
        userId: req.user.id,
        OR: [{ sessionId: id }, { id }],
      },
      select: { sessionId: true },
    });

    if (!target) {
      // الجلسة مش بتاعة المستخدم نفسه: ممكن تكون بتاعة حد جوه نطاقه، لو عنده صلاحية قراءة المستخدمين
      const scope = callerPermissions(req.user).has(Permissions.READ_USERS)
        ? resolveSessionScope(req.user)
        : null;

      if (!scope) {
        return res.status(404).json({ message: 'الجلسة غير موجودة' });
      }

      const foreign = await prisma.refreshToken.findFirst({
        where: { OR: [{ sessionId: id }, { id }] },
        select: { sessionId: true, userId: true },
      });

      if (!foreign || foreign.userId === req.user.id) {
        return res.status(404).json({ message: 'الجلسة غير موجودة' });
      }

      const ownerInScope = await prisma.user.findFirst({
        where: { AND: [sessionScopeWhere(scope, req.user.id), { id: foreign.userId }] },
        select: { id: true },
      });

      // برّه النطاق = نفس رد 404، عشان منسرّبش وجود الجلسة
      if (!ownerInScope) {
        return res.status(404).json({ message: 'الجلسة غير موجودة' });
      }

      await prisma.refreshToken.updateMany({
        where: {
          userId: foreign.userId,
          revoked: false,
          OR: [{ sessionId: id }, { id }],
        },
        data: {
          revoked: true,
          revokedAt: new Date(),
          updatedAt: new Date(),
        },
      });
      await deleteDeviceTokensForSessions([id, foreign.sessionId ?? ""], foreign.userId);

      invalidateAuthSessionCache(id);
      if (foreign.sessionId) {
        invalidateAuthSessionCache(foreign.sessionId);
      }

      return res.status(200).json({ message: 'تم إنهاء الجلسة' });
    }

    await prisma.refreshToken.updateMany({
      where: {
        userId: req.user.id,
        revoked: false,
        OR: [{ sessionId: id }, { id }],
      },
      data: {
        revoked: true,
        revokedAt: new Date(),
        updatedAt: new Date(),
      },
    });
    await deleteDeviceTokensForSessions([id, target.sessionId ?? ""], req.user.id);

    invalidateAuthSessionCache(id);
    if (target.sessionId) {
      invalidateAuthSessionCache(target.sessionId);
    }

    return res.status(200).json({ message: 'تم إنهاء الجلسة' });
  },
);




// ───────────────────────── الدخول بـ QR ─────────────────────────

const QR_TICKET_TTL_MS = 60 * 1000;
const QR_REDEEM_RATE_LIMIT = 10;
const QR_REDEEM_RATE_WINDOW_MS = 60 * 1000;
const QR_REDEEM_RATE_MAP_LIMIT = 10_000;

const qrRedeemAttempts = new Map<string, { count: number; resetAt: number }>();

function qrRedeemKey(req: Request): string {
  return req.ip ?? req.socket.remoteAddress ?? 'unknown';
}

function isQrRedeemRateLimited(key: string): boolean {
  const now = Date.now();
  const entry = qrRedeemAttempts.get(key);
  if (!entry || now > entry.resetAt) return false;
  return entry.count >= QR_REDEEM_RATE_LIMIT;
}

function registerQrRedeemAttempt(key: string): void {
  const now = Date.now();
  const entry = qrRedeemAttempts.get(key);

  if (!entry || now > entry.resetAt) {
    qrRedeemAttempts.set(key, { count: 1, resetAt: now + QR_REDEEM_RATE_WINDOW_MS });
  } else {
    entry.count += 1;
  }

  // تنظيف بسيط للخريطة عشان متكبرش
  if (qrRedeemAttempts.size > QR_REDEEM_RATE_MAP_LIMIT) {
    for (const [storedKey, stored] of qrRedeemAttempts) {
      if (now > stored.resetAt) qrRedeemAttempts.delete(storedKey);
    }
  }
}

const qrRedeemRateLimit: express.RequestHandler = (req, res, next) => {
  const key = qrRedeemKey(req);
  if (isQrRedeemRateLimited(key)) {
    return res.status(429).json({ message: 'محاولات كثيرة على رمز الدخول، يرجى المحاولة بعد دقيقة' });
  }
  registerQrRedeemAttempt(key);
  next();
};

// نفس التطبيع اللي بنستخدمه في روابط الدعوات، بس على FLUTTER_URL
function buildQrLoginUrl(code: string, target: 'app' | 'web' = 'app'): string {
  const trimmed = (target === 'web' ? env.FRONTEND_URL : env.FLUTTER_URL).trim();
  const normalizedBase = trimmed.endsWith('://')
    ? trimmed
    : `${trimmed.replace(/\/+$/, '')}/`;
  return `${normalizedBase}qr-login?code=${encodeURIComponent(code)}`;
}

router.post('/qr/issue', protect, async (req, res) => {
  if (!req.user) {
    return res.status(401).json({ message: 'المستخدم غير موجود' });
  }

  const target = req.body?.target === 'web' ? 'web' : 'app';
  const code = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + QR_TICKET_TTL_MS);
  const meta = sessionMetaFromRequest(req);

  await prisma.qrLoginTicket.create({
    data: {
      codeHash: hashToken(code),
      userId: req.user.id,
      platform: target,
      expiresAt,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    },
  });

  return successResponse(res, 201, 'تم إنشاء رمز الدخول', {
    code,
    expiresAt,
    qrUrl: buildQrLoginUrl(code, target),
  });
});

router.post('/qr/redeem', qrRedeemRateLimit, captureSessionMeta, validate({ body: qrRedeemSchema }), async (req, res, next) => {
  const { code } = req.body;

  const ticket = await prisma.qrLoginTicket.findUnique({
    where: { codeHash: hashToken(code) },
    select: { id: true, userId: true, platform: true, expiresAt: true, usedAt: true },
  });

  if (!ticket) {
    return res.status(401).json({ message: 'رمز الدخول غير صالح' });
  }
  if (ticket.usedAt) {
    return res.status(401).json({ message: 'تم استخدام رمز الدخول بالفعل، يرجى إنشاء رمز جديد' });
  }
  if (ticket.expiresAt <= new Date()) {
    return res.status(401).json({ message: 'انتهت صلاحية رمز الدخول، يرجى إنشاء رمز جديد' });
  }
  // التذكرة بقت ممكن تكون من غير مستخدم (طلب لسه ما حدش وافق عليه)، وده مش رمز redeem صالح
  if (!ticket.userId) {
    return res.status(401).json({ message: 'رمز الدخول غير صالح' });
  }

  const user = await prisma.user.findUnique({
    where: { id: ticket.userId },
    select: {
      id: true,
      name: true,
      email: true,
      isActive: true,
      availability: true,
      onlineSince: true,
      lastOfflineAt: true,
      role: { select: { id: true, name: true, permissions: true } },
      company: { select: { id: true, name: true, slug: true } },
      managedCompany: { select: { id: true, name: true, slug: true } },
      department: { select: { id: true, name: true } },
      team: { select: { id: true, name: true } },
    },
  });

  if (!user) {
    return res.status(401).json({ message: 'المستخدم غير موجود' });
  }
  if (user.isActive === false) {
    return res.status(403).json({ message: 'تم تعطيل هذا الحساب، يرجى التواصل مع الإدارة' });
  }

  const refreshToken = generateRefreshToken({ id: user.id });

  let session: { sessionId: string };
  try {
    session = await prisma.$transaction(async (transaction) => {
      // الاستخدام مرة واحدة: الحجز بيحصل ذرياً، فطلبين في نفس اللحظة مش هينجحوا الاتنين
      const claimed = await transaction.qrLoginTicket.updateMany({
        where: { id: ticket.id, usedAt: null, expiresAt: { gt: new Date() } },
        data: { usedAt: new Date() },
      });
      if (claimed.count !== 1) {
        throw new AppError('تم استخدام رمز الدخول بالفعل، يرجى إنشاء رمز جديد', 401);
      }

      return createSessionInDb(transaction, user.id, hashToken(refreshToken), {
        ...sessionMetaFromRequest(req),
        platform: normalizePlatform(req.body.platform, ticket.platform),
      });
    });
  } catch (error) {
    if (error instanceof AppError) {
      const statusCode = (error as AppError & { statusCode?: number }).statusCode ?? 401;
      return res.status(statusCode).json({ message: error.message });
    }
    return next(error);
  }

  const accessToken = generateSignToken({ id: user.id, sid: session.sessionId });

  const { managedCompany, ...rest } = user;

  return res.status(200).json({
    status: 'success',
    message: 'تم تسجيل الدخول بنجاح',
    user: {
      ...rest,
      company: user.company ?? managedCompany ?? null,
    },
    token: accessToken,
    refreshToken,
  });
});



// ───────────────────────── طلب دخول من اللابتوب + موافقة التليفون ─────────────────────────

const QR_REQUEST_TTL_MS = 120 * 1000;

// نفس فكرة الحد اللي فوق، بس كل مسار ليه عدّاده الخاص
function createQrAttemptLimiter(options: {
  limit: number;
  windowMs: number;
  message: string;
}): express.RequestHandler {
  const attempts = new Map<string, { count: number; resetAt: number }>();

  return (req, res, next) => {
    const key = qrRedeemKey(req);
    const now = Date.now();
    const entry = attempts.get(key);

    if (entry && now <= entry.resetAt && entry.count >= options.limit) {
      return res.status(429).json({ message: options.message });
    }

    if (!entry || now > entry.resetAt) {
      attempts.set(key, { count: 1, resetAt: now + options.windowMs });
    } else {
      entry.count += 1;
    }

    // تنظيف بسيط للخريطة عشان متكبرش
    if (attempts.size > QR_REDEEM_RATE_MAP_LIMIT) {
      for (const [storedKey, stored] of attempts) {
        if (now > stored.resetAt) attempts.delete(storedKey);
      }
    }

    next();
  };
}

const qrRequestRateLimit = createQrAttemptLimiter({
  limit: 20,
  windowMs: QR_REDEEM_RATE_WINDOW_MS,
  message: 'طلبات دخول كثيرة، يرجى المحاولة بعد دقيقة',
});

const qrStatusRateLimit = createQrAttemptLimiter({
  // اللابتوب بيسأل كل ثانيتين، فالحد أعلى من كده بكتير
  limit: 120,
  windowMs: QR_REDEEM_RATE_WINDOW_MS,
  message: 'استعلامات كثيرة على حالة الرمز، يرجى المحاولة بعد دقيقة',
});

const qrApproveRateLimit = createQrAttemptLimiter({
  limit: 20,
  windowMs: QR_REDEEM_RATE_WINDOW_MS,
  message: 'محاولات موافقة كثيرة، يرجى المحاولة بعد دقيقة',
});

const qrClaimRateLimit = createQrAttemptLimiter({
  limit: 20,
  windowMs: QR_REDEEM_RATE_WINDOW_MS,
  message: 'محاولات دخول كثيرة، يرجى المحاولة بعد دقيقة',
});

type QrTicketStatus = 'pending' | 'approved' | 'expired' | 'used';

function qrTicketStatus(
  ticket: { usedAt: Date | null; approvedAt: Date | null; expiresAt: Date },
  now: Date = new Date(),
): QrTicketStatus {
  if (ticket.usedAt) return 'used';
  if (ticket.expiresAt <= now) return 'expired';
  if (ticket.approvedAt) return 'approved';
  return 'pending';
}

// 1) اللابتوب (وهو مش مسجل دخول) بيطلب رمز
router.post('/qr/request', qrRequestRateLimit, async (req, res) => {
  const code = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + QR_REQUEST_TTL_MS);
  const meta = sessionMetaFromRequest(req);

  await prisma.qrLoginTicket.create({
    data: {
      codeHash: hashToken(code),
      // مفيش مستخدم لسه: التليفون هو اللي هيربط الطلب بصاحبه وقت الموافقة
      userId: null,
      platform: 'web',
      expiresAt,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    },
  });

  return successResponse(res, 201, 'تم إنشاء طلب الدخول', {
    code,
    expiresAt,
    ttlSec: QR_REQUEST_TTL_MS / 1000,
  });
});

// 2) اللابتوب بيسأل كل ثانيتين: pending ولا approved ولا expired ولا used
router.get(
  '/qr/status/:code',
  qrStatusRateLimit,
  validate({ params: qrCodeParamsSchema }),
  async (req: Request<{ code: string }>, res) => {
    const ticket = await prisma.qrLoginTicket.findUnique({
      where: { codeHash: hashToken(req.params.code) },
      select: { usedAt: true, approvedAt: true, expiresAt: true },
    });

    if (!ticket) {
      return res.status(404).json({ message: 'رمز الدخول غير صالح' });
    }

    return successResponse(res, 200, undefined, {
      status: qrTicketStatus(ticket),
    });
  },
);

// 3) التليفون (مسجل دخول) بيوافق على الطلب
router.post(
  '/qr/approve',
  protect,
  qrApproveRateLimit,
  validate({ body: qrApproveSchema }),
  async (req, res) => {
    if (!req.user) {
      return res.status(401).json({ message: 'المستخدم غير موجود' });
    }

    const now = new Date();

    const ticket = await prisma.qrLoginTicket.findUnique({
      where: { codeHash: hashToken(req.body.code) },
      select: {
        id: true,
        userId: true,
        expiresAt: true,
        usedAt: true,
        approvedAt: true,
        ip: true,
        userAgent: true,
        createdAt: true,
      },
    });

    if (!ticket) {
      return res.status(404).json({ message: 'رمز الدخول غير صالح' });
    }
    if (ticket.usedAt) {
      return res.status(400).json({ message: 'تم استخدام رمز الدخول بالفعل، يرجى إنشاء رمز جديد' });
    }
    if (ticket.expiresAt <= now) {
      return res.status(400).json({ message: 'انتهت صلاحية رمز الدخول، يرجى إنشاء رمز جديد' });
    }
    if (ticket.approvedAt) {
      return res.status(409).json({ message: 'تمت الموافقة على رمز الدخول بالفعل' });
    }
    // تذكرة /qr/issue مربوطة بمستخدم من الأول: مش طلب دخول جديد، فمينفعش تتوافق من هنا
    if (ticket.userId) {
      return res.status(409).json({ message: 'رمز الدخول ده مش طلب دخول جديد' });
    }

    const approved = await prisma.qrLoginTicket.updateMany({
      where: {
        id: ticket.id,
        userId: null,
        approvedAt: null,
        usedAt: null,
        expiresAt: { gt: now },
      },
      data: { userId: req.user.id, approvedAt: now },
    });

    if (approved.count !== 1) {
      return res.status(409).json({ message: 'تمت الموافقة على رمز الدخول بالفعل' });
    }

    // بيانات الجهاز اللي طلب الدخول، عشان التليفون يعرضها قبل ما المستخدم يوافق
    return successResponse(res, 200, 'تمت الموافقة على طلب الدخول', {
      ip: ticket.ip,
      userAgent: ticket.userAgent,
      createdAt: ticket.createdAt,
      expiresAt: ticket.expiresAt,
    });
  },
);

// 4) اللابتوب بيستلم الجلسة بعد الموافقة
router.post(
  '/qr/claim',
  qrClaimRateLimit,
  captureSessionMeta,
  validate({ body: qrRedeemSchema }),
  async (req, res, next) => {
    const { code } = req.body;

    const ticket = await prisma.qrLoginTicket.findUnique({
      where: { codeHash: hashToken(code) },
      select: {
        id: true,
        userId: true,
        platform: true,
        expiresAt: true,
        usedAt: true,
        approvedAt: true,
      },
    });

    if (!ticket) {
      return res.status(401).json({ message: 'رمز الدخول غير صالح' });
    }
    if (ticket.usedAt) {
      return res.status(401).json({ message: 'تم استخدام رمز الدخول بالفعل، يرجى إنشاء رمز جديد' });
    }
    if (ticket.expiresAt <= new Date()) {
      return res.status(401).json({ message: 'انتهت صلاحية رمز الدخول، يرجى إنشاء رمز جديد' });
    }
    // مفيش دخول قبل الموافقة
    if (!ticket.approvedAt || !ticket.userId) {
      return res.status(403).json({ message: 'لم تتم الموافقة على طلب الدخول بعد' });
    }

    const user = await prisma.user.findUnique({
      where: { id: ticket.userId },
      select: {
        id: true,
        name: true,
        email: true,
        isActive: true,
        availability: true,
        onlineSince: true,
        lastOfflineAt: true,
        role: { select: { id: true, name: true, permissions: true } },
        company: { select: { id: true, name: true, slug: true } },
        managedCompany: { select: { id: true, name: true, slug: true } },
        department: { select: { id: true, name: true } },
        team: { select: { id: true, name: true } },
      },
    });

    if (!user) {
      return res.status(401).json({ message: 'المستخدم غير موجود' });
    }
    if (user.isActive === false) {
      return res.status(403).json({ message: 'تم تعطيل هذا الحساب، يرجى التواصل مع الإدارة' });
    }

    const refreshToken = generateRefreshToken({ id: user.id });

    let session: { sessionId: string };
    try {
      session = await prisma.$transaction(async (transaction) => {
        // الاستخدام مرة واحدة: الحجز بيحصل ذرياً، فطلبين في نفس اللحظة مش هينجحوا الاتنين
        const claimed = await transaction.qrLoginTicket.updateMany({
          where: {
            id: ticket.id,
            usedAt: null,
            approvedAt: { not: null },
            expiresAt: { gt: new Date() },
          },
          data: { usedAt: new Date() },
        });
        if (claimed.count !== 1) {
          throw new AppError('تم استخدام رمز الدخول بالفعل، يرجى إنشاء رمز جديد', 401);
        }

        return createSessionInDb(transaction, user.id, hashToken(refreshToken), {
          ...sessionMetaFromRequest(req),
          platform: normalizePlatform(req.body.platform, ticket.platform),
        });
      });
    } catch (error) {
      if (error instanceof AppError) {
        const statusCode = (error as AppError & { statusCode?: number }).statusCode ?? 401;
        return res.status(statusCode).json({ message: error.message });
      }
      return next(error);
    }

    const accessToken = generateSignToken({ id: user.id, sid: session.sessionId });

    const { managedCompany, ...rest } = user;

    return res.status(200).json({
      status: 'success',
      message: 'تم تسجيل الدخول بنجاح',
      user: {
        ...rest,
        company: user.company ?? managedCompany ?? null,
      },
      token: accessToken,
      refreshToken,
    });
  },
);


export default router
