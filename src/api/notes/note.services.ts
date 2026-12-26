import type { Prisma } from "../../../generated/prisma/index.js";
import { prisma } from "../../lib/prisma.js";
import { AppError } from "../../utils/appError.js";
import { Roles } from "../../constants/roles.js";
import { Permissions } from "../../constants/permissions.js";
import {
  getActorCompanyId,
  getDepartmentUserIds,
  getReviewableUserIds,
} from "../../utils/scope.js";
import type {
  CreateCustomerScopedNoteInput,
  CreateNoteInput,
  CreateScopedNoteInput,
  ListNotesQuery,
  UpdateNoteInput,
} from "./note.schema.js";
import { storeNoteFiles } from "./note.attachments.js";

const NOTE_INCLUDE = {
  author: {
    select: {
      id: true,
      name: true,
      email: true,
      profileImageUrl: true,
    },
  },
  deal: {
    select: {
      id: true,
      title: true,
      status: true,
    },
  },
  attachments: {
    select: {
      id: true,
      type: true,
      url: true,
      fileName: true,
      mimeType: true,
      size: true,
      createdAt: true,
    },
    orderBy: [{ createdAt: "asc" }, { position: "asc" }],
  },
} satisfies Prisma.CustomerNoteInclude;

function assertNoteNotEmpty(content: string, attachmentCount: number) {
  if (!content && attachmentCount === 0) {
    throw new AppError("يجب كتابة محتوى الملاحظة أو إرفاق ملف", 400);
  }
}

function serializeNote<T extends { authorId: string }>(note: T, currentUserId: string) {
  return {
    ...note,
    isOwner: note.authorId === currentUserId,
  };
}

async function assertDealAccess(
  deal: {
    id: string;
    companyId?: string | null;
    teamId?: string | null;
    assignedToId?: string | null;
  },
  user: any,
) {
  const roleName = user?.role?.name;
  if (roleName === Roles.ADMIN) return;

  const actorCompanyId = getActorCompanyId(user);
  if (actorCompanyId && deal.companyId && deal.companyId !== actorCompanyId) {
    throw new AppError("غير مصرح لك بالوصول لصفقة لا تنتمي لشركتك", 403);
  }

  if (roleName === Roles.MANAGER) return;

  if (deal.assignedToId === user?.id) return;

  if (roleName === Roles.HEAD_OF_DEPARTMENT) {
    const deptId = user?.headedDepartment?.id || user?.departmentId || null;
    if (deptId && deal.teamId) {
      const team = await prisma.team.findUnique({
        where: { id: deal.teamId },
        select: { departmentId: true },
      });
      if (team?.departmentId === deptId) return;
    }
    const reviewableUserIds = await getReviewableUserIds(user);
    if (deal.assignedToId && reviewableUserIds.includes(deal.assignedToId)) return;
    throw new AppError("غير مصرح لك بالوصول لصفقة خارج قسمك", 403);
  }

  if (roleName === Roles.TEAM_LEADER) {
    const leaderTeamId = user?.ledTeam?.id || user?.teamId || null;
    if (leaderTeamId && deal.teamId === leaderTeamId) return;
    const reviewableUserIds = await getReviewableUserIds(user);
    if (deal.assignedToId && reviewableUserIds.includes(deal.assignedToId)) return;
    throw new AppError("غير مصرح لك بالوصول لصفقة خارج فريقك", 403);
  }

  const reviewableUserIds = await getReviewableUserIds(user);
  if (deal.assignedToId && reviewableUserIds.includes(deal.assignedToId)) return;
  throw new AppError("غير مصرح لك بالوصول لهذه الصفقة", 403);
}

