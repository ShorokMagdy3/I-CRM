import { prisma } from "../../lib/prisma.js";
import { AppError } from "../../utils/appError.js";
import { Permissions } from "../../constants/permissions.js";
import { Roles } from "../../constants/roles.js";
import { sendNotification } from "../../services/notification.service.js";
import { notifyGroupMessagePush } from "../../services/fcm.service.js";
import { ensureTeamDefaultGroup } from "../groups/group.service.js";
import { getReviewableUserIds } from "../../utils/scope.js";
import ExcelJS from "exceljs";
import { buildDealWarningsPdf, type PdfEmployeeProfile } from "./deal-warning.pdf.js";

// Lazy getter for socket.io to avoid circular import dependency with app.ts
async function getIO() {
  try {
    const socketModule = await import("../../socket.js");
    return socketModule.io;
  } catch {
    return null;
  }
}

export interface CreateWarningInput {
  content: string;
  type?: "NOTE" | "WARNING" | "PENALTY";
  visibility?: "PRIVATE" | "TEAM_PUBLIC";
  messageIds?: string[];
}

export interface UpdateWarningInput {
  content?: string;
  type?: "NOTE" | "WARNING" | "PENALTY";
  visibility?: "PRIVATE" | "TEAM_PUBLIC";
  messageIds?: string[];
}

export interface WarningFilters {
  dealId?: string;
  employeeId?: string;
  authorId?: string;
  teamId?: string;
  type?: "NOTE" | "WARNING" | "PENALTY";
  visibility?: "PRIVATE" | "TEAM_PUBLIC";
  startDate?: string;
  endDate?: string;
  page?: number;
  limit?: number;
}

const TYPE_TITLES: Record<string, string> = {
  NOTE: "ℹ️ ملاحظة توجيهية",
  WARNING: "⚠️ تحذير إداري",
  PENALTY: "🚨 إنذار رسمي",
};

/**
 * Log deal activities helper
 */
async function logDealActivity(
  dealId: string,
  userId: string | null,
  action: string,
  details?: Record<string, any>
) {
  try {
    await prisma.dealActivity.create({
      data: {
        dealId,
        userId,
        action,
        details: details ? (details as any) : undefined,
      },
    });
  } catch (err) {
    console.error("[DealActivity Error]:", err);
  }
}

/**
 * Helper to fetch and attach full messages info for warnings
 */
async function attachMessagesToWarnings(warnings: any[]) {
  const allMsgIds = Array.from(new Set(warnings.flatMap((w) => w.messageIds || [])));
  if (allMsgIds.length === 0) {
    return warnings.map((w) => ({ ...w, messages: [] }));
  }

  const messages = await prisma.message.findMany({
    where: { id: { in: allMsgIds } },
    select: { id: true, content: true, caption: true, from: true, timestamp: true },
  });

  const msgMap = new Map(messages.map((m) => [m.id, m]));
  return warnings.map((w) => ({
    ...w,
    messages: (w.messageIds || []).map((id: string) => msgMap.get(id)).filter(Boolean),
  }));
}

/**
 * Create a warning / note / penalty on a deal
 */
