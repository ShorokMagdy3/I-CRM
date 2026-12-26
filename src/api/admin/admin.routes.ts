import express, { type Request } from 'express'
import { prisma } from '../../lib/prisma.js';
import { generateToken } from '../../lib/generateToken.js';
import { Email } from '../../utils/email.js';
import { generateRefreshToken, generateSignToken, hashToken } from '../../utils/jwt.js';
import { AppError } from '../../utils/appError.js';
import { isNetworkError } from '../../utils/networkError.js';
import { comparePassword, hashPassword } from '../../utils/password.js';
import { generateRandomCode } from '../../utils/randomCode.js';
import { authorize, protect, restrictTo } from '../../middlewares/protectRoutes.js';
import { validate } from '../../middlewares/validate.js';
import { changePasswordSchema, forgetPasswordSchema, invitationSchema, loginSchema, resendCodeSchema, resetPasswordParamsSchema, resetPasswordSchema, verifyCodeSchema } from '../auth/auth.schema.js';
import { captureSessionMeta, createRefreshTokenInDb, deleteDeviceTokensForUser, getAdminUser, sessionMetaFromRequest } from '../auth/auth.service.js';
import { Roles } from '../../constants/roles.js';
import { adminCreateUserSchema, adminUpdateUserRoleSchema, createAdminSchema, userParamsSchema } from './admin.schema.js';
import { successResponse } from '../../utils/responseHandler.js';
import { Permissions } from '../../constants/permissions.js';
import { departmentScope, getDepartmentUserIds, userScope } from '../../utils/scope.js';
import env from '../../env.js';
import { syncUserTeamGroup } from '../groups/group.service.js';
import { invalidateAuthSessionsForUser, invalidateAuthUserCache } from '../../lib/authCache.js';

const router = express.Router()


router.post('/create-admin', protect, restrictTo(Roles.ADMIN), validate({ body: createAdminSchema }), async (req, res, next) => {
  const data = req.body
  if (data.password != data.passwordConfirm) {
    return next(new AppError('كلمتا المرور غير متطابقتين', 400))
  }
  const hashedPassword = await hashPassword(data.password)
  const existUser = await prisma.user.findUnique({
    where: {
      email: data.email
    }
  })
  if (existUser) {
    return next(new AppError('يوجد مستخدم بهذا البريد الإلكتروني بالفعل', 400))
  }
  const admin = await prisma.user.create({
    data: {
      name: data.name,
      email: data.email,
      password: hashedPassword,
      role: {
        connect: { name: Roles.ADMIN }
      }
    }
  })

  const { password: _, ...safeUser } = admin;


  return successResponse(res, 201, 'تم إنشاء المدير بنجاح', safeUser)
})



















// admin login
router.post('/login', captureSessionMeta, validate({ body: loginSchema }), async (req, res, next) => {
  const { email, password } = req.body

  const user = await getAdminUser(email);
  // Same answer for an unknown email and a wrong password, so emails cannot be enumerated
  if (!user?.password || !await comparePassword(password, user.password)) {
    return res.status(401).json({ error: "بريد إلكتروني أو كلمة مرور غير صالحة" });
  }
  if ((user as any).isActive === false) {
    return next(new AppError('تم تعطيل هذا الحساب، يرجى التواصل مع الإدارة', 403));
  }


  const refreshToken = generateRefreshToken({ id: user.id })

  const hashedRefreshToken = hashToken(refreshToken);

  const session = await createRefreshTokenInDb(user.id, hashedRefreshToken, sessionMetaFromRequest(req));

  const signtToken = generateSignToken({ id: user.id, sid: session.sessionId })


  const { password: _, ...safeUser } = user;



  res.status(200).json({
    status: 'success',
    message: 'تم تسجيل الدخول بنجاح',
    user: safeUser,
    token: signtToken,
    refreshToken
  });
})








