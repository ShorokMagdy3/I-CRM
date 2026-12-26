import express from "express";
import { z } from "zod";
import { prisma } from "../../lib/prisma.js";
import { protect } from "../../middlewares/protectRoutes.js";
import { validate } from "../../middlewares/validate.js";
import { successResponse } from "../../utils/responseHandler.js";
import { AppError } from "../../utils/appError.js";

const registerDeviceTokenSchema = z.object({
  token: z.string().trim().min(10, "رمز الجهاز غير صالح").max(4096),
  // ios_voip = PushKit token (incoming-call ringing on iOS), sent directly via APNs
  platform: z.enum(["android", "ios", "ios_voip", "web"]).default("android"),
});

const unregisterDeviceTokenSchema = z.object({
  token: z.string().trim().min(10, "رمز الجهاز غير صالح").max(4096),
});

const router = express.Router();

router.use(protect);

/**
 * GET /api/notifications
 * Get notifications for current user with unread count
 */
router.get("/", async (req, res, next) => {
  try {
    const userId = req.user!.id;
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));
    const skip = (page - 1) * limit;

    const [notifications, total, unreadCount] = await Promise.all([
      prisma.notification.findMany({
        where: { userId },
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
      }),
      prisma.notification.count({ where: { userId } }),
      prisma.notification.count({ where: { userId, isRead: false } }),
    ]);

    return successResponse(res, 200, "تم جلب الإشعارات بنجاح", {
      notifications,
      total,
      unreadCount,
      page,
      totalPages: Math.ceil(total / limit),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * PUT /api/notifications/read-all
 * Mark all notifications as read for current user
 */
router.put("/read-all", async (req, res, next) => {
  try {
    const userId = req.user!.id;
    await prisma.notification.updateMany({
      where: { userId, isRead: false },
      data: { isRead: true },
    });

    return successResponse(res, 200, "تم تعليم جميع الإشعارات كمقروءة", null);
  } catch (err) {
    next(err);
  }
});

/**
 * PUT /api/notifications/:id/read
 * Mark a single notification as read
 */
router.put("/:id/read", async (req, res, next) => {
  try {
    const { id } = req.params;
    const userId = req.user!.id;

    const notification = await prisma.notification.findUnique({ where: { id } });
    if (!notification || notification.userId !== userId) {
      return next(new AppError("الإشعار غير موجود", 404));
    }

    const updated = await prisma.notification.update({
      where: { id },
      data: { isRead: true },
    });

    return successResponse(res, 200, "تم تعليم الإشعار كمقروء", updated);
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/notifications/device-token
 * Register or reassign an FCM device token for the authenticated user
 */
router.post(
  "/device-token",
  validate({ body: registerDeviceTokenSchema }),
  async (req, res, next) => {
    try {
      const userId = req.user!.id;
      const sessionId = (req as typeof req & { sessionId?: string }).sessionId ?? null;
      const { token, platform } = req.body as z.infer<typeof registerDeviceTokenSchema>;

      const device = await prisma.deviceToken.upsert({
        where: { token },
        create: { userId, token, platform, sessionId },
        update: { userId, platform, sessionId },
        select: { id: true, userId: true, token: true, platform: true, sessionId: true, updatedAt: true },
      });

      return successResponse(res, 200, "تم تسجيل جهاز الإشعارات بنجاح", device);
    } catch (err) {
      next(err);
    }
  },
);

/**
 * DELETE /api/notifications/device-token
 * Unregister an FCM device token on logout
 */
router.delete(
  "/device-token",
  validate({ body: unregisterDeviceTokenSchema }),
  async (req, res, next) => {
    try {
      const userId = req.user!.id;
      const { token } = req.body as z.infer<typeof unregisterDeviceTokenSchema>;

      await prisma.deviceToken.deleteMany({
        where: { userId, token },
      });

      return successResponse(res, 200, "تم إلغاء تسجيل جهاز الإشعارات بنجاح", null);
    } catch (err) {
      next(err);
    }
  },
);

export default router;
