import express from "express";
import { protect, authorize } from "../../middlewares/protectRoutes.js";
import { Permissions } from "../../constants/permissions.js";
import { validate } from "../../middlewares/validate.js";
import { successResponse } from "../../utils/responseHandler.js";
import {
  createDealWarningSchema,
  updateDealWarningSchema,
  listDealWarningsQuerySchema,
  exportDealWarningsQuerySchema,
} from "./deal-warning.schema.js";
import {
  createDealWarning,
  updateDealWarning,
  getDealWarnings,
  getWarningsForDeal,
  getEmployeeWarningsSummary,
  exportDealWarningsExcel,
  exportDealWarningsPdf,
} from "./deal-warning.services.js";
import { prisma } from "../../lib/prisma.js";

const router = express.Router();

router.use(protect);

/**
 * GET /api/deal-warnings/export-pdf
 * Export deal warnings report as PDF
 */
router.get(
  "/export-pdf",
  authorize(Permissions.EXPORT_DEAL_WARNINGS),
  validate({ query: exportDealWarningsQuerySchema }),
  async (req, res, next) => {
    try {
      const doc = await exportDealWarningsPdf(req.user, req.query);
      const filename = `deal-warnings-${new Date().toISOString().slice(0, 10)}.pdf`;

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);

      doc.pipe(res);
      doc.end();
    } catch (err) {
      next(err);
    }
  }
);

/**
 * GET /api/deal-warnings/export
 * Export deal warnings and employee evaluation summary as Excel
 */
router.get(
  "/export",
  authorize(Permissions.EXPORT_DEAL_WARNINGS),
  validate({ query: exportDealWarningsQuerySchema }),
  async (req, res, next) => {
    try {
      const workbook = await exportDealWarningsExcel(req.user, req.query);
      const filename = `deal-warnings-${new Date().toISOString().slice(0, 10)}.xlsx`;

      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      );
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);

      await workbook.xlsx.write(res);
      res.end();
    } catch (err) {
      next(err);
    }
  }
);

/**
 * GET /api/deal-warnings/summary
 * Evaluation summary report: Warnings grouped per employee
 */
router.get(
  "/summary",
  authorize(Permissions.READ_ALL_DEAL_WARNINGS),
  validate({ query: listDealWarningsQuerySchema }),
  async (req, res, next) => {
    try {
      const summary = await getEmployeeWarningsSummary(req.user, req.query);
      return successResponse(res, 200, "تم جلب ملخص تقييم إنذارات الموظفين بنجاح", summary);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * GET /api/deal-warnings/my-warnings
 * Quick endpoint for current employee to get their own warnings, notes, and penalties
 */
router.get(
  "/my-warnings",
  authorize(Permissions.READ_DEAL_WARNINGS),
  async (req, res, next) => {
    try {
      const employeeId = req.user!.id;
      const filters = {
        employeeId,
        page: Math.max(1, parseInt(req.query.page as string) || 1),
        limit: Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20)),
        type: req.query.type as any,
      };

      const [result, groupedCounts] = await Promise.all([
        getDealWarnings(req.user!, filters),
        prisma.dealWarning.groupBy({
          by: ["type"],
          where: { employeeId },
          _count: { _all: true },
        }),
      ]);

      const countMap = new Map(groupedCounts.map((row) => [row.type, row._count._all]));
      const notesCount = countMap.get("NOTE") ?? 0;
      const warningsCount = countMap.get("WARNING") ?? 0;
      const penaltiesCount = countMap.get("PENALTY") ?? 0;

      const counts = {
        notesCount,
        warningsCount,
        penaltiesCount,
        total: notesCount + warningsCount + penaltiesCount,
      };

      return successResponse(res, 200, "تم جلب سجل ملاحظاتك وإنذاراتك بنجاح", {
        counts,
        ...result,
      });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * GET /api/deal-warnings
 * List warnings with scoping and pagination
 */
router.get(
  "/",
  authorize(Permissions.READ_DEAL_WARNINGS),
  validate({ query: listDealWarningsQuerySchema }),
  async (req, res, next) => {
    try {
      const result = await getDealWarnings(req.user, req.query as any);
      return successResponse(res, 200, "تم جلب الإنذارات والملاحظات بنجاح", result);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /api/deal-warnings/deals/:dealId
 * Create warning on deal
 */
router.post(
  "/deals/:dealId",
  authorize(Permissions.CREATE_DEAL_WARNING),
  validate({ body: createDealWarningSchema }),
  async (req, res, next) => {
    try {
      const dealId = req.params.dealId as string;
      const warning = await createDealWarning(dealId, req.body, req.user);
      return successResponse(res, 201, "تم تسجيل الإجراء بنجاح", warning);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * PATCH /api/deal-warnings/:id
 * Update or escalate a warning (change type from NOTE to WARNING or PENALTY)
 */
router.patch(
  "/:id",
  authorize(Permissions.CREATE_DEAL_WARNING),
  validate({ body: updateDealWarningSchema }),
  async (req, res, next) => {
    try {
      const warningId = req.params.id as string;
      const updated = await updateDealWarning(warningId, req.body, req.user);
      return successResponse(res, 200, "تم تحديث الإجراء بنجاح", updated);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * GET /api/deal-warnings/deals/:dealId
 * Get warnings for a specific deal
 */
router.get(
  "/deals/:dealId",
  authorize(Permissions.READ_DEAL_WARNINGS),
  async (req, res, next) => {
    try {
      const dealId = req.params.dealId as string;
      const warnings = await getWarningsForDeal(dealId, req.user);
      return successResponse(res, 200, "تم جلب إنذارات وملاحظات الصفقة بنجاح", warnings);
    } catch (err) {
      next(err);
    }
  }
);

export default router;