// forgot password (available for all registered users)
router.post('/forgetPassword', validate({ body: forgetPasswordSchema }), async (req, res, next) => {
  const { email } = req.body
  const passwordResetCode = generateRandomCode()
  const resendCodeToken = generateToken()
  const codeExpiry = new Date(Date.now() + 10 * 60 * 1000) //  10 minutes


  const user = await prisma.user.findFirst({
    where: {
      email: { equals: email.trim(), mode: 'insensitive' },
    }
  });

  const genericResetMessage = 'إذا كان البريد الإلكتروني مسجلاً لدينا، فسيتم إرسال رمز التحقق إليه';

  if (user && user.isActive !== false) {
    if (
      user.lastResetCodeSentAt &&
      Date.now() - user.lastResetCodeSentAt.getTime() < 60 * 1000
    ) {
      return next(new AppError("يرجى الانتظار قليلاً قبل الطلب مرة أخرى", 429));
    }

    const hashedCode = hashToken(passwordResetCode)
    const hashedToken = hashToken(resendCodeToken)
    await prisma.user.update({
      where: { id: user.id },
      data: { resetCode: hashedCode, codeExpiry, lastResetCodeSentAt: new Date(), resendCodeToken: hashedToken },
    });
    try {
      await new Email(user, { code: passwordResetCode }).sendPasswordReset();

      res.status(200).json({
        status: 'success',
        message: genericResetMessage,
        resendCodeToken
      })

    } catch (err) {
      console.error('Sending Email failed:', err);
      if (isNetworkError(err)) return next(err);
      return next(new AppError('حدث خطأ أثناء إرسال البريد الإلكتروني، يرجى المحاولة مرة أخرى.', 500));
    }
  } else {
    return res.status(200).json({
      status: 'success',
      message: genericResetMessage,
    })
  }

})







router.post('/resendCode', validate({ body: resendCodeSchema }), async (req, res, next) => {
  const { resendCodeToken } = req.body;
  const hashedresendCodeToken = hashToken(resendCodeToken)
  const passwordResetCode = generateRandomCode()
  const hashedCode = hashToken(passwordResetCode)
  const codeExpiry = new Date(Date.now() + 20 * 60 * 1000) //  20 minutes


  const user = await prisma.user.findFirst({
    where: {
      resendCodeToken: hashedresendCodeToken,
    }
  });
  if (!user) {
    return res.status(404).json({
      status: 'failed',
      message: 'البريد الإلكتروني غير مسجل بهذا الرمز'
    })
  }
  else {
    if (user.isActive === false) {
      return next(new AppError('تم تعطيل هذا الحساب، يرجى التواصل مع الإدارة', 403));
    }
    if (user.lastResetCodeSentAt && (new Date().getTime() - user.lastResetCodeSentAt.getTime() < 60 * 1000)) {
      return next(new AppError("يرجى الانتظار قليلاً قبل الطلب مرة أخرى", 429));
    }
    await prisma.user.update({
      where: { id: user.id },
      data: { resetCode: hashedCode, codeExpiry: codeExpiry, lastResetCodeSentAt: new Date(), resendCodeToken: null },
    });

    try {
      await new Email(user, { code: passwordResetCode }).sendPasswordReset();

      res.status(200).json({
        status: 'success',
        message: 'تم إرسال رسالة التحقق إلى بريدك الإلكتروني'
      })

    } catch (err) {
      console.error('Sending Email failed:', err);
      if (isNetworkError(err)) return next(err);
      return next(new AppError('حدث خطأ أثناء إرسال البريد الإلكتروني، يرجى المحاولة مرة أخرى.', 500));
    }
  }
})










// verify the admin code 
router.post('/verifyCode', validate({ body: verifyCodeSchema }), async (req, res, next) => {
  const { code } = req.body
  const hashedCode = hashToken(code)
  const verificationToken = generateToken()
  const hashedVerificationToken = hashToken(verificationToken)
  const user = await prisma.user.findUnique({
    where: {
      resetCode: hashedCode,
      codeExpiry: { gt: new Date() },
    }
  })

  if (user) {
    if (user.isActive === false) {
      return next(new AppError('تم تعطيل هذا الحساب، يرجى التواصل مع الإدارة', 403));
    }
    const verificationTokenExpiry = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes
    await prisma.user.update({
      where: { resetCode: hashedCode },
      data: {
        verificationToken: hashedVerificationToken,
        resetCode: null,
        codeExpiry: verificationTokenExpiry,
        lastResetCodeSentAt: null,
      },
    });

    res.status(200).json({
      status: 'success',
      verificationToken
    })

  } else {
    next(new AppError('رمز غير صالح', 400))
  }

})