async function assertCustomerAccess(
  customer: { id: string; companyId: string },
  user: any,
) {
  const roleName = user?.role?.name;
  if (roleName === Roles.ADMIN) return;

  const actorCompanyId = getActorCompanyId(user);
  if (!actorCompanyId || customer.companyId !== actorCompanyId) {
    throw new AppError("غير مصرح لك بالوصول لعميل لا ينتمي لشركتك", 403);
  }

  if (roleName === Roles.MANAGER) return;

  // Allow if the user is directly assigned a deal or chat for this customer
  const [directDeal, directChat] = await Promise.all([
    prisma.deal.findFirst({
      where: { customerId: customer.id, assignedToId: user.id },
      select: { id: true },
    }),
    prisma.chat.findFirst({
      where: { customerId: customer.id, assignedTo: user.id },
      select: { id: true },
    }),
  ]);
  if (directDeal || directChat) return;

  const hasAllChats = Boolean(user?.role?.permissions?.includes(Permissions.READ_ALL_CHATS));
  if (
    hasAllChats ||
    roleName === Roles.HEAD_OF_DEPARTMENT ||
    roleName === Roles.TEAM_LEADER
  ) {
    const scopedUserIds = await getDepartmentUserIds(user);
    if (scopedUserIds === null) return;
    if (scopedUserIds.length > 0) {
      const [scopedDeal, scopedChat, anyChat] = await Promise.all([
        prisma.deal.findFirst({
          where: { customerId: customer.id, assignedToId: { in: scopedUserIds } },
          select: { id: true },
        }),
        prisma.chat.findFirst({
          where: {
            customerId: customer.id,
            OR: [
              { userId: { in: scopedUserIds } },
              { assignedTo: { in: scopedUserIds } },
            ],
          },
          select: { id: true },
        }),
        prisma.chat.findFirst({
          where: { customerId: customer.id },
          select: { id: true },
        }),
      ]);
      if (scopedDeal || scopedChat || !anyChat) return;
    }
  }

  const reviewableUserIds = await getReviewableUserIds(user);
  if (reviewableUserIds.length > 0) {
    const reviewableDeal = await prisma.deal.findFirst({
      where: {
        customerId: customer.id,
        assignedToId: { in: reviewableUserIds },
      },
      select: { id: true },
    });
    if (reviewableDeal) return;
  }

  throw new AppError("غير مصرح لك بالوصول لهذا العميل", 403);
}

function buildVisibilityWhere(userId: string, visibility?: "PRIVATE" | "SHARED") {
  if (visibility === "PRIVATE") {
    return { authorId: userId, visibility: "PRIVATE" as const };
  }
  if (visibility === "SHARED") {
    return { visibility: "SHARED" as const };
  }
  return {
    OR: [{ authorId: userId }, { visibility: "SHARED" as const }],
  };
}

export async function createNoteForDeal(
  dealId: string,
  data: CreateScopedNoteInput,
  user: any,
  files: Express.Multer.File[] = [],
) {
  assertNoteNotEmpty(data.content, files.length);

  const deal = await prisma.deal.findUnique({
    where: { id: dealId },
    select: {
      id: true,
      customerId: true,
      companyId: true,
      teamId: true,
      assignedToId: true,
      customer: { select: { companyId: true } },
    },
  });

  if (!deal) {
    throw new AppError("الصفقة غير موجودة", 404);
  }

  await assertDealAccess(deal, user);

  const companyId = deal.companyId || deal.customer.companyId;
  const attachments = await storeNoteFiles(files);
  const created = await prisma.customerNote.create({
    data: {
      companyId,
      customerId: deal.customerId,
      dealId: deal.id,
      authorId: user.id,
      content: data.content,
      visibility: data.visibility ?? "PRIVATE",
      isPinned: data.isPinned ?? false,
      ...(attachments.length ? { attachments: { create: attachments } } : {}),
    },
    include: NOTE_INCLUDE,
  });

  return serializeNote(created, user.id);
}

