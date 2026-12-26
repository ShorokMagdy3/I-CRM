import express from 'express'
import { prisma } from '../../lib/prisma.js';
import { successResponse } from '../../utils/responseHandler.js';
import { validate } from '../../middlewares/validate.js';
import { AppError } from '../../utils/appError.js';
import { createCompanySchema, updateCompanySchema, updateCompanyProfileSchema, updateAttributionSchema, updateTikTokCredentialsSchema, patchTikTokEventsCredentialsSchema, assignCompanyTikTokAppSchema, updateWhatsappCredentialsSchema, updateInstagramCredentialsSchema, updateWhatsappProfileSchema, applyWhatsappDisplayNameSchema, updateWelcomeMessageSchema, updateCompanyWorkingHoursSchema, companyParamsSchema } from './company.schema.js';
import { DEFAULT_COMPANY_TIMEZONE, isValidTimezone } from '../../utils/workingHours.js';
import { DEFAULT_WELCOME_MESSAGE } from '../../constants/welcomeMessage.js';
import { setupCompanyTikTokCTM, disconnectCompanyTikTokCTM, assignCompanyTikTokApp, generateTikTokAuthUrl, handleTikTokOAuthCallback } from '../../services/tiktok/tiktok.ctm.js';
import env from '../../env.js';
import { protect, authorize } from '../../middlewares/protectRoutes.js';
import { Roles } from '../../constants/roles.js';
import { Permissions } from '../../constants/permissions.js';
import { upload } from '../../utils/upload.js';
import { uploadToS3 } from '../../utils/s3.js';
import { generateUniqueCompanySlug } from '../../utils/slug.js';
import { invalidateAuthUserCache } from '../../lib/authCache.js';
import { canManagePbx } from '../../services/calls/calls.access.js';
import { getCompanyPbxConfig, upsertCompanyPbxConfig, testCompanyPbxConfig } from '../calls/pbxConfig.handlers.js';
import {
  updateWhatsappBusinessProfile,
  updateWhatsappDisplayName,
  uploadWhatsappProfilePicture,
  getWhatsappBusinessProfile,
  getWhatsappPhoneNumberDetails,
  registerWhatsappPhoneNumber,
} from '../../utils/whatsapp.js';

const router = express.Router()

// Public OAuth Callback from TikTok (Browser Redirect)
router.get('/tiktok/callback', async (req, res, next) => {
  try {
    const { auth_code, state } = req.query;

    if (!auth_code || !state) {
      throw new AppError('auth_code or state is missing from TikTok callback', 400);
    }

    const { companyId } = await handleTikTokOAuthCallback(String(auth_code), String(state));

    const redirectBase = env.FRONTEND_URL || 'https://app.ichatey.com';
    return res.redirect(`${redirectBase}/settings/integrations?tiktok=success&companyId=${encodeURIComponent(companyId)}`);
  } catch (err: any) {
    const redirectBase = env.FRONTEND_URL || 'https://app.ichatey.com';
    const errMsg = encodeURIComponent(err.message || 'فشل في ربط حساب تيك توك');
    return res.redirect(`${redirectBase}/settings/integrations?tiktok=error&error=${errMsg}`);
  }
});

router.use(protect)

const managerSelect = {
  id: true,
  name: true,
  email: true,
  jobTitle: true,
  profileImageUrl: true,
} as const;

const companyInclude = {
  manager: { select: managerSelect },
} as const;

async function attachCompanyManagers<T extends { id: string; manager?: any }>(companies: T[]) {
  if (companies.length === 0) return [];
  const companyIds = companies.map((c) => c.id);
  const roleManagers =
    (await prisma.user.findMany({
      where: {
        companyId: { in: companyIds },
        role: { name: Roles.MANAGER },
      },
      select: {
        ...managerSelect,
        companyId: true,
        managedCompany: { select: { id: true } },
      },
      orderBy: { createdAt: 'asc' },
    })) ?? [];

  const byCompany = new Map<string, any[]>();
  for (const { companyId, managedCompany, ...mgr } of roleManagers) {
    if (!companyId) continue;
    // If this user is the designated primary manager of a DIFFERENT company, don't duplicate them here
    if (managedCompany?.id && managedCompany.id !== companyId) continue;
    const list = byCompany.get(companyId) ?? [];
    list.push(mgr);
    byCompany.set(companyId, list);
  }

  return companies.map((comp) => {
    const managersMap = new Map<string, any>();
    if (comp.manager) {
      managersMap.set(comp.manager.id, comp.manager);
    }
    for (const mgr of byCompany.get(comp.id) ?? []) {
      if (!managersMap.has(mgr.id)) {
        managersMap.set(mgr.id, mgr);
      }
    }
    const managers = Array.from(managersMap.values());
    return {
      ...comp,
      manager: comp.manager ?? managers[0] ?? null,
      managers,
    };
  });
}

const companyOmit = {
  metaAdsAccessToken: true,
  metaConversionsAccessToken: true,
  whatsappToken: true,
  instagramAccessToken: true,
  metaAppSecret: true,
  tiktokAccessToken: true,
} as const;

async function assignManagerRole(userId: string, companyId: string): Promise<void> {
  const managerRole = await prisma.role.findUnique({ where: { name: Roles.MANAGER } });
  if (!managerRole) return;
  await prisma.user.update({
    where: { id: userId },
    data: { roleId: managerRole.id, companyId },
  });
  invalidateAuthUserCache(userId);
}

const canManageCompany = (user: any, companyId: string) =>
  user?.role?.name === Roles.ADMIN ||
  (user?.companyId || user?.managedCompany?.id) === companyId;

const hasManageIntegrationsAccess = (user: any) =>
  user?.role?.name === Roles.ADMIN ||
  Boolean(user?.role?.permissions?.includes(Permissions.MANAGE_INTEGRATIONS));

const requireManageIntegrations = (req: any, _res: any, next: any) => {
  if (hasManageIntegrationsAccess(req.user)) return next();
  return next(new AppError('ممنوع: ليس لديك صلاحية تعديل إعدادات الربط (التكاملات)', 403));
};

const hasManageWelcomeMessageAccess = (user: any) =>
  user?.role?.name === Roles.ADMIN ||
  Boolean(user?.role?.permissions?.includes(Permissions.MANAGE_WELCOME_MESSAGE));

const requireManageWelcomeMessage = (req: any, _res: any, next: any) => {
  if (hasManageWelcomeMessageAccess(req.user)) return next();
  return next(new AppError('ممنوع: ليس لديك صلاحية إدارة الرسالة الترحيبية التلقائية', 403));
};

const FULL_SECRET_MASK = '••••••••••••';

function maskSecret(value: string | null | undefined, canManage: boolean): string | null {
  if (!value) return null;
  if (!canManage) return FULL_SECRET_MASK;
  if (value.length <= 8) return FULL_SECRET_MASK;
  return `${value.slice(0, 4)}••••••${value.slice(-4)}`;
}

function isMaskedPlaceholder(value: unknown): boolean {
  return typeof value === 'string' && value.includes('••••');
}

