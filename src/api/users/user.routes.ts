import express, { type Request, type RequestHandler } from 'express'
import { prisma } from '../../lib/prisma.js';
import { successResponse } from '../../utils/responseHandler.js';
import { validate } from '../../middlewares/validate.js';
import { AppError } from '../../utils/appError.js';
import { createUserSchema, updateUserSchema, updatePbxExtensionSchema, parsePhonePair, userByNameSchema, userParamsSchema, reassignUserSchema, updateReviewScopeSchema, getUsersQuerySchema } from './user.schema.js';
import { authorize, protect } from '../../middlewares/protectRoutes.js';
import { canManagePbx, hasPerm, isAdmin, companyOf } from '../../services/calls/calls.access.js';
import { assertExtensionAvailable } from '../../services/calls/pbxExtensions.service.js';
import { encryptSecret } from '../../utils/secretBox.js';
import { Permissions, type Permission } from '../../constants/permissions.js';
import { Roles } from '../../constants/roles.js';
import { departmentScope, invalidateReviewScopeCache, userScope } from '../../utils/scope.js';
import { io } from '../../socket.js';
import { Email } from '../../utils/email.js';
import { comparePassword, hashPassword } from '../../utils/password.js';
import { generateRefreshToken, generateSignToken, hashToken } from '../../utils/jwt.js';
import { captureSessionMeta, createRefreshTokenInDb, deleteDeviceTokensForUser, sessionMetaFromRequest } from '../auth/auth.service.js';
import { loginSchema } from '../auth/auth.schema.js';
import { syncUserTeamGroup } from '../groups/group.service.js';
import { z } from 'zod';
import { updateAvailability, drainRequestQueue, invalidateCompanyAllocatorCache } from '../requests/request.services.js';
import { upload } from '../../utils/upload.js';
import { uploadToS3 } from '../../utils/s3.js';
import { expandRolePermissions, invalidateAuthSessionsForUser, invalidateAuthUserCache } from '../../lib/authCache.js';
import { getUserLastTop1Month } from '../dashboard/leaderboard.service.js';
import { createInAppDeletionRequest } from '../account-deletion/accountDeletion.service.js';
import { inAppDeletionRequestSchema } from '../account-deletion/accountDeletion.schema.js';

const router = express.Router()

router.post('/login', captureSessionMeta, validate({ body: loginSchema }), async (req, res) => {
  const { email, password } = req.body;
  const user = await prisma.user.findFirst({
    where: { email: { equals: email, mode: 'insensitive' } },
    select: {
      id: true,
      name: true,
      email: true,
      isActive: true,
      availability: true,
      onlineSince: true,
      lastOfflineAt: true,
      password: true,
      role: { select: { id: true, name: true, permissions: true } },
      company: { select: { id: true, name: true, slug: true } },
      managedCompany: { select: { id: true, name: true, slug: true } },
      department: { select: { id: true, name: true } },
      team: { select: { id: true, name: true } },
    },
  });

  if (!user?.password || !(await comparePassword(password, user.password))) {
    return res.status(401).json({
      status: 'fail',
      message: 'البريد الإلكتروني أو كلمة المرور غير صحيحة',
    });
  }
  if (user.isActive === false) {
    return res.status(403).json({
      status: 'fail',
      message: 'تم تعطيل هذا الحساب، يرجى التواصل مع الإدارة',
    });
  }

  const refreshToken = generateRefreshToken({ id: user.id });
  const session = await createRefreshTokenInDb(user.id, hashToken(refreshToken), sessionMetaFromRequest(req));
  const token = generateSignToken({ id: user.id, sid: session.sessionId });

  const { password: _password, managedCompany, ...rest } = user;
  const safeUser = {
    ...rest,
    company: user.company ?? managedCompany ?? null,
  };
  return res.status(200).json({
    status: 'success',
    message: 'تم تسجيل الدخول بنجاح',
    user: safeUser,
    token,
    refreshToken,
  });
});

router.use(protect)

const userSelect = {
  id: true,
  name: true,
  email: true,
  isActive: true,
  deactivatedAt: true,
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
  managerId: true,
  companyId: true,
  departmentId: true,
  teamId: true,
  createdAt: true,
  role: {
    select: { id: true, name: true, permissions: true },
  },
  manager: {
    select: { id: true, name: true, email: true },
  },
  company: {
    select: { id: true, name: true, slug: true },
  },
  department: {
    select: { id: true, name: true },
  },
  team: {
    select: { id: true, name: true },
  },
} as const;

async function buildTeammatesAndLeaderWhere(user: NonNullable<Request['user']>) {
  if (!user.teamId) {
    return null;
  }
  const team = await prisma.team.findUnique({
    where: { id: user.teamId },
    select: { leaderId: true },
  });
  const companyId = user.companyId || user.managedCompany?.id || undefined;
  const orClauses: any[] = [{ teamId: user.teamId }];
  if (team?.leaderId) {
    orClauses.push({ id: team.leaderId });
  }
  return {
    ...(companyId ? { companyId } : {}),
    id: { not: user.id },
    OR: orClauses,
  };
}

// get all users
router.get('/', validate({ query: getUsersQuerySchema }), async (req, res, next) => {
  const { companyId, company_id, isActive, search } = req.query as {
    companyId?: string;
    company_id?: string;
    isActive?: string;
    search?: string;
  };
  const targetCompanyId = (companyId || company_id || '').trim() || undefined;
  const trimmedSearch = (search || '').trim() || undefined;
  const isActiveFilter =
    isActive === 'false'
      ? { isActive: false }
      : isActive === 'all'
        ? {}
        : { isActive: true };

  const userRole = req.user?.role?.name;
  const userPermissions = req.user?.role?.permissions ?? [];
  const hasReadUsers = userPermissions.includes(Permissions.READ_USERS);
  const userCompanyId = req.user?.companyId || req.user?.managedCompany?.id;

  if (!hasReadUsers && userRole !== Roles.USER) {
    return next(new AppError('ليس لديك صلاحية للقيام بهذا الإجراء', 403));
  }

  if (userRole !== Roles.ADMIN && targetCompanyId && userCompanyId && targetCompanyId !== userCompanyId) {
    return next(new AppError('غير مسموح بالوصول لبيانات شركة أخرى', 403));
  }

  let where: any;
  if (userRole === Roles.USER && !hasReadUsers) {
    const teamWhere = await buildTeammatesAndLeaderWhere(req.user!);
    if (!teamWhere) {
      return successResponse(res, 200, undefined, []);
    }
    where = teamWhere;
  } else {
    const scope = userScope(req.user!);
    where = {
      ...scope,
      ...(targetCompanyId ? { companyId: targetCompanyId } : {}),
    };
  }

  const searchFilter = trimmedSearch
    ? {
        AND: [
          ...(Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : []),
          {
            OR: [
              { name: { contains: trimmedSearch, mode: 'insensitive' as const } },
              { email: { contains: trimmedSearch, mode: 'insensitive' as const } },
            ],
          },
        ],
      }
    : {};

  const users = await prisma.user.findMany({
    where: {
      ...where,
      ...isActiveFilter,
      ...searchFilter,
    },
    select: userSelect,
  });
  return successResponse(res, 200, undefined, users);
});

