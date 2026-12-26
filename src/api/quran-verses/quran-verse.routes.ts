import express, { type Request } from "express";
import { protect, restrictTo } from "../../middlewares/protectRoutes.js";
import { Roles } from "../../constants/roles.js";
import { validate } from "../../middlewares/validate.js";
import { successResponse } from "../../utils/responseHandler.js";
import {
  createQuranVerseSchema,
  quranVerseIdParamsSchema,
  updateQuranVerseSchema,
  updateQuranVerseSettingsSchema,
  type CreateQuranVerseInput,
  type UpdateQuranVerseInput,
  type UpdateQuranVerseSettingsInput,
} from "./quran-verse.schema.js";
import {
  createQuranVerse,
  deleteQuranVerse,
  getActiveQuranVerseWithSettings,
  listQuranVerses,
  updateQuranVerse,
  updateQuranVerseSettings,
} from "./quran-verse.service.js";

const router = express.Router();

router.use(protect);

/**
 * GET /api/quran-verses/active
 * Available to all authenticated users so the verse can be displayed
 * on the dashboard or anywhere else in the app.
 */
router.get("/active", async (_req, res, next) => {
  try {
    const data = await getActiveQuranVerseWithSettings();
    return successResponse(res, 200, "تم جلب الآية القرآنية النشطة بنجاح", data);
  } catch (err) {
    next(err);
  }
});

/**
 * Admin-only endpoints for managing Quran verses and rotation setting.
 */
router.get("/", restrictTo(Roles.ADMIN), async (_req, res, next) => {
  try {
    const data = await listQuranVerses();
    return successResponse(res, 200, "تم جلب الآيات القرآنية بنجاح", data);
  } catch (err) {
    next(err);
  }
});

router.post(
  "/",
  restrictTo(Roles.ADMIN),
  validate({ body: createQuranVerseSchema }),
  async (req, res, next) => {
    try {
      const body = req.body as CreateQuranVerseInput;
      const verse = await createQuranVerse(body, req.user!.id);
      return successResponse(res, 201, "تم إضافة الآية القرآنية بنجاح", verse);
    } catch (err) {
      next(err);
    }
  },
);

router.patch(
  "/settings",
  restrictTo(Roles.ADMIN),
  validate({ body: updateQuranVerseSettingsSchema }),
  async (req, res, next) => {
    try {
      const body = req.body as UpdateQuranVerseSettingsInput;
      const settings = await updateQuranVerseSettings(body);
      return successResponse(
        res,
        200,
        "تم تحديث إعدادات عرض الآيات بنجاح",
        settings,
      );
    } catch (err) {
      next(err);
    }
  },
);

router.patch(
  "/:id",
  restrictTo(Roles.ADMIN),
  validate({ params: quranVerseIdParamsSchema, body: updateQuranVerseSchema }),
  async (req: Request<{ id: string }>, res, next) => {
    try {
      const body = req.body as UpdateQuranVerseInput;
      const verse = await updateQuranVerse(req.params.id, body);
      return successResponse(res, 200, "تم تحديث الآية القرآنية بنجاح", verse);
    } catch (err) {
      next(err);
    }
  },
);

router.delete(
  "/:id",
  restrictTo(Roles.ADMIN),
  validate({ params: quranVerseIdParamsSchema }),
  async (req: Request<{ id: string }>, res, next) => {
    try {
      await deleteQuranVerse(req.params.id);
      return successResponse(res, 200, "تم حذف الآية القرآنية بنجاح", null);
    } catch (err) {
      next(err);
    }
  },
);

export default router;