// reset admin password
router.post('/resetPassword/:token', validate({ body: resetPasswordSchema, params: resetPasswordParamsSchema }), async (req: Request<{ token: string }>, res, next) => {
  const { password, passwordConfirm } = req.body
  const { token } = req.params
  const hashedToken = hashToken(token)

  if (password !== passwordConfirm) {
    return next(new AppError('كلمتا المرور غير متطابقتين', 400))
  }
  const user = await prisma.user.findFirst({
    where: {
      verificationToken: hashedToken,
      codeExpiry: { gt: new Date() },
    }
  })
  if (!user) {
    next(new AppError('رمز غير صالح أو منتهي الصلاحية', 400))
  } else if (user.isActive === false) {
    return next(new AppError('تم تعطيل هذا الحساب، يرجى التواصل مع الإدارة', 403))
  } else {
    const hashedPassword = await hashPassword(password)


    await Promise.all([
      prisma.user.update({
        where: { id: user.id },
        data: {
          password: hashedPassword,
          verificationToken: null,
          codeExpiry: null,
          lastPasswordChange: new Date(),
        },
      }),
      prisma.refreshToken.updateMany({
        where: { userId: user.id },
        data: { revoked: true },
      }),
      deleteDeviceTokensForUser(user.id),
    ]);

    invalidateAuthSessionsForUser(user.id);
    invalidateAuthUserCache(user.id);

    res.status(200).json({
      status: 'success',
      message: 'تم تحديث كلمة المرور بنجاح، يرجى تسجيل الدخول مرة أخرى'
    })

  }
})








// change password (available for all authenticated users)
router.post('/changePassword', protect, validate({ body: changePasswordSchema }), async (req, res, next) => {
  const { oldPassword, newPassword, newPasswordConfirm } = req.body
  const user = req.user

  if (!user) {
    return next(new AppError("المستخدم غير موجود", 401));
  }

  const currentPasswordHash =
    user.password ??
    (await prisma.user.findUnique({ where: { id: user.id }, select: { password: true } }))?.password;

  if (!currentPasswordHash) {
    return next(new AppError("المستخدم غير موجود", 401));
  }

  const isMatch = await comparePassword(oldPassword, currentPasswordHash);
  if (!isMatch) {
    return next(new AppError("كلمة المرور القديمة غير صحيحة", 401));
  }

  if (newPassword !== newPasswordConfirm) {
    return next(new AppError("كلمتا المرور غير متطابقتين", 400));
  }

  const hashedPassword = await hashPassword(newPassword);

  await Promise.all([
    prisma.user.update({
      where: { id: user.id },
      data: {
        password: hashedPassword,
        lastPasswordChange: new Date(),
      },
    }),
    prisma.refreshToken.updateMany({
      where: { userId: user.id },
      data: { revoked: true },
    }),
    deleteDeviceTokensForUser(user.id),
  ]);

  invalidateAuthSessionsForUser(user.id);
  invalidateAuthUserCache(user.id);

  return res.status(200).json({
    status: 'success',
    message: 'تم تحديث كلمة المرور بنجاح، يرجى تسجيل الدخول مرة أخرى'
  });

})











const ROLE_HIERARCHY: Record<string, number> = {
  [Roles.ADMIN]: 5,
  [Roles.MANAGER]: 4,
  [Roles.HEAD_OF_DEPARTMENT]: 3,
  [Roles.TEAM_LEADER]: 2,
  [Roles.USER]: 1,
};

const NON_ESCALATION_PERMISSIONS = new Set<string>([
  Permissions.RECEIVE_REQUESTS,
  Permissions.READ_TEAM_CHATS,
]);

function canAssignInviteRole(
  inviterRole: { name: string; permissions: string[] },
  targetRole: { name: string; permissions: string[] },
): boolean {
  if (targetRole.name === Roles.ADMIN) {
    return false;
  }
  if (inviterRole.name === Roles.ADMIN) {
    return true;
  }
  if (inviterRole.name === Roles.MANAGER) {
    return targetRole.name !== Roles.MANAGER;
  }

  const inviterRank = ROLE_HIERARCHY[inviterRole.name];
  const targetRank = ROLE_HIERARCHY[targetRole.name];
  if (inviterRank !== undefined && targetRank !== undefined) {
    return inviterRank > targetRank;
  }

  const inviterPermissionSet = new Set(inviterRole.permissions);
  const targetPrivilegePermissions = targetRole.permissions.filter(
    (permission) => !NON_ESCALATION_PERMISSIONS.has(permission),
  );
  const inviterPrivilegeCount = inviterRole.permissions.filter(
    (permission) => !NON_ESCALATION_PERMISSIONS.has(permission),
  ).length;

  return (
    targetPrivilegePermissions.length < inviterPrivilegeCount &&
    targetPrivilegePermissions.every((permission) => inviterPermissionSet.has(permission))
  );
}

