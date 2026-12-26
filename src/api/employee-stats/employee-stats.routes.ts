import express, { type Request } from "express";
import { protect, authorize } from "../../middlewares/protectRoutes.js";
import { Permissions } from "../../constants/permissions.js";
import { validate } from "../../middlewares/validate.js";
import { successResponse } from "../../utils/responseHandler.js";
import {
  employeeDetailQuerySchema,
  employeeIdParamsSchema,
  exportAllEmployeeStatsQuerySchema,
  exportEmployeeDetailQuerySchema,
  listEmployeeStatsQuerySchema,
  type EmployeeDetailQuery,
  type ExportAllEmployeeStatsQuery,
  type ExportEmployeeDetailQuery,
  type ListEmployeeStatsQuery,
} from "./employee-stats.schema.js";
import {
  getAllEmployeesStats,
  getEmployeeStatsDetail,
} from "./employee-stats.service.js";
import {
  buildAllEmployeesStatsExcel,
  buildSingleEmployeeStatsExcel,
} from "./employee-stats.excel.js";
import {
  buildAllEmployeesStatsPdf,
  buildSingleEmployeeStatsPdf,
} from "./employee-stats.pdf.js";

const router = express.Router();

router.use(protect);

/**
 * GET /api/employee-stats
 * Summary table of all scoped employees + totals, filterable by date range (from/to)
 */
router.get(
  "/",
  authorize(Permissions.READ_EMPLOYEE_STATS),
  validate({ query: listEmployeeStatsQuerySchema }),
  async (req, res, next) => {
    try {
      const query = req.query as unknown as ListEmployeeStatsQuery;
      const data = await getAllEmployeesStats(req.user!, query, { paginate: true });
      return successResponse(res, 200, "تم جلب إحصائيات الموظفين بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

/**
 * GET /api/employee-stats/export/excel
 * Export all scoped employees stats + totals as Excel
 */
router.get(
  "/export/excel",
  authorize(Permissions.EXPORT_EMPLOYEE_STATS),
  validate({ query: exportAllEmployeeStatsQuerySchema }),
  async (req, res, next) => {
    try {
      const query = req.query as unknown as ExportAllEmployeeStatsQuery;
      const data = await getAllEmployeesStats(req.user!, query, { paginate: false });
      const workbook = buildAllEmployeesStatsExcel(data);
      const filename = `employees-stats-${new Date().toISOString().slice(0, 10)}.xlsx`;

      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      );
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);

      await workbook.xlsx.write(res);
      res.end();
    } catch (err) {
      next(err);
    }
  },
);

/**
 * GET /api/employee-stats/export/pdf
 * Export all scoped employees stats + totals as PDF
 */
router.get(
  "/export/pdf",
  authorize(Permissions.EXPORT_EMPLOYEE_STATS),
  validate({ query: exportAllEmployeeStatsQuerySchema }),
  async (req, res, next) => {
    try {
      const query = req.query as unknown as ExportAllEmployeeStatsQuery;
      const data = await getAllEmployeesStats(req.user!, query, { paginate: false });
      const doc = buildAllEmployeesStatsPdf(data);
      const filename = `employees-stats-${new Date().toISOString().slice(0, 10)}.pdf`;

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);

      doc.pipe(res);
      doc.end();
    } catch (err) {
      next(err);
    }
  },
);

/**
 * GET /api/employee-stats/:userId/export/excel
 * Export a single employee's KPIs + unified Requests & Deals table as Excel
 */
router.get(
  "/:userId/export/excel",
  authorize(Permissions.EXPORT_EMPLOYEE_STATS),
  validate({ params: employeeIdParamsSchema, query: exportEmployeeDetailQuerySchema }),
  async (req: Request<{ userId: string }>, res, next) => {
    try {
      const query = req.query as unknown as ExportEmployeeDetailQuery;
      const data = await getEmployeeStatsDetail(req.user!, req.params.userId, query, {
        paginate: false,
      });
      const workbook = buildSingleEmployeeStatsExcel(data);
      const safeId = req.params.userId.slice(0, 8);
      const filename = `employee-stats-${safeId}-${new Date().toISOString().slice(0, 10)}.xlsx`;

      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      );
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);

      await workbook.xlsx.write(res);
      res.end();
    } catch (err) {
      next(err);
    }
  },
);

/**
 * GET /api/employee-stats/:userId/export/pdf
 * Export a single employee's KPIs + unified Requests & Deals table as PDF
 */
router.get(
  "/:userId/export/pdf",
  authorize(Permissions.EXPORT_EMPLOYEE_STATS),
  validate({ params: employeeIdParamsSchema, query: exportEmployeeDetailQuerySchema }),
  async (req: Request<{ userId: string }>, res, next) => {
    try {
      const query = req.query as unknown as ExportEmployeeDetailQuery;
      const data = await getEmployeeStatsDetail(req.user!, req.params.userId, query, {
        paginate: false,
      });
      const doc = buildSingleEmployeeStatsPdf(data);
      const safeId = req.params.userId.slice(0, 8);
      const filename = `employee-stats-${safeId}-${new Date().toISOString().slice(0, 10)}.pdf`;

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);

      doc.pipe(res);
      doc.end();
    } catch (err) {
      next(err);
    }
  },
);

/**
 * GET /api/employee-stats/:userId
 * Detailed KPIs + unified Requests & Deals table for a single employee
 */
router.get(
  "/:userId",
  authorize(Permissions.READ_EMPLOYEE_STATS),
  validate({ params: employeeIdParamsSchema, query: employeeDetailQuerySchema }),
  async (req: Request<{ userId: string }>, res, next) => {
    try {
      const query = req.query as unknown as EmployeeDetailQuery;
      const data = await getEmployeeStatsDetail(req.user!, req.params.userId, query, {
        paginate: true,
      });
      return successResponse(res, 200, "تم جلب تفاصيل إحصائيات الموظف بنجاح", data);
    } catch (err) {
      next(err);
    }
  },
);

export default router;
