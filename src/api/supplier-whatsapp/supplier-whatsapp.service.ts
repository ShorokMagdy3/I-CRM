import sharp from "sharp";
import { prisma } from "../../lib/prisma.js";
import { Roles } from "../../constants/roles.js";
import { AppError } from "../../utils/appError.js";
import { normalizePhoneNumber } from "../../utils/normalizePhone.js";
import { uploadToS3 } from "../../utils/s3.js";
import { convertVoiceBuffer } from "../../utils/convertFile.js";
import {
  dispatchSupplierWaCommand,
  publishSupplierWaEvent,
} from "../../services/supplierWhatsapp/redisBridge.js";
import {
  buildMentionLookupMap,
  canViewSupplierSensitiveInfo,
  getSupplierDisplayName,
  serializeSupplier,
  serializeSupplierChat,
  serializeSupplierMessage,
} from "../../services/supplierWhatsapp/serializer.js";
import {
  formatOutgoingCaption,
  formatOutgoingText,
} from "../../workers/processors/sendMessage.js";

export function resolveShouldIncludeSenderName(
  user: any,
  body: {
    includeSenderName?: boolean | string;
    showSenderName?: boolean | string;
  },
): boolean {
  if (body.includeSenderName !== undefined) {
    return body.includeSenderName === true || body.includeSenderName === "true";
  }
  if (body.showSenderName !== undefined) {
    return body.showSenderName === true || body.showSenderName === "true";
  }
  return Boolean(user?.showNameInMessages);
}

const CLOSED_SESSION_STATUSES = ["DISCONNECTED", "QR_READY"] as const;

function isSessionClosed(status: string | null | undefined): boolean {
  return !status || (CLOSED_SESSION_STATUSES as readonly string[]).includes(status);
}

function assertSessionOpenForChats(session: { status?: string | null }) {
  if (isSessionClosed(session.status)) {
    throw new AppError("جلسة واتساب الموردين غير متصلة حالياً", 409);
  }
}

async function markUserChatReadState(chatId: string, userId: string, at = new Date()) {
  await prisma.supplierChatReadState.upsert({
    where: { chatId_userId: { chatId, userId } },
    create: { chatId, userId, lastReadAt: at },
    update: { lastReadAt: at },
  });
}

async function computePerUserChatStates(
  user: any,
  chats: Array<{
    id: string;
    sessionId: string;
    lastMessageAt: Date | null;
    unreadCount: number;
    session?: { createdAt?: Date } | null;
  }>,
): Promise<{
  unreadByChat: Map<string, number>;
  muteByChat: Map<string, { isMuted: boolean; mutedUntil: Date | null }>;
}> {
  const unreadByChat = new Map<string, number>();
  const muteByChat = new Map<string, { isMuted: boolean; mutedUntil: Date | null }>();
  if (!user?.id || chats.length === 0) return { unreadByChat, muteByChat };

  const chatIds = chats.map((c) => c.id);
  const sessionIds = Array.from(new Set(chats.map((c) => c.sessionId)));
  const userTeamIds = [user?.teamId, user?.ledTeam?.id].filter(Boolean) as string[];

  const [readStates, userAssignments, teamAssignments] = await Promise.all([
    prisma.supplierChatReadState.findMany({
      where: { userId: user.id, chatId: { in: chatIds } },
      select: { chatId: true, lastReadAt: true, isMuted: true, mutedUntil: true },
    }),
    prisma.supplierSessionUser.findMany({
      where: { userId: user.id, sessionId: { in: sessionIds } },
      select: { sessionId: true, createdAt: true },
    }),
    userTeamIds.length > 0
      ? prisma.supplierSessionTeam.findMany({
          where: { teamId: { in: userTeamIds }, sessionId: { in: sessionIds } },
          select: { sessionId: true, createdAt: true },
        })
      : Promise.resolve([]),
  ]);

  const nowMs = Date.now();
  const readStateMap = new Map(readStates.map((r) => [r.chatId, r]));
  for (const r of readStates) {
    const activeMute = Boolean(r.isMuted && (!r.mutedUntil || r.mutedUntil.getTime() > nowMs));
    muteByChat.set(r.chatId, {
      isMuted: activeMute,
      mutedUntil: activeMute ? (r.mutedUntil ?? null) : null,
    });
  }
  const sessionBaselineMap = new Map<string, Date>();
  for (const a of [...userAssignments, ...teamAssignments]) {
    const prev = sessionBaselineMap.get(a.sessionId);
    if (!prev || a.createdAt.getTime() < prev.getTime()) {
      sessionBaselineMap.set(a.sessionId, a.createdAt);
    }
  }

  const chatsNeedingCount: Array<{
    id: string;
    cutoff: Date;
    hasReadState: boolean;
    fallbackUnread: number;
  }> = [];
  let minCutoff: Date | null = null;

  for (const chat of chats) {
    const stateRow = readStateMap.get(chat.id);
    const lastReadAt = stateRow?.lastReadAt;
    const hasReadState = Boolean(lastReadAt);
    const cutoff =
      lastReadAt ??
      sessionBaselineMap.get(chat.sessionId) ??
      chat.session?.createdAt ??
      new Date(0);

    if (!chat.lastMessageAt || chat.lastMessageAt.getTime() <= cutoff.getTime()) {
      unreadByChat.set(chat.id, hasReadState ? 0 : chat.unreadCount);
      continue;
    }

    chatsNeedingCount.push({
      id: chat.id,
      cutoff,
      hasReadState,
      fallbackUnread: chat.unreadCount,
    });
    if (!minCutoff || cutoff.getTime() < minCutoff.getTime()) {
      minCutoff = cutoff;
    }
  }

  if (chatsNeedingCount.length === 0 || !minCutoff) {
    return { unreadByChat, muteByChat };
  }

  const incomingMsgs = await prisma.supplierMessage.findMany({
    where: {
      chatId: { in: chatsNeedingCount.map((c) => c.id) },
      direction: "INCOMING",
      isDeleted: false,
      createdAt: { gt: minCutoff },
    },
    select: { chatId: true, createdAt: true },
  });

  const cutoffByChat = new Map(chatsNeedingCount.map((c) => [c.id, c]));
  const counts = new Map<string, number>();
  for (const m of incomingMsgs) {
    const info = cutoffByChat.get(m.chatId);
    if (info && m.createdAt.getTime() > info.cutoff.getTime()) {
      counts.set(m.chatId, (counts.get(m.chatId) ?? 0) + 1);
    }
  }

  for (const info of chatsNeedingCount) {
    const counted = counts.get(info.id) ?? 0;
    unreadByChat.set(info.id, info.hasReadState ? counted : Math.max(counted, info.fallbackUnread));
  }

  return { unreadByChat, muteByChat };
}

export function resolveSupplierCompanyId(user: any, requestedCompanyId?: string): string {
  const isSuperAdmin = user?.role?.name === Roles.ADMIN;
  const userCompanyId = user?.companyId || user?.managedCompany?.id || null;

  if (isSuperAdmin && requestedCompanyId) {
    return requestedCompanyId;
  }
  if (!userCompanyId) {
    throw new AppError("المستخدم غير مرتبط بشركة", 400);
  }
  if (requestedCompanyId && requestedCompanyId !== userCompanyId && !isSuperAdmin) {
    throw new AppError("غير مصرح لك بالوصول لبيانات شركة أخرى", 403);
  }
  return userCompanyId;
}

/**
 * Returns the list of sessionIds accessible to the user inside `companyId`.
 * Admins / Managers / MANAGE_SUPPLIER_WHATSAPP can access all company sessions.
 * Regular users can only access active sessions assigned to them directly or via their team.
 */
export async function getAccessibleSessionIds(
  user: any,
  companyId: string,
): Promise<string[]> {
  const canManageAll = canViewSupplierSensitiveInfo(user);
  if (canManageAll) {
    const all = await prisma.supplierWhatsAppSession.findMany({
      where: { companyId },
      select: { id: true },
    });
    return all.map((s) => s.id);
  }

  const userTeamIds = [user?.teamId, user?.ledTeam?.id].filter(Boolean) as string[];
  const sessions = await prisma.supplierWhatsAppSession.findMany({
    where: {
      companyId,
      isActive: true,
      OR: [
        { assignedUsers: { some: { userId: user.id } } },
        ...(userTeamIds.length > 0
          ? [{ assignedTeams: { some: { teamId: { in: userTeamIds } } } }]
          : []),
      ],
    },
    select: { id: true },
  });

  return sessions.map((s) => s.id);
}

async function assertSessionAccess(user: any, sessionId: string) {
  const session = await prisma.supplierWhatsAppSession.findUnique({
    where: { id: sessionId },
  });
  if (!session) {
    throw new AppError("جلسة واتساب الموردين غير موجودة", 404);
  }
  resolveSupplierCompanyId(user, session.companyId);

  if (!canViewSupplierSensitiveInfo(user)) {
    const accessibleIds = await getAccessibleSessionIds(user, session.companyId);
    if (!accessibleIds.includes(session.id)) {
      throw new AppError("غير مصرح لك بالوصول لهذا الرقم", 403);
    }
  }
  return session;
}

/**
 * Resolves which sessionId to use for creating a direct chat or group.
 * If omitted and the user has exactly 1 accessible session, auto-selects it.
 */
async function resolveTargetSession(
  user: any,
  companyId: string,
  requestedSessionId?: string,
) {
  if (requestedSessionId) {
    const session = await assertSessionAccess(user, requestedSessionId);
    if (session.companyId !== companyId) {
      throw new AppError("هذه الجلسة لا تنتمي لهذه الشركة", 403);
    }
    return session;
  }

  const accessibleIds = await getAccessibleSessionIds(user, companyId);
  if (accessibleIds.length === 0) {
    throw new AppError("لا يوجد رقم واتساب موردين مخصص لك حالياً", 403);
  }
  if (accessibleIds.length > 1) {
    throw new AppError("لديك أكثر من رقم موردين، يرجى تحديد الجلسة (sessionId)", 400);
  }

  const session = await prisma.supplierWhatsAppSession.findUnique({
    where: { id: accessibleIds[0]! },
  });
  if (!session) {
    throw new AppError("جلسة واتساب الموردين غير موجودة", 404);
  }
  return session;
}

async function getMentionMapForCompany(companyId: string) {
  const suppliers = await prisma.supplier.findMany({
    where: { companyId },
    select: { id: true, name: true, phone: true, jid: true, lid: true },
  });
  return buildMentionLookupMap(suppliers);
}

