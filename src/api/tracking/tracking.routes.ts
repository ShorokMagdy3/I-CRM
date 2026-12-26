import express, { type Request as ExpressRequest } from "express";
import { prisma } from "../../lib/prisma.js";
import { protect } from "../../middlewares/protectRoutes.js";
import { validate } from "../../middlewares/validate.js";
import { Permissions } from "../../constants/permissions.js";
import { Roles } from "../../constants/roles.js";
import { AppError } from "../../utils/appError.js";
import { successResponse } from "../../utils/responseHandler.js";
import { getUserCompanyId } from "../customers/customers.routes.js";
import {
  generateShortToken,
  invalidateCompanyAttributionRulesCache,
} from "../../services/attribution/attribution.service.js";
import {
  companyQuerySchema,
  createAttributionRuleSchema,
  createTrackingLinkSchema,
  idParamSchema,
  updateAttributionRuleSchema,
  updateTrackingLinkSchema,
} from "./tracking.schema.js";

const router = express.Router();
router.use(protect);

function requireAttributionManage(
  req: ExpressRequest,
  _res: express.Response,
  next: express.NextFunction,
) {
  const role = req.user?.role;
  if (
    role?.name === Roles.ADMIN ||
    role?.permissions?.includes(Permissions.MANAGE_INTEGRATIONS) ||
    role?.permissions?.includes(Permissions.MANAGE_META_ADS)
  ) {
    return next();
  }
  return next(new AppError("ممنوع: لا تملك صلاحية إدارة إعدادات التتبع", 403));
}

function requireAttributionRead(
  req: ExpressRequest,
  _res: express.Response,
  next: express.NextFunction,
) {
  const role = req.user?.role;
  if (
    role?.name === Roles.ADMIN ||
    role?.permissions?.includes(Permissions.MANAGE_INTEGRATIONS) ||
    role?.permissions?.includes(Permissions.MANAGE_META_ADS) ||
    role?.permissions?.includes(Permissions.READ_TIKTOK)
  ) {
    return next();
  }
  return next(new AppError("ممنوع: لا تملك صلاحية عرض إعدادات التتبع", 403));
}

async function resolveCompanyId(req: ExpressRequest): Promise<string> {
  const requested = (req.query.companyId ?? req.body?.companyId) as string | undefined;
  const user = req.user!;

  if (user.role?.name === Roles.ADMIN) {
    if (!requested) {
      const own = await getUserCompanyId(user);
      if (own) return own;
      throw new AppError("يجب تحديد معرف الشركة (companyId)", 400);
    }
    const company = await prisma.company.findUnique({
      where: { id: requested },
      select: { id: true },
    });
    if (!company) throw new AppError("الشركة غير موجودة", 404);
    return requested;
  }

  const ownCompanyId = await getUserCompanyId(user);
  if (!ownCompanyId) {
    throw new AppError("المستخدم غير مرتبط بشركة", 400);
  }
  if (requested && requested !== ownCompanyId) {
    throw new AppError("غير مسموح بالوصول لبيانات شركة أخرى", 403);
  }
  return ownCompanyId;
}

function buildPublicTrackingUrl(req: ExpressRequest, slug: string): string {
  const proto = (req.headers["x-forwarded-proto"] as string)?.split(",")[0]?.trim() || req.protocol || "https";
  const host = (req.headers["x-forwarded-host"] as string)?.split(",")[0]?.trim() || req.get("host") || "api.ichatey.com";
  return `${proto}://${host}/r/${slug}`;
}

// ==================== Attribution Rules ====================