router
  .route('/')
  .get(authorize(Permissions.READ_COMPANIES), async (req, res, next) => {
    const isSuperAdmin = req.user?.role?.name === Roles.ADMIN;
    const userCompanyId = req.user?.companyId || req.user?.managedCompany?.id;

    const companies = await prisma.company.findMany({
      ...(!isSuperAdmin ? { where: { id: userCompanyId || '__NO_COMPANY__' } } : {}),
      include: companyInclude,
      omit: companyOmit,
      orderBy: { createdAt: 'asc' },
    });
    const enriched = await attachCompanyManagers(companies);
    return successResponse(res, 200, undefined, enriched);
  })
  .post(authorize(Permissions.CREATE_COMPANY), validate({ body: createCompanySchema }), async (req, res, next) => {
    const { name, slug: requestedSlug, managerId, managerIds, phoneNumber, phoneNumberId, whatsappToken } = req.body;

    if (managerId || (Array.isArray(managerIds) && managerIds.length > 0)) {
      return next(new AppError('تعيين مديري الشركة يتم عبر نظام الدعوات (Invitations) فقط', 400));
    }

    const existing = await prisma.company.findFirst({ where: { name } });
    if (existing) {
      return next(new AppError('الشركة موجودة بالفعل', 400));
    }

    if (requestedSlug) {
      const existingSlug = await prisma.company.findFirst({ where: { slug: requestedSlug } });
      if (existingSlug) {
        return next(new AppError('الـ slug مستخدم بالفعل', 400));
      }
    }

    const combinedManagerIds: string[] = Array.from(
      new Set([
        ...(managerId ? [managerId] : []),
        ...(Array.isArray(managerIds) ? managerIds : []),
      ]),
    );

    if (combinedManagerIds.length > 0) {
      for (const uid of combinedManagerIds) {
        const manager = await prisma.user.findUnique({
          where: { id: uid },
          include: { role: { select: { name: true } } },
        });
        if (!manager) {
          return next(new AppError('المدير غير موجود', 404));
        }
        const managedCompany = await prisma.company.findUnique({ where: { managerId: uid } });
        if (managedCompany || (manager.role?.name === Roles.MANAGER && manager.companyId)) {
          return next(new AppError('هذا المستخدم يدير شركة بالفعل', 400));
        }
      }
    }

    const primaryManagerId = managerId || combinedManagerIds[0] || null;
    const slug = requestedSlug || await generateUniqueCompanySlug(name);

    const company = await prisma.company.create({
      data: {
        name,
        slug,
        managerId: primaryManagerId,
        phoneNumber: phoneNumber || null,
        phoneNumberId: phoneNumberId || null,
        whatsappToken: whatsappToken || null,
      },
      include: companyInclude,
      omit: companyOmit,
    });
    if (combinedManagerIds.length > 0) {
      for (const uid of combinedManagerIds) {
        await assignManagerRole(uid, company.id);
      }
    }
    const [enriched] = await attachCompanyManagers([company]);
    return successResponse(res, 201, 'تم إنشاء الشركة بنجاح', enriched);
  });

router
  .route('/:id')
  .get(authorize(Permissions.READ_COMPANIES), validate({ params: companyParamsSchema }), async (req, res, next) => {
    const { id } = req.params;

    if (!canManageCompany(req.user, id)) {
      return next(new AppError('غير مسموح بالوصول لبيانات شركة أخرى', 403));
    }

    const company = await prisma.company.findUnique({
      where: { id },
      include: companyInclude,
      omit: companyOmit,
    });
    if (!company) {
      return next(new AppError('الشركة غير موجودة', 404));
    }
    const [enriched] = await attachCompanyManagers([company]);
    return successResponse(res, 200, undefined, enriched);
  })
  .patch(authorize(Permissions.UPDATE_COMPANY), validate({ params: companyParamsSchema, body: updateCompanySchema }), async (req, res, next) => {
    const { id } = req.params;
    const { name, slug, managerId, managerIds, phoneNumber, phoneNumberId, whatsappToken } = req.body;

    if (!canManageCompany(req.user, id)) {
      return next(new AppError('غير مسموح بتعديل بيانات شركة أخرى', 403));
    }

    if (managerId !== undefined || managerIds !== undefined) {
      return next(new AppError('تعيين أو تعديل مديري الشركة يتم عبر نظام الدعوات (Invitations) فقط', 400));
    }

    if ((phoneNumberId !== undefined || whatsappToken !== undefined) && !hasManageIntegrationsAccess(req.user)) {
      return next(new AppError('ممنوع: ليس لديك صلاحية تعديل إعدادات الربط (التكاملات)', 403));
    }

    const company = await prisma.company.findUnique({ where: { id } });
    if (!company) {
      return next(new AppError('الشركة غير موجودة', 404));
    }

    if (name) {
      const dup = await prisma.company.findFirst({ where: { name, NOT: { id } } });
      if (dup) {
        return next(new AppError('اسم الشركة موجود بالفعل', 400));
      }
    }

    if (slug) {
      const dupSlug = await prisma.company.findFirst({ where: { slug, NOT: { id } } });
      if (dupSlug) {
        return next(new AppError('الـ slug مستخدم بالفعل', 400));
      }
    }

    const nextManagerIds: string[] | undefined =
      managerIds !== undefined
        ? Array.from(new Set([...(managerId ? [managerId] : []), ...managerIds]))
        : undefined;

    if (nextManagerIds !== undefined) {
      for (const uid of nextManagerIds) {
        const manager = await prisma.user.findUnique({
          where: { id: uid },
          include: { role: { select: { name: true } } },
        });
        if (!manager) {
          return next(new AppError('المدير غير موجود', 404));
        }
        const managedCompany = await prisma.company.findFirst({ where: { managerId: uid, NOT: { id } } });
        if (managedCompany || (manager.role?.name === Roles.MANAGER && manager.companyId && manager.companyId !== id)) {
          return next(new AppError('هذا المستخدم يدير شركة بالفعل', 400));
        }
      }
    } else if (managerId !== undefined) {
      if (managerId) {
        const manager = await prisma.user.findUnique({
          where: { id: managerId },
          include: { role: { select: { name: true } } },
        });
        if (!manager) {
          return next(new AppError('المدير غير موجود', 404));
        }
        const managedCompany = await prisma.company.findFirst({ where: { managerId, NOT: { id } } });
        if (managedCompany || (manager.role?.name === Roles.MANAGER && manager.companyId && manager.companyId !== id)) {
          return next(new AppError('هذا المستخدم يدير شركة بالفعل', 400));
        }
      }
    }

    const data: any = {};
    if (name !== undefined) data.name = name;
    if (slug !== undefined) data.slug = slug;
    if (nextManagerIds !== undefined) {
      data.managerId = managerId || nextManagerIds[0] || null;
    } else if (managerId !== undefined) {
      data.managerId = managerId;
    }
    if (phoneNumber !== undefined) data.phoneNumber = phoneNumber;
    if (phoneNumberId !== undefined) data.phoneNumberId = phoneNumberId;
    if (whatsappToken !== undefined && !isMaskedPlaceholder(whatsappToken)) data.whatsappToken = whatsappToken;

    const updated = await prisma.company.update({
      where: { id },
      data,
      include: companyInclude,
      omit: companyOmit,
    });

    if (nextManagerIds !== undefined) {
      if (company.managerId && company.managerId !== data.managerId) {
        invalidateAuthUserCache(company.managerId);
      }
      for (const uid of nextManagerIds) {
        await assignManagerRole(uid, id);
      }
    } else if (managerId !== undefined && managerId !== company.managerId) {
      if (company.managerId) {
        invalidateAuthUserCache(company.managerId);
      }
      if (managerId) {
        await assignManagerRole(managerId, id);
      }
    }

    const [enriched] = await attachCompanyManagers([updated]);
    return successResponse(res, 200, 'تم تحديث الشركة بنجاح', enriched);
  })
  .delete(authorize(Permissions.DELETE_COMPANY), validate({ params: companyParamsSchema }), async (req, res, next) => {
    if (req.user?.role?.name !== Roles.ADMIN) {
      return next(new AppError('فقط المشرف العام يمكنه حذف الشركات', 403));
    }
    const { id } = req.params;

    const company = await prisma.company.findUnique({ where: { id } });
    if (!company) {
      return next(new AppError('الشركة غير موجودة', 404));
    }

    await prisma.company.delete({ where: { id } });
    return successResponse(res, 200, 'تم حذف الشركة والأقسام التابعة لها بنجاح', undefined);
  });

// GET/PATCH /api/companies/:id/attribution

const metaAdsAccess = (req: any, _res: any, next: any) => {
  const role = req.user?.role;
  if (
    role?.name === Roles.ADMIN ||
    role?.permissions?.includes(Permissions.MANAGE_META_ADS) ||
    role?.permissions?.includes(Permissions.MANAGE_INTEGRATIONS)
  ) {
    return next();
  }
  return next(new AppError('ممنوع: تم رفض الوصول', 403));
};