export async function createNoteForCustomer(
  customerId: string,
  data: CreateCustomerScopedNoteInput,
  user: any,
  files: Express.Multer.File[] = [],
) {
  assertNoteNotEmpty(data.content, files.length);

  const customer = await prisma.customer.findUnique({
    where: { id: customerId },
    select: { id: true, companyId: true },
  });

  if (!customer) {
    throw new AppError("العميل غير موجود", 404);
  }

  let resolvedDealId: string | null = null;
  if (data.dealId) {
    const deal = await prisma.deal.findUnique({
      where: { id: data.dealId },
      select: {
        id: true,
        customerId: true,
        companyId: true,
        teamId: true,
        assignedToId: true,
      },
    });
    if (!deal) {
      throw new AppError("الصفقة غير موجودة", 404);
    }
    if (deal.customerId !== customer.id) {
      throw new AppError("الصفقة المحددة لا تنتمي لهذا العميل", 400);
    }
    await assertDealAccess(deal, user);
    resolvedDealId = deal.id;
  } else {
    await assertCustomerAccess(customer, user);
  }

  const attachments = await storeNoteFiles(files);
  const created = await prisma.customerNote.create({
    data: {
      companyId: customer.companyId,
      customerId: customer.id,
      dealId: resolvedDealId,
      authorId: user.id,
      content: data.content,
      visibility: data.visibility ?? "PRIVATE",
      isPinned: data.isPinned ?? false,
      ...(attachments.length ? { attachments: { create: attachments } } : {}),
    },
    include: NOTE_INCLUDE,
  });

  return serializeNote(created, user.id);
}

export async function createNote(
  data: CreateNoteInput,
  user: any,
  files: Express.Multer.File[] = [],
) {
  if (data.dealId && !data.customerId) {
    return createNoteForDeal(data.dealId, data, user, files);
  }
  return createNoteForCustomer(
    data.customerId!,
    {
      content: data.content,
      visibility: data.visibility,
      isPinned: data.isPinned,
      dealId: data.dealId ?? null,
    },
    user,
    files,
  );
}

export async function getNotesForDeal(
  dealId: string,
  query: ListNotesQuery,
  user: any,
) {
  const deal = await prisma.deal.findUnique({
    where: { id: dealId },
    select: {
      id: true,
      customerId: true,
      companyId: true,
      teamId: true,
      assignedToId: true,
    },
  });

  if (!deal) {
    throw new AppError("الصفقة غير موجودة", 404);
  }

  await assertDealAccess(deal, user);

  const page = query.page || 1;
  const limit = query.limit || 30;
  const skip = (page - 1) * limit;

  const where: any = {
    AND: [
      query.includeCustomerNotes
        ? { customerId: deal.customerId }
        : { dealId: deal.id },
      buildVisibilityWhere(user.id, query.visibility),
      ...(query.isPinned !== undefined ? [{ isPinned: query.isPinned }] : []),
      ...(query.search
        ? [{ content: { contains: query.search, mode: "insensitive" } }]
        : []),
    ],
  };

  const [notes, total] = await Promise.all([
    prisma.customerNote.findMany({
      where,
      include: NOTE_INCLUDE,
      orderBy: [{ isPinned: "desc" }, { createdAt: "desc" }],
      skip,
      take: limit,
    }),
    prisma.customerNote.count({ where }),
  ]);

  return {
    notes: notes.map((n) => serializeNote(n, user.id)),
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    },
  };
}

export async function getNotesForCustomer(
  customerId: string,
  query: ListNotesQuery,
  user: any,
) {
  const customer = await prisma.customer.findUnique({
    where: { id: customerId },
    select: { id: true, companyId: true },
  });

  if (!customer) {
    throw new AppError("العميل غير موجود", 404);
  }

  await assertCustomerAccess(customer, user);

  const page = query.page || 1;
  const limit = query.limit || 30;
  const skip = (page - 1) * limit;

  const where: any = {
    AND: [
      { customerId: customer.id },
      ...(query.onlyGeneral ? [{ dealId: null }] : []),
      ...(!query.onlyGeneral && query.dealId ? [{ dealId: query.dealId }] : []),
      buildVisibilityWhere(user.id, query.visibility),
      ...(query.isPinned !== undefined ? [{ isPinned: query.isPinned }] : []),
      ...(query.search
        ? [{ content: { contains: query.search, mode: "insensitive" } }]
        : []),
    ],
  };

  const [notes, total] = await Promise.all([
    prisma.customerNote.findMany({
      where,
      include: NOTE_INCLUDE,
      orderBy: [{ isPinned: "desc" }, { createdAt: "desc" }],
      skip,
      take: limit,
    }),
    prisma.customerNote.count({ where }),
  ]);

  return {
    notes: notes.map((n) => serializeNote(n, user.id)),
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    },
  };
}