// Company-wide colleagues directory for starting direct chats / searching any colleague in the same company
router.get('/company-members', async (req, res, next) => {
  const user = req.user!;
  const requestedCompanyId =
    typeof req.query.companyId === 'string' && req.query.companyId.trim()
      ? req.query.companyId.trim()
      : undefined;
  const search =
    typeof req.query.search === 'string' && req.query.search.trim()
      ? req.query.search.trim()
      : undefined;

  const actorCompanyId = user.companyId || user.managedCompany?.id || null;
  const isAdmin = user.role?.name === Roles.ADMIN;

  if (!isAdmin && requestedCompanyId && actorCompanyId && requestedCompanyId !== actorCompanyId) {
    return next(new AppError('غير مسموح بالوصول لبيانات شركة أخرى', 403));
  }

  const targetCompanyId = isAdmin ? (requestedCompanyId || actorCompanyId) : actorCompanyId;
  if (!targetCompanyId) {
    return successResponse(res, 200, undefined, []);
  }

  const users = await prisma.user.findMany({
    where: {
      AND: [
        { id: { not: user.id } },
        {
          OR: [
            { companyId: targetCompanyId },
            { managedCompany: { is: { id: targetCompanyId } } },
          ],
        },
        ...(search
          ? [
            {
              OR: [
                { name: { contains: search, mode: 'insensitive' as const } },
                { email: { contains: search, mode: 'insensitive' as const } },
                { jobTitle: { contains: search, mode: 'insensitive' as const } },
              ],
            },
          ]
          : []),
      ],
    },
    orderBy: { name: 'asc' },
    select: {
      id: true,
      name: true,
      email: true,
      jobTitle: true,
      profileImageUrl: true,
      pbxExtension: true,
      availability: true,
      onlineSince: true,
      lastOfflineAt: true,
      companyId: true,
      departmentId: true,
      teamId: true,
      role: { select: { id: true, name: true } },
      department: { select: { id: true, name: true } },
      team: { select: { id: true, name: true } },
    },
  });

  return successResponse(res, 200, undefined, users);
});

// org chart – returns users as a tree
router.get('/org-chart', authorize(Permissions.READ_USERS), async (req, res) => {
  const scope = userScope(req.user!);
  const users = await prisma.user.findMany({
    where: { ...scope },
    select: userSelect,
    orderBy: { createdAt: 'asc' },
  });

  const map = new Map<string, any>();
  const roots: any[] = [];

  for (const u of users) {
    map.set(u.id, { ...u, children: [] });
  }

  for (const u of users) {
    const node = map.get(u.id)!;
    if (u.managerId && map.has(u.managerId)) {
      map.get(u.managerId)!.children.push(node);
    } else {
      roots.push(node);
    }
  }

  return successResponse(res, 200, undefined, roots);
});

// create user directly
router.post('/', authorize(Permissions.CREATE_USER), validate({ body: createUserSchema }), async (req, res, next) => {
  let { name, email, password, passwordConfirm, roleId, companyId, managerId, departmentId, teamId, jobTitle, pbxExtension, pbxSipPassword } = req.body;
  let phoneData: Record<string, string | null> = {};
  try { phoneData = { ...parsePhonePair(req.body, 'personalPhone'), ...parsePhonePair(req.body, 'workPhone') }; } catch (e: any) { return next(new AppError(e.message, 400)); }
  const currentUser = req.user;

  const isAdmin = currentUser?.role.name === Roles.ADMIN;
  const actorCompanyId = currentUser?.companyId || currentUser?.managedCompany?.id || null;

  if (!isAdmin) {
    if (!actorCompanyId) {
      return next(new AppError('لا يمكن إنشاء موظف بدون شركة مرتبطة بحسابك', 403));
    }
    if (companyId && companyId !== actorCompanyId) {
      return next(new AppError('غير مسموح بإنشاء موظف في شركة أخرى', 403));
    }
    companyId = actorCompanyId;
  }

  if (password !== passwordConfirm) {
    return next(new AppError('كلمتا المرور غير متطابقتين', 400));
  }

  const exists = await prisma.user.findUnique({ where: { email } });
  if (exists) {
    return next(new AppError('يوجد مستخدم بهذا البريد الإلكتروني بالفعل', 400));
  }

  if (!roleId) {
    const userRole = await prisma.role.findUnique({ where: { name: Roles.USER } });
    if (userRole) roleId = userRole.id;
  }

  const role = await prisma.role.findUnique({ where: { id: roleId } });
  if (!role) {
    return next(new AppError('الدور غير موجود', 404));
  }

  if (!isAdmin && (role.name === Roles.ADMIN || role.name === Roles.MANAGER)) {
    return next(new AppError('غير مسموح بتعيين دور المدير أو المشرف', 403));
  }
  if (role.companyId && companyId && role.companyId !== companyId) {
    return next(new AppError('هذا الدور خاص بشركة أخرى', 403));
  }

  if (companyId) {
    const company = await prisma.company.findUnique({ where: { id: companyId } });
    if (!company) return next(new AppError('الشركة غير موجودة', 404));
  }

  if (managerId) {
    const manager = await prisma.user.findUnique({ where: { id: managerId } });
    if (!manager) {
      return next(new AppError('المدير غير موجود', 404));
    }
  }

  if (role.name === Roles.HEAD_OF_DEPARTMENT && !departmentId) {
    return next(new AppError('القسم مطلوب عند إنشاء رئيس قسم', 400));
  }
  if (role.name === Roles.TEAM_LEADER && (!departmentId || !teamId)) {
    return next(new AppError('القسم والفريق مطلوبان عند إنشاء قائد فريق', 400));
  }

  if (departmentId) {
    const department = await prisma.department.findUnique({ where: { id: departmentId } });
    if (!department) return next(new AppError('القسم غير موجود', 404));
    if (role.name === Roles.HEAD_OF_DEPARTMENT && department.headId) {
      return next(new AppError('هذا القسم لديه رئيس قسم بالفعل', 400));
    }
    if (!companyId && department.companyId) companyId = department.companyId;
  }

  if (teamId) {
    const team = await prisma.team.findUnique({ where: { id: teamId }, include: { department: true } });
    if (!team) return next(new AppError('الفريق غير موجود', 404));
    if (departmentId && team.departmentId !== departmentId) {
      return next(new AppError('الفريق لا ينتمي إلى القسم المحدد', 400));
    }
    if (role.name === Roles.TEAM_LEADER && team.leaderId) {
      return next(new AppError('هذا الفريق لديه قائد بالفعل', 400));
    }
    departmentId = team.departmentId;
    companyId = team.department.companyId ?? companyId;
  }

  let normalizedPbxExtension: string | null | undefined;
  if (pbxExtension !== undefined) {
    try {
      normalizedPbxExtension = await assertExtensionAvailable(companyId ?? null, pbxExtension);
    } catch (err) {
      return next(err);
    }
  }

  const hashed = await hashPassword(password);

  const user = await prisma.$transaction(async (tx) => {
    const created = await tx.user.create({
      data: {
        name,
        email,
        password: hashed,
        roleId,
        ...(companyId && { company: { connect: { id: companyId } } }),
        ...(managerId && { managerId }),
        ...(departmentId && { department: { connect: { id: departmentId } } }),
        ...(teamId && { team: { connect: { id: teamId } } }),
        ...Object.fromEntries(Object.entries(phoneData).filter(([, v]) => v !== null)),
        ...(jobTitle && { jobTitle }),
        ...(normalizedPbxExtension ? { pbxExtension: normalizedPbxExtension } : {}),
        ...(pbxSipPassword ? { pbxSipPasswordEnc: encryptSecret(pbxSipPassword) } : {}),
      },
      select: userSelect,
    });
    if (role.name === Roles.HEAD_OF_DEPARTMENT && departmentId) {
      const assignedHead = await tx.department.updateMany({
        where: { id: departmentId, headId: null },
        data: { headId: created.id },
      });
      if (assignedHead.count !== 1) {
        throw new AppError('هذا القسم لديه رئيس قسم بالفعل', 400);
      }
    }
    if (role.name === Roles.TEAM_LEADER && teamId) {
      const assignedLeader = await tx.team.updateMany({
        where: { id: teamId, leaderId: null },
        data: { leaderId: created.id },
      });
      if (assignedLeader.count !== 1) {
        throw new AppError('هذا الفريق لديه قائد بالفعل', 400);
      }
    }
    await syncUserTeamGroup(tx, created.id, null, teamId ?? null);
    return created;
  });

  return successResponse(res, 201, 'تم إنشاء المستخدم بنجاح', user);
});