const attributionSelect = {
  id: true,
  name: true,
  metaDatasetId: true,
  metaAdsAccessToken: true,
  metaConversionsAccessToken: true,
  metaPageId: true,
  metaTestEventCode: true,
  metaLastEventAt: true,
  metaLastError: true,
} as const;

const toAttributionResponse = (
  c: {
    id: string;
    name: string;
    metaDatasetId: string | null;
    metaAdsAccessToken: string | null;
    metaConversionsAccessToken: string | null;
    metaPageId: string | null;
    metaTestEventCode: string | null;
    metaLastEventAt: Date | null;
    metaLastError: string | null;
  },
  canManage: boolean,
) => ({
  companyId: c.id,
  companyName: c.name,
  canManageIntegrations: canManage,
  metaDatasetId: c.metaDatasetId,
  hasAdsAccessToken: !!c.metaAdsAccessToken,
  metaAdsAccessToken: maskSecret(c.metaAdsAccessToken, canManage),
  hasConversionsAccessToken: !!c.metaConversionsAccessToken,
  metaConversionsAccessToken: maskSecret(c.metaConversionsAccessToken, canManage),
  metaPageId: c.metaPageId,
  metaTestEventCode: c.metaTestEventCode,
  // آخر حالة إرسال حقيقية عشان الـ UI يوريها
  metaLastEventAt: c.metaLastEventAt,
  metaLastError: c.metaLastError,
});

router
  .route('/:id/attribution')
  .get(metaAdsAccess, validate({ params: companyParamsSchema }), async (req, res, next) => {
    const { id } = req.params;
    if (!canManageCompany(req.user, id)) {
      return next(new AppError('غير مسموح بالوصول لبيانات شركة أخرى', 403));
    }
    const company = await prisma.company.findUnique({ where: { id }, select: attributionSelect });
    if (!company) return next(new AppError('الشركة غير موجودة', 404));
    return successResponse(res, 200, undefined, toAttributionResponse(company, hasManageIntegrationsAccess(req.user)));
  })
  .patch(requireManageIntegrations, validate({ params: companyParamsSchema, body: updateAttributionSchema }), async (req, res, next) => {
    const { id } = req.params;
    const {
      metaAdsAccessToken,
      metaDatasetId,
      metaConversionsAccessToken,
      metaPageId,
      metaTestEventCode,
    } = req.body;

    if (!canManageCompany(req.user, id)) {
      return next(new AppError('غير مسموح بالوصول لبيانات شركة أخرى', 403));
    }
    const exists = await prisma.company.findUnique({ where: { id } });
    if (!exists) return next(new AppError('الشركة غير موجودة', 404));

    const data: any = {};
    if (metaAdsAccessToken !== undefined && !isMaskedPlaceholder(metaAdsAccessToken)) {
      data.metaAdsAccessToken = metaAdsAccessToken || null;
    }
    if (metaDatasetId !== undefined) data.metaDatasetId = metaDatasetId || null;
    if (metaConversionsAccessToken !== undefined && !isMaskedPlaceholder(metaConversionsAccessToken)) {
      data.metaConversionsAccessToken = metaConversionsAccessToken || null;
    }
    if (metaPageId !== undefined) data.metaPageId = metaPageId || null;
    if (metaTestEventCode !== undefined) data.metaTestEventCode = metaTestEventCode || null;

    const updated = await prisma.company.update({ where: { id }, data, select: attributionSelect });
    return successResponse(res, 200, 'تم تحديث إعدادات الإعلانات بنجاح', toAttributionResponse(updated, true));
  });

// GET/PATCH /api/companies/:id/whatsapp

const whatsappSelect = {
  id: true,
  name: true,
  phoneNumber: true,
  phoneNumberId: true,
  whatsappBusinessAccountId: true,
  whatsappToken: true,
} as const;

const toWhatsappResponse = (
  c: {
    id: string;
    name: string;
    phoneNumber: string | null;
    phoneNumberId: string | null;
    whatsappBusinessAccountId: string | null;
    whatsappToken: string | null;
  },
  canManage: boolean,
) => ({
  companyId: c.id,
  companyName: c.name,
  canManageIntegrations: canManage,
  phoneNumber: c.phoneNumber,
  phoneNumberId: c.phoneNumberId,
  whatsappBusinessAccountId: c.whatsappBusinessAccountId,
  hasWhatsappToken: !!c.whatsappToken,
  whatsappToken: maskSecret(c.whatsappToken, canManage),
});

router
  .route('/:id/whatsapp')
  .get(authorize(Permissions.READ_COMPANIES), validate({ params: companyParamsSchema }), async (req, res, next) => {
    const { id } = req.params;
    if (!canManageCompany(req.user, id)) {
      return next(new AppError('غير مسموح بالوصول لبيانات شركة أخرى', 403));
    }
    const company = await prisma.company.findUnique({ where: { id }, select: whatsappSelect });
    if (!company) return next(new AppError('الشركة غير موجودة', 404));
    return successResponse(res, 200, undefined, toWhatsappResponse(company, hasManageIntegrationsAccess(req.user)));
  })
  .patch(requireManageIntegrations, validate({ params: companyParamsSchema, body: updateWhatsappCredentialsSchema }), async (req, res, next) => {
    const { id } = req.params;
    const { phoneNumber, phoneNumberId, whatsappBusinessAccountId, whatsappToken } = req.body;

    if (!canManageCompany(req.user, id)) {
      return next(new AppError('غير مسموح بالوصول لبيانات شركة أخرى', 403));
    }
    const exists = await prisma.company.findUnique({ where: { id } });
    if (!exists) return next(new AppError('الشركة غير موجودة', 404));

    if (phoneNumber) {
      const dup = await prisma.company.findFirst({ where: { phoneNumber, NOT: { id } } });
      if (dup) return next(new AppError('رقم الهاتف مستخدم لشركة أخرى', 400));
    }
    if (phoneNumberId) {
      const dup = await prisma.company.findFirst({ where: { phoneNumberId, NOT: { id } } });
      if (dup) return next(new AppError('معرف رقم الهاتف مستخدم لشركة أخرى', 400));
    }

    const data: any = {};
    if (phoneNumber !== undefined) data.phoneNumber = phoneNumber;
    if (phoneNumberId !== undefined) data.phoneNumberId = phoneNumberId;
    if (whatsappBusinessAccountId !== undefined) data.whatsappBusinessAccountId = whatsappBusinessAccountId;
    if (whatsappToken !== undefined && !isMaskedPlaceholder(whatsappToken)) data.whatsappToken = whatsappToken;

    const updated = await prisma.company.update({ where: { id }, data, select: whatsappSelect });
    return successResponse(res, 200, 'تم تحديث بيانات واتساب بنجاح', toWhatsappResponse(updated, true));
  });

const instagramSelect = {
  id: true,
  name: true,
  instagramAccountId: true,
  instagramAccessToken: true,
  metaAppSecret: true,
} as const;

const toInstagramResponse = (
  company: {
    id: string;
    name: string;
    instagramAccountId: string | null;
    instagramAccessToken: string | null;
    metaAppSecret: string | null;
  },
  canManage: boolean,
) => ({
  companyId: company.id,
  companyName: company.name,
  canManageIntegrations: canManage,
  instagramAccountId: company.instagramAccountId,
  hasInstagramAccessToken: !!company.instagramAccessToken,
  instagramAccessToken: maskSecret(company.instagramAccessToken, canManage),
  hasMetaAppSecret: !!company.metaAppSecret,
  metaAppSecret: maskSecret(company.metaAppSecret, canManage),
});

