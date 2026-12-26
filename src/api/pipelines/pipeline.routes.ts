import express from "express";
import { protect, authorize } from "../../middlewares/protectRoutes.js";
import { Permissions } from "../../constants/permissions.js";
import { Roles } from "../../constants/roles.js";
import { validate } from "../../middlewares/validate.js";
import { successResponse } from "../../utils/responseHandler.js";
import { AppError } from "../../utils/appError.js";
import { prisma } from "../../lib/prisma.js";
import {
  createStageSchema,
  updateStageSchema,
  reorderStagesSchema,
} from "./pipeline.schema.js";
import {
  getOrCreateTeamPipeline,
  addStageToPipeline,
  updateStage,
  reorderStages,
  deleteStage,
} from "./pipeline.services.js";

const router = express.Router();

router.use(protect);

async function assertTeamPipelineAccess(teamId: string, user: Express.Request["user"]) {
  const roleName = user?.role?.name;
  if (roleName === Roles.ADMIN) return;

  const actorCompanyId = user?.companyId || user?.managedCompany?.id || null;
  const userTeamId = user?.teamId || user?.ledTeam?.id || null;

  const team = await prisma.team.findUnique({
    where: { id: teamId },
    select: { id: true, departmentId: true, department: { select: { companyId: true } } },
  });
  if (!team) {
    throw new AppError("الفريق غير موجود", 404);
  }
  if (!actorCompanyId || team.department?.companyId !== actorCompanyId) {
    throw new AppError("غير مسموح بالوصول لخط مبيعات فريق خارج شركتك", 403);
  }
  if (roleName === Roles.HEAD_OF_DEPARTMENT) {
    const deptId = user?.headedDepartment?.id || user?.departmentId || null;
    if (deptId && team.departmentId !== deptId) {
      throw new AppError("غير مسموح بالوصول لخط مبيعات فريق خارج قسمك", 403);
    }
    return;
  }
  if (roleName !== Roles.MANAGER && userTeamId && userTeamId !== teamId) {
    throw new AppError("غير مسموح بالوصول لخط مبيعات فريق آخر", 403);
  }
  if ((roleName === Roles.USER || roleName === Roles.TEAM_LEADER) && userTeamId !== teamId) {
    throw new AppError("غير مسموح بالوصول لخط مبيعات فريق آخر", 403);
  }
}

/**
 * GET /api/pipelines/my-team
 * Fetches the pipeline and stages for the authenticated user's team.
 */
router.get("/my-team", async (req, res, next) => {
  try {
    const teamId = req.user?.teamId;
    if (!teamId) {
      return next(new AppError("المستخدم الحالي غير منتمي إلى أي فريق", 400));
    }

    const pipeline = await getOrCreateTeamPipeline(teamId);
    return successResponse(res, 200, "تم جلب مراحل خط المبيعات بنجاح", pipeline);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/pipelines/team/:teamId
 * Fetches the pipeline for a specific team (Manager / Admin or Leader).
 */
router.get("/team/:teamId", async (req, res, next) => {
  try {
    const teamId = req.params.teamId as string;
    await assertTeamPipelineAccess(teamId, req.user);
    const pipeline = await getOrCreateTeamPipeline(teamId);
    return successResponse(res, 200, "تم جلب خط المبيعات بنجاح", pipeline);
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/pipelines/stages
 * Adds a new custom stage to the pipeline.
 */
router.post(
  "/stages",
  authorize(Permissions.MANAGE_PIPELINE_STAGES),
  validate({ body: createStageSchema }),
  async (req, res, next) => {
    try {
      const { name, color, order, teamId: requestedTeamId } = req.body;
      const teamId = requestedTeamId || req.user?.teamId;

      if (!teamId) {
        return next(new AppError("يجب تحديد الفريق لإضافة المرحلة إليه", 400));
      }

      await assertTeamPipelineAccess(teamId, req.user);
      const stage = await addStageToPipeline(teamId, name, color, order);
      return successResponse(res, 201, "تمت إضافة المرحلة بنجاح", stage);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * PUT /api/pipelines/stages/reorder
 * Reorders stages in a pipeline.
 */
router.put(
  "/stages/reorder",
  authorize(Permissions.MANAGE_PIPELINE_STAGES),
  validate({ body: reorderStagesSchema }),
  async (req, res, next) => {
    try {
      const { pipelineId, stageIds } = req.body;
      if (req.user?.role?.name !== Roles.ADMIN) {
        const pipeline = await prisma.pipeline.findUnique({
          where: { id: pipelineId },
          select: { teamId: true },
        });
        if (!pipeline) return next(new AppError("خط المبيعات غير موجود", 404));
        await assertTeamPipelineAccess(pipeline.teamId, req.user);
      }
      const updatedStages = await reorderStages(pipelineId, stageIds);
      return successResponse(res, 200, "تم ترتيب المراحل بنجاح", updatedStages);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * PUT /api/pipelines/stages/:id
 * Edits a stage name or color.
 */
router.put(
  "/stages/:id",
  authorize(Permissions.MANAGE_PIPELINE_STAGES),
  validate({ body: updateStageSchema }),
  async (req, res, next) => {
    try {
      const id = req.params.id as string;
      const { name, color, order } = req.body;
      if (req.user?.role?.name !== Roles.ADMIN) {
        const stageRecord = await prisma.dealStage.findUnique({
          where: { id },
          select: { pipeline: { select: { teamId: true } } },
        });
        if (!stageRecord) return next(new AppError("المرحلة غير موجودة", 404));
        await assertTeamPipelineAccess(stageRecord.pipeline.teamId, req.user);
      }

      const updated = await updateStage(id, name, color, order);
      return successResponse(res, 200, "تم تعديل المرحلة بنجاح", updated);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * DELETE /api/pipelines/stages/:id
 * Deletes an empty stage.
 */
router.delete(
  "/stages/:id",
  authorize(Permissions.MANAGE_PIPELINE_STAGES),
  async (req, res, next) => {
    try {
      const id = req.params.id as string;
      if (req.user?.role?.name !== Roles.ADMIN) {
        const stageRecord = await prisma.dealStage.findUnique({
          where: { id },
          select: { pipeline: { select: { teamId: true } } },
        });
        if (!stageRecord) return next(new AppError("المرحلة غير موجودة", 404));
        await assertTeamPipelineAccess(stageRecord.pipeline.teamId, req.user);
      }
      await deleteStage(id);
      return successResponse(res, 200, "تم حذف المرحلة بنجاح", null);
    } catch (err) {
      next(err);
    }
  }
);

export default router;