// get user by name
router.get('/name', validate({ query: userByNameSchema }), async (req, res, next) => {
  const { name } = req.query as { name: string };
  const userRole = req.user?.role?.name;
  const hasReadUsers = (req.user?.role?.permissions ?? []).includes(Permissions.READ_USERS);

  if (!hasReadUsers && userRole !== Roles.USER) {
    return next(new AppError('ليس لديك صلاحية للقيام بهذا الإجراء', 403));
  }

  let baseWhere: any;
  if (userRole === Roles.USER && !hasReadUsers) {
    const teamWhere = await buildTeammatesAndLeaderWhere(req.user!);
    if (!teamWhere) {
      return next(new AppError("المستخدم غير موجود", 404));
    }
    baseWhere = teamWhere;
  } else {
    baseWhere = userScope(req.user!);
  }

  const users = await prisma.user.findMany({
    where: { AND: [baseWhere, { name }] },
    select: userSelect,
  });

  if (users.length === 0) return next(new AppError("المستخدم غير موجود", 404));
  return successResponse(res, 200, undefined, users);
})

export async function getUserProfileStats(userId: string) {
  const [
    activeRequests,
    activeCustomersList,
    dealsByStatus,
    handledCustomersFromDeals,
    handledCustomersFromRequests,
    warningsByType,
  ] = await Promise.all([
    prisma.request.count({
      where: { assignedToId: userId, status: "ASSIGNED" },
    }),
    prisma.request.findMany({
      where: { assignedToId: userId, status: "ASSIGNED" },
      select: { customerId: true },
      distinct: ["customerId"],
    }),
    prisma.deal.groupBy({
      by: ["status"],
      where: { assignedToId: userId },
      _count: { _all: true },
    }),
    prisma.deal.findMany({
      where: { assignedToId: userId },
      select: { customerId: true },
      distinct: ["customerId"],
    }),
    prisma.requestAssignment.findMany({
      where: { userId },
      select: { request: { select: { customerId: true } } },
    }),
    prisma.dealWarning.groupBy({
      by: ["type"],
      where: { employeeId: userId },
      _count: { _all: true },
    }),
  ]);

  const dealCounts = new Map(dealsByStatus.map((row) => [row.status, row._count._all]));
  const activeDeals = dealCounts.get("IN_PROGRESS") ?? 0;
  const wonDeals = dealCounts.get("WON") ?? 0;
  const lostDeals = dealCounts.get("LOST") ?? 0;
  const pendingApprovalDeals = dealCounts.get("PENDING_APPROVAL") ?? 0;
  const pendingConfirmationDeals = dealCounts.get("PENDING_CONFIRMATION") ?? 0;
  const confirmedDeals = dealCounts.get("CONFIRMED") ?? 0;
  const totalDeals = dealsByStatus.reduce((sum, row) => sum + row._count._all, 0);

  const warningCounts = new Map(warningsByType.map((row) => [row.type, row._count._all]));
  const notesCount = warningCounts.get("NOTE") ?? 0;
  const warningsCount = warningCounts.get("WARNING") ?? 0;
  const penaltiesCount = warningCounts.get("PENALTY") ?? 0;

  const allCustomerIds = new Set<string>();
  for (const d of handledCustomersFromDeals) {
    if (d.customerId) allCustomerIds.add(d.customerId);
  }
  for (const r of handledCustomersFromRequests) {
    if (r.request?.customerId) allCustomerIds.add(r.request.customerId);
  }

  const resolvedDeals = wonDeals + lostDeals;
  const winRate = resolvedDeals > 0 ? `${((wonDeals / resolvedDeals) * 100).toFixed(1)}%` : "0.0%";

  const totalWarnings = notesCount + warningsCount + penaltiesCount;
  let alertLevel = "منخفض (مقبول)";
  if (penaltiesCount >= 2 || totalWarnings >= 5) {
    alertLevel = "مرتفع جداً (حرج)";
  } else if (warningsCount >= 2 || totalWarnings >= 3) {
    alertLevel = "متوسط (يحتاج متابعة)";
  }

  return {
    current: {
      activeRequests,
      activeDeals,
      activeCustomers: activeCustomersList.length,
    },
    performance: {
      totalHandledCustomers: allCustomerIds.size,
      totalDeals,
      wonDeals,
      lostDeals,
      pendingApprovalDeals,
      pendingConfirmationDeals,
      confirmedDeals,
      winRate,
    },
    warnings: {
      notes: notesCount,
      warnings: warningsCount,
      penalties: penaltiesCount,
      total: totalWarnings,
      alertLevel,
    },
  };
}

const ROLES_WITHOUT_PROFILE_STATS = new Set<string>([Roles.ADMIN, Roles.MANAGER]);

function shouldIncludeProfileStats(
  roleName?: string | null,
  permissions?: readonly string[] | null,
): boolean {
  if (roleName && ROLES_WITHOUT_PROFILE_STATS.has(roleName)) {
    return false;
  }
  if (!permissions || permissions.length === 0) {
    return false;
  }
  const expanded = expandRolePermissions(permissions as Permission[]);
  return (
    expanded.includes(Permissions.VIEW_PROFILE_STATS) &&
    expanded.includes(Permissions.RECEIVE_REQUESTS)
  );
}

router.get('/me', async (req: Request, res, next) => {
  try {
    const userId = req.user?.id;
    if (!userId) return next(new AppError('يرجى تسجيل الدخول للوصول', 401));

    const includeStats = shouldIncludeProfileStats(
      req.user?.role?.name,
      req.user?.role?.permissions,
    );

    const userCompanyId = req.user?.companyId || req.user?.managedCompany?.id || null;
    const [user, stats, lastTop1] = await Promise.all([
      prisma.user.findUnique({
        where: { id: userId },
        select: userSelect,
      }),
      includeStats ? getUserProfileStats(userId) : Promise.resolve(undefined),
      getUserLastTop1Month(userId, userCompanyId, req.user?.role?.name),
    ]);

    if (!user) return next(new AppError('المستخدم غير موجود', 404));

    const safeUser = {
      ...user,
      avatarUrl: user.profileImageUrl,
      lastTop1,
      lastTop1Month: lastTop1?.month ?? null,
    };

    return successResponse(res, 200, 'تم جلب الملف الشخصي بنجاح', {
      user: safeUser,
      ...(includeStats && shouldIncludeProfileStats(user.role?.name, user.role?.permissions) ? { stats } : {}),
    });
  } catch (error) {
    next(error);
  }
});

const avatarUpload = upload.fields([
  { name: 'avatar', maxCount: 1 },
  { name: 'avatarUrl', maxCount: 1 },
  { name: 'profileImageUrl', maxCount: 1 },
  { name: 'image', maxCount: 1 },
  { name: 'file', maxCount: 1 },
]);

