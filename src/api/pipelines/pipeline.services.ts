import { prisma } from "../../lib/prisma.js";
import { AppError } from "../../utils/appError.js";

const DEFAULT_STAGES = [
  { name: "عميل جديد", order: 1, color: "#3B82F6", isDefault: true },
  { name: "تم التواصل الأول", order: 2, color: "#8B5CF6", isDefault: false },
  { name: "تحديد الاحتياج", order: 3, color: "#EC4899", isDefault: false },
  { name: "تقديم عرض السعر", order: 4, color: "#F59E0B", isDefault: false },
  { name: "مفاوضات ومتابعة", order: 5, color: "#10B981", isDefault: false },
];

/**
 * Gets or creates the default pipeline for a team.
 */
export async function getOrCreateTeamPipeline(teamId: string) {
  let pipeline = await prisma.pipeline.findUnique({
    where: { teamId },
    include: {
      stages: {
        orderBy: { order: "asc" },
      },
    },
  });

  if (!pipeline) {
    const team = await prisma.team.findUnique({ where: { id: teamId } });
    if (!team) {
      throw new AppError("الفريق غير موجود", 404);
    }

    pipeline = await prisma.pipeline.create({
      data: {
        name: `خط مبيعات ${team.name}`,
        teamId: team.id,
        stages: {
          create: DEFAULT_STAGES,
        },
      },
      include: {
        stages: {
          orderBy: { order: "asc" },
        },
      },
    });
  }

  return pipeline;
}

/**
 * Adds a new custom stage to the pipeline.
 */
export async function addStageToPipeline(
  teamId: string,
  name: string,
  color?: string,
  requestedOrder?: number
) {
  const pipeline = await getOrCreateTeamPipeline(teamId);

  const highestOrder = pipeline.stages.reduce(
    (max, s) => (s.order > max ? s.order : max),
    0
  );

  let finalOrder = requestedOrder && requestedOrder > 0 ? requestedOrder : highestOrder + 1;

  if (requestedOrder && requestedOrder <= highestOrder) {
    // Shift existing stages with order >= requestedOrder in a single transaction
    const stagesToShift = pipeline.stages
      .filter((s) => s.order >= requestedOrder)
      .sort((a, b) => b.order - a.order);

    if (stagesToShift.length > 0) {
      await prisma.$transaction(
        stagesToShift.map((stage) =>
          prisma.dealStage.update({
            where: { id: stage.id },
            data: { order: stage.order + 1 },
          }),
        ),
      );
    }

    finalOrder = requestedOrder;
  } else if (finalOrder > highestOrder + 1) {
    finalOrder = highestOrder + 1;
  }

  const newStage = await prisma.dealStage.create({
    data: {
      pipelineId: pipeline.id,
      name,
      order: finalOrder,
      color: color || "#6B7280",
      isDefault: false,
    },
  });

  return newStage;
}

/**
 * Updates a stage.
 */
export async function updateStage(
  stageId: string,
  name?: string,
  color?: string,
  newOrder?: number
) {
  const stage = await prisma.dealStage.findUnique({ where: { id: stageId } });
  if (!stage) {
    throw new AppError("المرحلة غير موجودة", 404);
  }

  if (newOrder && newOrder !== stage.order) {
    const pipelineStages = await prisma.dealStage.findMany({
      where: { pipelineId: stage.pipelineId },
      orderBy: { order: "asc" },
    });

    const otherStages = pipelineStages.filter((s) => s.id !== stageId);
    const targetIdx = Math.max(0, Math.min(newOrder - 1, otherStages.length));
    otherStages.splice(targetIdx, 0, stage);

    // Reassign orders in a single batched transaction to avoid 2N sequential round-trips
    const validStages = otherStages.filter((s): s is NonNullable<typeof s> => Boolean(s));
    await prisma.$transaction([
      ...validStages.map((stageItem, i) =>
        prisma.dealStage.update({
          where: { id: stageItem.id },
          data: { order: -(i + 1) },
        }),
      ),
      ...validStages.map((stageItem, i) =>
        prisma.dealStage.update({
          where: { id: stageItem.id },
          data: { order: i + 1 },
        }),
      ),
    ]);
  }

  return await prisma.dealStage.update({
    where: { id: stageId },
    data: {
      name: name ?? stage.name,
      color: color ?? stage.color,
    },
  });
}

/**
 * Reorders stages in a pipeline.
 */
export async function reorderStages(pipelineId: string, stageIds: string[]) {
  const stages = await prisma.dealStage.findMany({
    where: { pipelineId },
  });

  if (stages.length !== stageIds.length) {
    throw new AppError("قائمة المراحل غير مطابقة لمراحل خط المبيعات", 400);
  }

  // Update orders with temporary negative values first to prevent @@unique([pipelineId, order]) constraint collision
  await prisma.$transaction([
    ...stageIds.map((id, index) =>
      prisma.dealStage.update({
        where: { id },
        data: { order: -(index + 1) },
      })
    ),
    ...stageIds.map((id, index) =>
      prisma.dealStage.update({
        where: { id },
        data: { order: index + 1 },
      })
    ),
  ]);

  return await prisma.dealStage.findMany({
    where: { pipelineId },
    orderBy: { order: "asc" },
  });
}

/**
 * Deletes a stage if no deals are currently using it.
 */
export async function deleteStage(stageId: string) {
  const stage = await prisma.dealStage.findUnique({
    where: { id: stageId },
    include: { _count: { select: { deals: true } } },
  });

  if (!stage) {
    throw new AppError("المرحلة غير موجودة", 404);
  }

  if (stage._count.deals > 0) {
    throw new AppError("لا يمكن حذف مرحلة تحتوي على صفقات حالية، يرجى نقل الصفقات أولاً", 400);
  }

  await prisma.dealStage.delete({ where: { id: stageId } });
  return true;
}