router
  .route('/:id/instagram')
  .get(authorize(Permissions.READ_COMPANIES), validate({ params: companyParamsSchema }), async (req, res, next) => {
    const { id } = req.params;
    if (!canManageCompany(req.user, id)) {
      return next(new AppError('غير مسموح بالوصول لبيانات شركة أخرى', 403));
    }
    const company = await prisma.company.findUnique({ where: { id }, select: instagramSelect });
    if (!company) return next(new AppError('الشركة غير موجودة', 404));
    return successResponse(res, 200, undefined, toInstagramResponse(company, hasManageIntegrationsAccess(req.user)));
  })
  .patch(requireManageIntegrations, validate({ params: companyParamsSchema, body: updateInstagramCredentialsSchema }), async (req, res, next) => {
    const { id } = req.params;
    const { instagramAccountId, instagramAccessToken, metaAppSecret } = req.body;

    if (!canManageCompany(req.user, id)) {
      return next(new AppError('غير مسموح بالوصول لبيانات شركة أخرى', 403));
    }
    const exists = await prisma.company.findUnique({ where: { id } });
    if (!exists) return next(new AppError('الشركة غير موجودة', 404));

    if (instagramAccountId) {
      const duplicate = await prisma.company.findFirst({
        where: { instagramAccountId, NOT: { id } },
      });
      if (duplicate) return next(new AppError('حساب Instagram مربوط بشركة أخرى', 400));
    }

    const data: any = {};
    if (instagramAccountId !== undefined) data.instagramAccountId = instagramAccountId || null;
    if (instagramAccessToken !== undefined && !isMaskedPlaceholder(instagramAccessToken)) {
      data.instagramAccessToken = instagramAccessToken || null;
    }
    if (metaAppSecret !== undefined && !isMaskedPlaceholder(metaAppSecret)) {
      data.metaAppSecret = metaAppSecret || null;
    }

    const updated = await prisma.company.update({
      where: { id },
      data,
      select: instagramSelect,
    });
    return successResponse(res, 200, 'تم تحديث إعدادات Instagram بنجاح', toInstagramResponse(updated, true));
  });

function extractMetaErrorMessage(err: any): string {
  const metaErr = err.response?.data?.error;
  if (!metaErr) return err.message || "Unknown error";
  if (metaErr.error_user_msg) {
    return metaErr.error_user_title
      ? `${metaErr.error_user_title}: ${metaErr.error_user_msg}`
      : metaErr.error_user_msg;
  }
  if (metaErr.error_user_title) return metaErr.error_user_title;
  return metaErr.message || "Unknown error";
}

// GET /api/companies/:id/whatsapp-profile or /api/companies/:id/whatsapp/profile
const handleGetWhatsappProfile = async (req: any, res: any, next: any) => {
  const { id } = req.params;
  if (!canManageCompany(req.user, id)) {
    return next(new AppError('غير مسموح بالوصول لبيانات شركة أخرى', 403));
  }
  const company = await prisma.company.findUnique({
    where: { id },
    include: { whatsappProfile: true },
  });
  if (!company) return next(new AppError('الشركة غير موجودة', 404));

  let liveMetaProfile = null;
  let liveMetaPhone = null;
  if (req.query.fetchMeta === 'true' && company.phoneNumberId && company.whatsappToken) {
    try {
      const metaOptions = {
        phoneNumberId: company.phoneNumberId,
        whatsappToken: company.whatsappToken,
      };
      [liveMetaProfile, liveMetaPhone] = await Promise.all([
        getWhatsappBusinessProfile(metaOptions).catch(() => null),
        getWhatsappPhoneNumberDetails(metaOptions).catch(() => null),
      ]);
    } catch {
      // Don't fail the request if Meta API call fails
    }
  }

  return successResponse(res, 200, undefined, {
    companyId: company.id,
    companyName: company.name,
    phoneNumber: company.phoneNumber,
    phoneNumberId: company.phoneNumberId,
    profile: company.whatsappProfile,
    ...(liveMetaProfile ? { liveMetaProfile } : {}),
    ...(liveMetaPhone ? { liveMetaPhone } : {}),
  });
};

// PATCH /api/companies/:id/whatsapp-profile or /api/companies/:id/whatsapp/profile
const handleUpdateWhatsappProfile = async (req: any, res: any, next: any) => {
  const { id } = req.params;
  if (!canManageCompany(req.user, id)) {
    return next(new AppError('غير مسموح بالوصول لبيانات شركة أخرى', 403));
  }

  const company = await prisma.company.findUnique({
    where: { id },
    include: { whatsappProfile: true },
  });
  if (!company) return next(new AppError('الشركة غير موجودة', 404));

  const { name, description, about, address, email, website, facebook, instagram } = req.body;
  let imageUrl = req.body.imageUrl;

  if (req.file) {
    imageUrl = await uploadToS3(req.file.buffer, req.file.originalname, req.file.mimetype);
  }

  const data: any = {};
  if (name !== undefined) data.name = name === "" ? null : name;
  if (description !== undefined) data.description = description === "" ? null : description;
  if (about !== undefined) data.about = about === "" ? null : about;
  if (address !== undefined) data.address = address === "" ? null : address;
  if (email !== undefined) data.email = email === "" ? null : email;
  if (website !== undefined) data.website = website === "" ? null : website;
  if (facebook !== undefined) data.facebook = facebook === "" ? null : facebook;
  if (instagram !== undefined) data.instagram = instagram === "" ? null : instagram;
  if (imageUrl !== undefined) data.imageUrl = imageUrl === "" ? null : imageUrl;

  // Live Meta Sync
  let metaSyncStatus: string = "NOT_CONFIGURED";
  let metaSyncError: string | null = null;
  let lastSyncedAt: Date | null = null;
  let displayNameStatus: Record<string, unknown> | null = null;

  if (company.phoneNumberId && company.whatsappToken) {
    const metaOptions = {
      phoneNumberId: company.phoneNumberId,
      whatsappToken: company.whatsappToken,
    };
    const metaErrors: string[] = [];

    let totalOps = 0;

    // 1. Sync profile text fields (about, description, address, email, websites)
    const effectiveWebsite = website !== undefined ? website : company.whatsappProfile?.website;
    const effectiveFacebook = facebook !== undefined ? facebook : company.whatsappProfile?.facebook;
    const effectiveInstagram = instagram !== undefined ? instagram : company.whatsappProfile?.instagram;
    const websites = [effectiveWebsite, effectiveFacebook, effectiveInstagram].filter(Boolean) as string[];

    const hasProfileFields =
      about !== undefined ||
      description !== undefined ||
      address !== undefined ||
      email !== undefined ||
      website !== undefined ||
      facebook !== undefined ||
      instagram !== undefined;

    const metaTasks: Promise<void>[] = [];

    if (hasProfileFields) {
      totalOps++;
      const metaProfileUpdate: any = {
        about: (about !== undefined ? (about === "" ? undefined : about) : undefined),
        description: (description !== undefined ? (description === "" ? undefined : description) : undefined),
        address: (address !== undefined ? (address === "" ? undefined : address) : undefined),
        email: (email !== undefined ? (email === "" ? undefined : email) : undefined),
        websites: websites.length > 0 ? websites.slice(0, 2) : undefined,
      };

      metaTasks.push(
        updateWhatsappBusinessProfile(metaProfileUpdate, metaOptions).catch((err: any) => {
          metaErrors.push(`فشل تحديث بيانات واتساب في ميتا: ${extractMetaErrorMessage(err)}`);
        }),
      );
    }

    // 2. Upload profile picture to Meta if file uploaded
    if (req.file) {
      totalOps++;
      const file = req.file;
      metaTasks.push(
        uploadWhatsappProfilePicture(file.buffer, file.mimetype, metaOptions)
          .then((profilePictureHandle) =>
            updateWhatsappBusinessProfile({ profilePictureHandle }, metaOptions),
          )
          .catch((err: any) => {
            metaErrors.push(`فشل تحديث صورة واتساب في ميتا: ${extractMetaErrorMessage(err)}`);
          }),
      );
    }

    // 3. Trigger display name update on Meta if name provided
    if (name) {
      totalOps++;
      metaTasks.push(
        updateWhatsappDisplayName(name, metaOptions).catch((err: any) => {
          metaErrors.push(`فشل طلب تحديث اسم واتساب: ${extractMetaErrorMessage(err)}`);
        }),
      );
    }

    await Promise.all(metaTasks);

    if (name && metaErrors.length === 0) {
      const phoneDetails = await getWhatsappPhoneNumberDetails(metaOptions).catch(() => null);
      const newStatus = phoneDetails?.new_name_status ?? "PENDING_REVIEW";
      displayNameStatus = {
        verifiedName: phoneDetails?.verified_name ?? null,
        nameStatus: phoneDetails?.name_status ?? null,
        newNameStatus: newStatus,
        requiresRegister: newStatus === "APPROVED",
        note:
          newStatus === "APPROVED"
            ? "تمت موافقة ميتا على الاسم الجديد — يرجى تفعيله عبر apply-name باستخدام رمز الـ PIN"
            : "تم إرسال طلب تغيير الاسم لميتا للمراجعة؛ بعد الموافقة يجب تفعيله برمز الـ PIN ليظهر على واتساب",
      };
    }

    lastSyncedAt = new Date();
    if (metaErrors.length === 0) {
      metaSyncStatus = "SYNCED";
      metaSyncError = null;
    } else if (metaErrors.length < totalOps) {
      metaSyncStatus = "PARTIALLY_SYNCED";
      metaSyncError = metaErrors.join(" | ");
    } else {
      metaSyncStatus = "FAILED";
      metaSyncError = metaErrors.join(" | ");
    }
  } else {
    metaSyncStatus = "NOT_CONFIGURED";
    metaSyncError = "بيانات اعتماد واتساب (معرف رقم الهاتف أو الرمز) غير مكتملة لهذه الشركة";
  }

  const profile = await prisma.companyWhatsappProfile.upsert({
    where: { companyId: id },
    create: {
      companyId: id,
      ...data,
      metaSyncStatus,
      metaSyncError,
      lastSyncedAt,
    },
    update: {
      ...data,
      metaSyncStatus,
      metaSyncError,
      lastSyncedAt,
    },
  });

  return successResponse(res, 200, 'تم تحديث الملف التعريفي لواتساب بنجاح', {
    companyId: company.id,
    profile,
    ...(displayNameStatus ? { displayNameStatus } : {}),
  });
};