router.post('/me/delete-request', validate({ body: inAppDeletionRequestSchema }), async (req: Request, res, next) => {
  try {
    const userId = req.user?.id;
    if (!userId) return next(new AppError('يرجى تسجيل الدخول للوصول', 401));

    const request = await createInAppDeletionRequest(userId, req.body.reason);
    return successResponse(res, 202, 'Your account deletion request has been received.', {
      requestId: request.id,
      status: request.status,
    });
  } catch (err) {
    next(err);
  }
});

router.patch('/me', avatarUpload, async (req: Request, res, next) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return next(new AppError('يرجى تسجيل الدخول للوصول', 401));
    }

    const {
      name,
      avatarUrl,
      profileImageUrl,
      jobTitle,
      showNameInMessages,
    } = req.body;

    const data: any = {};
    if (name !== undefined && name !== null && String(name).trim() !== '') {
      data.name = String(name).trim();
    }
    try {
      Object.assign(data, parsePhonePair(req.body, 'personalPhone'), parsePhonePair(req.body, 'workPhone'));
    } catch (e: any) {
      return next(new AppError(e.message, 400));
    }
    if (jobTitle !== undefined) {
      data.jobTitle = jobTitle ? String(jobTitle).trim() : null;
    }
    if (showNameInMessages !== undefined) {
      data.showNameInMessages = Boolean(showNameInMessages);
    }

    // Avatar image upload via file or URL
    const files = (req.files ?? {}) as Record<string, Express.Multer.File[]>;
    const avatarFile = Object.values(files).flat()[0];
    if (avatarFile) {
      if (!avatarFile.mimetype.startsWith('image/')) {
        return next(new AppError('الملف المرفوع يجب أن يكون صورة', 400));
      }
      const uploadedUrl = await uploadToS3(avatarFile.buffer, avatarFile.originalname, avatarFile.mimetype);
      data.profileImageUrl = uploadedUrl;
    } else if (avatarUrl !== undefined) {
      data.profileImageUrl = avatarUrl ? String(avatarUrl).trim() : null;
    } else if (profileImageUrl !== undefined) {
      data.profileImageUrl = profileImageUrl ? String(profileImageUrl).trim() : null;
    }

    const includeStats = shouldIncludeProfileStats(
      req.user?.role?.name,
      req.user?.role?.permissions,
    );

    const [updated, stats] = await Promise.all([
      prisma.user.update({
        where: { id: userId },
        data,
        select: userSelect,
      }),
      includeStats ? getUserProfileStats(userId) : Promise.resolve(undefined),
    ]);

    invalidateAuthUserCache(userId);

    const safeUser = {
      ...updated,
      avatarUrl: updated.profileImageUrl,
    };

    return successResponse(res, 200, 'تم تحديث الملف الشخصي بنجاح', {
      user: safeUser,
      ...(includeStats && shouldIncludeProfileStats(updated.role?.name, updated.role?.permissions) ? { stats } : {}),
    });
  } catch (error) {
    next(error);
  }
});

router.patch('/me/availability', validate({
  body: z.object({ availability: z.enum(['ONLINE', 'BUSY', 'OFFLINE']) }),
}), async (req: Request, res, next) => {
  try {
    if (
      req.body.availability !== 'OFFLINE' &&
      !req.user!.role.permissions.includes('RECEIVE_REQUESTS')
    ) {
      throw new AppError('لا تملك صلاحية استقبال الطلبات لتغيير حالة التوفر', 403);
    }

    const updated = await updateAvailability(req.user!.id, req.body.availability);
    return successResponse(res, 200, 'تم تحديث حالة التوفر بنجاح', updated);
  } catch (error) {
    next(error);
  }
});