router.get('/invite/roles', protect, authorize(Permissions.INVITE_USER), async (req, res) => {
  const inviterRole = req.user!.role;
  const inviterCompanyId = req.user?.companyId || req.user?.managedCompany?.id || null;
  const roles = await prisma.role.findMany({
    where: {
      name: { not: Roles.ADMIN },
      ...(inviterCompanyId
        ? { OR: [{ companyId: null }, { companyId: inviterCompanyId }] }
        : {}),
    },
  });
  const assignableRoles = roles
    .filter((role) => canAssignInviteRole(inviterRole, role))
    .map(({ id, name }) => ({ id, name }));

  return successResponse(res, 200, undefined, assignableRoles);
});

router.post(
  '/invite',
  protect,
  authorize(Permissions.INVITE_USER),
  validate({ body: invitationSchema }),
  async (req, res, next) => {
    const { email, roleId, teamId } = req.body;
    let { departmentId } = req.body;
    const currentUser = req.user!;
    const isAdmin = currentUser.role.name === Roles.ADMIN;
    const inviterCompanyId = currentUser.companyId || currentUser.managedCompany?.id;
    const companyId = isAdmin ? req.body.companyId : inviterCompanyId;

    if (!isAdmin && !inviterCompanyId) {
      return next(new AppError('لا يمكن إرسال دعوة بدون شركة مرتبطة بحسابك', 403));
    }
    if (!companyId) {
      return next(new AppError('الشركة مطلوبة لإرسال الدعوة', 400));
    }
    if (!isAdmin && req.body.companyId && req.body.companyId !== inviterCompanyId) {
      return next(new AppError('غير مسموح بإرسال دعوة لشركة أخرى', 403));
    }

    const targetRole = await prisma.role.findUnique({ where: { id: roleId } });
    if (!targetRole) {
      return next(new AppError('الدور غير موجود', 404));
    }
    if (targetRole.companyId && targetRole.companyId !== companyId) {
      return next(new AppError('هذا الدور خاص بشركة أخرى', 403));
    }
    if (!canAssignInviteRole(currentUser.role, targetRole)) {
      return next(new AppError('لا يمكنك تعيين دور بصلاحيات مساوية أو أعلى من صلاحياتك', 403));
    }

    const company = await prisma.company.findUnique({ where: { id: companyId } });
    if (!company) {
      return next(new AppError('الشركة غير موجودة', 404));
    }
    if (targetRole.name === Roles.HEAD_OF_DEPARTMENT && !departmentId) {
      return next(new AppError('القسم مطلوب عند دعوة رئيس قسم', 400));
    }
    if (targetRole.name === Roles.TEAM_LEADER && (!departmentId || !teamId)) {
      return next(new AppError('القسم والفريق مطلوبان عند دعوة قائد فريق', 400));
    }

    if (departmentId) {
      const department = await prisma.department.findUnique({ where: { id: departmentId } });
      if (!department) {
        return next(new AppError('القسم غير موجود', 404));
      }
      if (department.companyId !== companyId) {
        return next(new AppError('القسم لا ينتمي إلى الشركة المحددة', 400));
      }
      if (targetRole.name === Roles.HEAD_OF_DEPARTMENT && department.headId) {
        return next(new AppError('هذا القسم لديه رئيس قسم بالفعل', 400));
      }
    }

    if (teamId) {
      const team = await prisma.team.findUnique({
        where: { id: teamId },
        include: { department: true },
      });
      if (!team) return next(new AppError('الفريق غير موجود', 404));
      if (departmentId) {
        if (team.departmentId !== departmentId) {
          return next(new AppError('الفريق لا ينتمي إلى القسم المحدد', 400));
        }
      } else {
        if (team.department.companyId !== companyId) {
          return next(new AppError('الفريق لا ينتمي إلى الشركة المحددة', 400));
        }
        departmentId = team.departmentId;
      }
      if (targetRole.name === Roles.TEAM_LEADER && team.leaderId) {
        return next(new AppError('هذا الفريق لديه قائد بالفعل', 400));
      }
    }

    const existingUser = await prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
    });
    if (existingUser) {
      return next(new AppError('هذا المستخدم موجود بالفعل', 400));
    }

    const token = generateToken();
    const invitation = await prisma.$transaction(async (transaction) => {
      await transaction.invitation.deleteMany({
        where: { email, acceptedAt: null },
      });
      return transaction.invitation.create({
        data: {
          email,
          tokenHash: hashToken(token),
          expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24),
          invitedBy: { connect: { id: currentUser.id } },
          company: { connect: { id: companyId } },
          role: { connect: { id: roleId } },
          ...(departmentId ? { department: { connect: { id: departmentId } } } : {}),
          ...(teamId ? { team: { connect: { id: teamId } } } : {}),
        },
      });
    });

    const frontendUrl = `${env.FRONTEND_URL.replace(/\/+$/, '')}/signup?invitationToken=${encodeURIComponent(token)}`;
    const openInAppUrl = `${req.protocol}://${req.get('host')}/api/auth/invitations/open/${encodeURIComponent(token)}`;
    try {
      await new Email({ email, name: null }, { url: frontendUrl, openInAppUrl }).sendInvitation();
      if (env.NODE_ENV === 'development') {
        console.log('[Invitation signup URL]', frontendUrl);
      }
    } catch (error) {
      await prisma.invitation.delete({ where: { id: invitation.id } });
      console.error('Sending invitation email failed:', error);
      if (isNetworkError(error)) return next(error);
      return next(new AppError('حدث خطأ أثناء إرسال البريد الإلكتروني، يرجى المحاولة مرة أخرى.', 500));
    }

    return res.status(201).json({
      status: 'success',
      message: 'تم إرسال رسالة الدعوة إلى بريدك الإلكتروني',
    });
  },
);