// POST /api/companies/:id/whatsapp-profile/apply-name or /api/companies/:id/whatsapp/profile/apply-name
const handleApplyWhatsappDisplayName = async (req: any, res: any, next: any) => {
  const { id } = req.params;
  if (!canManageCompany(req.user, id)) {
    return next(new AppError('غير مسموح بالوصول لبيانات شركة أخرى', 403));
  }

  const company = await prisma.company.findUnique({
    where: { id },
    include: { whatsappProfile: true },
  });
  if (!company) return next(new AppError('الشركة غير موجودة', 404));
  if (!company.phoneNumberId || !company.whatsappToken) {
    return next(new AppError('بيانات اعتماد واتساب (معرف رقم الهاتف أو الرمز) غير مكتملة لهذه الشركة', 400));
  }

  const metaOptions = {
    phoneNumberId: company.phoneNumberId,
    whatsappToken: company.whatsappToken,
  };

  let phoneDetails: any = null;
  try {
    phoneDetails = await getWhatsappPhoneNumberDetails(metaOptions);
  } catch (err: any) {
    return next(new AppError(`فشل التحقق من حالة الاسم على ميتا: ${extractMetaErrorMessage(err)}`, 502));
  }

  const newStatus = phoneDetails?.new_name_status;
  if (newStatus === 'PENDING_REVIEW') {
    return next(new AppError('الاسم الجديد لا يزال قيد مراجعة ميتا، يرجى المحاولة بعد الموافقة', 400));
  }
  if (newStatus === 'DECLINED') {
    return next(new AppError('تم رفض الاسم الجديد من قبل ميتا، يرجى اختيار اسم تجاري آخر مطابق لسياسات واتساب', 400));
  }
  if (newStatus === 'EXPIRED') {
    return next(new AppError('انتهت صلاحية الموافقة على الاسم الجديد، يرجى إعادة إرسال طلب تغيير الاسم أولاً', 400));
  }

  try {
    await registerWhatsappPhoneNumber(req.body.pin, metaOptions);
  } catch (err: any) {
    return next(new AppError(`فشل تفعيل الاسم الجديد على ميتا: ${extractMetaErrorMessage(err)}`, 502));
  }

  const updatedDetails = await getWhatsappPhoneNumberDetails(metaOptions).catch(() => phoneDetails);
  const activeVerifiedName = updatedDetails?.verified_name ?? company.whatsappProfile?.name ?? null;

  const profile = await prisma.companyWhatsappProfile.upsert({
    where: { companyId: id },
    create: {
      companyId: id,
      name: activeVerifiedName,
      metaSyncStatus: 'SYNCED',
      metaSyncError: null,
      lastSyncedAt: new Date(),
    },
    update: {
      ...(activeVerifiedName ? { name: activeVerifiedName } : {}),
      metaSyncStatus: 'SYNCED',
      metaSyncError: null,
      lastSyncedAt: new Date(),
    },
  });

  return successResponse(res, 200, 'تم تفعيل الاسم التجاري الجديد على واتساب بنجاح', {
    companyId: company.id,
    verifiedName: updatedDetails?.verified_name ?? null,
    nameStatus: updatedDetails?.name_status ?? null,
    newNameStatus: updatedDetails?.new_name_status ?? null,
    profile,
  });
};

router
  .route('/:id/whatsapp-profile')
  .get(authorize(Permissions.READ_COMPANIES), validate({ params: companyParamsSchema }), handleGetWhatsappProfile)
  .patch(authorize(Permissions.UPDATE_COMPANY), upload.single('image'), validate({ params: companyParamsSchema, body: updateWhatsappProfileSchema }), handleUpdateWhatsappProfile);

router
  .route('/:id/whatsapp-profile/apply-name')
  .post(authorize(Permissions.UPDATE_COMPANY), validate({ params: companyParamsSchema, body: applyWhatsappDisplayNameSchema }), handleApplyWhatsappDisplayName);

router
  .route('/:id/whatsapp/profile')
  .get(authorize(Permissions.READ_COMPANIES), validate({ params: companyParamsSchema }), handleGetWhatsappProfile)
  .patch(authorize(Permissions.UPDATE_COMPANY), upload.single('image'), validate({ params: companyParamsSchema, body: updateWhatsappProfileSchema }), handleUpdateWhatsappProfile);

router
  .route('/:id/whatsapp/profile/apply-name')
  .post(authorize(Permissions.UPDATE_COMPANY), validate({ params: companyParamsSchema, body: applyWhatsappDisplayNameSchema }), handleApplyWhatsappDisplayName);

// TikTok CTM Integration Endpoints
router
  .route('/:id/tiktok/app')
  .patch(
    authorize(Permissions.MANAGE_TIKTOK_APPS),
    validate({ params: companyParamsSchema, body: assignCompanyTikTokAppSchema }),
    async (req, res, next) => {
      try {
        const { id } = req.params;
        const { tiktokAppId } = req.body;
        if (!canManageCompany(req.user, id)) {
          return next(new AppError('غير مسموح بالوصول لبيانات شركة أخرى', 403));
        }
        const result = await assignCompanyTikTokApp(id, tiktokAppId);

        const message = result.disconnected
          ? 'تم تغيير تطبيق تيك توك وفصل الربط الحالي وإرسال إشعار لمدير الشركة لإعادة الربط'
          : 'تم تحديث تطبيق تيك توك المخصص للشركة بنجاح';

        return successResponse(res, 200, message, result);
      } catch (err) {
        next(err);
      }
    }
  );

router
  .route('/:id/tiktok/connect')
  .get(requireManageIntegrations, validate({ params: companyParamsSchema }), async (req, res, next) => {
    try {
      const { id } = req.params;
      if (!canManageCompany(req.user, id)) {
        return next(new AppError('غير مسموح بالوصول لبيانات شركة أخرى', 403));
      }

      const authUrl = await generateTikTokAuthUrl(id);
      return successResponse(res, 200, undefined, { url: authUrl });
    } catch (err) {
      next(err);
    }
  });