// update user 
router.patch("/:id", authorize(Permissions.UPDATE_USER), validate({ body: updateUserSchema, params: userParamsSchema }), async (req, res, next) => {
  const { id } = req.params;
  let { name, roleId, companyId, managerId, departmentId, teamId, showNameInMessages, jobTitle, profileImageUrl, pbxExtension, pbxSipPassword } = req.body; const currentUser = req.user

  const user = await prisma.user.findUnique({
    where: { id: id as string },
    include: {
      role: true,
      department: { select: { companyId: true } },
      team: { select: { department: { select: { companyId: true } } } },
    },
  })

  if (!user) {
    return next(new AppError('المستخدم غير موجود', 404))
  }

  const isAdmin = currentUser?.role.name === Roles.ADMIN;
  const actorCompanyId = currentUser?.companyId || currentUser?.managedCompany?.id || null;

  if (!isAdmin) {
    if (!actorCompanyId || user.companyId !== actorCompanyId) {
      return next(new AppError('غير مسموح بتعديل موظف لا ينتمي لشركتك', 403));
    }
    if (companyId && companyId !== actorCompanyId) {
      return next(new AppError('غير مسموح بنقل الموظف لشركة أخرى', 403));
    }
  }

  if (user.id === currentUser?.id) {
    return next(new AppError('غير مسموح بتحديث حسابك', 400))
  }

  let role: { id: string; name: string; companyId: string | null } | null | undefined;
  if (roleId) {
    role = await prisma.role.findUnique({ where: { id: roleId } })
    if (!role) {
      return next(new AppError('الدور غير موجود', 404))
    }
    if (role.name === Roles.MANAGER || role.name === Roles.ADMIN) {
      return next(new AppError('غير مسموح بتعيين دور المدير أو المشرف', 400))
    }
    const effectiveTargetCompanyId = companyId ?? user.companyId ?? null;
    if (role.companyId && effectiveTargetCompanyId && role.companyId !== effectiveTargetCompanyId) {
      return next(new AppError('هذا الدور خاص بشركة أخرى', 403));
    }
  }

  if (user.role?.name == Roles.MANAGER) {
    return next(new AppError('غير مسموح بتحديث المدير', 400))
  }
  if (user.role?.name == Roles.ADMIN && !isAdmin) {
    return next(new AppError('غير مسموح بتحديث المشرف', 403))
  }

  if (managerId) {
    const manager = await prisma.user.findUnique({ where: { id: managerId } });
    if (!manager) {
      return next(new AppError('المدير غير موجود', 404));
    }
  }

  const existingUserCompanyId = user.companyId || null;
  if (existingUserCompanyId && companyId && companyId !== existingUserCompanyId) {
    return next(new AppError('لا يمكن نقل الموظف إلى شركة أخرى، التعديل مسموح داخل نفس الشركة فقط', 400));
  }

  let targetDepartment: { id: string; companyId: string | null; headId: string | null } | null = null;
  if (departmentId) {
    targetDepartment = await prisma.department.findUnique({
      where: { id: departmentId },
      select: { id: true, companyId: true, headId: true },
    });
    if (!targetDepartment) return next(new AppError('القسم غير موجود', 404));
    if (existingUserCompanyId && targetDepartment.companyId && targetDepartment.companyId !== existingUserCompanyId) {
      return next(new AppError('لا يمكن نقل الموظف إلى شركة أخرى، التعديل مسموح داخل نفس الشركة فقط', 400));
    }
    if (!isAdmin && actorCompanyId && targetDepartment.companyId !== actorCompanyId) {
      return next(new AppError('القسم لا ينتمي إلى شركتك', 403));
    }
  }

  let targetTeam: { id: string; departmentId: string; leaderId: string | null; department: { companyId: string | null } } | null = null;
  if (teamId) {
    targetTeam = await prisma.team.findUnique({
      where: { id: teamId },
      include: { department: { select: { companyId: true } } },
    });
    if (!targetTeam) return next(new AppError('الفريق غير موجود', 404));
    if (existingUserCompanyId && targetTeam.department.companyId && targetTeam.department.companyId !== existingUserCompanyId) {
      return next(new AppError('لا يمكن نقل الموظف إلى شركة أخرى، التعديل مسموح داخل نفس الشركة فقط', 400));
    }
    if (!isAdmin && actorCompanyId && targetTeam.department.companyId !== actorCompanyId) {
      return next(new AppError('الفريق لا ينتمي إلى شركتك', 403));
    }
    departmentId = targetTeam.departmentId;
    if (targetTeam.department.companyId) companyId = targetTeam.department.companyId;
  }

  // Validate in-company promotions to HEAD_OF_DEPARTMENT / TEAM_LEADER
  const effectiveDepartmentId = departmentId !== undefined ? departmentId : user.departmentId;
  const effectiveTeamId = teamId !== undefined ? teamId : user.teamId;

  if (role?.name === Roles.HEAD_OF_DEPARTMENT) {
    if (!effectiveDepartmentId) {
      return next(new AppError('القسم مطلوب عند ترقية الموظف إلى رئيس قسم', 400));
    }
    const deptToHead = targetDepartment && targetDepartment.id === effectiveDepartmentId
      ? targetDepartment
      : await prisma.department.findUnique({
        where: { id: effectiveDepartmentId },
        select: { id: true, companyId: true, headId: true },
      });
    if (!deptToHead) return next(new AppError('القسم غير موجود', 404));
    if (existingUserCompanyId && deptToHead.companyId && deptToHead.companyId !== existingUserCompanyId) {
      return next(new AppError('لا يمكن تعيين الموظف رئيساً لقسم في شركة أخرى', 400));
    }
    if (deptToHead.headId && deptToHead.headId !== user.id) {
      return next(new AppError('هذا القسم لديه رئيس قسم بالفعل', 400));
    }
  }

  if (role?.name === Roles.TEAM_LEADER) {
    if (!effectiveTeamId) {
      return next(new AppError('الفريق مطلوب عند ترقية الموظف إلى قائد فريق', 400));
    }
    const teamToLead = targetTeam && targetTeam.id === effectiveTeamId
      ? targetTeam
      : await prisma.team.findUnique({
        where: { id: effectiveTeamId },
        include: { department: { select: { companyId: true } } },
      });
    if (!teamToLead) return next(new AppError('الفريق غير موجود', 404));
    if (existingUserCompanyId && teamToLead.department.companyId && teamToLead.department.companyId !== existingUserCompanyId) {
      return next(new AppError('لا يمكن تعيين الموظف قائداً لفريق في شركة أخرى', 400));
    }
    if (teamToLead.leaderId && teamToLead.leaderId !== user.id) {
      return next(new AppError('هذا الفريق لديه قائد بالفعل', 400));
    }
  }

  const data: any = {};
  if (name !== undefined) data.name = name;
  if (roleId !== undefined) data.roleId = roleId;
  if (managerId !== undefined) data.managerId = managerId;
  if (departmentId !== undefined) data.departmentId = departmentId;
  if (companyId !== undefined) data.companyId = companyId;
  if (teamId !== undefined) data.teamId = teamId;
  if (showNameInMessages !== undefined) data.showNameInMessages = Boolean(showNameInMessages);
  try { Object.assign(data, parsePhonePair(req.body, 'personalPhone'), parsePhonePair(req.body, 'workPhone')); } catch (e: any) { return next(new AppError(e.message, 400)); }
  if (jobTitle !== undefined) data.jobTitle = jobTitle;
  if (profileImageUrl !== undefined) data.profileImageUrl = profileImageUrl;
  if (pbxExtension !== undefined) {
    const targetCompanyId =
      companyId ??
      targetDepartment?.companyId ??
      existingUserCompanyId ??
      user.department?.companyId ??
      user.team?.department?.companyId ??
      null;
    try {
      data.pbxExtension = await assertExtensionAvailable(targetCompanyId, pbxExtension, user.id);
    } catch (err) {
      return next(err);
    }
  }
  if (pbxSipPassword !== undefined) data.pbxSipPasswordEnc = pbxSipPassword ? encryptSecret(pbxSipPassword) : null;

  const updatedUser = await prisma.$transaction(async (tx) => {
    const updated = await tx.user.update({
      where: { id: id as string },
      data,
      select: userSelect,
    });

    if (role?.name === Roles.HEAD_OF_DEPARTMENT && effectiveDepartmentId) {
      await tx.department.updateMany({
        where: { headId: user.id, NOT: { id: effectiveDepartmentId } },
        data: { headId: null },
      });
      const assigned = await tx.department.updateMany({
        where: { id: effectiveDepartmentId, OR: [{ headId: null }, { headId: user.id }] },
        data: { headId: user.id },
      });
      if (assigned.count !== 1) {
        throw new AppError('هذا القسم لديه رئيس قسم بالفعل', 400);
      }
    } else if (role && user.role?.name === Roles.HEAD_OF_DEPARTMENT && role.name !== Roles.HEAD_OF_DEPARTMENT) {
      await tx.department.updateMany({ where: { headId: user.id }, data: { headId: null } });
    }

    if (role?.name === Roles.TEAM_LEADER && effectiveTeamId) {
      await tx.team.updateMany({
        where: { leaderId: user.id, NOT: { id: effectiveTeamId } },
        data: { leaderId: null },
      });
      const assigned = await tx.team.updateMany({
        where: { id: effectiveTeamId, OR: [{ leaderId: null }, { leaderId: user.id }] },
        data: { leaderId: user.id },
      });
      if (assigned.count !== 1) {
        throw new AppError('هذا الفريق لديه قائد بالفعل', 400);
      }
    } else if (role && user.role?.name === Roles.TEAM_LEADER && role.name !== Roles.TEAM_LEADER) {
      await tx.team.updateMany({ where: { leaderId: user.id }, data: { leaderId: null } });
    }

    await syncUserTeamGroup(tx, user.id, user.teamId, updated.teamId);
    return updated;
  });

  if (roleId) {
    io.to(`user:${id}`).emit("roleUpdated", {
      message: "تم تغيير دورك. أعد الاتصال بالخادم"
    });
    if (user.role?.name == Roles.ADMIN && role?.name != Roles.ADMIN) {
      await prisma.user.update({
        where: { id: user.id },
        data: { password: null }
      })
    }
    await new Email(user, { role: role!.name }).sendChangeRole()
  }

  invalidateAuthUserCache(id);
  io.to(`user:${id}`).emit('permissionsUpdated', { userId: id });
  return successResponse(res, 200, "تم تحديث المستخدم بنجاح", updatedUser);
});