// admin creates a user with password and role directly
router.post('/users', protect, authorize(Permissions.CREATE_USER), validate({ body: adminCreateUserSchema }), async (req, res, next) => {
  let { name, email, password, passwordConfirm, role, managerId, departmentId, teamId } = req.body;

  if (password !== passwordConfirm) {
    return next(new AppError('كلمتا المرور غير متطابقتين', 400));
  }

  const exists = await prisma.user.findUnique({ where: { email } });
  if (exists) {
    return next(new AppError('يوجد مستخدم بهذا البريد الإلكتروني بالفعل', 400));
  }

  if (!role) {
    role = Roles.USER;
  }

  const userRole = await prisma.role.findUnique({ where: { name: role } });
  if (!userRole) {
    return next(new AppError('هذا الدور غير موجود', 404));
  }

  const isAdmin = req.user?.role.name === Roles.ADMIN;
  const actorCompanyId = req.user?.companyId || req.user?.managedCompany?.id || null;
  if (!isAdmin && (userRole.name === Roles.ADMIN || userRole.name === Roles.MANAGER)) {
    return next(new AppError('غير مسموح بتعيين دور المدير أو المشرف', 403));
  }
  if (!isAdmin && !actorCompanyId) {
    return next(new AppError('لا يمكن إنشاء موظف بدون شركة مرتبطة بحسابك', 403));
  }
  let newUserCompanyId: string | null = isAdmin ? null : actorCompanyId;

  if (managerId) {
    const manager = await prisma.user.findUnique({ where: { id: managerId } });
    if (!manager) {
      return next(new AppError('المدير غير موجود', 404));
    }
  }

  if (departmentId) {
    const department = await prisma.department.findUnique({ where: { id: departmentId } });
    if (!department) return next(new AppError('القسم غير موجود', 404));
    if (!isAdmin && actorCompanyId && department.companyId !== actorCompanyId) {
      return next(new AppError('القسم لا ينتمي إلى شركتك', 403));
    }
    if (isAdmin) newUserCompanyId = department.companyId ?? null;
  }

  if (userRole.companyId && userRole.companyId !== newUserCompanyId) {
    return next(new AppError('هذا الدور خاص بشركة أخرى', 403));
  }

  if (teamId) {
    const team = await prisma.team.findUnique({ where: { id: teamId } });
    if (!team) return next(new AppError('الفريق غير موجود', 404));
    const deptId = departmentId || null;
    if (deptId && team.departmentId !== deptId) {
      return next(new AppError('الفريق لا ينتمي إلى هذا القسم', 400));
    }
  }

  const hashed = await hashPassword(password);

  const user = await prisma.$transaction(async (tx) => {
    const created = await tx.user.create({
      data: {
        name,
        email,
        password: hashed,
        roleId: userRole.id,
        ...(newUserCompanyId && { company: { connect: { id: newUserCompanyId } } }),
        ...(managerId && { managerId }),
        ...(departmentId && { department: { connect: { id: departmentId } } }),
        ...(teamId && { team: { connect: { id: teamId } } }),
      },
      select: {
        id: true,
        name: true,
        email: true,
        managerId: true,
        departmentId: true,
        teamId: true,
        createdAt: true,
        role: { select: { id: true, name: true } },
        department: { select: { id: true, name: true } },
        team: { select: { id: true, name: true } },
      },
    });
    await syncUserTeamGroup(tx, created.id, null, teamId ?? null);
    return created;
  });

  return successResponse(res, 201, 'تم إنشاء المستخدم بنجاح', user);
})