router
  .route('/:id/tiktok')
  .get(authorize(Permissions.READ_COMPANIES), validate({ params: companyParamsSchema }), async (req, res, next) => {
    try {
      const { id } = req.params;
      if (!canManageCompany(req.user, id)) {
        return next(new AppError('غير مسموح بالوصول لبيانات شركة أخرى', 403));
      }

      const company = await prisma.company.findUnique({
        where: { id },
        select: {
          id: true,
          name: true,
          phoneNumber: true,
          tiktokAppId: true,
          tiktokApp: {
            select: {
              id: true,
              name: true,
              appId: true,
              isActive: true,
              isDefault: true,
            },
          },
          tiktokAdvertiserId: true,
          tiktokEventSetId: true,
          tiktokEventSetName: true,
          tiktokOfflineEventSetId: true,
          tiktokSyncStatus: true,
          tiktokSyncError: true,
          tiktokLastSyncedAt: true,
          tiktokAccessToken: true,
          tiktokEventsAccessToken: true,
        },
      });

      if (!company) {
        return next(new AppError('الشركة غير موجودة', 404));
      }

      const canManage = hasManageIntegrationsAccess(req.user);
      return successResponse(res, 200, undefined, {
        id: company.id,
        name: company.name,
        phoneNumber: company.phoneNumber,
        canManageIntegrations: canManage,
        tiktokAppId: company.tiktokAppId,
        tiktokApp: company.tiktokApp,
        tiktokAdvertiserId: company.tiktokAdvertiserId,
        tiktokEventSetId: company.tiktokEventSetId,
        tiktokEventSetName: company.tiktokEventSetName,
        tiktokOfflineEventSetId: company.tiktokOfflineEventSetId,
        tiktokSyncStatus: company.tiktokSyncStatus,
        tiktokSyncError: company.tiktokSyncError,
        tiktokLastSyncedAt: company.tiktokLastSyncedAt,
        hasAccessToken: !!company.tiktokAccessToken,
        tiktokAccessToken: maskSecret(company.tiktokAccessToken, canManage),
        hasEventsAccessToken: !!company.tiktokEventsAccessToken,
        tiktokEventsAccessToken: maskSecret(company.tiktokEventsAccessToken, canManage),
      });
    } catch (err) {
      next(err);
    }
  })
  .post(requireManageIntegrations, validate({ params: companyParamsSchema, body: updateTikTokCredentialsSchema }), async (req, res, next) => {
    try {
      const { id } = req.params;
      if (!canManageCompany(req.user, id)) {
        return next(new AppError('غير مسموح بإدارة شركة أخرى', 403));
      }

      const { advertiserId, accessToken, eventsAccessToken } = req.body;
      const result = await setupCompanyTikTokCTM(id, advertiserId, accessToken, undefined, eventsAccessToken);

      return successResponse(res, 200, 'تم ربط إعلانات تيك توك وتفعيل الـ Event Set بنجاح', result);
    } catch (err) {
      next(err);
    }
  })
  .patch(requireManageIntegrations, validate({ params: companyParamsSchema, body: patchTikTokEventsCredentialsSchema }), async (req, res, next) => {
    try {
      const { id } = req.params;
      if (!canManageCompany(req.user, id)) {
        return next(new AppError('غير مسموح بإدارة شركة أخرى', 403));
      }

      const rawEventsToken =
        req.body.eventsAccessToken !== undefined
          ? req.body.eventsAccessToken
          : req.body.tiktokEventsAccessToken;
      const rawEventSetId =
        req.body.eventSetId !== undefined
          ? req.body.eventSetId
          : req.body.tiktokEventSetId;
      const rawOfflineEventSetId =
        req.body.offlineEventSetId !== undefined
          ? req.body.offlineEventSetId
          : req.body.tiktokOfflineEventSetId;

      const updateData: Record<string, any> = {};
      if (rawEventsToken !== undefined) {
        updateData.tiktokEventsAccessToken = rawEventsToken;
        updateData.tiktokSyncError = null;
      }
      if (rawEventSetId !== undefined) {
        updateData.tiktokEventSetId = rawEventSetId;
        if (rawEventSetId) {
          updateData.tiktokSyncStatus = 'ACTIVE';
        }
        updateData.tiktokSyncError = null;
      }
      if (rawOfflineEventSetId !== undefined) {
        updateData.tiktokOfflineEventSetId = rawOfflineEventSetId;
        updateData.tiktokSyncError = null;
      }

      if (Object.keys(updateData).length === 0) {
        return next(new AppError('يرجى إرسال حقل واحد على الأقل للتحديث', 400));
      }

      const updated = await prisma.company.update({
        where: { id },
        data: updateData,
        select: {
          id: true,
          name: true,
          tiktokEventSetId: true,
          tiktokEventSetName: true,
          tiktokOfflineEventSetId: true,
          tiktokSyncStatus: true,
          tiktokSyncError: true,
          tiktokEventsAccessToken: true,
        },
      });

      const canManage = hasManageIntegrationsAccess(req.user);
      return successResponse(res, 200, 'تم تحديث بيانات TikTok Events API بنجاح', {
        id: updated.id,
        name: updated.name,
        tiktokEventSetId: updated.tiktokEventSetId,
        tiktokEventSetName: updated.tiktokEventSetName,
        tiktokOfflineEventSetId: updated.tiktokOfflineEventSetId,
        tiktokSyncStatus: updated.tiktokSyncStatus,
        tiktokSyncError: updated.tiktokSyncError,
        hasEventsAccessToken: !!updated.tiktokEventsAccessToken,
        tiktokEventsAccessToken: maskSecret(updated.tiktokEventsAccessToken, canManage),
      });
    } catch (err) {
      next(err);
    }
  })
  .delete(requireManageIntegrations, validate({ params: companyParamsSchema }), async (req, res, next) => {
    try {
      const { id } = req.params;
      if (!canManageCompany(req.user, id)) {
        return next(new AppError('غير مسموح بإدارة شركة أخرى', 403));
      }

      const result = await disconnectCompanyTikTokCTM(id);
      return successResponse(res, 200, 'تم إلغاء ربط إعلانات تيك توك بنجاح', result);
    } catch (err) {
      next(err);
    }
  });

