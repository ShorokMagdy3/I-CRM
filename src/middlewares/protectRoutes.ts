import type { Request, Response, NextFunction } from "express";
import { AppError } from "../utils/appError.js";
import { verifySignToken } from "../utils/jwt.js";
import { prisma } from "../lib/prisma.js";
import type { JwtPayload } from "jsonwebtoken";
import { type Permission } from "../constants/permissions.js";
import {
  expandRolePermissions,
  getCachedAuthUser,
  getCachedSessionActive,
  setCachedAuthUser,
  setCachedSessionActive,
} from "../lib/authCache.js";

const SESSION_REVOKED_MESSAGE = 'تم تسجيل الخروج من هذا الجهاز، يرجى الدخول مرة أخرى';

// معرّف الجلسة (الـ sessionId) اللي الرمز الحالي تابع لها
export function getSessionId(req: Request): string | undefined {
  return (req as Request & { sessionId?: string }).sessionId;
}

async function isSessionActive(sessionId: string, userId: string): Promise<boolean> {
  const cached = getCachedSessionActive(sessionId);
  if (cached !== null) return cached;

  // الجلسة ممكن يكون ليها أكتر من صف (التدوير بيعمل صف جديد بنفس الـ sessionId)،
  // فهي شغالة طول ما فيه صف واحد شغال
  const activeRow = await prisma.refreshToken.findFirst({
    where: {
      sessionId,
      userId,
      revoked: false,
      expiresAt: { gt: new Date() },
    },
    select: { id: true },
  });

  const active = !!activeRow;

  setCachedSessionActive(sessionId, userId, active);
  return active;
}

const AUTH_USER_SELECT = {
  id: true,
  email: true,
  name: true,
  isActive: true,
  deactivatedAt: true,
  roleId: true,
  managerId: true,
  companyId: true,
  departmentId: true,
  teamId: true,
  jobTitle: true,
  profileImageUrl: true,
  personalPhoneCode: true,
  personalPhone: true,
  workPhoneCode: true,
  workPhone: true,
  pbxExtension: true,
  showNameInMessages: true,
  availability: true,
  onlineSince: true,
  lastOfflineAt: true,
  createdAt: true,
  lastPasswordChange: true,
  lastLogout: true,
  role: true,
  headedDepartment: { select: { id: true } },
  ledTeam: { select: { id: true } },
  company: { select: { id: true, name: true, slug: true } },
  managedCompany: { select: { id: true, name: true, slug: true } },
  department: { select: { id: true, name: true } },
  team: { select: { id: true, name: true } },
} as const;

export const protect = async (req: Request, res: Response, next: NextFunction) => {
  // 1- check if there is a token and get it
  let token;
  if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
    token = req.headers.authorization.split(' ')[1]
  }
  if (!token) {
    return next(new AppError('يرجى تسجيل الدخول للوصول', 401))
  }

  // 2- verify token that it is (not tampered or expired)
  let decoded;
  try{
   decoded = await verifySignToken(token) as JwtPayload
  }catch(err){
    return next(new AppError('الرمز منتهي الصلاحية، يرجى استخدام رمز التحديث', 401))
  }
  // Other tokens signed with the same secret (e.g. the TikTok OAuth state) carry no user id
  if (typeof decoded?.id !== 'string') {
    return next(new AppError('رمز غير صالح، يرجى تسجيل الدخول مرة أخرى', 401))
  }


  // 3- check if the user still exists (cached briefly in memory to avoid DB round-trip per request)
  let user = getCachedAuthUser(decoded.id);
  if (!user) {
    const dbUser = await prisma.user.findUnique({
      where: { id: decoded.id },
      select: AUTH_USER_SELECT,
    });
    if (!dbUser) {
      return next(new AppError('المستخدم المصاحب لهذا الرمز غير موجود', 401));
    }
    if (dbUser.isActive === false) {
      return next(new AppError('تم تعطيل هذا الحساب، يرجى التواصل مع الإدارة', 403));
    }
    if (!dbUser.role) {
      return next(new AppError('المستخدم ليس لديه دور محدد', 403));
    }
    user = dbUser as unknown as UserWithRole;
    setCachedAuthUser(decoded.id, user);
  }

  if ((user as any).isActive === false) {
    return next(new AppError('تم تعطيل هذا الحساب، يرجى التواصل مع الإدارة', 403));
  }

  // 4- نتأكد إن الجلسة (الجهاز) اللي الرمز تابع لها لسه شغالة
  // الكاش بيقلل الاستعلام لقاعدة البيانات، والـ invalidate بيخلي الإلغاء فوري على نفس النسخة
  const sessionId =
    typeof (decoded as JwtPayload & { sid?: unknown }).sid === 'string'
      ? (decoded as JwtPayload & { sid: string }).sid
      : undefined;

  if (sessionId) {
    const sessionIsActive = await isSessionActive(sessionId, decoded.id);
    if (!sessionIsActive) {
      return next(new AppError(SESSION_REVOKED_MESSAGE, 401));
    }
    (req as Request & { sessionId?: string }).sessionId = sessionId;
  }

  const tokenIat = decoded?.iat;
  if (typeof tokenIat === 'number') {
    const tokenIatMs = new Date(tokenIat * 1000)

    if (
      (user.lastPasswordChange && user.lastPasswordChange > tokenIatMs) ||
      (user.lastLogout && user.lastLogout > tokenIatMs)
    ) {
      return next(new AppError('لقد سجلت الخروج مؤخراً أو غيرت كلمة المرور، يرجى تسجيل الدخول مرة أخرى', 401))
    }
  }

  req.user = user;

  next()

}


export const restrictTo = (...allowedRoles: string[]) => {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user?.role?.name || !allowedRoles.includes(req.user?.role.name)) {
      return next(new AppError('ممنوع: تم رفض الوصول', 403));
    }
    next();
  };
};





export const authorize =
   (...requiredPermissions: Permission[]) =>
    (req: Request, res: Response, next: NextFunction) => {
      const user = req.user;


      if (!user || !user.role) {
        return res.status(401).json({ message: "غير مصرح به" });
      }

      const userPermissions = new Set<Permission>(
        expandRolePermissions(user.role.permissions as Permission[])
      );

      const hasPermission = requiredPermissions.every(p =>
        userPermissions.has(p)
      );

      if (!hasPermission) {
        return res.status(403).json({ message: "ممنوع: صلاحيات غير كافية" });
      }

      next();
    };