// admin updates a user's role
router.patch('/users/:id', protect, authorize(Permissions.UPDATE_USER), validate({ body: adminUpdateUserRoleSchema, params: userParamsSchema }), async (req, res, next) => {
  const { id } = req.params;
  let { role, departmentId, teamId } = req.body;
  const currentUser = req.user

  const scope = userScope(currentUser!);
  const user = await prisma.user.findFirst({
    where: { id: id as string, ...scope },
    include: { role: true }
  })
  if (!user) {
    return next(new AppError('المستخدم غير موجود', 404))
  }

  if (user.id === currentUser?.id) {
    return next(new AppError('غير مسموح بتحديث حسابك', 400))
  }

  if (role) {
    const userRole = await prisma.role.findUnique({ where: { name: role } })
    if (!userRole) {
      return next(new AppError('هذا الدور غير موجود', 404))
    }

    if (userRole.name === Roles.MANAGER || userRole.name === Roles.ADMIN) {
      return next(new AppError('غير مسموح تعيين دور المدير أو المشرف', 400))
    }
    if (userRole.companyId && userRole.companyId !== user.companyId) {
      return next(new AppError('هذا الدور خاص بشركة أخرى', 403))
    }

    if (user.role?.name === Roles.MANAGER) {
      return next(new AppError('غير مسموح بتحديث المدير', 400))
    }
    if (user.role?.name === Roles.ADMIN && currentUser?.role.name !== Roles.ADMIN) {
      return next(new AppError('غير مسموح بتحديث المشرف', 403))
    }
  }

  const isAdmin = currentUser?.role.name === Roles.ADMIN;
  const actorCompanyId = currentUser?.companyId || currentUser?.managedCompany?.id || null;

  if (departmentId !== undefined) {
    if (departmentId) {
      const department = await prisma.department.findUnique({ where: { id: departmentId } });
      if (!department) return next(new AppError('القسم غير موجود', 404));
      if (user.companyId && department.companyId && department.companyId !== user.companyId) {
        return next(new AppError('لا يمكن نقل الموظف إلى شركة أخرى، التعديل مسموح داخل نفس الشركة فقط', 400));
      }
      if (!isAdmin && actorCompanyId && department.companyId !== actorCompanyId) {
        return next(new AppError('القسم لا ينتمي إلى شركتك', 403));
      }
    }
  }

  if (teamId !== undefined) {
    if (teamId) {
      const team = await prisma.team.findUnique({ where: { id: teamId } });
      if (!team) return next(new AppError('الفريق غير موجود', 404));
      const deptId = departmentId !== undefined ? departmentId : user.departmentId;
      if (deptId && team.departmentId !== deptId) {
        return next(new AppError('الفريق لا ينتمي إلى هذا القسم', 400));
      }
    }
  }

  const data: any = {};
  if (role) data.roleId = (await prisma.role.findUnique({ where: { name: role } }))!.id;
  if (departmentId !== undefined) data.department = { connect: { id: departmentId } };
  if (teamId !== undefined) data.team = { connect: { id: teamId } };

  const updatedUser = await prisma.$transaction(async (tx) => {
    const updated = await tx.user.update({
      where: { id: id as string },
      data,
      select: {
        id: true,
        name: true,
        email: true,
        managerId: true,
        departmentId: true,
        teamId: true,
        createdAt: true,
        role: { select: { id: true, name: true } },
        department: { select: { id: true, name: true } },
        team: { select: { id: true, name: true } },
      },
    });
    await syncUserTeamGroup(tx, user.id, user.teamId, updated.teamId);
    return updated;
  })

  if (role && user.role?.name === Roles.ADMIN) {
    const newRole = await prisma.role.findUnique({ where: { name: role } });
    if (newRole && newRole.name !== Roles.ADMIN) {
      await prisma.user.update({
        where: { id: user.id },
        data: { password: null }
      })
    }
  }

  invalidateAuthUserCache(user.id);
  return successResponse(res, 200, 'تم تحديث المستخدم بنجاح', updatedUser);
})

export default router