// Company Profile & Integrations Hub Endpoints
router
  .route('/:id/profile')
  .get(authorize(Permissions.READ_COMPANIES), validate({ params: companyParamsSchema }), async (req, res, next) => {
    try {
      const { id } = req.params;
      if (!canManageCompany(req.user, id)) {
        return next(new AppError('غير مسموح بالوصول لبيانات شركة أخرى', 403));
      }

      const company = await prisma.company.findUnique({
        where: { id },
        include: {
          manager: {
            select: { id: true, name: true, email: true, jobTitle: true, profileImageUrl: true },
          },
          tiktokApp: {
            select: { id: true, name: true, appId: true, isActive: true, isDefault: true },
          },
          whatsappProfile: true,
          _count: {
            select: {
              employees: true,
              departments: true,
              customers: true,
              deals: true,
            },
          },
        },
      });

      if (!company) {
        return next(new AppError('الشركة غير موجودة', 404));
      }

      const canManageIntegrations = hasManageIntegrationsAccess(req.user);

      const profileResponse = {
        // Basic Info
        id: company.id,
        name: company.name,
        slug: company.slug,
        tradeName: company.tradeName,
        logoUrl: company.logoUrl,
        email: company.email,
        website: company.website,
        address: company.address,
        industry: company.industry,
        employeeCountRange: company.employeeCountRange,
        additionalPhones: company.additionalPhones || [],
        phoneNumber: company.phoneNumber,
        createdAt: company.createdAt,
        updatedAt: company.updatedAt,
        manager: company.manager,
        canManageIntegrations,

        // Real-time Organization Statistics
        stats: {
          activeUsersCount: company._count.employees,
          departmentsCount: company._count.departments,
          customersCount: company._count.customers,
          dealsCount: company._count.deals,
        },

        // Integrations Overview (Tokens masked based on permission)
        integrations: {
          whatsapp: {
            configured: !!(company.whatsappToken && company.phoneNumberId),
            phoneNumber: company.phoneNumber,
            phoneNumberId: company.phoneNumberId,
            hasWhatsappToken: !!company.whatsappToken,
            whatsappToken: maskSecret(company.whatsappToken, canManageIntegrations),
            profile: company.whatsappProfile,
          },
          meta: {
            // نفس الشروط اللي بيطلبها مُرسل الأحداث بالظبط (dataset + conversions token + WABA)
            configured: !!(
              company.metaDatasetId &&
              company.metaConversionsAccessToken &&
              company.whatsappBusinessAccountId
            ),
            metaDatasetId: company.metaDatasetId,
            metaPageId: company.metaPageId,
            metaTestEventCode: company.metaTestEventCode,
            metaLastEventAt: company.metaLastEventAt,
            metaLastError: company.metaLastError,
            hasAdsAccessToken: !!company.metaAdsAccessToken,
            metaAdsAccessToken: maskSecret(company.metaAdsAccessToken, canManageIntegrations),
            hasConversionsAccessToken: !!company.metaConversionsAccessToken,
            metaConversionsAccessToken: maskSecret(company.metaConversionsAccessToken, canManageIntegrations),
            instagramAccountId: company.instagramAccountId,
            hasInstagramAccessToken: !!company.instagramAccessToken,
            instagramAccessToken: maskSecret(company.instagramAccessToken, canManageIntegrations),
            hasMetaAppSecret: !!company.metaAppSecret,
            metaAppSecret: maskSecret(company.metaAppSecret, canManageIntegrations),
          },
          tiktok: {
            configured: company.tiktokSyncStatus === 'ACTIVE',
            tiktokAppId: company.tiktokAppId,
            tiktokApp: company.tiktokApp,
            advertiserId: company.tiktokAdvertiserId,
            eventSetId: company.tiktokEventSetId,
            eventSetName: company.tiktokEventSetName,
            offlineEventSetId: company.tiktokOfflineEventSetId,
            syncStatus: company.tiktokSyncStatus,
            syncError: company.tiktokSyncError,
            lastSyncedAt: company.tiktokLastSyncedAt,
            hasAccessToken: !!company.tiktokAccessToken,
            tiktokAccessToken: maskSecret(company.tiktokAccessToken, canManageIntegrations),
            hasEventsAccessToken: !!company.tiktokEventsAccessToken,
            tiktokEventsAccessToken: maskSecret(company.tiktokEventsAccessToken, canManageIntegrations),
          },
        },
      };

      return successResponse(res, 200, undefined, profileResponse);
    } catch (err) {
      next(err);
    }
  })
  .patch(authorize(Permissions.UPDATE_COMPANY), validate({ params: companyParamsSchema, body: updateCompanyProfileSchema }), async (req, res, next) => {
    try {
      const { id } = req.params;
      if (!canManageCompany(req.user, id)) {
        return next(new AppError('غير مسموح بتعديل بيانات شركة أخرى', 403));
      }

      const existing = await prisma.company.findUnique({ where: { id } });
      if (!existing) {
        return next(new AppError('الشركة غير موجودة', 404));
      }

      const {
        name,
        slug,
        tradeName,
        email,
        website,
        address,
        industry,
        employeeCountRange,
        additionalPhones,
        phoneNumber,
        logoUrl,
      } = req.body;

      if (name && name !== existing.name) {
        const dup = await prisma.company.findFirst({ where: { name, NOT: { id } } });
        if (dup) {
          return next(new AppError('اسم الشركة موجود بالفعل', 400));
        }
      }

      if (slug && slug !== existing.slug) {
        const dupSlug = await prisma.company.findFirst({ where: { slug, NOT: { id } } });
        if (dupSlug) {
          return next(new AppError('الـ slug مستخدم بالفعل', 400));
        }
      }

      if (phoneNumber && phoneNumber !== existing.phoneNumber) {
        const dupPhone = await prisma.company.findFirst({ where: { phoneNumber, NOT: { id } } });
        if (dupPhone) {
          return next(new AppError('رقم الهاتف الأساسي مسجل لشركة أخرى', 400));
        }
      }

      const dataToUpdate: any = {};
      if (name !== undefined) dataToUpdate.name = name;
      if (slug !== undefined) dataToUpdate.slug = slug;
      if (tradeName !== undefined) dataToUpdate.tradeName = tradeName;
      if (email !== undefined) dataToUpdate.email = email;
      if (website !== undefined) dataToUpdate.website = website;
      if (address !== undefined) dataToUpdate.address = address;
      if (industry !== undefined) dataToUpdate.industry = industry;
      if (employeeCountRange !== undefined) dataToUpdate.employeeCountRange = employeeCountRange;
      if (additionalPhones !== undefined) dataToUpdate.additionalPhones = additionalPhones;
      if (phoneNumber !== undefined) dataToUpdate.phoneNumber = phoneNumber;
      if (logoUrl !== undefined) dataToUpdate.logoUrl = logoUrl;

      const updated = await prisma.company.update({
        where: { id },
        data: dataToUpdate,
        omit: companyOmit,
      });

      return successResponse(res, 200, 'تم تحديث بروفايل الشركة بنجاح', updated);
    } catch (err) {
      next(err);
    }
  });

router
  .route('/:id/logo')
  .post(authorize(Permissions.UPDATE_COMPANY), validate({ params: companyParamsSchema }), upload.single('logo'), async (req, res, next) => {
    try {
      const { id } = req.params;
      if (!canManageCompany(req.user, id)) {
        return next(new AppError('غير مسموح بتعديل لوجو شركة أخرى', 403));
      }

      if (!req.file) {
        return next(new AppError('يرجى اختيار ملف الصورة (logo)', 400));
      }

      const logoUrl = await uploadToS3(req.file.buffer, req.file.originalname, req.file.mimetype);

      const updated = await prisma.company.update({
        where: { id },
        data: { logoUrl },
        select: { id: true, name: true, logoUrl: true },
      });

      return successResponse(res, 200, 'تم تحديث لوجو الشركة بنجاح', updated);
    } catch (err) {
      next(err);
    }
  });

const welcomeMessageSelect = {
  id: true,
  name: true,
  welcomeMessageEnabled: true,
  welcomeMessageText: true,
} as const;

const toWelcomeMessageResponse = (c: {
  id: string;
  name: string;
  welcomeMessageEnabled: boolean;
  welcomeMessageText: string | null;
}) => ({
  companyId: c.id,
  companyName: c.name,
  enabled: c.welcomeMessageEnabled,
  message: c.welcomeMessageText,
  defaultMessage: DEFAULT_WELCOME_MESSAGE,
});