async function ensureSupplierByPhone(
  companyId: string,
  rawPhone: string,
  options?: {
    name?: string;
    notes?: string | null;
    verifyOnWhatsApp?: boolean;
    sessionId?: string;
  },
) {
  const normalizedPhone = normalizePhoneNumber(rawPhone);
  let jid = `${normalizedPhone}@s.whatsapp.net`;

  if (options?.verifyOnWhatsApp) {
    let targetSessionId = options.sessionId;
    if (!targetSessionId) {
      const connectedSession = await prisma.supplierWhatsAppSession.findFirst({
        where: { companyId, status: "CONNECTED", isActive: true },
        select: { id: true },
      });
      targetSessionId = connectedSession?.id;
    }
    if (!targetSessionId) {
      throw new AppError("لا توجد جلسة واتساب متصلة حالياً للتحقق من الرقم", 400);
    }

    const check = (await dispatchSupplierWaCommand<{ exists: boolean; jid: string | null }>(
      "check-whatsapp",
      { sessionId: targetSessionId, companyId, phone: normalizedPhone },
      { wait: true, timeoutMs: 15_000 },
    )) as { exists: boolean; jid: string | null };

    if (!check.exists) {
      throw new AppError("الرقم غير مسجل على واتساب", 400);
    }
    if (check.jid) {
      jid = check.jid;
    }
  }

  const existing = await prisma.supplier.findUnique({
    where: { companyId_phone: { companyId, phone: normalizedPhone } },
  });

  if (existing) {
    if (options?.name || options?.notes !== undefined) {
      return prisma.supplier.update({
        where: { id: existing.id },
        data: {
          ...(options.name ? { name: options.name.trim(), isRegistered: true } : {}),
          ...(options.notes !== undefined ? { notes: options.notes } : {}),
        },
      });
    }
    return existing;
  }

  return prisma.supplier.create({
    data: {
      companyId,
      phone: normalizedPhone,
      jid,
      name: options?.name?.trim() || null,
      notes: options?.notes ?? null,
      isRegistered: Boolean(options?.name?.trim()),
    },
  });
}

function serializeSession(session: any, canSeeSensitive: boolean) {
  const base = {
    id: session.id,
    companyId: session.companyId,
    label: session.label,
    status: session.status,
    isActive: session.isActive,
    connectedAt: session.connectedAt ?? null,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };

  if (!canSeeSensitive) {
    return base;
  }

  return {
    ...base,
    phoneNumber: session.phoneNumber ?? null,
    lastError: session.lastError ?? null,
    assignedUsers: (session.assignedUsers ?? []).map((au: any) => ({
      id: au.user?.id ?? au.userId,
      name: au.user?.name ?? null,
      email: au.user?.email ?? null,
      profileImageUrl: au.user?.profileImageUrl ?? null,
    })),
    assignedTeams: (session.assignedTeams ?? []).map((at: any) => ({
      id: at.team?.id ?? at.teamId,
      name: at.team?.name ?? null,
    })),
  };
}

export async function validateCompanyAssignees(
  companyId: string,
  userIds?: string[],
  teamIds?: string[],
) {
  const uniqueUserIds = userIds ? Array.from(new Set(userIds)) : undefined;
  const uniqueTeamIds = teamIds ? Array.from(new Set(teamIds)) : undefined;

  if (uniqueUserIds && uniqueUserIds.length > 0) {
    const validUsers = await prisma.user.findMany({
      where: {
        id: { in: uniqueUserIds },
        OR: [{ companyId }, { managedCompany: { id: companyId } }],
      },
      select: { id: true },
    });
    if (validUsers.length !== uniqueUserIds.length) {
      throw new AppError("بعض الموظفين المحددين لا ينتمون لهذه الشركة", 400);
    }
  }

  if (uniqueTeamIds && uniqueTeamIds.length > 0) {
    const validTeams = await prisma.team.findMany({
      where: {
        id: { in: uniqueTeamIds },
        department: { companyId },
      },
      select: { id: true },
    });
    if (validTeams.length !== uniqueTeamIds.length) {
      throw new AppError("بعض الفرق المحددة لا تنتمي لهذه الشركة", 400);
    }
  }

  return { uniqueUserIds, uniqueTeamIds };
}

// ============================================================
// 1. Multi-Session Management & Team/User Assignment
// ============================================================

export async function listSessions(user: any, requestedCompanyId?: string) {
  const companyId = resolveSupplierCompanyId(user, requestedCompanyId);
  const canSeeSensitive = canViewSupplierSensitiveInfo(user);
  const accessibleIds = await getAccessibleSessionIds(user, companyId);

  if (accessibleIds.length === 0) {
    return [];
  }

  const sessions = await prisma.supplierWhatsAppSession.findMany({
    where: { id: { in: accessibleIds } },
    ...(canSeeSensitive
      ? {
          include: {
            assignedUsers: {
              include: {
                user: { select: { id: true, name: true, email: true, profileImageUrl: true } },
              },
            },
            assignedTeams: {
              include: {
                team: { select: { id: true, name: true } },
              },
            },
          },
        }
      : {}),
    orderBy: { createdAt: "asc" },
  });

  return sessions.map((s) => serializeSession(s, canSeeSensitive));
}

export async function createSession(
  user: any,
  body: {
    companyId?: string;
    label: string;
    userIds?: string[];
    teamIds?: string[];
  },
) {
  const companyId = resolveSupplierCompanyId(user, body.companyId);
  const { uniqueUserIds, uniqueTeamIds } = await validateCompanyAssignees(
    companyId,
    body.userIds,
    body.teamIds,
  );

  const session = await prisma.supplierWhatsAppSession.create({
    data: {
      companyId,
      label: body.label.trim(),
      ...(uniqueUserIds && uniqueUserIds.length > 0
        ? { assignedUsers: { create: uniqueUserIds.map((userId) => ({ userId })) } }
        : {}),
      ...(uniqueTeamIds && uniqueTeamIds.length > 0
        ? { assignedTeams: { create: uniqueTeamIds.map((teamId) => ({ teamId })) } }
        : {}),
    },
    include: {
      assignedUsers: {
        include: {
          user: { select: { id: true, name: true, email: true, profileImageUrl: true } },
        },
      },
      assignedTeams: {
        include: {
          team: { select: { id: true, name: true } },
        },
      },
    },
  });

  return serializeSession(session, true);
}

export async function updateSession(
  user: any,
  sessionId: string,
  body: {
    label?: string;
    isActive?: boolean;
    userIds?: string[];
    teamIds?: string[];
  },
) {
  const existing = await prisma.supplierWhatsAppSession.findUnique({
    where: { id: sessionId },
  });
  if (!existing) {
    throw new AppError("جلسة واتساب الموردين غير موجودة", 404);
  }
  resolveSupplierCompanyId(user, existing.companyId);

  const { uniqueUserIds, uniqueTeamIds } = await validateCompanyAssignees(
    existing.companyId,
    body.userIds,
    body.teamIds,
  );

  const updated = await prisma.$transaction(async (tx) => {
    if (uniqueUserIds !== undefined) {
      await tx.supplierSessionUser.deleteMany({ where: { sessionId } });
      if (uniqueUserIds.length > 0) {
        await tx.supplierSessionUser.createMany({
          data: uniqueUserIds.map((userId) => ({ sessionId, userId })),
          skipDuplicates: true,
        });
      }
    }

    if (uniqueTeamIds !== undefined) {
      await tx.supplierSessionTeam.deleteMany({ where: { sessionId } });
      if (uniqueTeamIds.length > 0) {
        await tx.supplierSessionTeam.createMany({
          data: uniqueTeamIds.map((teamId) => ({ sessionId, teamId })),
          skipDuplicates: true,
        });
      }
    }

    return tx.supplierWhatsAppSession.update({
      where: { id: sessionId },
      data: {
        ...(body.label !== undefined ? { label: body.label.trim() } : {}),
        ...(body.isActive !== undefined ? { isActive: body.isActive } : {}),
      },
      include: {
        assignedUsers: {
          include: {
            user: { select: { id: true, name: true, email: true, profileImageUrl: true } },
          },
        },
        assignedTeams: {
          include: {
            team: { select: { id: true, name: true } },
          },
        },
      },
    });
  });

  return serializeSession(updated, true);
}

export async function deleteSession(user: any, sessionId: string) {
  const existing = await prisma.supplierWhatsAppSession.findUnique({
    where: { id: sessionId },
  });
  if (!existing) {
    throw new AppError("جلسة واتساب الموردين غير موجودة", 404);
  }
  resolveSupplierCompanyId(user, existing.companyId);

  try {
    await dispatchSupplierWaCommand(
      "disconnect",
      { sessionId, companyId: existing.companyId },
      { wait: true, timeoutMs: 15_000 },
    );
  } catch {
    // non-fatal if worker was offline
  }

  await prisma.supplierWhatsAppSession.delete({ where: { id: sessionId } });
  return { id: sessionId, deleted: true };
}

export async function connectSessionById(
  user: any,
  sessionId: string,
  body: { pairingPhone?: string },
) {
  const session = await prisma.supplierWhatsAppSession.findUnique({
    where: { id: sessionId },
  });
  if (!session) {
    throw new AppError("جلسة واتساب الموردين غير موجودة", 404);
  }
  resolveSupplierCompanyId(user, session.companyId);

  const pairingPhone = body.pairingPhone
    ? normalizePhoneNumber(body.pairingPhone)
    : undefined;

  const result = await dispatchSupplierWaCommand(
    "connect",
    {
      sessionId: session.id,
      companyId: session.companyId,
      ...(pairingPhone ? { pairingPhone } : {}),
    },
    { wait: true, timeoutMs: 30_000 },
  );

  return { companyId: session.companyId, sessionId: session.id, ...result };
}

export async function disconnectSessionById(user: any, sessionId: string) {
  const session = await prisma.supplierWhatsAppSession.findUnique({
    where: { id: sessionId },
  });
  if (!session) {
    throw new AppError("جلسة واتساب الموردين غير موجودة", 404);
  }
  resolveSupplierCompanyId(user, session.companyId);

  const result = await dispatchSupplierWaCommand(
    "disconnect",
    { sessionId: session.id, companyId: session.companyId },
    { wait: true, timeoutMs: 20_000 },
  );
  return { companyId: session.companyId, sessionId: session.id, ...result };
}

export async function syncSessionGroupsById(user: any, sessionId: string) {
  const session = await prisma.supplierWhatsAppSession.findUnique({
    where: { id: sessionId },
  });
  if (!session) {
    throw new AppError("جلسة واتساب الموردين غير موجودة", 404);
  }
  resolveSupplierCompanyId(user, session.companyId);

  if (session.status !== "CONNECTED") {
    throw new AppError("جلسة واتساب الموردين غير متصلة حالياً", 400);
  }

  // Run group sync asynchronously in the background so accounts with hundreds of groups never time out HTTP
  const job = await dispatchSupplierWaCommand(
    "sync-groups",
    { sessionId: session.id, companyId: session.companyId },
    { wait: false },
  );
  return { sessionId: session.id, status: "SYNCING", ...(job as object) };
}

// ============================================================
// 2. Suppliers Directory (Company-wide shared names)
// ============================================================