// delete user 
router.delete("/:id", authorize(Permissions.DELETE_USER), validate({ params: userParamsSchema }), async (req: Request<{ id: string }>, res, next) => {
  const { id } = req.params;
  const currentUser = req.user
  const user = await prisma.user.findUnique({
    where: { id },
    include: { role: true, ledTeam: true, headedDepartment: true }
  })
  if (!user) {
    return next(new AppError('المستخدم غير موجود', 404))
  }

  const isAdmin = currentUser?.role.name === Roles.ADMIN;
  const actorCompanyId = currentUser?.companyId || currentUser?.managedCompany?.id || null;

  if (!isAdmin) {
    if (!actorCompanyId || user.companyId !== actorCompanyId) {
      return next(new AppError('غير مسموح بحذف موظف لا ينتمي لشركتك', 403));
    }
  }
  if (user.role?.name == Roles.MANAGER) {
    return next(new AppError('غير مسموح بحذف المدير', 400))
  }
  if (user.role?.name == Roles.ADMIN) {
    return next(new AppError('غير مسموح بحذف المشرف', 403))
  }
  if (user.id === currentUser?.id) {
    return next(new AppError('غير مسموح بحذف حسابك', 400))
  }
  if (user.ledTeam) {
    return next(new AppError('لا يمكن حذف المستخدم لأنه قائد فريق، يرجى تعيين قائد جديد أولاً', 400))
  }
  if (user.headedDepartment) {
    return next(new AppError('لا يمكن حذف المستخدم لأنه رئيس قسم، يرجى تعيين رئيس جديد أولاً', 400))
  }

  const chatsCount = await prisma.chat.count({ where: { userId: id } });
  if (chatsCount > 0) {
    return next(new AppError(`هذا المستخدم لديه ${chatsCount} محادثات، يرجى تعيينها لمستخدم آخر أولاً`, 400))
  }

  // Reassign subordinates to null
  await prisma.user.updateMany({
    where: { managerId: id },
    data: { managerId: null },
  });

  await prisma.refreshToken.updateMany({
    where: { userId: id },
    data: { revoked: true },
  });
  await deleteDeviceTokensForUser(id);

  await prisma.user.delete({ where: { id } });
  invalidateAuthSessionsForUser(id);
  invalidateAuthUserCache(id);

  return successResponse(res, 200, "تم حذف المستخدم بنجاح", undefined);
});

// reassign user's department/team
router.patch("/:id/reassign", authorize(Permissions.UPDATE_USER), validate({ body: reassignUserSchema, params: userParamsSchema }), async (req, res, next) => {
  const { id } = req.params;
  if (!id) {
    return next(new AppError('معرف المستخدم مطلوب', 400));
  }
  let { departmentId, teamId } = req.body;
  let companyId: string | undefined | null = undefined;
  const currentUser = req.user;

  const user = await prisma.user.findUnique({ where: { id } });
  if (!user) {
    return next(new AppError('المستخدم غير موجود', 404));
  }

  const isAdmin = currentUser?.role.name === Roles.ADMIN;
  const actorCompanyId = currentUser?.companyId || currentUser?.managedCompany?.id || null;

  if (!isAdmin) {
    if (!actorCompanyId || user.companyId !== actorCompanyId) {
      return next(new AppError('غير مسموح بإعادة تعيين موظف لا ينتمي لشركتك', 403));
    }
  }

  if (teamId !== undefined && teamId !== null) {
    const team = await prisma.team.findUnique({ where: { id: teamId }, include: { department: true } });
    if (!team) return next(new AppError('الفريق غير موجود', 404));
    if (user.companyId && team.department.companyId && team.department.companyId !== user.companyId) {
      return next(new AppError('لا يمكن نقل الموظف إلى شركة أخرى، التعديل مسموح داخل نفس الشركة فقط', 400));
    }
    if (!isAdmin && actorCompanyId && team.department.companyId !== actorCompanyId) {
      return next(new AppError('غير مسموح بنقل الموظف لشركة أخرى', 403));
    }
    departmentId = team.departmentId;
    if (team.department.companyId) companyId = team.department.companyId;
  }

  if (departmentId !== undefined && departmentId !== null) {
    const department = await prisma.department.findUnique({ where: { id: departmentId } });
    if (!department) return next(new AppError('القسم غير موجود', 404));
    if (user.companyId && department.companyId && department.companyId !== user.companyId) {
      return next(new AppError('لا يمكن نقل الموظف إلى شركة أخرى، التعديل مسموح داخل نفس الشركة فقط', 400));
    }
    if (!isAdmin && actorCompanyId && department.companyId !== actorCompanyId) {
      return next(new AppError('غير مسموح بنقل الموظف لشركة أخرى', 403));
    }
  }

  const data: any = {};
  if (departmentId !== undefined) data.departmentId = departmentId;
  if (companyId !== undefined) data.companyId = companyId;
  if (teamId !== undefined) data.teamId = teamId;

  const updated = await prisma.$transaction(async (tx) => {
    const reassigned = await tx.user.update({
      where: { id },
      data,
      select: userSelect,
    });
    await syncUserTeamGroup(tx, user.id, user.teamId, reassigned.teamId);
    return reassigned;
  });

  invalidateAuthUserCache(id);
  io.to(`user:${id}`).emit('permissionsUpdated', { userId: id });
  return successResponse(res, 200, 'تم إعادة تعيين القسم/الفريق بنجاح', updated);
});

// deactivate user (soft-disable, revoke sessions, release leadership, requeue open requests)
router.patch(
  '/:id/deactivate',
  authorize(Permissions.DEACTIVATE_USER),
  validate({ params: userParamsSchema }),
  async (req: Request<{ id: string }>, res, next) => {
    const { id } = req.params;
    const currentUser = req.user!;
    const isAdmin = currentUser.role?.name === Roles.ADMIN;
    const actorCompanyId = currentUser.companyId || currentUser.managedCompany?.id || null;

    if (id === currentUser.id) {
      return next(new AppError('غير مسموح بتعطيل حسابك الشخصي', 400));
    }

    const target = await prisma.user.findUnique({
      where: { id },
      include: { role: true, managedCompany: { select: { id: true } } },
    });
    if (!target) {
      return next(new AppError('المستخدم غير موجود', 404));
    }

    const targetCompanyId = target.companyId || target.managedCompany?.id || null;
    if (!isAdmin && (!actorCompanyId || targetCompanyId !== actorCompanyId)) {
      return next(new AppError('غير مسموح بتعطيل موظف لا ينتمي لشركتك', 403));
    }
    if (target.role?.name === Roles.ADMIN) {
      return next(new AppError('غير مسموح بتعطيل المشرف العام', 403));
    }
    if (target.role?.name === Roles.MANAGER && !isAdmin) {
      return next(new AppError('فقط المشرف العام يمكنه تعطيل مدير الشركة', 403));
    }
    if (!target.isActive) {
      return next(new AppError('هذا الحساب معطّل بالفعل', 400));
    }

    const now = new Date();
    const { updatedUser, requeuedCount } = await prisma.$transaction(async (tx) => {
      const updated = await tx.user.update({
        where: { id },
        data: {
          isActive: false,
          deactivatedAt: now,
          availability: 'OFFLINE',
          lastLogout: now,
          lastOfflineAt: now,
        },
        select: userSelect,
      });

      await tx.refreshToken.updateMany({
        where: { userId: id, revoked: false },
        data: { revoked: true },
      });
      await tx.deviceToken.deleteMany({ where: { userId: id } });

      // Release any leadership roles so replacements can be invited immediately
      await tx.department.updateMany({ where: { headId: id }, data: { headId: null } });
      await tx.team.updateMany({ where: { leaderId: id }, data: { leaderId: null } });
      await tx.company.updateMany({ where: { managerId: id }, data: { managerId: null } });

      // Requeue all open ASSIGNED requests back to NEW / unassigned for auto-redistribution
      const openRequests = await tx.request.findMany({
        where: { assignedToId: id, status: 'ASSIGNED' },
        select: { id: true, chatId: true },
      });

      if (openRequests.length > 0) {
        const reqIds = openRequests.map((r) => r.id);
        const chatIds = openRequests.map((r) => r.chatId).filter((c): c is string => Boolean(c));

        await tx.request.updateMany({
          where: { id: { in: reqIds } },
          data: { status: 'NEW', assignedToId: null, assignedAt: null },
        });
        await tx.requestAssignment.createMany({
          data: reqIds.map((requestId) => ({
            requestId,
            userId: id,
            assignedById: currentUser.id,
            action: 'UNASSIGNED',
            details: { reason: 'USER_DEACTIVATED' },
          })),
        });
        if (chatIds.length > 0) {
          await tx.chat.updateMany({
            where: { id: { in: chatIds }, assignedTo: id },
            data: { assignedTo: null },
          });
        }
      }

      return { updatedUser: updated, requeuedCount: openRequests.length };
    });

    invalidateAuthSessionsForUser(id);
    invalidateAuthUserCache(id);
    if (targetCompanyId) {
      invalidateCompanyAllocatorCache(targetCompanyId);
      if (requeuedCount > 0) {
        void drainRequestQueue(targetCompanyId).catch((err) => {
          console.error('[Deactivate user] Failed to drain request queue:', err);
        });
      }
    }

    io.to(`user:${id}`).emit('accountDeactivated', {
      message: 'تم تعطيل حسابك من قِبل الإدارة',
    });
    if (typeof io.in === 'function') {
      io.in(`user:${id}`).disconnectSockets(true);
    }

    return successResponse(res, 200, 'تم تعطيل حساب الموظف بنجاح', {
      user: updatedUser,
      requeuedRequestsCount: requeuedCount,
    });
  },
);