export async function updateNote(
  noteId: string,
  data: UpdateNoteInput,
  user: any,
  files: Express.Multer.File[] = [],
) {
  const removeIds = data.removeAttachmentIds ?? [];
  if (
    data.content === undefined &&
    data.visibility === undefined &&
    data.isPinned === undefined &&
    removeIds.length === 0 &&
    files.length === 0
  ) {
    throw new AppError("يجب إرسال حقل واحد على الأقل للتحديث", 400);
  }

  const note = await prisma.customerNote.findUnique({
    where: { id: noteId },
    select: {
      id: true,
      authorId: true,
      content: true,
      attachments: { select: { id: true } },
    },
  });

  if (!note) {
    throw new AppError("الملاحظة غير موجودة", 404);
  }

  if (note.authorId !== user.id) {
    throw new AppError("غير مصرح لك بتعديل ملاحظة كتبها موظف آخر", 403);
  }

  const remaining = note.attachments.filter((a) => !removeIds.includes(a.id)).length;
  assertNoteNotEmpty(data.content ?? note.content, remaining + files.length);

  const attachments = await storeNoteFiles(files);

  const updateData: Prisma.CustomerNoteUpdateInput = {};
  if (data.content !== undefined) updateData.content = data.content;
  if (data.visibility !== undefined) updateData.visibility = data.visibility;
  if (data.isPinned !== undefined) updateData.isPinned = data.isPinned;
  if (removeIds.length || attachments.length) {
    updateData.attachments = {
      // Nested deleteMany only matches attachments of this note
      ...(removeIds.length ? { deleteMany: { id: { in: removeIds } } } : {}),
      ...(attachments.length ? { create: attachments } : {}),
    };
  }

  const updated = await prisma.customerNote.update({
    where: { id: noteId },
    data: updateData,
    include: NOTE_INCLUDE,
  });

  return serializeNote(updated, user.id);
}

export async function togglePinNote(
  noteId: string,
  user: any,
  explicitIsPinned?: boolean,
) {
  const note = await prisma.customerNote.findUnique({
    where: { id: noteId },
    select: { id: true, authorId: true, isPinned: true },
  });

  if (!note) {
    throw new AppError("الملاحظة غير موجودة", 404);
  }

  if (note.authorId !== user.id) {
    throw new AppError("غير مصرح لك بتعديل تثبيت ملاحظة كتبها موظف آخر", 403);
  }

  const nextPinned =
    explicitIsPinned !== undefined ? explicitIsPinned : !note.isPinned;

  const updated = await prisma.customerNote.update({
    where: { id: noteId },
    data: { isPinned: nextPinned },
    include: NOTE_INCLUDE,
  });

  return serializeNote(updated, user.id);
}

export async function deleteNote(noteId: string, user: any) {
  const note = await prisma.customerNote.findUnique({
    where: { id: noteId },
    select: { id: true, authorId: true, visibility: true },
  });

  if (!note) {
    throw new AppError("الملاحظة غير موجودة", 404);
  }

  const isOwner = note.authorId === user.id;
  const isAdminDeletingShared =
    user?.role?.name === Roles.ADMIN && note.visibility === "SHARED";

  if (!isOwner && !isAdminDeletingShared) {
    throw new AppError("غير مصرح لك بحذف هذه الملاحظة", 403);
  }

  await prisma.customerNote.delete({ where: { id: noteId } });
  return { id: noteId };
}