export async function listSuppliers(
  user: any,
  query: {
    companyId?: string;
    search?: string;
    registeredOnly?: boolean;
    unregisteredOnly?: boolean;
    page?: number;
    limit?: number;
  },
) {
  const companyId = resolveSupplierCompanyId(user, query.companyId);
  const canSeeSensitive = canViewSupplierSensitiveInfo(user);

  const where: any = { companyId };
  if (query.registeredOnly) {
    where.isRegistered = true;
  } else if (query.unregisteredOnly) {
    where.isRegistered = false;
  }
  if (query.search) {
    where.OR = [
      { name: { contains: query.search, mode: "insensitive" } },
      ...(canSeeSensitive
        ? [
            { phone: { contains: query.search, mode: "insensitive" } },
            { pushName: { contains: query.search, mode: "insensitive" } },
          ]
        : []),
    ];
  }

  const shouldPaginate =
    Boolean(query.unregisteredOnly) ||
    query.page !== undefined ||
    query.limit !== undefined;

  if (shouldPaginate) {
    const page = Math.max(query.page ?? 1, 1);
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 100);
    const skip = (page - 1) * limit;

    const [suppliers, total] = await Promise.all([
      prisma.supplier.findMany({
        where,
        orderBy: [{ isRegistered: "desc" }, { name: "asc" }, { createdAt: "desc" }],
        skip,
        take: limit,
      }),
      prisma.supplier.count({ where }),
    ]);

    return {
      suppliers: suppliers.map((s) => serializeSupplier(s, canSeeSensitive)),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  const suppliers = await prisma.supplier.findMany({
    where,
    orderBy: [{ isRegistered: "desc" }, { name: "asc" }, { createdAt: "desc" }],
  });

  return suppliers.map((s) => serializeSupplier(s, canSeeSensitive));
}

export async function createOrRegisterSupplier(
  user: any,
  body: {
    companyId?: string;
    sessionId?: string;
    name: string;
    phone: string;
    notes?: string | null;
    verifyOnWhatsApp?: boolean;
  },
) {
  const companyId = resolveSupplierCompanyId(user, body.companyId);
  const supplier = await ensureSupplierByPhone(companyId, body.phone, {
    name: body.name,
    notes: body.notes ?? null,
    ...(body.verifyOnWhatsApp !== undefined ? { verifyOnWhatsApp: body.verifyOnWhatsApp } : {}),
    ...(body.sessionId ? { sessionId: body.sessionId } : {}),
  });

  return serializeSupplier(supplier, canViewSupplierSensitiveInfo(user));
}

export async function updateSupplier(
  user: any,
  supplierId: string,
  body: { name?: string; notes?: string | null },
) {
  const supplier = await prisma.supplier.findUnique({ where: { id: supplierId } });
  if (!supplier) {
    throw new AppError("المورد غير موجود", 404);
  }
  resolveSupplierCompanyId(user, supplier.companyId);

  const updated = await prisma.supplier.update({
    where: { id: supplierId },
    data: {
      ...(body.name !== undefined
        ? { name: body.name.trim(), isRegistered: Boolean(body.name.trim()) }
        : {}),
      ...(body.notes !== undefined ? { notes: body.notes } : {}),
    },
  });

  if (body.name !== undefined) {
    const relatedChats = await prisma.supplierChat.findMany({
      where: { companyId: supplier.companyId, supplierId: updated.id },
      include: {
        session: { select: { id: true, label: true } },
        supplier: true,
        _count: { select: { participants: true } },
      },
    });
    await Promise.all(
      relatedChats.map((c) =>
        publishSupplierWaEvent({
          event: "supplierWa:chatUpdated",
          room: `supplier-session:${c.sessionId}`,
          companyId: c.companyId,
          payload: {
            companyId: c.companyId,
            sessionId: c.sessionId,
            chat: serializeSupplierChat(c, false),
          },
        }),
      ),
    );
  }

  return serializeSupplier(updated, canViewSupplierSensitiveInfo(user));
}

export async function renameChatSupplier(
  user: any,
  chatId: string,
  body: { name: string; notes?: string | null },
) {
  const chat = await prisma.supplierChat.findUnique({
    where: { id: chatId },
    include: { supplier: true },
  });
  if (!chat) {
    throw new AppError("المحادثة غير موجودة", 404);
  }
  resolveSupplierCompanyId(user, chat.companyId);

  if (chat.type !== "DIRECT" || !chat.supplierId) {
    throw new AppError("هذه المحادثة ليست محادثة فردية مع مورد", 400);
  }

  return updateSupplier(user, chat.supplierId, {
    name: body.name,
    ...(body.notes !== undefined ? { notes: body.notes } : {}),
  });
}

// ============================================================
// 3. Chats & Groups (Scoped by Accessible Sessions)
// ============================================================

export async function listSupplierChats(
  user: any,
  query: {
    companyId?: string;
    sessionId?: string;
    type?: "ALL" | "DIRECT" | "GROUP";
    search?: string;
    archived?: "true" | "false" | "all";
    includeHidden?: boolean;
    page?: number;
    limit?: number;
  },
) {
  const companyId = resolveSupplierCompanyId(user, query.companyId);
  const canSeeSensitive = canViewSupplierSensitiveInfo(user);
  const accessibleSessionIds = await getAccessibleSessionIds(user, companyId);

  const page = Math.max(query.page ?? 1, 1);
  const limit = Math.min(Math.max(query.limit ?? 50, 1), 100);
  const skip = (page - 1) * limit;

  if (accessibleSessionIds.length === 0) {
    return {
      chats: [],
      pagination: { page, limit, total: 0, totalPages: 0 },
    };
  }

  let sessionFilter: any = { in: accessibleSessionIds };
  if (query.sessionId) {
    if (!accessibleSessionIds.includes(query.sessionId)) {
      throw new AppError("غير مصرح لك بالوصول لهذا الرقم", 403);
    }
    sessionFilter = query.sessionId;
  }

  const where: any = {
    companyId,
    sessionId: sessionFilter,
    session: {
      status: { notIn: [...CLOSED_SESSION_STATUSES] },
    },
  };
  if (!(canSeeSensitive && query.includeHidden)) {
    where.isHidden = false;
  }
  if (query.archived === "true") {
    where.isArchived = true;
  } else if (query.archived !== "all") {
    where.isArchived = false;
  }
  if (query.type && query.type !== "ALL") {
    where.type = query.type;
  }
  if (query.search) {
    where.OR = [
      { subject: { contains: query.search, mode: "insensitive" } },
      { supplier: { name: { contains: query.search, mode: "insensitive" } } },
      ...(canSeeSensitive
        ? [
            { supplier: { phone: { contains: query.search, mode: "insensitive" } } },
            { supplier: { pushName: { contains: query.search, mode: "insensitive" } } },
          ]
        : []),
    ];
  }

  const [chats, total, mentionMap] = await Promise.all([
    prisma.supplierChat.findMany({
      where,
      include: {
        session: { select: { id: true, label: true, createdAt: true } },
        supplier: true,
        _count: { select: { participants: true } },
        messages: {
          orderBy: { createdAt: "desc" },
          take: 1,
          include: {
            senderSupplier: true,
            sentByUser: { select: { id: true, name: true, profileImageUrl: true } },
          },
        },
      },
      orderBy: [
        { isPinned: "desc" },
        { pinnedAt: { sort: "desc", nulls: "last" } },
        { lastMessageAt: { sort: "desc", nulls: "last" } },
        { updatedAt: "desc" },
      ],
      skip,
      take: limit,
    }),
    prisma.supplierChat.count({ where }),
    getMentionMapForCompany(companyId),
  ]);

  const { unreadByChat, muteByChat } = await computePerUserChatStates(user, chats);

  return {
    chats: chats.map((c) => {
      const mute = muteByChat.get(c.id);
      return serializeSupplierChat(
        {
          ...c,
          unreadCount: unreadByChat.get(c.id) ?? 0,
          isMuted: mute?.isMuted ?? false,
          mutedUntil: mute?.mutedUntil ?? null,
        },
        canSeeSensitive,
        mentionMap,
      );
    }),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
}

export async function getSupplierChatById(user: any, chatId: string) {
  const chat = await prisma.supplierChat.findUnique({
    where: { id: chatId },
    include: {
      session: { select: { id: true, label: true, createdAt: true } },
      supplier: true,
      participants: {
        include: { supplier: true },
        orderBy: [{ isAdmin: "desc" }, { joinedAt: "asc" }],
      },
      _count: { select: { participants: true } },
    },
  });

  if (!chat) {
    throw new AppError("المحادثة غير موجودة", 404);
  }
  const session = await assertSessionAccess(user, chat.sessionId);
  assertSessionOpenForChats(session);

  const canSeeSensitive = canViewSupplierSensitiveInfo(user);
  if (chat.isHidden && !canSeeSensitive) {
    throw new AppError("المحادثة غير موجودة", 404);
  }

  const [mentionMap, { unreadByChat, muteByChat }] = await Promise.all([
    getMentionMapForCompany(chat.companyId),
    computePerUserChatStates(user, [chat]),
  ]);
  const mute = muteByChat.get(chat.id);
  return serializeSupplierChat(
    {
      ...chat,
      unreadCount: unreadByChat.get(chat.id) ?? 0,
      isMuted: mute?.isMuted ?? false,
      mutedUntil: mute?.mutedUntil ?? null,
    },
    canSeeSensitive,
    mentionMap,
  );
}

export async function createOrOpenDirectChat(
  user: any,
  body: {
    companyId?: string;
    sessionId?: string;
    supplierId?: string;
    phone?: string;
    name?: string;
  },
) {
  const companyId = resolveSupplierCompanyId(user, body.companyId);
  const session = await resolveTargetSession(user, companyId, body.sessionId);
  assertSessionOpenForChats(session);
  const canSeeSensitive = canViewSupplierSensitiveInfo(user);

  let supplier;
  if (body.supplierId) {
    supplier = await prisma.supplier.findFirst({
      where: { id: body.supplierId, companyId },
    });
    if (!supplier) {
      throw new AppError("المورد غير موجود", 404);
    }
  } else if (body.phone) {
    supplier = await ensureSupplierByPhone(companyId, body.phone, {
      ...(body.name ? { name: body.name } : {}),
    });
  } else {
    throw new AppError("يجب تحديد المورد أو رقم الهاتف", 400);
  }

  const chat = await prisma.supplierChat.upsert({
    where: { sessionId_remoteJid: { sessionId: session.id, remoteJid: supplier.jid } },
    create: {
      companyId,
      sessionId: session.id,
      type: "DIRECT",
      remoteJid: supplier.jid,
      supplierId: supplier.id,
      isHidden: false,
    },
    update: {
      supplierId: supplier.id,
      isHidden: false,
    },
    include: {
      session: { select: { id: true, label: true } },
      supplier: true,
      _count: { select: { participants: true } },
    },
  });

  return serializeSupplierChat(chat, canSeeSensitive);
}

function describeParticipantAddStatus(status: string): {
  added: boolean;
  privacyRestricted: boolean;
  requiresInvite: boolean;
  reason: string;
} {
  if (status === "200") {
    return {
      added: true,
      privacyRestricted: false,
      requiresInvite: false,
      reason: "تمت الإضافة للمجموعة بنجاح",
    };
  }
  if (status === "409") {
    return {
      added: true,
      privacyRestricted: false,
      requiresInvite: false,
      reason: "المورد موجود بالفعل في المجموعة",
    };
  }
  if (status === "403") {
    return {
      added: false,
      privacyRestricted: true,
      requiresInvite: true,
      reason: "إعدادات الخصوصية تمنع الإضافة المباشرة للمجموعات — يرجى إرسال رابط الدعوة",
    };
  }
  if (status === "404" || status === "400") {
    return {
      added: false,
      privacyRestricted: false,
      requiresInvite: false,
      reason: "الرقم غير مسجل على واتساب أو غير صالح",
    };
  }
  if (status === "408") {
    return {
      added: false,
      privacyRestricted: true,
      requiresInvite: true,
      reason: "تعذّرت الإضافة المباشرة لأن المورد غادر المجموعة مؤخراً — يرجى إرسال رابط الدعوة",
    };
  }
  return {
    added: false,
    privacyRestricted: false,
    requiresInvite: true,
    reason: `تعذّرت الإضافة المباشرة (رمز ${status}) — يرجى إرسال رابط الدعوة`,
  };
}

function buildParticipantAddResults(
  rawResults: Array<{ jid: string; status: string }>,
  jidToSupplier: Map<string, any>,
  canSeeSensitive: boolean,
) {
  const results = rawResults.map((r) => {
    const supplier =
      jidToSupplier.get(r.jid) ??
      Array.from(jidToSupplier.values()).find(
        (s) => s?.lid === r.jid || (s?.phone && r.jid.startsWith(`${s.phone}@`)),
      );
    const meta = describeParticipantAddStatus(r.status);
    return {
      supplierId: supplier?.id ?? null,
      displayName: getSupplierDisplayName(supplier),
      status: r.status,
      added: meta.added,
      privacyRestricted: meta.privacyRestricted,
      requiresInvite: meta.requiresInvite,
      reason: meta.reason,
      ...(canSeeSensitive ? { phone: supplier?.phone ?? null } : {}),
    };
  });

  const needsInvite = results.filter((r) => r.requiresInvite);
  return { results, needsInvite, requiresInvite: needsInvite.length > 0 };
}

export async function createSupplierGroup(
  user: any,
  body: {
    companyId?: string;
    sessionId?: string;
    subject: string;
    description?: string | null;
    supplierIds?: string[];
    phones?: string[];
  },
) {
  const companyId = resolveSupplierCompanyId(user, body.companyId);
  const session = await resolveTargetSession(user, companyId, body.sessionId);
  assertSessionOpenForChats(session);
  const canSeeSensitive = canViewSupplierSensitiveInfo(user);

  const jidToSupplier = new Map<string, any>();

  if (body.supplierIds && body.supplierIds.length > 0) {
    const suppliers = await prisma.supplier.findMany({
      where: { companyId, id: { in: body.supplierIds } },
    });
    for (const s of suppliers) {
      jidToSupplier.set(s.jid, s);
    }
  }

  if (body.phones && body.phones.length > 0) {
    for (const rawPhone of body.phones) {
      const s = await ensureSupplierByPhone(companyId, rawPhone);
      jidToSupplier.set(s.jid, s);
    }
  }

  if (jidToSupplier.size === 0) {
    throw new AppError("لم يتم العثور على موردين صالحين لإضافتهم للمجموعة", 400);
  }

  const result = (await dispatchSupplierWaCommand<{
    chatId: string;
    results: Array<{ jid: string; status: string }>;
    inviteUrl?: string | null;
  }>(
    "create-group",
    {
      sessionId: session.id,
      companyId,
      subject: body.subject.trim(),
      description: body.description ?? null,
      participantJids: Array.from(jidToSupplier.keys()),
    },
    { wait: true, timeoutMs: 30_000 },
  )) as {
    chatId: string;
    results: Array<{ jid: string; status: string }>;
    inviteUrl?: string | null;
  };

  const { results, needsInvite, requiresInvite } = buildParticipantAddResults(
    result.results ?? [],
    jidToSupplier,
    canSeeSensitive,
  );

  const chat = await getSupplierChatById(user, result.chatId);
  return {
    chat,
    results,
    needsInvite,
    requiresInvite,
    ...(result.inviteUrl ? { inviteUrl: result.inviteUrl } : {}),
  };
}

export async function updateSupplierGroup(
  user: any,
  chatId: string,
  body: { subject?: string; description?: string },
) {
  const chat = await prisma.supplierChat.findUnique({ where: { id: chatId } });
  if (!chat || chat.type !== "GROUP") {
    throw new AppError("مجموعة الموردين غير موجودة", 404);
  }
  await assertSessionAccess(user, chat.sessionId);

  await dispatchSupplierWaCommand(
    "update-group",
    {
      sessionId: chat.sessionId,
      companyId: chat.companyId,
      chatId: chat.id,
      remoteJid: chat.remoteJid,
      ...(body.subject !== undefined ? { subject: body.subject.trim() } : {}),
      ...(body.description !== undefined ? { description: body.description.trim() } : {}),
    },
    { wait: true, timeoutMs: 25_000 },
  );

  return getSupplierChatById(user, chatId);
}

export async function addSupplierGroupParticipants(
  user: any,
  chatId: string,
  body: { supplierIds?: string[]; phones?: string[] },
) {
  const chat = await prisma.supplierChat.findUnique({ where: { id: chatId } });
  if (!chat || chat.type !== "GROUP") {
    throw new AppError("مجموعة الموردين غير موجودة", 404);
  }
  await assertSessionAccess(user, chat.sessionId);
  const canSeeSensitive = canViewSupplierSensitiveInfo(user);

  const jidToSupplier = new Map<string, any>();

  if (body.supplierIds && body.supplierIds.length > 0) {
    const suppliers = await prisma.supplier.findMany({
      where: { companyId: chat.companyId, id: { in: body.supplierIds } },
    });
    for (const s of suppliers) {
      jidToSupplier.set(s.jid, s);
    }
  }

  if (body.phones && body.phones.length > 0) {
    for (const rawPhone of body.phones) {
      const s = await ensureSupplierByPhone(chat.companyId, rawPhone);
      jidToSupplier.set(s.jid, s);
    }
  }

  if (jidToSupplier.size === 0) {
    throw new AppError("لم يتم تحديد أي موردين صالحين", 400);
  }

  const commandResult = (await dispatchSupplierWaCommand<{
    results: Array<{ jid: string; status: string }>;
    inviteUrl?: string | null;
  }>(
    "update-participants",
    {
      sessionId: chat.sessionId,
      companyId: chat.companyId,
      chatId: chat.id,
      remoteJid: chat.remoteJid,
      action: "add",
      participantJids: Array.from(jidToSupplier.keys()),
    },
    { wait: true, timeoutMs: 25_000 },
  )) as {
    results: Array<{ jid: string; status: string }>;
    inviteUrl?: string | null;
  };

  const { results: participantResults, needsInvite, requiresInvite } = buildParticipantAddResults(
    commandResult.results ?? [],
    jidToSupplier,
    canSeeSensitive,
  );

  const updatedChat = await getSupplierChatById(user, chatId);
  return {
    chat: updatedChat,
    results: participantResults,
    needsInvite,
    requiresInvite,
    ...(commandResult.inviteUrl ? { inviteUrl: commandResult.inviteUrl } : {}),
  };
}

export async function removeSupplierGroupParticipant(
  user: any,
  chatId: string,
  supplierId: string,
) {
  const chat = await prisma.supplierChat.findUnique({ where: { id: chatId } });
  if (!chat || chat.type !== "GROUP") {
    throw new AppError("مجموعة الموردين غير موجودة", 404);
  }
  await assertSessionAccess(user, chat.sessionId);

  const supplier = await prisma.supplier.findFirst({
    where: { id: supplierId, companyId: chat.companyId },
  });
  if (!supplier) {
    throw new AppError("المورد غير موجود", 404);
  }

  await dispatchSupplierWaCommand(
    "update-participants",
    {
      sessionId: chat.sessionId,
      companyId: chat.companyId,
      chatId: chat.id,
      remoteJid: chat.remoteJid,
      action: "remove",
      participantJids: [supplier.jid],
    },
    { wait: true, timeoutMs: 25_000 },
  );

  return getSupplierChatById(user, chatId);
}

export async function updateSupplierGroupAvatar(
  user: any,
  chatId: string,
  file?: Express.Multer.File,
) {
  if (!file) {
    throw new AppError("يرجى إرفاق صورة للمجموعة", 400);
  }
  if (!file.mimetype?.startsWith("image/")) {
    throw new AppError("يجب أن يكون الملف صورة صالحة", 400);
  }

  const chat = await prisma.supplierChat.findUnique({ where: { id: chatId } });
  if (!chat || chat.type !== "GROUP") {
    throw new AppError("مجموعة الموردين غير موجودة", 404);
  }
  const session = await assertSessionAccess(user, chat.sessionId);
  assertSessionOpenForChats(session);

  let buffer = file.buffer;
  try {
    buffer = await sharp(file.buffer)
      .resize(640, 640, { fit: "cover" })
      .jpeg({ quality: 85 })
      .toBuffer();
  } catch {
    // fallback to raw image buffer
  }

  const avatarUrl = await uploadToS3(
    buffer,
    `supplier-group-avatar-${chat.id}-${Date.now()}.jpg`,
    "image/jpeg",
  );

  await dispatchSupplierWaCommand(
    "update-group-avatar",
    {
      sessionId: chat.sessionId,
      companyId: chat.companyId,
      chatId: chat.id,
      remoteJid: chat.remoteJid,
      avatarUrl,
    },
    { wait: true, timeoutMs: 25_000 },
  );

  return getSupplierChatById(user, chatId);
}

export async function getSupplierGroupInviteLink(user: any, chatId: string) {
  const chat = await prisma.supplierChat.findUnique({ where: { id: chatId } });
  if (!chat || chat.type !== "GROUP") {
    throw new AppError("مجموعة الموردين غير موجودة", 404);
  }
  const session = await assertSessionAccess(user, chat.sessionId);
  assertSessionOpenForChats(session);

  const result = (await dispatchSupplierWaCommand<{ inviteUrl: string | null }>(
    "get-group-invite-link",
    {
      sessionId: chat.sessionId,
      remoteJid: chat.remoteJid,
    },
    { wait: true, timeoutMs: 20_000 },
  )) as { inviteUrl: string | null };

  return { chatId: chat.id, inviteUrl: result.inviteUrl };
}

export async function revokeSupplierGroupInviteLink(user: any, chatId: string) {
  const chat = await prisma.supplierChat.findUnique({ where: { id: chatId } });
  if (!chat || chat.type !== "GROUP") {
    throw new AppError("مجموعة الموردين غير موجودة", 404);
  }
  const session = await assertSessionAccess(user, chat.sessionId);
  assertSessionOpenForChats(session);

  const result = (await dispatchSupplierWaCommand<{ inviteUrl: string | null }>(
    "revoke-group-invite-link",
    {
      sessionId: chat.sessionId,
      remoteJid: chat.remoteJid,
    },
    { wait: true, timeoutMs: 20_000 },
  )) as { inviteUrl: string | null };

  return { chatId: chat.id, inviteUrl: result.inviteUrl };
}

export async function leaveSupplierGroup(user: any, chatId: string) {
  const chat = await prisma.supplierChat.findUnique({ where: { id: chatId } });
  if (!chat || chat.type !== "GROUP") {
    throw new AppError("مجموعة الموردين غير موجودة", 404);
  }
  const session = await assertSessionAccess(user, chat.sessionId);
  assertSessionOpenForChats(session);

  await dispatchSupplierWaCommand(
    "leave-group",
    {
      sessionId: chat.sessionId,
      companyId: chat.companyId,
      chatId: chat.id,
      remoteJid: chat.remoteJid,
    },
    { wait: true, timeoutMs: 25_000 },
  );

  return { chatId: chat.id, left: true };
}

export async function setSupplierChatPinned(
  user: any,
  chatId: string,
  isPinned: boolean,
) {
  const chat = await prisma.supplierChat.findUnique({ where: { id: chatId } });
  if (!chat) {
    throw new AppError("المحادثة غير موجودة", 404);
  }
  const session = await assertSessionAccess(user, chat.sessionId);
  assertSessionOpenForChats(session);

  const updated = await prisma.supplierChat.update({
    where: { id: chatId },
    data: {
      isPinned,
      pinnedAt: isPinned ? new Date() : null,
    },
    include: {
      session: { select: { id: true, label: true } },
      supplier: true,
      _count: { select: { participants: true } },
    },
  });

  await publishSupplierWaEvent({
    event: "supplierWa:chatUpdated",
    room: `supplier-session:${chat.sessionId}`,
    companyId: chat.companyId,
    payload: {
      companyId: chat.companyId,
      sessionId: chat.sessionId,
      chat: serializeSupplierChat(updated, false),
    },
  });

  return serializeSupplierChat(updated, canViewSupplierSensitiveInfo(user));
}

export async function setSupplierChatArchived(
  user: any,
  chatId: string,
  isArchived: boolean,
) {
  const chat = await prisma.supplierChat.findUnique({ where: { id: chatId } });
  if (!chat) {
    throw new AppError("المحادثة غير موجودة", 404);
  }
  const session = await assertSessionAccess(user, chat.sessionId);
  assertSessionOpenForChats(session);

  const updated = await prisma.supplierChat.update({
    where: { id: chatId },
    data: {
      isArchived,
      ...(isArchived ? { isPinned: false, pinnedAt: null } : {}),
    },
    include: {
      session: { select: { id: true, label: true } },
      supplier: true,
      _count: { select: { participants: true } },
    },
  });

  await publishSupplierWaEvent({
    event: "supplierWa:chatUpdated",
    room: `supplier-session:${chat.sessionId}`,
    companyId: chat.companyId,
    payload: {
      companyId: chat.companyId,
      sessionId: chat.sessionId,
      chat: serializeSupplierChat(updated, false),
    },
  });

  return serializeSupplierChat(updated, canViewSupplierSensitiveInfo(user));
}

export async function setSupplierChatMuted(
  user: any,
  chatId: string,
  body: { isMuted: boolean; durationMinutes?: number; mutedUntil?: string | null },
) {
  const chat = await prisma.supplierChat.findUnique({ where: { id: chatId } });
  if (!chat) {
    throw new AppError("المحادثة غير موجودة", 404);
  }
  const session = await assertSessionAccess(user, chat.sessionId);
  assertSessionOpenForChats(session);

  let mutedUntil: Date | null = null;
  if (body.isMuted) {
    if (body.mutedUntil) {
      mutedUntil = new Date(body.mutedUntil);
      if (Number.isNaN(mutedUntil.getTime()) || mutedUntil.getTime() <= Date.now()) {
        throw new AppError("تاريخ انتهاء الكتم يجب أن يكون في المستقبل", 400);
      }
    } else if (body.durationMinutes) {
      mutedUntil = new Date(Date.now() + body.durationMinutes * 60_000);
    }
  }

  await prisma.supplierChatReadState.upsert({
    where: { chatId_userId: { chatId, userId: user.id } },
    create: {
      chatId,
      userId: user.id,
      lastReadAt: new Date(),
      isMuted: body.isMuted,
      mutedUntil,
    },
    update: {
      isMuted: body.isMuted,
      mutedUntil,
    },
  });

  return {
    chatId,
    isMuted: body.isMuted,
    mutedUntil,
  };
}

export async function setSupplierChatVisibility(
  user: any,
  chatId: string,
  isHidden: boolean,
) {
  const chat = await prisma.supplierChat.findUnique({ where: { id: chatId } });
  if (!chat) {
    throw new AppError("المحادثة غير موجودة", 404);
  }
  resolveSupplierCompanyId(user, chat.companyId);

  const updated = await prisma.supplierChat.update({
    where: { id: chatId },
    data: { isHidden },
    include: {
      session: { select: { id: true, label: true } },
      supplier: true,
      _count: { select: { participants: true } },
    },
  });

  return serializeSupplierChat(updated, canViewSupplierSensitiveInfo(user));
}

// ============================================================
// 4. Messages & Media
// ============================================================

export async function getSupplierChatMessages(
  user: any,
  chatId: string,
  query: { cursor?: string; limit?: number; search?: string },
) {
  const chat = await prisma.supplierChat.findUnique({ where: { id: chatId } });
  if (!chat) {
    throw new AppError("المحادثة غير موجودة", 404);
  }
  const session = await assertSessionAccess(user, chat.sessionId);
  assertSessionOpenForChats(session);

  const canSeeSensitive = canViewSupplierSensitiveInfo(user);
  if (chat.isHidden && !canSeeSensitive) {
    throw new AppError("المحادثة غير موجودة", 404);
  }

  const limit = Math.min(Math.max(query.limit ?? 50, 1), 100);
  const msgWhere: any = { chatId };
  if (query.search) {
    msgWhere.isDeleted = false;
    msgWhere.OR = [
      { content: { contains: query.search, mode: "insensitive" } },
      { mediaFileName: { contains: query.search, mode: "insensitive" } },
    ];
  }

  const [messages, mentionMap] = await Promise.all([
    prisma.supplierMessage.findMany({
      where: msgWhere,
      orderBy: { createdAt: "desc" },
      take: limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      include: {
        senderSupplier: true,
        sentByUser: { select: { id: true, name: true, profileImageUrl: true } },
        quotedMessage: {
          include: {
            senderSupplier: true,
            sentByUser: { select: { id: true, name: true, profileImageUrl: true } },
          },
        },
      },
    }),
    getMentionMapForCompany(chat.companyId),
  ]);

  const hasMore = messages.length > limit;
  const pageItems = hasMore ? messages.slice(0, limit) : messages;
  const nextCursor = hasMore ? pageItems[pageItems.length - 1]?.id ?? null : null;

  return {
    messages: pageItems
      .reverse()
      .map((m) => serializeSupplierMessage(m, canSeeSensitive, mentionMap)),
    nextCursor,
    hasMore,
  };
}

export async function searchSupplierMessages(
  user: any,
  query: {
    companyId?: string;
    sessionId?: string;
    chatId?: string;
    q: string;
    page?: number;
    limit?: number;
  },
) {
  const companyId = resolveSupplierCompanyId(user, query.companyId);
  const canSeeSensitive = canViewSupplierSensitiveInfo(user);
  const accessibleSessionIds = await getAccessibleSessionIds(user, companyId);

  const page = Math.max(query.page ?? 1, 1);
  const limit = Math.min(Math.max(query.limit ?? 30, 1), 100);
  const skip = (page - 1) * limit;

  if (accessibleSessionIds.length === 0) {
    return {
      results: [],
      pagination: { page, limit, total: 0, totalPages: 0 },
    };
  }

  let sessionFilter: any = { in: accessibleSessionIds };
  if (query.sessionId) {
    if (!accessibleSessionIds.includes(query.sessionId)) {
      throw new AppError("غير مصرح لك بالوصول لهذا الرقم", 403);
    }
    sessionFilter = query.sessionId;
  }

  const where: any = {
    companyId,
    isDeleted: false,
    ...(query.chatId ? { chatId: query.chatId } : {}),
    chat: {
      sessionId: sessionFilter,
      session: { status: { notIn: [...CLOSED_SESSION_STATUSES] } },
      ...(!canSeeSensitive ? { isHidden: false } : {}),
    },
    OR: [
      { content: { contains: query.q, mode: "insensitive" } },
      { mediaFileName: { contains: query.q, mode: "insensitive" } },
    ],
  };

  const [messages, total, mentionMap] = await Promise.all([
    prisma.supplierMessage.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip,
      take: limit,
      include: {
        senderSupplier: true,
        sentByUser: { select: { id: true, name: true, profileImageUrl: true } },
        chat: {
          include: {
            session: { select: { id: true, label: true } },
            supplier: true,
          },
        },
      },
    }),
    prisma.supplierMessage.count({ where }),
    getMentionMapForCompany(companyId),
  ]);

  return {
    results: messages.map((m) => ({
      message: serializeSupplierMessage(m, canSeeSensitive, mentionMap),
      chat: {
        id: m.chat.id,
        sessionId: m.chat.sessionId,
        type: m.chat.type,
        title:
          m.chat.type === "GROUP"
            ? m.chat.subject?.trim() || "مجموعة موردين"
            : getSupplierDisplayName(m.chat.supplier),
        avatarUrl: m.chat.avatarUrl ?? m.chat.supplier?.avatarUrl ?? null,
      },
    })),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
}

function detectMessageTypeFromMime(
  mimeType: string,
  requestedType?: string,
): "image" | "video" | "audio" | "document" | "sticker" {
  if (requestedType === "sticker" || mimeType === "image/webp") return "sticker";
  if (mimeType.startsWith("image/")) return "image";
  if (mimeType.startsWith("video/")) return "video";
  if (mimeType.startsWith("audio/")) return "audio";
  return "document";
}

export async function sendSupplierChatMessage(
  user: any,
  chatId: string,
  body: {
    content?: string;
    caption?: string;
    type?: "text" | "image" | "video" | "audio" | "document" | "sticker" | "location" | "contacts";
    quotedMessageId?: string;
    replyToMessageId?: string;
    lat?: number;
    long?: number;
    contacts?: string | any[];
    mentionedSupplierIds?: string | string[];
    includeSenderName?: boolean | string;
    showSenderName?: boolean | string;
  },
  files?: Express.Multer.File[],
) {
  const chat = await prisma.supplierChat.findUnique({ where: { id: chatId } });
  if (!chat) {
    throw new AppError("المحادثة غير موجودة", 404);
  }
  const session = await assertSessionAccess(user, chat.sessionId);
  assertSessionOpenForChats(session);

  const canSeeSensitive = canViewSupplierSensitiveInfo(user);
  if (chat.isHidden && !canSeeSensitive) {
    throw new AppError("المحادثة غير موجودة", 404);
  }

  const effectiveContent = body.content?.trim() || body.caption?.trim() || undefined;
  const shouldIncludeSenderName = resolveShouldIncludeSenderName(user, body);
  const effectiveQuotedId = body.quotedMessageId || body.replyToMessageId;
  const uploadedFiles = files ?? [];
  const isLocation = body.type === "location" || (body.lat !== undefined && body.long !== undefined);

  // Parse contacts (supports both Meta format and simple { name, phone } format)
  let parsedContacts: Array<{ name: string; phone: string }> | undefined;
  if (body.contacts !== undefined || body.type === "contacts") {
    let rawList: any[];
    if (typeof body.contacts === "string") {
      try {
        rawList = JSON.parse(body.contacts);
      } catch {
        throw new AppError("تنسيق جهات الاتصال (contacts) غير صالح", 400);
      }
    } else if (Array.isArray(body.contacts)) {
      rawList = body.contacts;
    } else {
      throw new AppError("يجب إرسال مصفوفة جهات اتصال (contacts)", 400);
    }

    if (!Array.isArray(rawList) || rawList.length === 0) {
      throw new AppError("يجب إرسال جهة اتصال واحدة على الأقل", 400);
    }

    parsedContacts = rawList.map((c) => {
      const displayName =
        typeof c?.name === "string"
          ? c.name.trim()
          : (c?.name?.formatted_name || c?.name?.first_name || "").trim();
      const rawPhone =
        typeof c?.phone === "string"
          ? c.phone
          : (c?.phones?.[0]?.phone || c?.phones?.[0]?.wa_id || "");

      if (!displayName || !rawPhone) {
        throw new AppError("كل جهة اتصال يجب أن تحتوي على الاسم (name) ورقم الهاتف (phone)", 400);
      }
      return {
        name: displayName,
        phone: normalizePhoneNumber(String(rawPhone)),
      };
    });
  }

  const isContacts = Boolean(parsedContacts && parsedContacts.length > 0);

  if (!effectiveContent && uploadedFiles.length === 0 && !isLocation && !isContacts) {
    throw new AppError("يجب إدخال نص الرسالة أو إرفاق ملف أو موقع أو جهة اتصال", 400);
  }

  let quotedContext: {
    waMessageId: string;
    direction: "INCOMING" | "OUTGOING";
    content?: string | null;
    participantJid?: string | null;
  } | null = null;

  if (effectiveQuotedId) {
    const quoted = await prisma.supplierMessage.findFirst({
      where: { id: effectiveQuotedId, chatId },
      select: {
        id: true,
        waMessageId: true,
        direction: true,
        content: true,
        senderSupplier: { select: { jid: true, lid: true } },
      },
    });
    if (!quoted) {
      throw new AppError("الرسالة المقتبسة غير موجودة في هذه المحادثة", 404);
    }
    if (quoted.waMessageId) {
      quotedContext = {
        waMessageId: quoted.waMessageId,
        direction: quoted.direction as "INCOMING" | "OUTGOING",
        content: quoted.content,
        participantJid: quoted.senderSupplier?.lid || quoted.senderSupplier?.jid || null,
      };
    }
  }

  const mentionMap = await getMentionMapForCompany(chat.companyId);

  // Resolve @mentions to WhatsApp JIDs & format both WhatsApp text (@digits) and CRM text (@displayName)
  let mentionJids: string[] | undefined;
  let mentionedSuppliersList: Array<{
    id: string;
    name: string | null;
    pushName: string | null;
    phone: string;
    jid: string;
    lid: string | null;
  }> = [];
  if (chat.type === "GROUP" && body.mentionedSupplierIds) {
    let rawIds: string[] = [];
    if (typeof body.mentionedSupplierIds === "string") {
      try {
        const parsed = JSON.parse(body.mentionedSupplierIds);
        if (Array.isArray(parsed)) rawIds = parsed.map(String);
      } catch {
        rawIds = body.mentionedSupplierIds
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
      }
    } else if (Array.isArray(body.mentionedSupplierIds)) {
      rawIds = body.mentionedSupplierIds;
    }

    const uniqueMentionIds = Array.from(new Set(rawIds));
    if (uniqueMentionIds.length > 0) {
      mentionedSuppliersList = await prisma.supplier.findMany({
        where: { companyId: chat.companyId, id: { in: uniqueMentionIds } },
        select: { id: true, name: true, pushName: true, phone: true, jid: true, lid: true },
      });
      const resolvedJids = mentionedSuppliersList.map((s) => s.jid).filter(Boolean);
      if (resolvedJids.length > 0) {
        mentionJids = resolvedJids;
      }
    }
  }

  const formatMentionedTexts = (rawText: string | null): { crmText: string | null; waText: string | null } => {
    if (mentionedSuppliersList.length === 0) {
      return { crmText: rawText, waText: rawText };
    }
    let crmText = rawText ?? "";
    let waText = rawText ?? "";
    const crmPrefixes: string[] = [];
    const waPrefixes: string[] = [];

    for (const s of mentionedSuppliersList) {
      const jidUser = s.jid.split("@")[0]?.split(":")[0] || s.phone;
      const displayName = getSupplierDisplayName(s);
      const waToken = `@${jidUser}`;
      const crmToken = `@${displayName}`;

      if (waText.includes(crmToken)) {
        waText = waText.split(crmToken).join(waToken);
      } else if (!waText.includes(waToken)) {
        waPrefixes.push(waToken);
      }

      if (!crmText.includes(crmToken) && !crmText.includes(waToken)) {
        crmPrefixes.push(crmToken);
      }
    }

    if (waPrefixes.length > 0) {
      waText = waText ? `${waPrefixes.join(" ")} ${waText}` : waPrefixes.join(" ");
    }
    if (crmPrefixes.length > 0) {
      crmText = crmText ? `${crmPrefixes.join(" ")} ${crmText}` : crmPrefixes.join(" ");
    }

    return {
      crmText: crmText || null,
      waText: waText || null,
    };
  };

  const sendSinglePayload = async (
    file?: Express.Multer.File,
    textOverride?: string,
    includeQuote = true,
  ) => {
    let msgType: "text" | "image" | "video" | "audio" | "document" | "sticker" | "location" | "contacts" = "text";
    let mediaUrl: string | null = null;
    let mediaMimeType: string | null = null;
    let mediaFileName: string | null = null;
    let finalContent: string | null = textOverride ?? null;
    let waContent: string | null = textOverride ?? null;

    if (file) {
      let fileBuffer = file.buffer;
      mediaMimeType = file.mimetype || "application/octet-stream";
      mediaFileName = file.originalname || `attachment-${Date.now()}`;
      msgType = detectMessageTypeFromMime(mediaMimeType, body.type);

      // Convert any image/webp requested as sticker into a valid 512x512 WhatsApp WebP sticker
      if (msgType === "sticker") {
        try {
          fileBuffer = await sharp(fileBuffer)
            .resize(512, 512, {
              fit: "contain",
              background: { r: 0, g: 0, b: 0, alpha: 0 },
            })
            .webp({ quality: 80 })
            .toBuffer();
          mediaMimeType = "image/webp";
          mediaFileName = `${mediaFileName.replace(/\.[^.]+$/, "")}.webp`;
        } catch {
          // keep original webp buffer if sharp fails (e.g. animated webp)
        }
      } else if (msgType === "audio") {
        // Convert all uploaded audio/voice recordings (.webm/.mp3/.m4a/.wav/non-opus .ogg)
        // to WhatsApp-compliant OGG Opus so iOS/Android/Web play the voice note reliably.
        try {
          fileBuffer = await convertVoiceBuffer(fileBuffer);
          mediaMimeType = "audio/ogg; codecs=opus";
          mediaFileName = `${mediaFileName.replace(/\.[^.]+$/, "")}.ogg`;
        } catch (err) {
          console.error("[supplierWa] Voice conversion failed, sending raw audio:", err);
        }
      }

      mediaUrl = await uploadToS3(fileBuffer, mediaFileName, mediaMimeType);
    } else if (isLocation && body.lat !== undefined && body.long !== undefined) {
      msgType = "location";
      finalContent = JSON.stringify({ lat: body.lat, long: body.long });
    } else if (isContacts && parsedContacts) {
      msgType = "contacts";
      finalContent = JSON.stringify(parsedContacts);
      waContent = finalContent;
    } else if (msgType === "text" || msgType === "image" || msgType === "video" || msgType === "document") {
      const formatted = formatMentionedTexts(finalContent);
      finalContent = formatted.crmText;
      waContent = formatted.waText;
      if (shouldIncludeSenderName) {
        if (msgType === "text") {
          if (finalContent) {
            finalContent = formatOutgoingText(finalContent, user?.name);
          }
          if (waContent) {
            waContent = formatOutgoingText(waContent, user?.name);
          }
        } else {
          finalContent = formatOutgoingCaption(finalContent, user?.name) ?? null;
          waContent = formatOutgoingCaption(waContent, user?.name) ?? null;
        }
      }
    }

    if (file && (msgType === "image" || msgType === "video" || msgType === "document")) {
      const formatted = formatMentionedTexts(finalContent);
      finalContent = formatted.crmText;
      waContent = formatted.waText;
      if (shouldIncludeSenderName) {
        finalContent = formatOutgoingCaption(finalContent, user?.name) ?? null;
        waContent = formatOutgoingCaption(waContent, user?.name) ?? null;
      }
    }

    const now = new Date();
    const message = await prisma.supplierMessage.create({
      data: {
        companyId: chat.companyId,
        chatId: chat.id,
        direction: "OUTGOING",
        status: "PENDING",
        sentByUserId: user.id,
        type: msgType,
        content: finalContent,
        mediaUrl,
        mediaMimeType,
        mediaFileName,
        quotedMessageId: includeQuote ? (effectiveQuotedId ?? null) : null,
        createdAt: now,
      },
      include: {
        senderSupplier: true,
        sentByUser: { select: { id: true, name: true, profileImageUrl: true } },
        quotedMessage: {
          include: {
            senderSupplier: true,
            sentByUser: { select: { id: true, name: true, profileImageUrl: true } },
          },
        },
      },
    });

    await Promise.all([
      prisma.supplierChat.update({
        where: { id: chat.id },
        data: { lastMessageAt: now, unreadCount: 0 },
      }),
      markUserChatReadState(chat.id, user.id, now),
    ]);

    await publishSupplierWaEvent({
      event: "supplierWa:newMessage",
      room: `supplier-session:${chat.sessionId}`,
      companyId: chat.companyId,
      payload: {
        companyId: chat.companyId,
        sessionId: chat.sessionId,
        chatId: chat.id,
        message: serializeSupplierMessage(message, false, mentionMap),
        unreadCount: 0,
      },
    });

    await dispatchSupplierWaCommand("send-message", {
      sessionId: chat.sessionId,
      companyId: chat.companyId,
      messageId: message.id,
      chatId: chat.id,
      remoteJid: chat.remoteJid,
      type: msgType,
      content: waContent ?? message.content,
      mediaUrl,
      mediaMimeType,
      mediaFileName,
      ...(msgType === "location" ? { lat: body.lat, long: body.long } : {}),
      ...(msgType === "contacts" && parsedContacts ? { contacts: parsedContacts } : {}),
      ...(mentionJids ? { mentions: mentionJids } : {}),
      quotedContext: includeQuote ? quotedContext : null,
    });

    return serializeSupplierMessage(message, canSeeSensitive, mentionMap);
  };

  if (uploadedFiles.length > 1) {
    const sentMessages = [];
    for (let i = 0; i < uploadedFiles.length; i++) {
      sentMessages.push(
        await sendSinglePayload(
          uploadedFiles[i],
          i === 0 ? effectiveContent : undefined,
          i === 0,
        ),
      );
    }
    return sentMessages;
  }

  return sendSinglePayload(uploadedFiles[0], effectiveContent, true);
}

export async function reactToSupplierMessage(
  user: any,
  chatId: string,
  messageId: string,
  emoji: string,
) {
  const chat = await prisma.supplierChat.findUnique({ where: { id: chatId } });
  if (!chat) {
    throw new AppError("المحادثة غير موجودة", 404);
  }
  const session = await assertSessionAccess(user, chat.sessionId);
  assertSessionOpenForChats(session);

  const message = await prisma.supplierMessage.findFirst({
    where: { id: messageId, chatId },
    include: {
      senderSupplier: { select: { jid: true, lid: true } },
    },
  });
  if (!message) {
    throw new AppError("الرسالة غير موجودة في هذه المحادثة", 404);
  }
  if (!message.waMessageId) {
    throw new AppError("لا يمكن التفاعل مع هذه الرسالة قبل اكتمال إرسالها لواتساب", 400);
  }

  const currentList: any[] = Array.isArray(message.reactions)
    ? (message.reactions as any[])
    : [];
  const filtered = currentList.filter(
    (r) => !(r.actorType === "USER" && r.actorId === user.id),
  );
  if (emoji) {
    filtered.push({
      emoji,
      actorType: "USER",
      actorId: user.id,
      actorName: user.name?.trim() || "موظف",
      createdAt: new Date().toISOString(),
    });
  }

  await prisma.supplierMessage.update({
    where: { id: message.id },
    data: { reactions: filtered },
  });

  await publishSupplierWaEvent({
    event: "supplierWa:messageReaction",
    room: `supplier-session:${chat.sessionId}`,
    companyId: chat.companyId,
    payload: {
      companyId: chat.companyId,
      sessionId: chat.sessionId,
      chatId: chat.id,
      messageId: message.id,
      reactions: filtered,
    },
  });

  await dispatchSupplierWaCommand("react-message", {
    sessionId: chat.sessionId,
    remoteJid: chat.remoteJid,
    targetWaMessageId: message.waMessageId,
    targetFromMe: message.direction === "OUTGOING",
    targetParticipantJid: message.senderSupplier?.lid || message.senderSupplier?.jid || null,
    emoji,
  });

  return {
    messageId: message.id,
    chatId: chat.id,
    reactions: filtered,
  };
}

export async function markSupplierChatRead(user: any, chatId: string) {
  const chat = await prisma.supplierChat.findUnique({ where: { id: chatId } });
  if (!chat) {
    throw new AppError("المحادثة غير موجودة", 404);
  }
  const session = await assertSessionAccess(user, chat.sessionId);
  assertSessionOpenForChats(session);

  const takeCount = Math.min(Math.max(chat.unreadCount || 1, 1), 20);
  const recentIncoming = await prisma.supplierMessage.findMany({
    where: {
      chatId,
      direction: "INCOMING",
      waMessageId: { not: null },
    },
    orderBy: { createdAt: "desc" },
    take: takeCount,
    select: {
      waMessageId: true,
      senderSupplier: { select: { jid: true, lid: true } },
    },
  });

  await Promise.all([
    markUserChatReadState(chatId, user.id, new Date()),
    prisma.supplierChat.update({
      where: { id: chatId },
      data: { unreadCount: 0 },
    }),
  ]);

  const keys = recentIncoming
    .filter((m) => Boolean(m.waMessageId))
    .map((m) => ({
      id: m.waMessageId!,
      participant: m.senderSupplier?.lid || m.senderSupplier?.jid || null,
    }));

  if (keys.length > 0) {
    await dispatchSupplierWaCommand("mark-read", {
      sessionId: chat.sessionId,
      remoteJid: chat.remoteJid,
      keys,
    });
  }

  return { chatId, unreadCount: 0 };
}

export async function sendSupplierChatPresence(
  user: any,
  chatId: string,
  state: "composing" | "recording" | "paused",
) {
  const chat = await prisma.supplierChat.findUnique({ where: { id: chatId } });
  if (!chat) {
    throw new AppError("المحادثة غير موجودة", 404);
  }
  const session = await assertSessionAccess(user, chat.sessionId);
  assertSessionOpenForChats(session);

  await dispatchSupplierWaCommand("send-presence", {
    sessionId: chat.sessionId,
    remoteJid: chat.remoteJid,
    state,
  });

  return { chatId, state };
}

const WHATSAPP_EDIT_WINDOW_MS = 15 * 60 * 1000;

export async function deleteSupplierMessage(
  user: any,
  chatId: string,
  messageId: string,
) {
  const chat = await prisma.supplierChat.findUnique({ where: { id: chatId } });
  if (!chat) {
    throw new AppError("المحادثة غير موجودة", 404);
  }
  const session = await assertSessionAccess(user, chat.sessionId);
  assertSessionOpenForChats(session);

  const message = await prisma.supplierMessage.findFirst({
    where: { id: messageId, chatId },
    include: {
      senderSupplier: { select: { jid: true, lid: true } },
    },
  });
  if (!message) {
    throw new AppError("الرسالة غير موجودة في هذه المحادثة", 404);
  }
  if (message.isDeleted) {
    return { messageId: message.id, chatId: chat.id, isDeleted: true, deletedAt: message.deletedAt };
  }

  const isAdminOrManager = canViewSupplierSensitiveInfo(user);
  if (message.direction === "OUTGOING") {
    if (!isAdminOrManager && message.sentByUserId !== user.id) {
      throw new AppError("يمكنك حذف رسائلك فقط", 403);
    }
  } else {
    if (!isAdminOrManager || chat.type !== "GROUP") {
      throw new AppError("يمكن للمشرف فقط حذف رسائل الآخرين داخل المجموعات", 403);
    }
  }

  const deletedAt = new Date();
  await prisma.supplierMessage.update({
    where: { id: message.id },
    data: {
      isDeleted: true,
      deletedAt,
      content: null,
      mediaUrl: null,
      mediaMimeType: null,
      mediaFileName: null,
      reactions: [],
    },
  });

  await publishSupplierWaEvent({
    event: "supplierWa:messageDeleted",
    room: `supplier-session:${chat.sessionId}`,
    companyId: chat.companyId,
    payload: {
      companyId: chat.companyId,
      sessionId: chat.sessionId,
      chatId: chat.id,
      messageId: message.id,
      deletedAt: deletedAt.toISOString(),
    },
  });

  if (message.waMessageId) {
    await dispatchSupplierWaCommand("delete-message", {
      sessionId: chat.sessionId,
      remoteJid: chat.remoteJid,
      targetWaMessageId: message.waMessageId,
      targetFromMe: message.direction === "OUTGOING",
      targetParticipantJid: message.senderSupplier?.lid || message.senderSupplier?.jid || null,
    });
  }

  return {
    messageId: message.id,
    chatId: chat.id,
    isDeleted: true,
    deletedAt,
  };
}

export async function editSupplierMessage(
  user: any,
  chatId: string,
  messageId: string,
  newContent: string,
) {
  const chat = await prisma.supplierChat.findUnique({ where: { id: chatId } });
  if (!chat) {
    throw new AppError("المحادثة غير موجودة", 404);
  }
  const session = await assertSessionAccess(user, chat.sessionId);
  assertSessionOpenForChats(session);

  const message = await prisma.supplierMessage.findFirst({
    where: { id: messageId, chatId },
  });
  if (!message) {
    throw new AppError("الرسالة غير موجودة في هذه المحادثة", 404);
  }
  if (message.direction !== "OUTGOING") {
    throw new AppError("يمكن تعديل الرسائل الصادرة فقط", 400);
  }
  if (message.isDeleted) {
    throw new AppError("لا يمكن تعديل رسالة محذوفة", 400);
  }
  if (message.type !== "text") {
    throw new AppError("يمكن تعديل الرسائل النصية فقط", 400);
  }
  if (!message.waMessageId) {
    throw new AppError("لا يمكن تعديل الرسالة قبل اكتمال إرسالها لواتساب", 400);
  }

  const isAdminOrManager = canViewSupplierSensitiveInfo(user);
  if (!isAdminOrManager && message.sentByUserId !== user.id) {
    throw new AppError("يمكنك تعديل رسائلك فقط", 403);
  }

  if (Date.now() - message.createdAt.getTime() > WHATSAPP_EDIT_WINDOW_MS) {
    throw new AppError("لا يمكن تعديل الرسالة بعد مرور أكثر من 15 دقيقة على إرسالها", 400);
  }

  const trimmedContent = newContent.trim();
  const editedAt = new Date();

  const updated = await prisma.supplierMessage.update({
    where: { id: message.id },
    data: {
      content: trimmedContent,
      isEdited: true,
      editedAt,
    },
    include: {
      senderSupplier: true,
      sentByUser: { select: { id: true, name: true, profileImageUrl: true } },
    },
  });

  const mentionMap = await getMentionMapForCompany(chat.companyId);
  const maskedMessage = serializeSupplierMessage(updated, false, mentionMap);

  await publishSupplierWaEvent({
    event: "supplierWa:messageEdited",
    room: `supplier-session:${chat.sessionId}`,
    companyId: chat.companyId,
    payload: {
      companyId: chat.companyId,
      sessionId: chat.sessionId,
      chatId: chat.id,
      messageId: message.id,
      content: maskedMessage.content,
      isEdited: true,
      editedAt: editedAt.toISOString(),
    },
  });

  await dispatchSupplierWaCommand("edit-message", {
    sessionId: chat.sessionId,
    remoteJid: chat.remoteJid,
    targetWaMessageId: message.waMessageId,
    newContent: trimmedContent,
  });

  return serializeSupplierMessage(updated, isAdminOrManager, mentionMap);
}

function parseStoredLocationOrContacts(
  type: string,
  content: string | null | undefined,
): { lat?: number; long?: number; contacts?: Array<{ name: string; phone: string }> } {
  if (!content) return {};
  if (type === "location") {
    try {
      const parsed = JSON.parse(content);
      if (typeof parsed?.lat === "number" && typeof parsed?.long === "number") {
        return { lat: parsed.lat, long: parsed.long };
      }
    } catch {
      // ignore
    }
  }
  if (type === "contacts") {
    try {
      const parsed = JSON.parse(content);
      if (Array.isArray(parsed)) {
        const valid = parsed.filter((c) => typeof c?.name === "string" && typeof c?.phone === "string");
        if (valid.length > 0) return { contacts: valid };
      }
    } catch {
      // ignore
    }
  }
  return {};
}

export async function forwardSupplierMessage(
  user: any,
  sourceChatId: string,
  messageId: string,
  targetChatIds: string[],
) {
  const sourceChat = await prisma.supplierChat.findUnique({ where: { id: sourceChatId } });
  if (!sourceChat) {
    throw new AppError("المحادثة غير موجودة", 404);
  }
  const sourceSession = await assertSessionAccess(user, sourceChat.sessionId);
  assertSessionOpenForChats(sourceSession);

  const sourceMessage = await prisma.supplierMessage.findFirst({
    where: { id: messageId, chatId: sourceChatId },
  });
  if (!sourceMessage) {
    throw new AppError("الرسالة غير موجودة في هذه المحادثة", 404);
  }
  if (sourceMessage.isDeleted) {
    throw new AppError("لا يمكن إعادة توجيه رسالة محذوفة", 400);
  }

  const uniqueTargetIds = Array.from(new Set(targetChatIds));
  const targetChats = await prisma.supplierChat.findMany({
    where: { id: { in: uniqueTargetIds }, companyId: sourceChat.companyId },
    include: { session: true },
  });
  if (targetChats.length !== uniqueTargetIds.length) {
    throw new AppError("بعض المحادثات المستهدفة غير موجودة", 404);
  }

  const canSeeSensitive = canViewSupplierSensitiveInfo(user);
  const accessibleSessionIds = await getAccessibleSessionIds(user, sourceChat.companyId);

  for (const tc of targetChats) {
    if (!canSeeSensitive && !accessibleSessionIds.includes(tc.sessionId)) {
      throw new AppError("غير مصرح لك بإعادة التوجيه لإحدى المحادثات المحددة", 403);
    }
    assertSessionOpenForChats(tc.session);
  }

  const mentionMap = await getMentionMapForCompany(sourceChat.companyId);
  const extraPayload = parseStoredLocationOrContacts(sourceMessage.type, sourceMessage.content);
  const forwardedMessages: Record<string, unknown>[] = [];

  for (const targetChat of targetChats) {
    const now = new Date();
    const created = await prisma.supplierMessage.create({
      data: {
        companyId: targetChat.companyId,
        chatId: targetChat.id,
        direction: "OUTGOING",
        status: "PENDING",
        sentByUserId: user.id,
        type: sourceMessage.type,
        content: sourceMessage.content,
        mediaUrl: sourceMessage.mediaUrl,
        mediaMimeType: sourceMessage.mediaMimeType,
        mediaFileName: sourceMessage.mediaFileName,
        isForwarded: true,
        createdAt: now,
      },
      include: {
        senderSupplier: true,
        sentByUser: { select: { id: true, name: true, profileImageUrl: true } },
      },
    });

    await Promise.all([
      prisma.supplierChat.update({
        where: { id: targetChat.id },
        data: { lastMessageAt: now, unreadCount: 0 },
      }),
      markUserChatReadState(targetChat.id, user.id, now),
    ]);

    await publishSupplierWaEvent({
      event: "supplierWa:newMessage",
      room: `supplier-session:${targetChat.sessionId}`,
      companyId: targetChat.companyId,
      payload: {
        companyId: targetChat.companyId,
        sessionId: targetChat.sessionId,
        chatId: targetChat.id,
        message: serializeSupplierMessage(created, false, mentionMap),
        unreadCount: 0,
      },
    });

    await dispatchSupplierWaCommand("send-message", {
      sessionId: targetChat.sessionId,
      companyId: targetChat.companyId,
      messageId: created.id,
      chatId: targetChat.id,
      remoteJid: targetChat.remoteJid,
      type: created.type,
      content: created.content,
      mediaUrl: created.mediaUrl,
      mediaMimeType: created.mediaMimeType,
      mediaFileName: created.mediaFileName,
      ...extraPayload,
      quotedContext: null,
    });

    forwardedMessages.push(serializeSupplierMessage(created, canSeeSensitive, mentionMap));
  }

  return forwardedMessages;
}

export async function resendSupplierMessage(
  user: any,
  chatId: string,
  messageId: string,
) {
  const chat = await prisma.supplierChat.findUnique({ where: { id: chatId } });
  if (!chat) {
    throw new AppError("المحادثة غير موجودة", 404);
  }
  const session = await assertSessionAccess(user, chat.sessionId);
  assertSessionOpenForChats(session);

  const message = await prisma.supplierMessage.findFirst({
    where: { id: messageId, chatId },
    include: {
      quotedMessage: {
        select: {
          waMessageId: true,
          direction: true,
          content: true,
          senderSupplier: { select: { jid: true, lid: true } },
        },
      },
    },
  });
  if (!message) {
    throw new AppError("الرسالة غير موجودة في هذه المحادثة", 404);
  }
  if (message.direction !== "OUTGOING") {
    throw new AppError("يمكن إعادة إرسال الرسائل الصادرة فقط", 400);
  }
  if (message.isDeleted) {
    throw new AppError("لا يمكن إعادة إرسال رسالة محذوفة", 400);
  }
  if (message.status !== "FAILED") {
    throw new AppError("يمكن إعادة إرسال الرسائل الفاشلة فقط", 400);
  }

  const updated = await prisma.supplierMessage.update({
    where: { id: message.id },
    data: { status: "PENDING" },
    include: {
      senderSupplier: true,
      sentByUser: { select: { id: true, name: true, profileImageUrl: true } },
      quotedMessage: {
        include: {
          senderSupplier: true,
          sentByUser: { select: { id: true, name: true, profileImageUrl: true } },
        },
      },
    },
  });

  await publishSupplierWaEvent({
    event: "supplierWa:messageStatus",
    room: `supplier-session:${chat.sessionId}`,
    companyId: chat.companyId,
    payload: {
      companyId: chat.companyId,
      sessionId: chat.sessionId,
      chatId: chat.id,
      messageId: message.id,
      status: "PENDING",
    },
  });

  const extraPayload = parseStoredLocationOrContacts(message.type, message.content);
  const quotedContext = message.quotedMessage?.waMessageId
    ? {
        waMessageId: message.quotedMessage.waMessageId,
        direction: message.quotedMessage.direction as "INCOMING" | "OUTGOING",
        content: message.quotedMessage.content,
        participantJid:
          message.quotedMessage.senderSupplier?.lid ||
          message.quotedMessage.senderSupplier?.jid ||
          null,
      }
    : null;

  await dispatchSupplierWaCommand("send-message", {
    sessionId: chat.sessionId,
    companyId: chat.companyId,
    messageId: message.id,
    chatId: chat.id,
    remoteJid: chat.remoteJid,
    type: message.type,
    content: message.content,
    mediaUrl: message.mediaUrl,
    mediaMimeType: message.mediaMimeType,
    mediaFileName: message.mediaFileName,
    ...extraPayload,
    quotedContext,
  });

  const mentionMap = await getMentionMapForCompany(chat.companyId);
  return serializeSupplierMessage(updated, canViewSupplierSensitiveInfo(user), mentionMap);
}

function parseUuidArrayInput(input?: string | string[]): string[] {
  if (!input) return [];
  if (Array.isArray(input)) {
    return Array.from(new Set(input.filter(Boolean)));
  }
  try {
    const parsed = JSON.parse(input);
    if (Array.isArray(parsed)) {
      return Array.from(new Set(parsed.map(String).filter(Boolean)));
    }
  } catch {
    return Array.from(
      new Set(
        input
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    );
  }
  return [];
}

const BROADCAST_MAX_RECIPIENTS = 50;
const BROADCAST_STAGGER_DELAY_MS = 1500;

export async function broadcastToSuppliers(
  user: any,
  body: {
    companyId?: string;
    sessionId?: string;
    chatIds?: string | string[];
    supplierIds?: string | string[];
    content?: string;
    caption?: string;
    type?: "text" | "image" | "video" | "audio" | "document";
    includeSenderName?: boolean | string;
    showSenderName?: boolean | string;
  },
  file?: Express.Multer.File,
) {
  const companyId = resolveSupplierCompanyId(user, body.companyId);
  const effectiveContent = body.content?.trim() || body.caption?.trim() || undefined;
  const shouldIncludeSenderName = resolveShouldIncludeSenderName(user, body);
  if (!effectiveContent && !file) {
    throw new AppError("يجب إدخال نص الرسالة أو إرفاق ملف للإرسال الجماعي", 400);
  }

  const chatIds = parseUuidArrayInput(body.chatIds);
  const supplierIds = parseUuidArrayInput(body.supplierIds);
  if (chatIds.length === 0 && supplierIds.length === 0) {
    throw new AppError("يجب تحديد محادثة واحدة أو مورد واحد على الأقل", 400);
  }

  const canSeeSensitive = canViewSupplierSensitiveInfo(user);
  const accessibleSessionIds = await getAccessibleSessionIds(user, companyId);

  const targetChatsMap = new Map<string, { id: string; sessionId: string; companyId: string; remoteJid: string }>();

  if (chatIds.length > 0) {
    const existingChats = await prisma.supplierChat.findMany({
      where: { id: { in: chatIds }, companyId },
      include: { session: true },
    });
    if (existingChats.length !== chatIds.length) {
      throw new AppError("بعض المحادثات المحددة غير موجودة", 404);
    }
    for (const c of existingChats) {
      if (!canSeeSensitive && !accessibleSessionIds.includes(c.sessionId)) {
        throw new AppError("غير مصرح لك بالإرسال لإحدى المحادثات المحددة", 403);
      }
      assertSessionOpenForChats(c.session);
      targetChatsMap.set(c.id, {
        id: c.id,
        sessionId: c.sessionId,
        companyId: c.companyId,
        remoteJid: c.remoteJid,
      });
    }
  }

  if (supplierIds.length > 0) {
    const session = await resolveTargetSession(user, companyId, body.sessionId);
    assertSessionOpenForChats(session);

    const suppliers = await prisma.supplier.findMany({
      where: { id: { in: supplierIds }, companyId },
    });
    if (suppliers.length !== supplierIds.length) {
      throw new AppError("بعض الموردين المحددين غير موجودين", 404);
    }

    for (const supplier of suppliers) {
      const chat = await prisma.supplierChat.upsert({
        where: { sessionId_remoteJid: { sessionId: session.id, remoteJid: supplier.jid } },
        create: {
          companyId,
          sessionId: session.id,
          type: "DIRECT",
          remoteJid: supplier.jid,
          supplierId: supplier.id,
          isHidden: false,
        },
        update: {
          supplierId: supplier.id,
          isHidden: false,
        },
      });
      targetChatsMap.set(chat.id, {
        id: chat.id,
        sessionId: chat.sessionId,
        companyId: chat.companyId,
        remoteJid: chat.remoteJid,
      });
    }
  }

  const targetChats = Array.from(targetChatsMap.values());
  if (targetChats.length > BROADCAST_MAX_RECIPIENTS) {
    throw new AppError(
      `الحد الأقصى للإرسال الجماعي هو ${BROADCAST_MAX_RECIPIENTS} مستلم في المرة الواحدة`,
      400,
    );
  }

  // Upload media file once to S3 and reuse across all recipients
  let msgType: "text" | "image" | "video" | "audio" | "document" | "sticker" = "text";
  let mediaUrl: string | null = null;
  let mediaMimeType: string | null = null;
  let mediaFileName: string | null = null;

  if (file) {
    let fileBuffer = file.buffer;
    mediaMimeType = file.mimetype || "application/octet-stream";
    mediaFileName = file.originalname || `broadcast-${Date.now()}`;
    msgType = detectMessageTypeFromMime(mediaMimeType, body.type);
    if (msgType === "audio") {
      try {
        fileBuffer = await convertVoiceBuffer(fileBuffer);
        mediaMimeType = "audio/ogg; codecs=opus";
        mediaFileName = `${mediaFileName.replace(/\.[^.]+$/, "")}.ogg`;
      } catch (err) {
        console.error("[supplierWa] Broadcast voice conversion failed, sending raw audio:", err);
      }
    }
    mediaUrl = await uploadToS3(fileBuffer, mediaFileName, mediaMimeType);
  }

  const broadcastContent =
    shouldIncludeSenderName
      ? msgType === "text"
        ? effectiveContent
          ? formatOutgoingText(effectiveContent, user?.name)
          : null
        : msgType === "image" || msgType === "video" || msgType === "document"
          ? (formatOutgoingCaption(effectiveContent, user?.name) ?? null)
          : (effectiveContent ?? null)
      : (effectiveContent ?? null);

  const mentionMap = await getMentionMapForCompany(companyId);
  const queued: Array<{ chatId: string; messageId: string }> = [];

  for (let i = 0; i < targetChats.length; i++) {
    const targetChat = targetChats[i]!;
    const now = new Date();

    const created = await prisma.supplierMessage.create({
      data: {
        companyId: targetChat.companyId,
        chatId: targetChat.id,
        direction: "OUTGOING",
        status: "PENDING",
        sentByUserId: user.id,
        type: msgType,
        content: broadcastContent,
        mediaUrl,
        mediaMimeType,
        mediaFileName,
        createdAt: now,
      },
      include: {
        senderSupplier: true,
        sentByUser: { select: { id: true, name: true, profileImageUrl: true } },
      },
    });

    await Promise.all([
      prisma.supplierChat.update({
        where: { id: targetChat.id },
        data: { lastMessageAt: now, unreadCount: 0 },
      }),
      markUserChatReadState(targetChat.id, user.id, now),
    ]);

    await publishSupplierWaEvent({
      event: "supplierWa:newMessage",
      room: `supplier-session:${targetChat.sessionId}`,
      companyId: targetChat.companyId,
      payload: {
        companyId: targetChat.companyId,
        sessionId: targetChat.sessionId,
        chatId: targetChat.id,
        message: serializeSupplierMessage(created, false, mentionMap),
        unreadCount: 0,
      },
    });

    await dispatchSupplierWaCommand(
      "send-message",
      {
        sessionId: targetChat.sessionId,
        companyId: targetChat.companyId,
        messageId: created.id,
        chatId: targetChat.id,
        remoteJid: targetChat.remoteJid,
        type: msgType,
        content: created.content,
        mediaUrl,
        mediaMimeType,
        mediaFileName,
        quotedContext: null,
      },
      { delayMs: i * BROADCAST_STAGGER_DELAY_MS },
    );

    queued.push({ chatId: targetChat.id, messageId: created.id });
  }

  return {
    totalRecipients: queued.length,
    staggerDelayMs: BROADCAST_STAGGER_DELAY_MS,
    queued,
  };
}