// GET/PATCH /api/companies/:id/welcome-message
router
  .route('/:id/welcome-message')
  .get(
    requireManageWelcomeMessage,
    validate({ params: companyParamsSchema }),
    async (req, res, next) => {
      try {
        const { id } = req.params;
        if (!canManageCompany(req.user, id)) {
          return next(new AppError('غير مسموح بالوصول لإعدادات شركة أخرى', 403));
        }

        const company = await prisma.company.findUnique({
          where: { id },
          select: welcomeMessageSelect,
        });
        if (!company) {
          return next(new AppError('الشركة غير موجودة', 404));
        }

        return successResponse(
          res,
          200,
          'تم جلب إعدادات الرسالة الترحيبية بنجاح',
          toWelcomeMessageResponse(company),
        );
      } catch (err) {
        next(err);
      }
    },
  )
  .patch(
    requireManageWelcomeMessage,
    validate({ params: companyParamsSchema, body: updateWelcomeMessageSchema }),
    async (req, res, next) => {
      try {
        const { id } = req.params;
        if (!canManageCompany(req.user, id)) {
          return next(new AppError('غير مسموح بتعديل إعدادات شركة أخرى', 403));
        }

        const existing = await prisma.company.findUnique({
          where: { id },
          select: welcomeMessageSelect,
        });
        if (!existing) {
          return next(new AppError('الشركة غير موجودة', 404));
        }

        const { enabled, message } = req.body as {
          enabled?: boolean;
          message?: string | null;
        };

        const nextEnabled =
          enabled !== undefined ? enabled : existing.welcomeMessageEnabled;
        const normalizedMessage =
          message === undefined
            ? existing.welcomeMessageText
            : message === null || message.trim() === ''
              ? null
              : message.trim();

        if (nextEnabled && !normalizedMessage) {
          return next(
            new AppError('يجب إدخال نص الرسالة الترحيبية قبل تفعيلها', 400),
          );
        }

        const dataToUpdate: {
          welcomeMessageEnabled?: boolean;
          welcomeMessageText?: string | null;
        } = {};
        if (enabled !== undefined) dataToUpdate.welcomeMessageEnabled = enabled;
        if (message !== undefined) dataToUpdate.welcomeMessageText = normalizedMessage;

        const updated = await prisma.company.update({
          where: { id },
          data: dataToUpdate,
          select: welcomeMessageSelect,
        });

        return successResponse(
          res,
          200,
          'تم تحديث إعدادات الرسالة الترحيبية بنجاح',
          toWelcomeMessageResponse(updated),
        );
      } catch (err) {
        next(err);
      }
    },
  );

const requireWorkingHoursRead = (req: any, _res: any, next: any) => {
  const role = req.user?.role;
  if (
    role?.name === Roles.ADMIN ||
    role?.permissions?.includes(Permissions.READ_COMPANIES) ||
    role?.permissions?.includes(Permissions.MANAGE_DISTRIBUTION_SETTINGS)
  ) {
    return next();
  }
  return next(new AppError('ممنوع: صلاحيات غير كافية', 403));
};

const requireWorkingHoursManage = (req: any, _res: any, next: any) => {
  const role = req.user?.role;
  if (
    role?.name === Roles.ADMIN ||
    role?.permissions?.includes(Permissions.UPDATE_COMPANY) ||
    role?.permissions?.includes(Permissions.MANAGE_DISTRIBUTION_SETTINGS)
  ) {
    return next();
  }
  return next(new AppError('ممنوع: ليس لديك صلاحية تعديل مواعيد العمل', 403));
};

const handleUpdateWorkingHours = async (req: any, res: any, next: any) => {
  try {
    const { id } = req.params;
    if (!canManageCompany(req.user, id)) {
      return next(new AppError('غير مسموح بتعديل مواعيد عمل شركة أخرى', 403));
    }

    const company = await prisma.company.findUnique({
      where: { id },
      select: { id: true, name: true, timezone: true },
    });
    if (!company) {
      return next(new AppError('الشركة غير موجودة', 404));
    }

    const { timezone, days } = req.body as {
      timezone?: string;
      days: Array<{
        dayOfWeek: number;
        isWorkingDay: boolean;
        startTime: string;
        endTime: string;
      }>;
    };

    if (timezone !== undefined && !isValidTimezone(timezone)) {
      return next(new AppError('المنطقة الزمنية غير صالحة (مثال: Africa/Cairo)', 400));
    }

    const result = await prisma.$transaction(async (tx) => {
      const updatedCompany = timezone !== undefined
        ? await tx.company.update({
            where: { id },
            data: { timezone },
            select: { id: true, name: true, timezone: true },
          })
        : company;

      for (const day of days) {
        await tx.companyWorkingHours.upsert({
          where: {
            companyId_dayOfWeek: {
              companyId: id,
              dayOfWeek: day.dayOfWeek,
            },
          },
          create: {
            companyId: id,
            dayOfWeek: day.dayOfWeek,
            isWorkingDay: day.isWorkingDay,
            startTime: day.startTime,
            endTime: day.endTime,
          },
          update: {
            isWorkingDay: day.isWorkingDay,
            startTime: day.startTime,
            endTime: day.endTime,
          },
        });
      }

      const workingHours = await tx.companyWorkingHours.findMany({
        where: { companyId: id },
        orderBy: { dayOfWeek: 'asc' },
      });

      return { company: updatedCompany, workingHours };
    });

    if (process.env.NODE_ENV !== 'test') {
      void import('../requests/request.services.js')
        .then(({ drainRequestQueue }) => drainRequestQueue(id))
        .catch((err) => {
          console.error('[Working hours] Failed to drain request queue after update:', err);
        });
    }

    return successResponse(res, 200, 'تم تحديث مواعيد العمل بنجاح', {
      companyId: result.company.id,
      companyName: result.company.name,
      timezone: result.company.timezone || DEFAULT_COMPANY_TIMEZONE,
      days: result.workingHours,
    });
  } catch (err) {
    next(err);
  }
};

// GET/PUT/PATCH /api/companies/:id/working-hours
router
  .route('/:id/working-hours')
  .get(
    requireWorkingHoursRead,
    validate({ params: companyParamsSchema }),
    async (req, res, next) => {
      try {
        const { id } = req.params;
        if (!canManageCompany(req.user, id)) {
          return next(new AppError('غير مسموح بالوصول لمواعيد عمل شركة أخرى', 403));
        }

        const company = await prisma.company.findUnique({
          where: { id },
          select: {
            id: true,
            name: true,
            timezone: true,
            workingHours: {
              orderBy: { dayOfWeek: 'asc' },
            },
          },
        });
        if (!company) {
          return next(new AppError('الشركة غير موجودة', 404));
        }

        return successResponse(res, 200, 'تم جلب مواعيد العمل بنجاح', {
          companyId: company.id,
          companyName: company.name,
          timezone: company.timezone || DEFAULT_COMPANY_TIMEZONE,
          days: company.workingHours,
        });
      } catch (err) {
        next(err);
      }
    },
  )
  .put(
    requireWorkingHoursManage,
    validate({ params: companyParamsSchema, body: updateCompanyWorkingHoursSchema }),
    handleUpdateWorkingHours,
  )
  .patch(
    requireWorkingHoursManage,
    validate({ params: companyParamsSchema, body: updateCompanyWorkingHoursSchema }),
    handleUpdateWorkingHours,
  );

const requireCompanyPbxAccess: express.RequestHandler = (req, _res, next) =>
  canManagePbx(req.user!) ? next() : next(new AppError('ممنوع: صلاحيات غير كافية', 403));

async function ensureCompanyPbxAccess(req: express.Request) {
  const id = req.params.id as string;
  if (!canManageCompany(req.user, id)) {
    throw new AppError('غير مسموح بالوصول لإعدادات سنترال شركة أخرى', 403);
  }
  const company = await prisma.company.findUnique({ where: { id }, select: { id: true } });
  if (!company) {
    throw new AppError('الشركة غير موجودة', 404);
  }
  return id;
}

router
  .route('/:id/pbx-config')
  .get(
    requireCompanyPbxAccess,
    validate({ params: companyParamsSchema }),
    async (req, res, next) => {
      try {
        const companyId = await ensureCompanyPbxAccess(req);
        const cfg = await getCompanyPbxConfig(companyId);
        return successResponse(res, 200, 'تم', cfg);
      } catch (err) {
        next(err);
      }
    },
  )
  .put(
    requireCompanyPbxAccess,
    validate({ params: companyParamsSchema }),
    async (req, res, next) => {
      try {
        const companyId = await ensureCompanyPbxAccess(req);
        await upsertCompanyPbxConfig(companyId, req.body);
        return successResponse(res, 200, 'تم حفظ إعدادات السنترال', null);
      } catch (err) {
        next(err);
      }
    },
  );

router.post(
  '/:id/pbx-config/test',
  requireCompanyPbxAccess,
  validate({ params: companyParamsSchema }),
  async (req, res, next) => {
    try {
      const companyId = await ensureCompanyPbxAccess(req);
      await testCompanyPbxConfig(companyId);
      return successResponse(res, 200, 'الاتصال بالسنترال ناجح', null);
    } catch (err) {
      next(err);
    }
  },
);

export default router;