export async function createDealWarning(dealId: string, data: CreateWarningInput, actor: any) {
  const deal = await prisma.deal.findUnique({
    where: { id: dealId },
    include: {
      customer: { select: { id: true, name: true, phone: true } },
      team: { select: { id: true, name: true } },
      assignedTo: { select: { id: true, name: true, email: true } },
    },
  });

  if (!deal) {
    throw new AppError("الصفقة غير موجودة", 404);
  }

  if (!deal.assignedToId || !deal.assignedTo) {
    throw new AppError("لا يمكن تسجيل ملاحظة أو إنذار على صفقة غير مسندة لموظف", 400);
  }

  if (deal.assignedToId === actor.id) {
    throw new AppError("لا يمكنك تسجيل ملاحظة أو إنذار على نفسك", 400);
  }

  const isAdmin = actor?.role?.name === Roles.ADMIN;
  const actorCompanyId = actor?.companyId || actor?.managedCompany?.id || null;
  if (!isAdmin && actorCompanyId && deal.companyId && deal.companyId !== actorCompanyId) {
    throw new AppError("غير مصرح لك بإضافة ملاحظة أو إنذار على صفقة لا تنتمي لشركتك", 403);
  }

  const actorPermissions = (actor?.role?.permissions as string[]) || [];
  if (
    !actorPermissions.includes(Permissions.CREATE_DEAL_WARNING) &&
    actorPermissions.includes(Permissions.REVIEW_USERS)
  ) {
    const reviewableUserIds = await getReviewableUserIds(actor);
    if (!reviewableUserIds.includes(deal.assignedToId)) {
      throw new AppError("غير مصرح لك بإضافة ملاحظة أو إنذار لهذا الموظف", 403);
    }
  }

  const employeeId = deal.assignedToId;
  const employeeName = deal.assignedTo.name || deal.assignedTo.email || "الموظف";
  const dealTitle = deal.title || deal.customer?.name || deal.customer?.phone || "الصفقة";
  const warningType = data.type || "NOTE";
  const visibility = data.visibility || "PRIVATE";
  const messageIds = data.messageIds || [];

  const warning = await prisma.dealWarning.create({
    data: {
      dealId,
      employeeId,
      authorId: actor.id,
      content: data.content,
      type: warningType,
      visibility,
      messageIds,
    },
    include: {
      employee: { select: { id: true, name: true, email: true } },
      author: { select: { id: true, name: true, email: true } },
      deal: {
        select: {
          id: true,
          title: true,
          team: { select: { id: true, name: true } },
          customer: { select: { id: true, name: true, phone: true } },
        },
      },
    },
  });

  const typeHeader = TYPE_TITLES[warningType] || "تنبيه إداري";

  const sideEffects = Promise.all([
    logDealActivity(dealId, actor.id, "DEAL_WARNING_ISSUED", {
      warningId: warning.id,
      content: data.content,
      type: warningType,
      visibility,
      messageIdsCount: messageIds.length,
      employeeId,
    }),
    // Notify the employee directly
    sendNotification({
      userId: employeeId,
      title: `${typeHeader} على الصفقة`,
      message: `قام المشرف ${actor.name || "المشرف"} بتسجيل ${typeHeader} عليك بخصوص الصفقة "${dealTitle}": "${data.content}".`,
      type: "DEAL_WARNING",
      link: `/deals/${dealId}`,
    }),
    // If visibility is TEAM_PUBLIC, broadcast to team group
    visibility === "TEAM_PUBLIC" && deal.teamId
      ? (async () => {
          try {
            const teamGroup = await ensureTeamDefaultGroup(prisma as any, deal.teamId!);

            const publicMessageContent = `${typeHeader} [بخصوص الصفقة: ${dealTitle}]\n👤 الموظف المسؤول: @${employeeName}\n👨‍💼 بواسطة المشرف: ${actor.name || "المشرف"}\n📝 نص الملاحظة: ${data.content}${messageIds.length > 0 ? `\n📌 مرتبطة بـ (${messageIds.length}) رسالة من المحادثة.` : ""
              }`;

            const [groupMessage, io, members] = await Promise.all([
              prisma.groupMessage.create({
                data: {
                  groupId: teamGroup.id,
                  senderId: actor.id,
                  content: publicMessageContent,
                  mentionedUserIds: [employeeId],
                },
                include: {
                  sender: { select: { id: true, name: true, email: true } },
                },
              }),
              getIO(),
              prisma.groupMember.findMany({
                where: { groupId: teamGroup.id },
                select: { userId: true },
              }),
            ]);

            if (io) {
              io.to(`user:${employeeId}`).emit("notification", {
                title: `${typeHeader} تم نشرها علناً في شات الفريق`,
                message: `تم نشر ${typeHeader} تخصك في شات الفريق بخصوص الصفقة "${dealTitle}".`,
                type: "DEAL_WARNING_PUBLIC",
                link: `/groups/${teamGroup.id}`,
              });

              for (const member of members) {
                io.to(`user:${member.userId}`).emit("groupMessage", {
                  groupId: teamGroup.id,
                  message: groupMessage,
                  mentionedUserIds: [employeeId],
                });
              }
            }

            // رسالة الجروب دي بتتعمل هنا مباشرة، فمحتاجة الـ push بتاعها زي أي رسالة جروب
            void notifyGroupMessagePush(
              members.map((member) => member.userId).filter((userId) => userId !== actor.id),
              {
                groupId: teamGroup.id,
                groupName: teamGroup.name ?? null,
                messageId: groupMessage.id,
                senderName: actor.name ?? null,
                content: publicMessageContent,
              },
            );
          } catch (groupError) {
            console.error("[DealWarning: Broadcast to Team Group Error]:", groupError);
          }
        })()
      : Promise.resolve(),
  ]).catch((err) => {
    console.error("[DealWarning side-effects error]:", err);
  });

  const [warningWithMessages] = await attachMessagesToWarnings([warning]);
  if (process.env.NODE_ENV === "test") {
    await sideEffects;
  }

  return warningWithMessages;
}