router.get(
  "/rules",
  requireAttributionRead,
  validate({ query: companyQuerySchema }),
  async (req, res, next) => {
    try {
      const companyId = await resolveCompanyId(req);
      const rules = await prisma.attributionRule.findMany({
        where: { companyId },
        orderBy: [{ priority: "desc" }, { createdAt: "desc" }],
      });
      return successResponse(res, 200, "تم جلب قواعد تتبع الحملات بنجاح", rules);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/rules",
  requireAttributionManage,
  validate({ body: createAttributionRuleSchema }),
  async (req, res, next) => {
    try {
      const companyId = await resolveCompanyId(req);
      const {
        name,
        channel,
        matchType,
        matchPattern,
        campaignId,
        campaignName,
        adId,
        isActive,
        priority,
      } = req.body;

      if (matchType === "REGEX") {
        try {
          new RegExp(matchPattern, "i");
        } catch {
          throw new AppError("صيغة التعبير النمطي (REGEX) غير صالحة", 400);
        }
      }

      const rule = await prisma.attributionRule.create({
        data: {
          companyId,
          name,
          channel,
          matchType,
          matchPattern,
          campaignId: campaignId ?? null,
          campaignName: campaignName ?? null,
          adId: adId ?? null,
          isActive,
          priority,
        },
      });

      invalidateCompanyAttributionRulesCache(companyId);
      return successResponse(res, 201, "تم إنشاء قاعدة التتبع بنجاح", rule);
    } catch (err) {
      next(err);
    }
  },
);

router.patch(
  "/rules/:id",
  requireAttributionManage,
  validate({ params: idParamSchema, body: updateAttributionRuleSchema }),
  async (req, res, next) => {
    try {
      const existing = await prisma.attributionRule.findUnique({
        where: { id: req.params.id! },
      });
      if (!existing) throw new AppError("قاعدة التتبع غير موجودة", 404);

      if (req.user!.role?.name !== Roles.ADMIN) {
        const ownCompanyId = await getUserCompanyId(req.user!);
        if (existing.companyId !== ownCompanyId) {
          throw new AppError("غير مسموح بتعديل قاعدة تتبع لشركة أخرى", 403);
        }
      }

      const nextMatchType = req.body.matchType ?? existing.matchType;
      const nextPattern = req.body.matchPattern ?? existing.matchPattern;
      if (nextMatchType === "REGEX") {
        try {
          new RegExp(nextPattern, "i");
        } catch {
          throw new AppError("صيغة التعبير النمطي (REGEX) غير صالحة", 400);
        }
      }

      const updated = await prisma.attributionRule.update({
        where: { id: existing.id },
        data: req.body,
      });

      invalidateCompanyAttributionRulesCache(existing.companyId);
      return successResponse(res, 200, "تم تحديث قاعدة التتبع بنجاح", updated);
    } catch (err) {
      next(err);
    }
  },
);

router.delete(
  "/rules/:id",
  requireAttributionManage,
  validate({ params: idParamSchema }),
  async (req, res, next) => {
    try {
      const existing = await prisma.attributionRule.findUnique({
        where: { id: req.params.id! },
      });
      if (!existing) throw new AppError("قاعدة التتبع غير موجودة", 404);

      if (req.user!.role?.name !== Roles.ADMIN) {
        const ownCompanyId = await getUserCompanyId(req.user!);
        if (existing.companyId !== ownCompanyId) {
          throw new AppError("غير مسموح بحذف قاعدة تتبع لشركة أخرى", 403);
        }
      }

      await prisma.attributionRule.delete({ where: { id: existing.id } });
      invalidateCompanyAttributionRulesCache(existing.companyId);
      return successResponse(res, 200, "تم حذف قاعدة التتبع بنجاح");
    } catch (err) {
      next(err);
    }
  },
);

// ==================== Tracking Links ====================

router.get(
  "/links",
  requireAttributionRead,
  validate({ query: companyQuerySchema }),
  async (req, res, next) => {
    try {
      const companyId = await resolveCompanyId(req);
      const links = await prisma.trackingLink.findMany({
        where: { companyId },
        orderBy: { createdAt: "desc" },
      });

      const data = links.map((link) => ({
        ...link,
        trackingUrl: buildPublicTrackingUrl(req, link.slug),
      }));

      return successResponse(res, 200, "تم جلب روابط التتبع بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

router.post(
  "/links",
  requireAttributionManage,
  validate({ body: createTrackingLinkSchema }),
  async (req, res, next) => {
    try {
      const companyId = await resolveCompanyId(req);
      const {
        name,
        slug: requestedSlug,
        channel,
        campaignId,
        campaignName,
        adId,
        prefilledMessage,
        hideTrackingCode,
        isActive,
      } = req.body;

      const slug = requestedSlug || `${channel.toLowerCase().slice(0, 4)}-${generateShortToken(6)}`;

      const duplicate = await prisma.trackingLink.findUnique({
        where: { slug },
        select: { id: true },
      });
      if (duplicate) {
        throw new AppError("هذا الرابط (slug) مستخدم بالفعل، يرجى اختيار اسم آخر", 409);
      }

      const link = await prisma.trackingLink.create({
        data: {
          companyId,
          slug,
          name,
          channel,
          campaignId: campaignId ?? null,
          campaignName: campaignName ?? null,
          adId: adId ?? null,
          prefilledMessage: prefilledMessage ?? null,
          hideTrackingCode,
          isActive,
        },
      });

      return successResponse(res, 201, "تم إنشاء رابط التتبع بنجاح", {
        ...link,
        trackingUrl: buildPublicTrackingUrl(req, link.slug),
      });
    } catch (err) {
      next(err);
    }
  },
);

router.patch(
  "/links/:id",
  requireAttributionManage,
  validate({ params: idParamSchema, body: updateTrackingLinkSchema }),
  async (req, res, next) => {
    try {
      const existing = await prisma.trackingLink.findUnique({
        where: { id: req.params.id! },
      });
      if (!existing) throw new AppError("رابط التتبع غير موجود", 404);

      if (req.user!.role?.name !== Roles.ADMIN) {
        const ownCompanyId = await getUserCompanyId(req.user!);
        if (existing.companyId !== ownCompanyId) {
          throw new AppError("غير مسموح بتعديل رابط تتبع لشركة أخرى", 403);
        }
      }

      const updated = await prisma.trackingLink.update({
        where: { id: existing.id },
        data: req.body,
      });

      return successResponse(res, 200, "تم تحديث رابط التتبع بنجاح", {
        ...updated,
        trackingUrl: buildPublicTrackingUrl(req, updated.slug),
      });
    } catch (err) {
      next(err);
    }
  },
);

router.delete(
  "/links/:id",
  requireAttributionManage,
  validate({ params: idParamSchema }),
  async (req, res, next) => {
    try {
      const existing = await prisma.trackingLink.findUnique({
        where: { id: req.params.id! },
      });
      if (!existing) throw new AppError("رابط التتبع غير موجود", 404);

      if (req.user!.role?.name !== Roles.ADMIN) {
        const ownCompanyId = await getUserCompanyId(req.user!);
        if (existing.companyId !== ownCompanyId) {
          throw new AppError("غير مسموح بحذف رابط تتبع لشركة أخرى", 403);
        }
      }

      await prisma.trackingLink.delete({ where: { id: existing.id } });
      return successResponse(res, 200, "تم حذف رابط التتبع بنجاح");
    } catch (err) {
      next(err);
    }
  },
);

export default router;
