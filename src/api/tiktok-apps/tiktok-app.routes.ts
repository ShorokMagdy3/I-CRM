import express from "express";
import { prisma } from "../../lib/prisma.js";
import { protect, authorize } from "../../middlewares/protectRoutes.js";
import { validate } from "../../middlewares/validate.js";
import { Permissions } from "../../constants/permissions.js";
import { AppError } from "../../utils/appError.js";
import { successResponse } from "../../utils/responseHandler.js";
import {
  tikTokAppParamsSchema,
  createTikTokAppSchema,
  updateTikTokAppSchema,
} from "./tiktok-app.schema.js";

const router = express.Router();

const FULL_SECRET_MASK = "••••••••";

function maskSecret(value: string | null | undefined): string | null {
  if (!value) return null;
  if (value.length <= 8) return FULL_SECRET_MASK;
  return `${value.slice(0, 4)}••••••${value.slice(-4)}`;
}

function isMaskedPlaceholder(value: unknown): boolean {
  return typeof value === "string" && value.includes("••••");
}

function serializeTikTokApp(app: any) {
  return {
    id: app.id,
    name: app.name,
    appId: app.appId,
    appSecret: maskSecret(app.appSecret),
    hasAppSecret: Boolean(app.appSecret),
    redirectUri: app.redirectUri,
    isActive: app.isActive,
    isDefault: app.isDefault,
    companiesCount: app._count?.companies ?? 0,
    createdAt: app.createdAt,
    updatedAt: app.updatedAt,
  };
}

router.use(protect, authorize(Permissions.MANAGE_TIKTOK_APPS));

router
  .route("/")
  .get(async (_req, res, next) => {
    try {
      const apps = await prisma.tikTokApp.findMany({
        orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
        include: {
          _count: { select: { companies: true } },
        },
      });

      return successResponse(res, 200, undefined, apps.map(serializeTikTokApp));
    } catch (err) {
      next(err);
    }
  })
  .post(validate({ body: createTikTokAppSchema }), async (req, res, next) => {
    try {
      const { name, appId, appSecret, redirectUri, isActive, isDefault } = req.body;

      const normalizedRedirectUri =
        redirectUri && redirectUri.trim() !== "" ? redirectUri.trim() : null;

      if (isDefault && isActive === false) {
        return next(new AppError("لا يمكن تعيين تطبيق غير مفعّل كتطبيق افتراضي", 400));
      }

      const existing = await prisma.tikTokApp.findFirst({
        where: { OR: [{ name }, { appId }] },
        select: { name: true, appId: true },
      });

      if (existing) {
        if (existing.name === name) {
          return next(new AppError("يوجد تطبيق تيك توك بنفس الاسم بالفعل", 409));
        }
        return next(new AppError("يوجد تطبيق تيك توك بنفس الـ App ID بالفعل", 409));
      }

      const created = await prisma.$transaction(async (tx) => {
        if (isDefault) {
          await tx.tikTokApp.updateMany({
            where: { isDefault: true },
            data: { isDefault: false },
          });
        }

        return tx.tikTokApp.create({
          data: {
            name,
            appId,
            appSecret,
            redirectUri: normalizedRedirectUri,
            isActive: isDefault ? true : (isActive ?? true),
            isDefault: Boolean(isDefault),
          },
          include: {
            _count: { select: { companies: true } },
          },
        });
      });

      return successResponse(
        res,
        201,
        "تم إضافة تطبيق تيك توك بنجاح",
        serializeTikTokApp(created)
      );
    } catch (err) {
      next(err);
    }
  });

router
  .route("/:id")
  .get(validate({ params: tikTokAppParamsSchema }), async (req, res, next) => {
    try {
      const { id } = req.params;
      const app = await prisma.tikTokApp.findUnique({
        where: { id },
        include: {
          _count: { select: { companies: true } },
        },
      });

      if (!app) {
        return next(new AppError("تطبيق تيك توك غير موجود", 404));
      }

      return successResponse(res, 200, undefined, serializeTikTokApp(app));
    } catch (err) {
      next(err);
    }
  })
  .patch(
    validate({ params: tikTokAppParamsSchema, body: updateTikTokAppSchema }),
    async (req, res, next) => {
      try {
        const { id } = req.params;
        const { name, appId, appSecret, redirectUri, isActive, isDefault } = req.body;

        const existing = await prisma.tikTokApp.findUnique({ where: { id } });
        if (!existing) {
          return next(new AppError("تطبيق تيك توك غير موجود", 404));
        }

        const nextIsActive = isActive !== undefined ? isActive : existing.isActive;
        const nextIsDefault = isDefault !== undefined ? isDefault : existing.isDefault;

        if (nextIsDefault && !nextIsActive) {
          return next(new AppError("لا يمكن تعطيل التطبيق الافتراضي أو تعيين تطبيق غير مفعّل كافتراضي", 400));
        }

        if (name !== undefined || appId !== undefined) {
          const conflictConditions: any[] = [];
          if (name !== undefined) conflictConditions.push({ name });
          if (appId !== undefined) conflictConditions.push({ appId });

          const conflict = await prisma.tikTokApp.findFirst({
            where: {
              id: { not: id },
              OR: conflictConditions,
            },
            select: { name: true, appId: true },
          });

          if (conflict) {
            if (name !== undefined && conflict.name === name) {
              return next(new AppError("يوجد تطبيق تيك توك بنفس الاسم بالفعل", 409));
            }
            return next(new AppError("يوجد تطبيق تيك توك بنفس الـ App ID بالفعل", 409));
          }
        }

        const updateData: any = {};
        if (name !== undefined) updateData.name = name;
        if (appId !== undefined) updateData.appId = appId;
        if (appSecret !== undefined && !isMaskedPlaceholder(appSecret)) {
          updateData.appSecret = appSecret;
        }
        if (redirectUri !== undefined) {
          updateData.redirectUri =
            redirectUri && redirectUri.trim() !== "" ? redirectUri.trim() : null;
        }
        if (isActive !== undefined) updateData.isActive = isActive;
        if (isDefault !== undefined) updateData.isDefault = isDefault;

        const updated = await prisma.$transaction(async (tx) => {
          if (isDefault === true) {
            await tx.tikTokApp.updateMany({
              where: { id: { not: id }, isDefault: true },
              data: { isDefault: false },
            });
          }

          return tx.tikTokApp.update({
            where: { id },
            data: updateData,
            include: {
              _count: { select: { companies: true } },
            },
          });
        });

        return successResponse(
          res,
          200,
          "تم تحديث تطبيق تيك توك بنجاح",
          serializeTikTokApp(updated)
        );
      } catch (err) {
        next(err);
      }
    }
  )
  .delete(validate({ params: tikTokAppParamsSchema }), async (req, res, next) => {
    try {
      const { id } = req.params;
      const existing = await prisma.tikTokApp.findUnique({
        where: { id },
        include: {
          _count: { select: { companies: true } },
        },
      });

      if (!existing) {
        return next(new AppError("تطبيق تيك توك غير موجود", 404));
      }

      if (existing._count.companies > 0) {
        return next(
          new AppError(
            `لا يمكن حذف هذا التطبيق لأنه مرتبط بـ ${existing._count.companies} شركة حالياً. يمكنك تعطيله أو نقل الشركات لتطبيق آخر أولاً.`,
            400
          )
        );
      }

      await prisma.tikTokApp.delete({ where: { id } });
      return successResponse(res, 200, "تم حذف تطبيق تيك توك بنجاح", { id });
    } catch (err) {
      next(err);
    }
  });

export default router;