/**
 * Update / Escalate a deal warning
 */
export async function updateDealWarning(warningId: string, data: UpdateWarningInput, actor: any) {
  const existing = await prisma.dealWarning.findUnique({
    where: { id: warningId },
    include: {
      deal: { select: { id: true, title: true, teamId: true, companyId: true } },
      employee: { select: { id: true, name: true } },
    },
  });

  if (!existing) {
    throw new AppError("الملاحظة / الإنذار غير موجود", 404);
  }

  const isAdmin = actor?.role?.name === Roles.ADMIN;
  const actorCompanyId = actor?.companyId || actor?.managedCompany?.id || null;
  if (!isAdmin && actorCompanyId && existing.deal.companyId && existing.deal.companyId !== actorCompanyId) {
    throw new AppError("غير مصرح لك بتعديل ملاحظة على صفقة لا تنتمي لشركتك", 403);
  }

  const userPermissions = (actor.role?.permissions as string[]) || [];
  const canManage =
    userPermissions.includes(Permissions.CREATE_DEAL_WARNING) || existing.authorId === actor.id;

  if (!canManage) {
    throw new AppError("غير مصرح لك بتعديل هذه الملاحظة", 403);
  }

  const updated = await prisma.dealWarning.update({
    where: { id: warningId },
    data: {
      ...(data.content ? { content: data.content } : {}),
      ...(data.type ? { type: data.type } : {}),
      ...(data.visibility ? { visibility: data.visibility } : {}),
      ...(data.messageIds !== undefined ? { messageIds: data.messageIds } : {}),
    },
    include: {
      employee: { select: { id: true, name: true, email: true } },
      author: { select: { id: true, name: true, email: true } },
      deal: {
        select: {
          id: true,
          title: true,
          team: { select: { id: true, name: true } },
          customer: { select: { id: true, name: true, phone: true } },
        },
      },
    },
  });

  await logDealActivity(existing.dealId, actor.id, "DEAL_WARNING_UPDATED", {
    warningId,
    previousType: existing.type,
    newType: updated.type,
  });

  // If type was escalated, notify employee
  if (data.type && data.type !== existing.type) {
    const newTitle = TYPE_TITLES[data.type] || "تنبيه إداري";
    await sendNotification({
      userId: existing.employeeId,
      title: `تم تعديل تصنيف الإجراء إلى: ${newTitle}`,
      message: `قام المشرف ${actor.name || "المشرف"} بتحديث الإجراء المسجل بخصوص الصفقة "${existing.deal.title}" إلى (${newTitle}).`,
      type: "DEAL_WARNING",
      link: `/deals/${existing.dealId}`,
    });
  }

  const [resWithMsgs] = await attachMessagesToWarnings([updated]);
  return resWithMsgs;
}

/**
 * Build where clause for warnings based on actor permissions and filters
 */