// reactivate user
router.patch(
  '/:id/activate',
  authorize(Permissions.DEACTIVATE_USER),
  validate({ params: userParamsSchema }),
  async (req: Request<{ id: string }>, res, next) => {
    const { id } = req.params;
    const currentUser = req.user!;
    const isAdmin = currentUser.role?.name === Roles.ADMIN;
    const actorCompanyId = currentUser.companyId || currentUser.managedCompany?.id || null;

    const target = await prisma.user.findUnique({
      where: { id },
      include: { role: true, managedCompany: { select: { id: true } } },
    });
    if (!target) {
      return next(new AppError('المستخدم غير موجود', 404));
    }

    const targetCompanyId = target.companyId || target.managedCompany?.id || null;
    if (!isAdmin && (!actorCompanyId || targetCompanyId !== actorCompanyId)) {
      return next(new AppError('غير مسموح بتفعيل موظف لا ينتمي لشركتك', 403));
    }
    if (target.isActive) {
      return next(new AppError('هذا الحساب مفعّل بالفعل', 400));
    }

    const now = new Date();
    const { updated, restoredRequestsCount } = await prisma.$transaction(async (tx) => {
      const reactivated = await tx.user.update({
        where: { id },
        data: { isActive: true, deactivatedAt: null },
        select: userSelect,
      });

      // Restore leadership position if the user still holds the role and the position is vacant
      if (target.role?.name === Roles.TEAM_LEADER && target.teamId) {
        await tx.team.updateMany({
          where: { id: target.teamId, leaderId: null },
          data: { leaderId: id },
        });
      }
      if (target.role?.name === Roles.HEAD_OF_DEPARTMENT && target.departmentId) {
        await tx.department.updateMany({
          where: { id: target.departmentId, headId: null },
          data: { headId: id },
        });
      }
      if (target.role?.name === Roles.MANAGER && target.companyId) {
        await tx.company.updateMany({
          where: { id: target.companyId, managerId: null },
          data: { managerId: id },
        });
      }

      // Restore any requests unassigned due to this user's deactivation that are still unassigned (NEW)
      const unassignedLogs = await tx.requestAssignment.findMany({
        where: {
          userId: id,
          action: 'UNASSIGNED',
          details: { path: ['reason'], equals: 'USER_DEACTIVATED' },
          ...(target.deactivatedAt
            ? { createdAt: { gte: new Date(target.deactivatedAt.getTime() - 5000) } }
            : {}),
          request: {
            status: 'NEW',
            assignedToId: null,
          },
        },
        select: {
          requestId: true,
          request: { select: { id: true, chatId: true, dealId: true } },
        },
      });

      const uniqueRequests = new Map<string, { id: string; chatId: string | null; dealId: string | null }>();
      for (const row of unassignedLogs) {
        if (row.request && !uniqueRequests.has(row.request.id)) {
          uniqueRequests.set(row.request.id, row.request);
        }
      }

      const reqIds = Array.from(uniqueRequests.keys());
      let restored = 0;

      if (reqIds.length > 0) {
        const assignedRes = await tx.request.updateMany({
          where: { id: { in: reqIds }, status: 'NEW', assignedToId: null },
          data: { status: 'ASSIGNED', assignedToId: id, assignedAt: now },
        });
        restored = assignedRes.count;

        if (restored > 0) {
          const chatIds = Array.from(uniqueRequests.values())
            .map((r) => r.chatId)
            .filter((c): c is string => Boolean(c));
          const dealIds = Array.from(uniqueRequests.values())
            .map((r) => r.dealId)
            .filter((d): d is string => Boolean(d));

          await tx.requestAssignment.createMany({
            data: reqIds.map((requestId) => ({
              requestId,
              userId: id,
              assignedById: currentUser.id,
              action: 'MANUAL_ASSIGNED',
              details: { reason: 'USER_REACTIVATED' },
            })),
          });
          if (chatIds.length > 0) {
            await tx.chat.updateMany({
              where: { id: { in: chatIds }, assignedTo: null },
              data: { assignedTo: id },
            });
          }
          if (dealIds.length > 0) {
            await tx.deal.updateMany({
              where: { id: { in: dealIds }, assignedToId: null },
              data: { assignedToId: id },
            });
          }
        }
      }

      return { updated: reactivated, restoredRequestsCount: restored };
    });

    invalidateAuthUserCache(id);
    if (targetCompanyId) {
      invalidateCompanyAllocatorCache(targetCompanyId);
    }
    return successResponse(res, 200, 'تم إعادة تفعيل حساب الموظف بنجاح', {
      user: updated,
      restoredRequestsCount,
    });
  },
);

router.get(
  '/:id/review-scope',
  validate({ params: userParamsSchema }),
  async (req: Request<{ id: string }>, res, next) => {
    const { id } = req.params;
    const currentUser = req.user!;
    const permissions = currentUser.role?.permissions ?? [];
    const canView =
      currentUser.id === id ||
      permissions.includes(Permissions.UPDATE_USER) ||
      permissions.includes(Permissions.READ_USERS);

    if (!canView) {
      return next(new AppError('ممنوع: صلاحيات غير كافية', 403));
    }

    const reviewer = await prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        email: true,
        companyId: true,
        managedCompany: { select: { id: true } },
        role: { select: { id: true, name: true, permissions: true } },
        reviewUserTargets: {
          select: {
            targetUser: {
              select: {
                id: true,
                name: true,
                email: true,
                teamId: true,
                team: { select: { id: true, name: true } },
              },
            },
          },
        },
        reviewTeamTargets: {
          select: {
            team: {
              select: {
                id: true,
                name: true,
                departmentId: true,
                department: { select: { id: true, name: true } },
              },
            },
          },
        },
      },
    });

    if (!reviewer) {
      return next(new AppError('المستخدم غير موجود', 404));
    }

    if (currentUser.role?.name !== Roles.ADMIN && currentUser.id !== id) {
      const actorCompanyId = currentUser.companyId || currentUser.managedCompany?.id;
      const reviewerCompanyId = reviewer.companyId || reviewer.managedCompany?.id;
      if (actorCompanyId && reviewerCompanyId && actorCompanyId !== reviewerCompanyId) {
        return next(new AppError('غير مسموح بعرض نطاق مراجعة موظف لا ينتمي لشركتك', 403));
      }
    }

    return successResponse(res, 200, 'تم جلب نطاق المراجعة بنجاح', {
      reviewerId: reviewer.id,
      hasReviewPermission: reviewer.role?.permissions?.includes(Permissions.REVIEW_USERS) ?? false,
      users: reviewer.reviewUserTargets.map((row) => row.targetUser),
      teams: reviewer.reviewTeamTargets.map((row) => row.team),
    });
  },
);

