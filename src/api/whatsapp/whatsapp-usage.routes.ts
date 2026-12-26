import express from "express";
import { protect } from "../../middlewares/protectRoutes.js";
import { Permissions, type Permission } from "../../constants/permissions.js";
import { Roles } from "../../constants/roles.js";
import { expandRolePermissions } from "../../lib/authCache.js";
import { errorResponse, successResponse } from "../../utils/responseHandler.js";
import { getWhatsAppUsageStats } from "../../services/whatsappUsage.service.js";
import { prisma } from "../../lib/prisma.js";

const router = express.Router();

// GET /api/whatsapp/usage?companyId=&month=YYYY-MM&startDate=&endDate=
// Allowed for ADMIN, MANAGER, or any role granted Permissions.READ_WHATSAPP_USAGE
router.get(
  "/usage",
  protect,
  async (req: any, res, next) => {
    try {
      const user = req.user;
      const roleName = user?.role?.name;
      const expandedPermissions = new Set<Permission>(
        expandRolePermissions((user?.role?.permissions ?? []) as Permission[]),
      );
      const canViewUsage =
        roleName === Roles.ADMIN ||
        roleName === Roles.MANAGER ||
        expandedPermissions.has(Permissions.READ_WHATSAPP_USAGE);

      if (!canViewUsage) {
        return res.status(403).json({ message: "ممنوع: صلاحيات غير كافية" });
      }

      const isGlobalAdmin = roleName === Roles.ADMIN;
      const actorCompanyId = user?.companyId || user?.managedCompany?.id || null;

      let targetCompanyId: string | null = null;
      if (isGlobalAdmin && typeof req.query.companyId === "string" && req.query.companyId.trim()) {
        targetCompanyId = req.query.companyId.trim();
      } else if (actorCompanyId) {
        targetCompanyId = actorCompanyId;
      } else if (isGlobalAdmin) {
        const firstCompany = await prisma.company.findFirst({
          orderBy: { createdAt: "asc" },
          select: { id: true },
        });
        targetCompanyId = firstCompany?.id ?? null;
      }

      if (!targetCompanyId) {
        return errorResponse(res, 400, "معرف الشركة مطلوب لعرض إحصائيات استهلاك واتساب");
      }

      const month =
        typeof req.query.month === "string" && req.query.month.trim()
          ? req.query.month.trim()
          : undefined;
      const startDate =
        typeof req.query.startDate === "string" && req.query.startDate.trim()
          ? req.query.startDate.trim()
          : undefined;
      const endDate =
        typeof req.query.endDate === "string" && req.query.endDate.trim()
          ? req.query.endDate.trim()
          : undefined;

      const stats = await getWhatsAppUsageStats({
        companyId: targetCompanyId,
        month,
        startDate,
        endDate,
      });

      return successResponse(res, 200, "تم جلب إحصائيات استهلاك واتساب بنجاح", stats);
    } catch (err) {
      return next(err);
    }
  },
);

export default router;