async function buildWarningWhere(actor: any, filters: WarningFilters) {
  const userPermissions = (actor.role?.permissions as string[]) || [];
  const canReadAll = userPermissions.includes(Permissions.READ_ALL_DEAL_WARNINGS);
  const roleName = actor.role?.name;
  const isAdmin = roleName === Roles.ADMIN;
  const actorCompanyId = actor.companyId || actor.managedCompany?.id || null;

  const where: any = {};
  const dealWhere: any = {};

  if (!isAdmin && actorCompanyId) {
    dealWhere.companyId = actorCompanyId;
  }

  if (!canReadAll) {
    const reviewableUserIds = await getReviewableUserIds(actor);
    if (reviewableUserIds.length > 0) {
      const allowedEmployeeIds = Array.from(new Set([actor.id, ...reviewableUserIds]));
      if (filters.employeeId && allowedEmployeeIds.includes(filters.employeeId)) {
        where.employeeId = filters.employeeId;
      } else {
        where.employeeId = { in: allowedEmployeeIds };
      }
    } else {
      where.employeeId = actor.id;
    }
  } else {
    if (filters.employeeId) where.employeeId = filters.employeeId;
    if (filters.authorId) where.authorId = filters.authorId;

    if (!isAdmin && roleName === Roles.TEAM_LEADER) {
      const leaderTeamId = actor.teamId || actor.ledTeam?.id || null;
      const reviewableUserIds = await getReviewableUserIds(actor);
      if (leaderTeamId && reviewableUserIds.length > 0) {
        where.OR = [
          { deal: { teamId: leaderTeamId } },
          { employeeId: { in: reviewableUserIds } },
        ];
      } else if (leaderTeamId) {
        dealWhere.teamId = leaderTeamId;
      }
    } else if (!isAdmin && roleName === Roles.HEAD_OF_DEPARTMENT && actor.headedDepartment?.id) {
      const reviewableUserIds = await getReviewableUserIds(actor);
      if (reviewableUserIds.length > 0) {
        where.OR = [
          { deal: { team: { departmentId: actor.headedDepartment.id } } },
          { employeeId: { in: reviewableUserIds } },
        ];
      } else {
        dealWhere.team = { departmentId: actor.headedDepartment.id };
      }
    }
  }

  if (filters.dealId) where.dealId = filters.dealId;
  if (filters.type) where.type = filters.type;
  if (filters.visibility) where.visibility = filters.visibility;

  if (filters.teamId) {
    const isTeamLeader = !isAdmin && roleName === Roles.TEAM_LEADER;
    if (!isTeamLeader) {
      dealWhere.teamId = filters.teamId;
    }
  }

  if (Object.keys(dealWhere).length > 0) {
    where.deal = dealWhere;
  }

  if (filters.startDate || filters.endDate) {
    where.createdAt = {};
    if (filters.startDate) where.createdAt.gte = new Date(filters.startDate);
    if (filters.endDate) {
      const end = new Date(filters.endDate);
      end.setHours(23, 59, 59, 999);
      where.createdAt.lte = end;
    }
  }

  return where;
}

/**
 * List deal warnings with pagination & filtering
 */