router.put(
  '/:id/review-scope',
  authorize(Permissions.UPDATE_USER),
  validate({ params: userParamsSchema, body: updateReviewScopeSchema }),
  async (req: Request<{ id: string }>, res, next) => {
    const { id } = req.params;
    const currentUser = req.user!;

    const userIds = Array.from(new Set<string>(req.body.userIds ?? [])).filter(
      (targetId) => targetId !== id,
    );
    const teamIds = Array.from(new Set<string>(req.body.teamIds ?? []));

    const [reviewer, targetUsers, targetTeams] = await Promise.all([
      prisma.user.findUnique({
        where: { id },
        select: {
          id: true,
          companyId: true,
          managedCompany: { select: { id: true } },
          role: { select: { id: true, name: true, permissions: true } },
        },
      }),
      userIds.length > 0
        ? prisma.user.findMany({
          where: { id: { in: userIds } },
          select: {
            id: true,
            name: true,
            email: true,
            teamId: true,
            companyId: true,
            managedCompany: { select: { id: true } },
            team: { select: { id: true, name: true } },
          },
        })
        : Promise.resolve([]),
      teamIds.length > 0
        ? prisma.team.findMany({
          where: { id: { in: teamIds } },
          select: {
            id: true,
            name: true,
            departmentId: true,
            department: { select: { id: true, name: true, companyId: true } },
          },
        })
        : Promise.resolve([]),
    ]);

    if (!reviewer) {
      return next(new AppError('المستخدم غير موجود', 404));
    }

    const reviewerCompanyId = reviewer.companyId || reviewer.managedCompany?.id || null;

    if (currentUser.role?.name !== Roles.ADMIN) {
      const actorCompanyId = currentUser.companyId || currentUser.managedCompany?.id;
      if (actorCompanyId && reviewerCompanyId && actorCompanyId !== reviewerCompanyId) {
        return next(new AppError('غير مسموح بتعديل نطاق مراجعة موظف لا ينتمي لشركتك', 403));
      }
    }

    if (!reviewer.role?.permissions?.includes(Permissions.REVIEW_USERS)) {
      return next(new AppError('هذا المستخدم لا يملك صلاحية المراجعة (REVIEW_USERS)', 400));
    }

    if (userIds.length > 0) {
      if (targetUsers.length !== userIds.length) {
        return next(new AppError('بعض المستخدمين المحددين غير موجودين', 404));
      }
      if (reviewerCompanyId) {
        const invalidUser = targetUsers.find((target) => {
          const targetCompanyId = target.companyId || target.managedCompany?.id || null;
          return targetCompanyId !== reviewerCompanyId;
        });
        if (invalidUser) {
          return next(new AppError('جميع المستخدمين المحددين للمراجعة يجب أن ينتموا لنفس الشركة', 400));
        }
      }
    }

    if (teamIds.length > 0) {
      if (targetTeams.length !== teamIds.length) {
        return next(new AppError('بعض الفرق المحددة غير موجودة', 404));
      }
      if (reviewerCompanyId) {
        const invalidTeam = targetTeams.find(
          (team) => team.department?.companyId !== reviewerCompanyId,
        );
        if (invalidTeam) {
          return next(new AppError('جميع الفرق المحددة للمراجعة يجب أن تنتمي لنفس الشركة', 400));
        }
      }
    }

    await prisma.$transaction(
      async (tx) => {
        await Promise.all([
          tx.userReviewTarget.deleteMany({ where: { reviewerId: reviewer.id } }),
          tx.teamReviewTarget.deleteMany({ where: { reviewerId: reviewer.id } }),
        ]);

        await Promise.all([
          userIds.length > 0
            ? tx.userReviewTarget.createMany({
              data: userIds.map((targetUserId) => ({
                reviewerId: reviewer.id,
                targetUserId,
              })),
              skipDuplicates: true,
            })
            : Promise.resolve(),
          teamIds.length > 0
            ? tx.teamReviewTarget.createMany({
              data: teamIds.map((teamId) => ({
                reviewerId: reviewer.id,
                teamId,
              })),
              skipDuplicates: true,
            })
            : Promise.resolve(),
        ]);
      },
      { timeout: 15000, maxWait: 10000 },
    );

    invalidateReviewScopeCache(reviewer.id);
    io.to(`user:${reviewer.id}`).emit('permissionsUpdated', { userId: reviewer.id });

    return successResponse(res, 200, 'تم تحديث نطاق المراجعة بنجاح', {
      reviewerId: reviewer.id,
      users: targetUsers.map(({ companyId: _c, managedCompany: _mc, ...u }) => u),
      teams: targetTeams.map((team) => ({
        id: team.id,
        name: team.name,
        departmentId: team.departmentId,
        department: team.department
          ? { id: team.department.id, name: team.department.name }
          : null,
      })),
    });
  },
);

router.put(
  '/:id/pbx-extension',
  validate({ params: userParamsSchema, body: updatePbxExtensionSchema }),
  async (req, res, next) => {
    try {
      const currentUser = req.user!;
      if (!canManagePbx(currentUser) && !hasPerm(currentUser, Permissions.UPDATE_USER)) {
        return next(new AppError('ممنوع: صلاحيات غير كافية', 403));
      }

      const target = await prisma.user.findUnique({
        where: { id: req.params.id as string },
        select: {
          id: true,
          companyId: true,
          department: { select: { companyId: true } },
          team: { select: { department: { select: { companyId: true } } } },
        },
      });
      if (!target) {
        return next(new AppError('المستخدم غير موجود', 404));
      }

      const targetCompanyId =
        target.companyId ?? target.department?.companyId ?? target.team?.department?.companyId ?? null;

      if (!isAdmin(currentUser)) {
        const myComp = companyOf(currentUser);
        if (!myComp || targetCompanyId !== myComp) {
          return next(new AppError('غير مسموح بتعديل موظف لا ينتمي لشركتك', 403));
        }
      }

      const ext = await assertExtensionAvailable(targetCompanyId, req.body.pbxExtension, target.id);
      const sipPass = req.body.pbxSipPassword;
      const updated = await prisma.user.update({
        where: { id: target.id },
        data: {
          pbxExtension: ext,
          ...(ext === null
            ? { pbxSipPasswordEnc: null }
            : sipPass !== undefined
              ? { pbxSipPasswordEnc: sipPass ? encryptSecret(sipPass) : null }
              : {}),
        },
        select: { id: true, name: true, pbxExtension: true },
      });
      invalidateAuthUserCache(target.id);

      return successResponse(res, 200, 'تم تحديث رقم الداخلي (Extension) بنجاح', updated);
    } catch (err) {
      next(err);
    }
  },
);

export default router