export async function getDealWarnings(actor: any, filters: WarningFilters) {
  const page = filters.page || 1;
  const limit = filters.limit || 20;
  const skip = (page - 1) * limit;

  const where = await buildWarningWhere(actor, filters);

  const [warnings, total] = await Promise.all([
    prisma.dealWarning.findMany({
      where,
      include: {
        employee: { select: { id: true, name: true, email: true, jobTitle: true } },
        author: { select: { id: true, name: true, email: true } },
        deal: {
          select: {
            id: true,
            title: true,
            team: { select: { id: true, name: true } },
            customer: { select: { id: true, name: true, phone: true } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
      skip,
      take: limit,
    }),
    prisma.dealWarning.count({ where }),
  ]);

  const warningsWithMessages = await attachMessagesToWarnings(warnings);

  return {
    warnings: warningsWithMessages,
    total,
    page,
    totalPages: Math.ceil(total / limit),
  };
}

/**
 * Get all warnings on a specific deal
 */
export async function getWarningsForDeal(dealId: string, actor: any) {
  const deal = await prisma.deal.findUnique({
    where: { id: dealId },
    select: { id: true, assignedToId: true, teamId: true, companyId: true },
  });

  if (!deal) throw new AppError("الصفقة غير موجودة", 404);

  const isAdmin = actor.role?.name === Roles.ADMIN;
  const actorCompanyId = actor.companyId || actor.managedCompany?.id || null;
  if (!isAdmin && actorCompanyId && deal.companyId && deal.companyId !== actorCompanyId) {
    throw new AppError("غير مصرح لك بعرض إنذارات صفقة لا تنتمي لشركتك", 403);
  }

  const userPermissions = (actor.role?.permissions as string[]) || [];
  const canReadAll = userPermissions.includes(Permissions.READ_ALL_DEAL_WARNINGS);

  const where: any = { dealId };

  if (!canReadAll && deal.assignedToId !== actor.id) {
    const reviewableUserIds = await getReviewableUserIds(actor);
    const canReviewDealOwner = Boolean(deal.assignedToId && reviewableUserIds.includes(deal.assignedToId));
    if (!canReviewDealOwner) {
      where.visibility = "TEAM_PUBLIC";
    }
  }

  const warnings = await prisma.dealWarning.findMany({
    where,
    include: {
      employee: { select: { id: true, name: true, email: true } },
      author: { select: { id: true, name: true, email: true } },
    },
    orderBy: { createdAt: "desc" },
  });

  return attachMessagesToWarnings(warnings);
}

/**
 * Get employee warnings summary & performance impact report
 */
export async function getEmployeeWarningsSummary(actor: any, filters: WarningFilters) {
  const userPermissions = (actor.role?.permissions as string[]) || [];
  const canReadAll = userPermissions.includes(Permissions.READ_ALL_DEAL_WARNINGS);

  if (!canReadAll) {
    throw new AppError("غير مصرح لك باستعراض ملخص تقييم الموظفين", 403);
  }

  const where = await buildWarningWhere(actor, filters);

  const warnings = await prisma.dealWarning.findMany({
    where,
    include: {
      employee: {
        select: {
          id: true,
          name: true,
          email: true,
          jobTitle: true,
          team: { select: { id: true, name: true } },
        },
      },
      author: { select: { id: true, name: true } },
      deal: { select: { id: true, title: true } },
    },
    orderBy: { createdAt: "desc" },
  });

  const warningsWithMessages = await attachMessagesToWarnings(warnings);

  // Group by employee
  const employeeMap = new Map<string, {
    employee: any;
    totalWarnings: number;
    notesCount: number;
    warningsCount: number;
    penaltiesCount: number;
    publicWarnings: number;
    privateWarnings: number;
    warnings: any[];
  }>();

  for (const w of warningsWithMessages) {
    const empId = w.employeeId;
    if (!employeeMap.has(empId)) {
      employeeMap.set(empId, {
        employee: w.employee,
        totalWarnings: 0,
        notesCount: 0,
        warningsCount: 0,
        penaltiesCount: 0,
        publicWarnings: 0,
        privateWarnings: 0,
        warnings: [],
      });
    }
    const item = employeeMap.get(empId)!;
    item.totalWarnings += 1;
    if (w.type === "NOTE") item.notesCount += 1;
    else if (w.type === "WARNING") item.warningsCount += 1;
    else if (w.type === "PENALTY") item.penaltiesCount += 1;

    if (w.visibility === "TEAM_PUBLIC") item.publicWarnings += 1;
    else item.privateWarnings += 1;

    item.warnings.push({
      id: w.id,
      content: w.content,
      type: w.type,
      visibility: w.visibility,
      messageIds: w.messageIds,
      messages: w.messages,
      createdAt: w.createdAt,
      author: w.author,
      deal: w.deal,
    });
  }

  return Array.from(employeeMap.values()).sort((a, b) => b.totalWarnings - a.totalWarnings);
}

/**
 * Export Deal Warnings report to Excel
 */
export async function exportDealWarningsExcel(actor: any, filters: WarningFilters) {
  const where = await buildWarningWhere(actor, filters);

  const warnings = await prisma.dealWarning.findMany({
    where,
    include: {
      employee: {
        select: {
          id: true,
          name: true,
          email: true,
          jobTitle: true,
          team: { select: { id: true, name: true } },
        },
      },
      author: { select: { id: true, name: true } },
      deal: {
        select: {
          id: true,
          title: true,
          team: { select: { id: true, name: true } },
          customer: { select: { id: true, name: true, phone: true } },
        },
      },
    },
    orderBy: { createdAt: "desc" },
  });

  const warningsWithMessages = await attachMessagesToWarnings(warnings);
  const wb = new ExcelJS.Workbook();

  // Group by employee
  const employeeMap = new Map<string, {
    employee: any;
    total: number;
    notes: number;
    warnings: number;
    penalties: number;
    publicCount: number;
    privateCount: number;
    notesList: string[];
    warningsList: string[];
    penaltiesList: string[];
    messagesList: string[];
    rawWarnings: any[];
  }>();

  const TYPE_NAMES: Record<string, string> = {
    NOTE: "ملاحظة توجيهية",
    WARNING: "تحذير إداري",
    PENALTY: "إنذار رسمي",
  };

  for (const w of warningsWithMessages) {
    const empId = w.employeeId;
    if (!employeeMap.has(empId)) {
      employeeMap.set(empId, {
        employee: w.employee,
        total: 0,
        notes: 0,
        warnings: 0,
        penalties: 0,
        publicCount: 0,
        privateCount: 0,
        notesList: [],
        warningsList: [],
        penaltiesList: [],
        messagesList: [],
        rawWarnings: [],
      });
    }
    const item = employeeMap.get(empId)!;
    item.total += 1;
    if (w.visibility === "TEAM_PUBLIC") item.publicCount += 1;
    else item.privateCount += 1;

    item.rawWarnings.push(w);

    const dateStr = new Date(w.createdAt).toISOString().slice(0, 10);
    const dealTitle = w.deal?.title || w.deal?.customer?.name || w.deal?.customer?.phone || "-";
    const visibilityLabel = w.visibility === "TEAM_PUBLIC" ? "علني بالتيم" : "خاص";
    const authorName = w.author?.name || "المشرف";
    const entryText = `[${dateStr}] صفقة: ${dealTitle} | بواسطة: ${authorName} (${visibilityLabel})\n• ${w.content}`;

    if (w.type === "NOTE") {
      item.notes += 1;
      item.notesList.push(`${item.notesList.length + 1}) ${entryText}`);
    } else if (w.type === "WARNING") {
      item.warnings += 1;
      item.warningsList.push(`${item.warningsList.length + 1}) ${entryText}`);
    } else if (w.type === "PENALTY") {
      item.penalties += 1;
      item.penaltiesList.push(`${item.penaltiesList.length + 1}) ${entryText}`);
    }

    if (w.messages && w.messages.length > 0) {
      for (const m of w.messages) {
        const sender = m.from === "customer" ? "العميل" : "الموظف";
        item.messagesList.push(`• [${dateStr} - ${sender}]: "${m.content || m.caption || '-'}" (بخصوص: ${dealTitle})`);
      }
    }
  }

  const sortedSummary = Array.from(employeeMap.values()).sort((a, b) => b.total - a.total);

  // -------------------------------------------------------------
  // Sheet 1: ملخص الموظفين وتفاصيل الإجراءات (كل موظف صف واحد فقط)
  // -------------------------------------------------------------
  const wsSummary = wb.addWorksheet("ملخص الموظفين وتفاصيل الإجراءات", { views: [{ rightToLeft: true }] });
  wsSummary.columns = [
    { header: "اسم الموظف", key: "employeeName", width: 25 },
    { header: "البريد الإلكتروني", key: "employeeEmail", width: 28 },
    { header: "الفريق", key: "teamName", width: 20 },
    { header: "المسمى الوظيفي", key: "jobTitle", width: 20 },
    { header: "ملاحظات عادية", key: "notesCount", width: 14 },
    { header: "تحذيرات إدارية", key: "warningsCount", width: 14 },
    { header: "إنذارات رسمية", key: "penaltiesCount", width: 14 },
    { header: "إجمالي الإجراءات", key: "totalWarnings", width: 16 },
    { header: "مستوى تقييم الأثر", key: "alertLevel", width: 22 },
    { header: "تفاصيل الملاحظات التوجيهية", key: "notesDetails", width: 45 },
    { header: "تفاصيل التحذيرات الإدارية", key: "warningsDetails", width: 45 },
    { header: "تفاصيل الإنذارات الرسمية", key: "penaltiesDetails", width: 45 },
    { header: "الرسائل المقتبسة من المحادثات", key: "messagesDetails", width: 45 },
  ];
  wsSummary.getRow(1).font = { bold: true };
  wsSummary.getRow(1).height = 28;
  wsSummary.getRow(1).alignment = { vertical: "middle", horizontal: "center" };

  for (const item of sortedSummary) {
    let alertLevel = "منخفض (مقبول)";
    if (item.penalties >= 2 || item.total >= 5) alertLevel = "مرتفع جداً (حرج)";
    else if (item.warnings >= 2 || item.total >= 3) alertLevel = "متوسط (يحتاج متابعة)";

    const row = wsSummary.addRow({
      employeeName: item.employee.name || "-",
      employeeEmail: item.employee.email || "-",
      teamName: item.employee.team?.name || "-",
      jobTitle: item.employee.jobTitle || "-",
      notesCount: item.notes,
      warningsCount: item.warnings,
      penaltiesCount: item.penalties,
      totalWarnings: item.total,
      alertLevel,
      notesDetails: item.notesList.length > 0 ? item.notesList.join("\n\n") : "لا توجد",
      warningsDetails: item.warningsList.length > 0 ? item.warningsList.join("\n\n") : "لا توجد",
      penaltiesDetails: item.penaltiesList.length > 0 ? item.penaltiesList.join("\n\n") : "لا توجد",
      messagesDetails: item.messagesList.length > 0 ? item.messagesList.join("\n") : "لا توجد",
    });

    row.alignment = { vertical: "top", wrapText: true };
  }

  // -------------------------------------------------------------
  // Sheet 2: السجل التفصيلي المدمج (اسم الموظف مدمج في خلية واحدة رأسية)
  // -------------------------------------------------------------
  const wsDetailed = wb.addWorksheet("السجل التفصيلي المدمج", { views: [{ rightToLeft: true }] });
  wsDetailed.columns = [
    { header: "اسم الموظف", key: "employeeName", width: 25 },
    { header: "البريد الإلكتروني", key: "employeeEmail", width: 28 },
    { header: "الفريق", key: "teamName", width: 20 },
    { header: "نوع الإجراء", key: "type", width: 16 },
    { header: "الصفقة", key: "dealTitle", width: 26 },
    { header: "المشرف", key: "authorName", width: 20 },
    { header: "طريقة النشر", key: "visibility", width: 16 },
    { header: "تاريخ الإجراء", key: "createdAt", width: 20 },
    { header: "نص الملاحظة / الإنذار", key: "content", width: 45 },
    { header: "الرسائل المرتبطة", key: "messages", width: 35 },
  ];
  wsDetailed.getRow(1).font = { bold: true };
  wsDetailed.getRow(1).height = 28;
  wsDetailed.getRow(1).alignment = { vertical: "middle", horizontal: "center" };

  let currentExcelRow = 2;
  for (const item of sortedSummary) {
    const startRow = currentExcelRow;
    for (const w of item.rawWarnings) {
      const visibilityLabel = w.visibility === "TEAM_PUBLIC" ? "علني بالتيم" : "خاص";
      const dealTitle = w.deal?.title || w.deal?.customer?.name || w.deal?.customer?.phone || "-";
      const msgsSnippet = (w.messages || []).map((m: any) => `[${m.from}]: "${m.content || m.caption || ''}"`).join("\n");

      wsDetailed.addRow({
        employeeName: item.employee.name || "-",
        employeeEmail: item.employee.email || "-",
        teamName: item.employee.team?.name || "-",
        type: TYPE_NAMES[w.type] || w.type,
        dealTitle,
        authorName: w.author?.name || "-",
        visibility: visibilityLabel,
        createdAt: new Date(w.createdAt).toISOString().slice(0, 16).replace("T", " "),
        content: w.content,
        messages: msgsSnippet || "-",
      });
      currentExcelRow++;
    }
    const endRow = currentExcelRow - 1;

    // Merge employee identity cells vertically across their warnings so the name appears ONLY ONCE
    if (endRow > startRow) {
      wsDetailed.mergeCells(startRow, 1, endRow, 1);
      wsDetailed.mergeCells(startRow, 2, endRow, 2);
      wsDetailed.mergeCells(startRow, 3, endRow, 3);
      wsDetailed.getCell(startRow, 1).alignment = { vertical: "middle", horizontal: "center" };
      wsDetailed.getCell(startRow, 2).alignment = { vertical: "middle", horizontal: "center" };
      wsDetailed.getCell(startRow, 3).alignment = { vertical: "middle", horizontal: "center" };
    }
  }

  return wb;
}

/**
 * Export Deal Warnings report to PDF (One dossier page per employee)
 */
export async function exportDealWarningsPdf(actor: any, filters: WarningFilters) {
  const where = await buildWarningWhere(actor, filters);

  const warnings = await prisma.dealWarning.findMany({
    where,
    include: {
      employee: {
        select: {
          id: true,
          name: true,
          email: true,
          jobTitle: true,
          team: { select: { id: true, name: true } },
        },
      },
      author: { select: { id: true, name: true } },
      deal: {
        select: {
          id: true,
          title: true,
          team: { select: { id: true, name: true } },
          customer: { select: { id: true, name: true, phone: true } },
        },
      },
    },
    orderBy: { createdAt: "desc" },
  });

  const warningsWithMessages = await attachMessagesToWarnings(warnings);

  // Group by employee
  const employeeMap = new Map<string, {
    employee: any;
    totalWarnings: number;
    notesCount: number;
    warningsCount: number;
    penaltiesCount: number;
    publicWarnings: number;
    privateWarnings: number;
    alertLevel: string;
    warnings: any[];
  }>();

  for (const w of warningsWithMessages) {
    const empId = w.employeeId;
    if (!employeeMap.has(empId)) {
      employeeMap.set(empId, {
        employee: {
          id: w.employee.id,
          name: w.employee.name,
          email: w.employee.email,
          jobTitle: w.employee.jobTitle,
          teamName: w.deal?.team?.name || w.employee?.team?.name || null,
        },
        totalWarnings: 0,
        notesCount: 0,
        warningsCount: 0,
        penaltiesCount: 0,
        publicWarnings: 0,
        privateWarnings: 0,
        alertLevel: "منخفض (مقبول)",
        warnings: [],
      });
    }
    const item = employeeMap.get(empId)!;
    item.totalWarnings += 1;
    if (w.type === "NOTE") item.notesCount += 1;
    else if (w.type === "WARNING") item.warningsCount += 1;
    else if (w.type === "PENALTY") item.penaltiesCount += 1;

    if (w.visibility === "TEAM_PUBLIC") item.publicWarnings += 1;
    else item.privateWarnings += 1;

    item.warnings.push({
      id: w.id,
      type: w.type as "NOTE" | "WARNING" | "PENALTY",
      visibility: w.visibility as "PRIVATE" | "TEAM_PUBLIC",
      content: w.content,
      createdAt: w.createdAt,
      authorName: w.author?.name || "المشرف",
      dealTitle: w.deal?.title || w.deal?.customer?.name || w.deal?.customer?.phone || "الصفقة",
      messages: w.messages || [],
    });
  }

  for (const item of employeeMap.values()) {
    if (item.penaltiesCount >= 2 || item.totalWarnings >= 5) {
      item.alertLevel = "مرتفع جداً (حرج)";
    } else if (item.warningsCount >= 2 || item.totalWarnings >= 3) {
      item.alertLevel = "متوسط (يحتاج متابعة)";
    }
  }

  const profiles = Array.from(employeeMap.values()).sort((a, b) => b.totalWarnings - a.totalWarnings);

  return buildDealWarningsPdf(profiles, {
    title: "بطاقة تقييم أداء الموظف والملاحظات الإدارية",
  });
}
