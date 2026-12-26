import crypto from "node:crypto";
import type { Prisma } from "../../../generated/prisma/index.js";
import { prisma } from "../../lib/prisma.js";
import { invalidateAuthUserCache } from "../../lib/authCache.js";
import { AppError } from "../../utils/appError.js";
import { encryptSecret } from "../../utils/secretBox.js";
import { getPbxClient } from "../pbx/index.js";
import type { PbxExtensionAccount, PbxExtensionPermission } from "../pbx/pbx.types.js";
import { Roles } from "../../constants/roles.js";
import { canListen } from "./calls.access.js";

const LINKED_USER_SELECT = {
  id: true,
  name: true,
  email: true,
  profileImageUrl: true,
  jobTitle: true,
  pbxExtension: true,
  isActive: true,
  availability: true,
  role: { select: { id: true, name: true } },
  department: { select: { id: true, name: true } },
  team: { select: { id: true, name: true } },
} as const;

type LinkedExtensionUser = Prisma.UserGetPayload<{ select: typeof LINKED_USER_SELECT }>;

export function suggestNextExtension(existing: string[]): string {
  const taken = new Set(existing.map((e) => e.trim()));
  const nums = existing
    .map((e) => (/^\d+$/.test(e.trim()) ? Number.parseInt(e.trim(), 10) : NaN))
    .filter((n) => Number.isFinite(n));

  let candidate = nums.length > 0 ? Math.max(1001, Math.max(...nums) + 1) : 1001;
  while (taken.has(String(candidate))) {
    candidate++;
  }
  return String(candidate);
}

export function generateStrongSipPassword(length = 14): string {
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const lower = "abcdefghijkmnopqrstuvwxyz";
  const digits = "23456789";
  const symbols = "!@#$%*";
  const all = upper + lower + digits + symbols;
  const pick = (pool: string) => pool[crypto.randomInt(0, pool.length)]!;

  const chars = [pick(upper), pick(lower), pick(digits), pick(symbols)];
  while (chars.length < length) {
    chars.push(pick(all));
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join("");
}

export function companyUsersWhere(companyId: string): Prisma.UserWhereInput {
  return {
    OR: [
      { companyId },
      { managedCompany: { id: companyId } },
      { department: { companyId } },
      { headedDepartment: { companyId } },
      { team: { department: { companyId } } },
      { ledTeam: { department: { companyId } } },
    ],
  };
}

/**
 * Ensures a PBX extension is not already assigned to another user in the same company.
 */
export async function assertExtensionAvailable(
  companyId: string | null | undefined,
  extension: string | null | undefined,
  excludeUserId?: string,
): Promise<string | null> {
  const ext = extension?.trim();
  if (!ext) return null;

  const existing = await prisma.user.findFirst({
    where: {
      pbxExtension: ext,
      ...(companyId ? companyUsersWhere(companyId) : { companyId: null }),
      ...(excludeUserId ? { NOT: { id: excludeUserId } } : {}),
    },
    select: { id: true, name: true, email: true },
  });
  if (existing) {
    throw new AppError(`الرقم الداخلي ${ext} مربوط بالفعل بالموظف ${existing.name || existing.email}`, 409);
  }
  return ext;
}

function enrichExtension(
  ext: PbxExtensionAccount,
  userMap: Map<string, LinkedExtensionUser>,
) {
  const normalizedLower = ext.status.toLowerCase();
  const inUse = normalizedLower === "inuse" || normalizedLower === "busy" || normalizedLower === "ringing";
  const assignedUser = userMap.get(ext.extension.trim()) ?? null;
  return {
    ...ext,
    idle: normalizedLower === "idle",
    inUse,
    isAssigned: Boolean(assignedUser),
    assignedUser,
  };
}


export async function listCompanyPbxExtensions(
  companyId: string,
  opts?: { availableOnly?: boolean },
) {
  // Get the UCM client configured for this company
  const pbx = await getPbxClient(companyId);

  let raw: PbxExtensionAccount[];

  try {
    raw = await pbx.listExtensions();
  } catch (e: unknown) {
    const message =
      e instanceof Error ? e.message : "Unknown PBX error";

    throw new AppError(
      `تعذّر جلب الأكستنشنز من السنترال: ${message}`,
      502,
    );
  }

  // Get CRM users belonging to this company
  const users = await prisma.user.findMany({
    where: {
      pbxExtension: { not: null },
      ...companyUsersWhere(companyId),
    },
    select: LINKED_USER_SELECT,
  });

  // Map CRM users by their PBX extension
  const userMap = new Map<string, LinkedExtensionUser>();

  for (const user of users) {
    const extKey = user.pbxExtension?.trim();

    if (extKey) {
      userMap.set(extKey, user);
    }
  }

  // Enrich extensions with CRM user information
  const allExtensions = raw.map((ext) =>
    enrichExtension(ext, userMap),
  );

  const counts = {
    total: allExtensions.length,
    idle: allExtensions.filter(
      (e) => e.status === "Idle",
    ).length,
    inUse: allExtensions.filter(
      (e) => e.status === "InUse",
    ).length,
    unavailable: allExtensions.filter(
      (e) => e.status === "Unavailable",
    ).length,
    busy: allExtensions.filter(
      (e) => e.status === "Busy",
    ).length,
    ringing: allExtensions.filter(
      (e) => e.status === "Ringing",
    ).length,
  };

  const extensions = opts?.availableOnly
    ? allExtensions.filter((e) => !e.isAssigned)
    : allExtensions;

  return {
    extensions,
    counts,
    suggestedNextExtension: suggestNextExtension(
      allExtensions.map((e) => e.extension),
    ),
  };
}


export async function getCompanyPbxExtension(companyId: string, extension: string) {
  const pbx = await getPbxClient(companyId);
  let details: Record<string, any> | null;
  try {
    details = await pbx.getExtension(extension);
  } catch (e: any) {
    throw new AppError(`تعذّر جلب بيانات الداخلي من السنترال: ${e.message}`, 502);
  }
  if (!details) {
    throw new AppError("الرقم الداخلي غير موجود على السنترال", 404);
  }

  const assignedUser = await prisma.user.findFirst({
    where: {
      pbxExtension: extension.trim(),
      ...companyUsersWhere(companyId),
    },
    select: LINKED_USER_SELECT,
  });

  return { ...details, extension, isAssigned: Boolean(assignedUser), assignedUser };
}

export async function createCompanyPbxExtension(
  companyId: string,
  input: {
    extension?: string | undefined;
    secret?: string | undefined;
    userPassword?: string | undefined;
    vmSecret?: string | undefined;
    fullname?: string | undefined;
    firstName?: string | undefined;
    lastName?: string | undefined;
    email?: string | undefined;
    permission?: PbxExtensionPermission | undefined;
    enableWebrtc?: boolean | undefined;
    maxContacts?: number | undefined;
    userId?: string | undefined;
  },
) {
  const pbx = await getPbxClient(companyId);

  let existing: PbxExtensionAccount[];
  try {
    existing = await pbx.listExtensions();
  } catch (e: any) {
    throw new AppError(`تعذّر الاتصال بالسنترال: ${e.message}`, 502);
  }

  const extension = input.extension?.trim() || suggestNextExtension(existing.map((e) => e.extension));
  if (existing.some((e) => e.extension === extension)) {
    throw new AppError(`الرقم الداخلي ${extension} موجود بالفعل على السنترال`, 409);
  }

  let targetUser: LinkedExtensionUser | null = null;

  if (input.userId) {
    targetUser = await prisma.user.findFirst({
      where: {
        id: input.userId,
        ...companyUsersWhere(companyId),
      },
      select: LINKED_USER_SELECT,
    });
    if (!targetUser) throw new AppError("الموظف غير موجود في هذه الشركة", 404);
    if (!targetUser.isActive) throw new AppError("لا يمكن ربط رقم داخلي بموظف غير نشط", 400);
    await assertExtensionAvailable(companyId, extension, targetUser.id);
  }

  const secret = input.secret?.trim() || generateStrongSipPassword();
  const userPassword = input.userPassword?.trim() || secret;
  const combinedName = [input.firstName?.trim(), input.lastName?.trim()].filter(Boolean).join(" ").trim();
  const fullname = input.fullname?.trim() || combinedName || targetUser?.name || undefined;
  const email = input.email?.trim() || targetUser?.email || undefined;
  const permission: PbxExtensionPermission = input.permission ?? "local";
  const enableWebrtc = input.enableWebrtc ?? true;
  const maxContacts = input.maxContacts ?? 10;

  try {
    await pbx.createExtension({
      extension,
      secret,
      userPassword,
      ...(input.vmSecret ? { vmSecret: input.vmSecret } : {}),
      ...(fullname ? { fullname } : {}),
      ...(email ? { email } : {}),
      permission,
      enableWebrtc,
      maxContacts,
    });
  } catch (e: any) {
    throw new AppError(`تعذّر إنشاء الداخلي على السنترال: ${e.message}`, 502);
  }

  let linkedUser = null;
  if (targetUser) {
    linkedUser = await prisma.user.update({
      where: { id: targetUser.id },
      data: {
        pbxExtension: extension,
        pbxSipPasswordEnc: encryptSecret(secret),
      },
      select: LINKED_USER_SELECT,
    });
    invalidateAuthUserCache(targetUser.id);
  }

  return {
    extension,
    secret,
    userPassword,
    fullname: fullname ?? null,
    email: email ?? null,
    permission,
    enableWebrtc,
    maxContacts,
    linkedUser,
    applied: true,
  };
}

export async function updateCompanyPbxExtension(
  companyId: string,
  extension: string,
  input: {
    secret?: string | undefined;
    userPassword?: string | undefined;
    fullname?: string | undefined;
    firstName?: string | undefined;
    lastName?: string | undefined;
    email?: string | undefined;
    permission?: PbxExtensionPermission | undefined;
    enableWebrtc?: boolean | undefined;
    maxContacts?: number | undefined;
    enCallbarging?: boolean | undefined;
    enableMonitor?: boolean | undefined;
    callbargingMonitor?: string | undefined;
    autoRecord?: "all" | "external" | "internal" | "off" | undefined;
  },
) {
  const pbx = await getPbxClient(companyId);
  const combinedName = [input.firstName?.trim(), input.lastName?.trim()].filter(Boolean).join(" ").trim();
  const fullname = input.fullname?.trim() || combinedName || undefined;

  try {
    await pbx.updateExtension(extension, {
      ...(input.secret !== undefined ? { secret: input.secret } : {}),
      ...(input.userPassword !== undefined ? { userPassword: input.userPassword } : {}),
      ...(fullname !== undefined ? { fullname } : {}),
      ...(input.email !== undefined ? { email: input.email } : {}),
      ...(input.permission !== undefined ? { permission: input.permission } : {}),
      ...(input.enableWebrtc !== undefined ? { enableWebrtc: input.enableWebrtc } : {}),
      ...(input.maxContacts !== undefined ? { maxContacts: input.maxContacts } : {}),
      ...(input.enCallbarging !== undefined ? { enCallbarging: input.enCallbarging } : {}),
      ...(input.enableMonitor !== undefined ? { enableMonitor: input.enableMonitor } : {}),
      ...(input.callbargingMonitor !== undefined ? { callbargingMonitor: input.callbargingMonitor } : {}),
      ...(input.autoRecord !== undefined ? { autoRecord: input.autoRecord } : {}),
    });
  } catch (e: any) {
    throw new AppError(`تعذّر تحديث الداخلي على السنترال: ${e.message}`, 502);
  }

  if (input.secret) {
    const linkedUsers = await prisma.user.findMany({
      where: {
        pbxExtension: extension.trim(),
        ...companyUsersWhere(companyId),
      },
      select: { id: true },
    });
    if (linkedUsers.length > 0) {
      await prisma.user.updateMany({
        where: { id: { in: linkedUsers.map((u) => u.id) } },
        data: { pbxSipPasswordEnc: encryptSecret(input.secret) },
      });
      for (const u of linkedUsers) invalidateAuthUserCache(u.id);
    }
  }

  if (input.autoRecord !== undefined) {
    let details: Record<string, any> | null;
    try {
      details = await pbx.getExtension(extension);
    } catch (e: any) {
      throw new AppError(`تم إرسال إعداد التسجيل لكن تعذّر التحقق منه على السنترال: ${e.message}`, 502);
    }
    const autoRecord = String(details?.autoRecord ?? details?.auto_record ?? "off").toLowerCase();
    const applied = autoRecord === input.autoRecord;
    return { extension, autoRecord, applied };
  }

  return { extension, applied: true };
}

export async function deleteCompanyPbxExtension(companyId: string, extension: string) {
  const pbx = await getPbxClient(companyId);
  try {
    await pbx.deleteExtension(extension);
  } catch (e: any) {
    throw new AppError(`تعذّر حذف الداخلي من السنترال: ${e.message}`, 502);
  }

  const linkedUsers = await prisma.user.findMany({
    where: {
      pbxExtension: extension.trim(),
      ...companyUsersWhere(companyId),
    },
    select: { id: true },
  });

  if (linkedUsers.length > 0) {
    const unlinkedIds = linkedUsers.map((u) => u.id);
    await prisma.user.updateMany({
      where: { id: { in: unlinkedIds } },
      data: { pbxExtension: null, pbxSipPasswordEnc: null },
    });

    const cfg = await prisma.pbxConfig.findUnique({
      where: { companyId },
      select: { inboundRingUserIds: true },
    });
    if (cfg && cfg.inboundRingUserIds.length > 0) {
      const filtered = cfg.inboundRingUserIds.filter((id) => !unlinkedIds.includes(id));
      if (filtered.length !== cfg.inboundRingUserIds.length) {
        await prisma.pbxConfig.update({
          where: { companyId },
          data: { inboundRingUserIds: filtered },
        });
      }
    }

    for (const id of unlinkedIds) invalidateAuthUserCache(id);
  }

  return { extension, applied: true };
}

/**
 * Grants or revokes UCM call monitoring (`callbarging_monitor`) for a supervisor extension
 * across all or selected company extensions, verifying CRM `LISTEN_CALL_RECORDINGS` permission.
 */
export async function setExtensionListenAccess(
  companyId: string,
  supervisorExtension: string,
  opts?: { targetExtensions?: string[] | undefined; allow?: boolean | undefined },
) {
  const supervisorExt = supervisorExtension.trim();
  const allow = opts?.allow !== false;

  const linkedUser = await prisma.user.findFirst({
    where: {
      pbxExtension: supervisorExt,
      OR: [companyUsersWhere(companyId), { role: { name: Roles.ADMIN } }],
    },
    select: {
      id: true,
      name: true,
      email: true,
      role: { select: { id: true, name: true, permissions: true } },
    },
  });

  if (allow) {
    if (!linkedUser) {
      throw new AppError(`الداخلي ${supervisorExt} غير مربوط بموظف للتحقق من صلاحية الاستماع`, 400);
    }
    if (!canListen(linkedUser)) {
      throw new AppError(
        `الموظف ${linkedUser.name || linkedUser.email} لا يملك صلاحية الاستماع للمكالمات (LISTEN_CALL_RECORDINGS)`,
        403,
      );
    }
  }

  const pbx = await getPbxClient(companyId);
  let targets: string[];
  if (opts?.targetExtensions && opts.targetExtensions.length > 0) {
    targets = Array.from(
      new Set(opts.targetExtensions.map((e) => e.trim()).filter((e) => e && e !== supervisorExt)),
    );
  } else {
    let all: PbxExtensionAccount[];
    try {
      all = await pbx.listExtensions();
    } catch (e: any) {
      throw new AppError(`تعذّر جلب الأكستنشنز من السنترال: ${e.message}`, 502);
    }
    targets = Array.from(
      new Set(all.map((e) => e.extension.trim()).filter((e) => e && e !== supervisorExt)),
    );
  }

  const updated: string[] = [];
  const failed: Array<{ extension: string; error: string }> = [];

  for (const targetExt of targets) {
    try {
      const details = await pbx.getExtension(targetExt).catch(() => null);
      const current = String(details?.callbarging_monitor ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

      const nextSet = new Set(current);
      if (allow) nextSet.add(supervisorExt);
      else nextSet.delete(supervisorExt);

      await pbx.updateExtension(
        targetExt,
        {
          ...(allow ? { enCallbarging: true, enableMonitor: true } : {}),
          callbargingMonitor: Array.from(nextSet).join(","),
        },
        { apply: false },
      );
      updated.push(targetExt);
    } catch (e: any) {
      failed.push({ extension: targetExt, error: e?.message || "فشل التحديث" });
    }
  }

  if (updated.length > 0 && typeof pbx.applyChanges === "function") {
    try {
      await pbx.applyChanges();
    } catch (e: any) {
      throw new AppError(`تم تحديث الإعدادات لكن تعذّر تطبيق التغييرات على السنترال: ${e.message}`, 502);
    }
  }
  if (targets.length > 0 && updated.length === 0) {
    throw new AppError(`تعذّر تحديث صلاحية المراقبة على السنترال: ${failed[0]?.error || ""}`, 502);
  }

  return {
    supervisorExtension: supervisorExt,
    allow,
    updatedExtensions: updated,
    failed,
    applied: updated.length > 0,
  };
}

// ============================================================================
// توزيع الأكستنشنز تلقائيًا على المستخدمين الجدد
// ============================================================================

/** مفتاح ثابت للقفل الاستشاري، عشان ما يتعارضش مع أي قفل تاني في النظام */
const AUTO_ASSIGN_LOCK_NAMESPACE = 7411;

export type PbxAutoAssignResult =
  | { status: "assigned"; extension: string; secretStored?: boolean }
  | { status: "pool-empty" }
  | { status: "skipped"; reason: string };

type ExtensionClaimOutcome =
  | { outcome: "claimed"; extension: string }
  | { outcome: "pool-empty" }
  | { outcome: "user-linked" }
  | { outcome: "user-missing" };

function readSipSecretFromDetails(details: Record<string, any> | null): string | null {
  const raw = details?.secret;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

function pbxErrorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}


async function loadUserForAssignment(userId: string) {
  return prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      email: true,
      isActive: true,
      pbxExtension: true,
      companyId: true,
      managedCompany: { select: { id: true } },
      department: { select: { companyId: true } },
      headedDepartment: { select: { companyId: true } },
      team: { select: { department: { select: { companyId: true } } } },
      ledTeam: { select: { department: { select: { companyId: true } } } },
      manager: { select: { companyId: true } },
    },
  });
}

type AssignmentUser = NonNullable<Awaited<ReturnType<typeof loadUserForAssignment>>>;

function companyIdOfUser(user: AssignmentUser): string | null {
  return (
    user.companyId ??
    user.managedCompany?.id ??
    user.department?.companyId ??
    user.headedDepartment?.companyId ??
    user.team?.department?.companyId ??
    user.ledTeam?.department?.companyId ??
    user.manager?.companyId ??
    null
  );
}

async function claimExtensionLocked(
  companyId: string,
  userId: string,
  candidates: string[],
  secret: string | null,
): Promise<ExtensionClaimOutcome> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(${AUTO_ASSIGN_LOCK_NAMESPACE}::int, hashtext(${companyId}))`;

    const current = await tx.user.findUnique({
      where: { id: userId },
      select: { pbxExtension: true },
    });
    if (!current) return { outcome: "user-missing" };
    if (current.pbxExtension?.trim()) return { outcome: "user-linked" };

    // كل الأرقام المربوطة بموظفين الشركة دي، عشان ما ناخدش رقم حد تاني
    const linked = await tx.user.findMany({
      where: { pbxExtension: { not: null }, ...companyUsersWhere(companyId) },
      select: { pbxExtension: true },
    });
    const taken = new Set(linked.map((u) => (u.pbxExtension ?? "").trim()));

    const extension = candidates.find((ext) => !taken.has(ext));
    if (!extension) return { outcome: "pool-empty" };

    const updated = await tx.user.updateMany({
      where: { id: userId, pbxExtension: null },
      data: {
        pbxExtension: extension,
        pbxSipPasswordEnc: secret ? encryptSecret(secret) : null,
      },
    });
    if (updated.count !== 1) return { outcome: "user-linked" };

    return { outcome: "claimed", extension };
  });
}


export async function autoAssignPbxExtension(userId: string): Promise<PbxAutoAssignResult> {
  const user = await loadUserForAssignment(userId);
  if (!user) return { status: "skipped", reason: "المستخدم غير موجود" };
  if (user.pbxExtension?.trim()) {
    return { status: "skipped", reason: "المستخدم عنده رقم داخلي بالفعل" };
  }
  if (user.isActive === false) {
    return { status: "skipped", reason: "المستخدم غير نشط" };
  }

  const companyId = companyIdOfUser(user);
  if (!companyId) {
    return { status: "skipped", reason: "المستخدم مش تابع لشركة" };
  }

  const config = await prisma.pbxConfig.findUnique({
    where: { companyId },
    select: { enabled: true },
  });
  if (!config?.enabled) {
    return { status: "skipped", reason: "مفيش إعداد سنترال مفعّل للشركة" };
  }

  const pbx = await getPbxClient(companyId);
  const fullname = user.name?.trim() || undefined;
  const email = user.email?.trim() || undefined;

  let extensions: PbxExtensionAccount[];
  try {
    extensions = await pbx.listExtensions();
  } catch (e: unknown) {
    throw new Error(`تعذّر جلب الأكستنشنز من السنترال: ${pbxErrorMessage(e)}`);
  }

  // أرقام بس (الداخليات اللي بتتطلب)، مكررة لأرقام فريدة، والأصغر الأول
  const candidates = Array.from(new Set(extensions.map((e) => e.extension.trim())))
    .filter((ext) => /^\d+$/.test(ext))
    .sort((a, b) => Number(a) - Number(b));

  // الرقم اللي بيتاخد من الموجود على السنترال: باسوره موجود أصلاً، فبنحجز من
  // غير باسورد وبنجيبه بعد كده من تفاصيل الداخلي.
  const claim = await claimExtensionLocked(companyId, userId, candidates, null);

  if (claim.outcome === "claimed") {
    const extension = claim.extension;

    // ١) تفاصيل الداخلي من السنترال: منها secret (باسورد SIP الحالي) ومنها
    //    enable_webrtc عشان نحذّر لو المتصفح مش هيعرف يسجل.
    let details: Record<string, any> | null = null;
    try {
      details = await pbx.getExtension(extension);
    } catch (e: unknown) {
      console.warn(
        `[توزيع الأكستنشنز] تعذّر قراءة تفاصيل الداخلي ${extension}: ${pbxErrorMessage(e)}`,
      );
    }

    const existingSecret = readSipSecretFromDetails(details);

    // ٢) الباسورد الموجود على السنترال بيتخزن للموظف مشفر زي أي باسورد تاني.
    if (existingSecret) {
      const saved = await prisma.user.updateMany({
        where: { id: userId, pbxExtension: extension },
        data: { pbxSipPasswordEnc: encryptSecret(existingSecret) },
      });
      if (saved.count !== 1) {
        console.warn(
          `[توزيع الأكستنشنز] الداخلي ${extension} اتحرك من المستخدم ${userId} قبل تخزين الباسورد، مفيش باسورد اتخزن`,
        );
      }
    } else {
      // مقدرناش نقرا الباسورد (صلاحية ناقصة أو خطأ من السنترال): مفيش باسورد
      // بنخزنه، والباسورد على السنترال ما بيتغيّرش. الموظف بيدخله بإيده مرة واحدة.
      console.warn(
        `[توزيع الأكستنشنز] مفيش باسورد SIP متخزن للموظف ${userId} على الداخلي ${extension}: ` +
          `الموظف لازم يدخل باسورد SIP مرة واحدة (هو نفسه اللي على السنترال)`,
      );
    }

    // ٣) الاسم والإيميل بس. مفيش secret ولا user_password في التحديث ده خالص.
    //    لو فشل، الربط بيفضل صح والباسورد سليم، فبنكتفي بتحذير في اللوج.
    if (fullname || email) {
      try {
        await pbx.updateExtension(extension, {
          ...(fullname ? { fullname } : {}),
          ...(email ? { email } : {}),
        });
      } catch (e: unknown) {
        console.warn(
          `[توزيع الأكستنشنز] الداخلي ${extension} اتسجل للمستخدم ${userId} لكن تعذّر تحديث الاسم/الإيميل على السنترال: ${pbxErrorMessage(e)}`,
        );
      }
    }

    // ٤) WebRTC مش بنفعّله هنا، عشان مفيش أي إعداد بيتغيّر على الرقم الموجود.
    //    لو الداخلي معمول له تعطيل WebRTC، متصفح الموظف مش هيسجل عليه غير لما
    //    الأدمن يفعّله من شاشة الاكستنشنز.
    if (details && details.enableWebrtc === false) {
      console.warn(
        `[توزيع الأكستنشنز] الداخلي ${extension} معمول له تعطيل WebRTC على السنترال، المتصفح مش هيسجل عليه غير لما يتفعّل من شاشة الاكستنشنز`,
      );
    }

    invalidateAuthUserCache(userId);
    return { status: "assigned", extension, secretStored: Boolean(existingSecret) };
  }

  if (claim.outcome === "user-linked") {
    return { status: "skipped", reason: "المستخدم عنده رقم داخلي بالفعل" };
  }
  if (claim.outcome === "user-missing") {
    return { status: "skipped", reason: "المستخدم غير موجود" };
  }

  // pool-empty: مفيش رقم فاضي على السنترال. مابنعملش رقم جديد من هنا خالص:
  // الموظف بيفضل من غير رقم، والمستدعي بيبلّغ إن الأرقام خلصت.
  return { status: "pool-empty" };
}

/**
 * بتتنادى بعد إنشاء المستخدم، وبتنفّذ التوزيع في الخلفية.
 * مش بتستنّى السنترال: لو اتأخر أو وقع، التسجيل بيكمّل عادي، والخطأ بيتسجل
 * في اللوج والأدمن يوزّع الرقم من شاشة الاكستنشنز بعدين.
 */
export function queuePbxExtensionAssignment(userId: string): void {
  void autoAssignPbxExtension(userId)
    .then((result) => {
      if (result.status === "skipped") {
        console.info(`[توزيع الأكستنشنز] تم تخطي المستخدم ${userId}: ${result.reason}`);
        return;
      }
      if (result.status === "pool-empty") {
        // التسجيل بيكمّل عادي: المستخدم بيتعمل من غير رقم داخلي، ومفيش رقم جديد
        // بيتعمل تلقائيًا. الأدمن بيعمله رقم من شاشة الاكستنشنز.
        console.warn(
          `[توزيع الأكستنشنز] الأرقام المتاحة على السنترال خلصت، المستخدم ${userId} اتسجل من غير رقم داخلي: اتعمله رقم من شاشة الاكستنشنز`,
        );
        return;
      }
      console.info(
        `[توزيع الأكستنشنز] المستخدم ${userId} خد الداخلي ${result.extension} (رقم كان موجود على السنترال)`,
      );
      if (result.secretStored === false) {
        console.warn(
          `[توزيع الأكستنشنز] الموظف ${userId} على الداخلي ${result.extension} من غير باسورد SIP متخزن: ` +
            `الموظف لازم يدخله مرة واحدة (هو الباسورد الموجود على السنترال)`,
        );
      }
    })
    .catch((e: unknown) => {
      console.error(
        `[توزيع الأكستنشنز] فشل توزيع رقم داخلي للمستخدم ${userId}: ${pbxErrorMessage(e)}`,
      );
    });
}

/**
 * نقل/تعديل الرقم الداخلي لموظف معيّن يدويًا.
 * extension فاضي أو null = فك الربط (الرقم بيفضل على السنترال ويرجع للمتاح).
 * لو الموظف كان على رقم تاني، الرقم القديم بيفضل على السنترال من غير ربط.
 */
export async function reassignCompanyPbxExtension(
  companyId: string,
  input: { userId: string; extension?: string | null | undefined; secret?: string | null | undefined },
) {
  const targetUser = await prisma.user.findFirst({
    where: { id: input.userId, ...companyUsersWhere(companyId) },
    select: { id: true, name: true, email: true, isActive: true, pbxExtension: true },
  });
  if (!targetUser) throw new AppError("الموظف غير موجود في هذه الشركة", 404);
  if (!targetUser.isActive) throw new AppError("لا يمكن ربط رقم داخلي بموظف غير نشط", 400);

  const previousExtension = targetUser.pbxExtension?.trim() || null;
  const nextExtension = input.extension?.trim() || null;

  // فك الربط
  if (!nextExtension) {
    if (!previousExtension) throw new AppError("الموظف غير مربوط بأي رقم داخلي", 400);

    const unlinkedUser = await prisma.user.update({
      where: { id: targetUser.id },
      data: { pbxExtension: null, pbxSipPasswordEnc: null },
      select: LINKED_USER_SELECT,
    });
    invalidateAuthUserCache(targetUser.id);

    return {
      userId: targetUser.id,
      extension: null,
      previousExtension,
      linkedUser: unlinkedUser,
      applied: true,
    };
  }

  if (nextExtension === previousExtension) {
    throw new AppError(`الموظف مربوط بالفعل بالرقم الداخلي ${nextExtension}`, 400);
  }

  const pbx = await getPbxClient(companyId);

  let details: Record<string, any> | null;
  try {
    details = await pbx.getExtension(nextExtension);
  } catch (e: unknown) {
    throw new AppError(`تعذّر جلب بيانات الداخلي من السنترال: ${pbxErrorMessage(e)}`, 502);
  }
  if (!details) throw new AppError("الرقم الداخلي غير موجود على السنترال", 404);

  // الرقم ميكونش مربوط بموظف تاني في نفس الشركة
  await assertExtensionAvailable(companyId, nextExtension, targetUser.id);

  const secret = input.secret?.trim() || generateStrongSipPassword();

  try {
    await pbx.updateExtension(nextExtension, {
      secret,
      userPassword: secret,
      ...(targetUser.name?.trim() ? { fullname: targetUser.name.trim() } : {}),
      ...(targetUser.email?.trim() ? { email: targetUser.email.trim() } : {}),
      enableWebrtc: true,
    });
  } catch (e: unknown) {
    throw new AppError(`تعذّر تحديث الداخلي على السنترال: ${pbxErrorMessage(e)}`, 502);
  }

  const linkedUser = await prisma.user.update({
    where: { id: targetUser.id },
    data: {
      pbxExtension: nextExtension,
      pbxSipPasswordEnc: encryptSecret(secret),
    },
    select: LINKED_USER_SELECT,
  });
  invalidateAuthUserCache(targetUser.id);

  return {
    userId: targetUser.id,
    extension: nextExtension,
    previousExtension,
    secret,
    linkedUser,
    applied: true,
  };
}

// ============================================================================
// توزيع الأكستنشنز على كل موظفين الشركة اللي من غير رقم (مرة واحدة من المدير)
// ============================================================================

/** نتيجة موظف واحد في التوزيع الجماعي */
export type PbxBackfillOutcome =
  | {
      userId: string;
      name: string | null;
      email: string | null;
      status: "assigned";
      extension: string;
      // دايمًا false: التوزيع التلقائي مابيعملش أرقام جديدة، كل رقم بيروح
      // لموظف كان موجود على السنترال أصلاً. الحقل سايب في شكل الرد للتوافق.
      createdOnPbx: boolean;
      // false = الرقم اتسجل للموظف لكن مفيش باسورد SIP مخزّن (الموظف بيدخله مرة واحدة)
      secretStored?: boolean;
    }
  | { userId: string; name: string | null; email: string | null; status: "skipped"; reason: string }
  | { userId: string; name: string | null; email: string | null; status: "failed"; reason: string };

/** الملخص اللي بيرجع لمدير الشركة بعد التوزيع الجماعي */
export type PbxBackfillResult = {
  companyId: string;
  // عدد الموظفين النشطين اللي كانوا من غير رقم وقت بداية التشغيل
  total: number;
  assigned: number;
  skipped: number;
  failed: number;
  // عدد اللي ما اتوصلناش ليهم لأننا وقفنا بدري
  remaining: number;
  stoppedEarly: boolean;
  // true = وقفنا لأن الأرقام المتاحة على السنترال خلصت (مش لأن السنترال وقع)
  poolEmpty: boolean;
  stopReason: string | null;
  failures: Array<{ userId: string; name: string | null; email: string | null; reason: string }>;
  results: PbxBackfillOutcome[];
};

/** نداء قراءة واحد بس للتأكد إن السنترال رد، من غير ما نغيّر أي حاجة */
async function isPbxReachable(companyId: string): Promise<boolean> {
  try {
    const pbx = await getPbxClient(companyId);
    await pbx.listExtensions();
    return true;
  } catch {
    return false;
  }
}

/**
 * صيغة "الأرقام خلصت" اللي بترجع في رد التوزيع الجماعي وبتتسجل في اللوج.
 * صيغة واحدة في المكانين، عشان اللي بيقرا الرد واللي بيقرا اللوج يشوفوا نفس الكلام.
 */
export function poolEmptyMessage(assigned: number, remaining: number, total: number): string {
  return (
    `الأرقام المتاحة على السنترال خلصت: ${assigned} من ${total} موظف خدوا رقم، ` +
    `و${remaining} موظف لسه من غير رقم. مفيش أي رقم جديد اتعمل، ` +
    `والأرقام الزيادة تتعمل من شاشة الاكستنشنز`
  );
}

/**
 * بيدّي كل موظف نشط في الشركة ومالوش رقم داخلي، رقم واحد من الأرقام المتاحة
 * على السنترال، بنفس مسار التسجيل بالظبط: autoAssignPbxExtension (نفس القفل
 * الاستشاري، ونفس قراية الباسورد الموجود على السنترال).
 *
 * - اللي عنده رقم بالفعل ما بيتلمسش: بنستبعده من الاستعلام نفسه، وautoAssign
 *   بيستبعده كمان لو الرقم اتسجل في نفس اللحظة من مسار تاني.
 * - فشل موظف واحد مش بيوقف الباقي: بنسجله في النتيجة ونكمّل.
 * - الأرقام المتاحة لما تخلص بنوقف على طول: مفيش أي رقم جديد بيتعمل في نص
 *   التشغيل، والرد بيقول كم واحد خد رقم وإن الأرقام خلصت.
 * - الاستثناء التاني: لو السنترال نفسه وقع، بنتأكد بنداء واحد وبنوقف بدري
 *   بدل ما نكرر نفس الخطأ على كل موظف.
 * - التوزيع واحد ورا التاني (مش Promise.all): كل توزيع بينده على السنترال،
 *   والتوازي بيحمّل عليه ويخلّي القفل يستنى على الفاضي.
 */
export async function backfillCompanyPbxExtensions(companyId: string): Promise<PbxBackfillResult> {
  // ١) إعداد السنترال لازم يكون مفعّل، وإلا مفيش توزيع هينفع أصلاً
  const config = await prisma.pbxConfig.findUnique({
    where: { companyId },
    select: { enabled: true },
  });
  if (!config?.enabled) {
    throw new AppError("مفيش إعداد سنترال مفعّل للشركة، ظبّط الإعداد الأول وبعدين جرّب تاني", 400);
  }

  // ٢) نتأكد إن السنترال شغال قبل ما نلمس أي موظف: نداء قراءة واحد ومفيش أي تعديل
  try {
    const pbx = await getPbxClient(companyId);
    await pbx.listExtensions();
  } catch (e: unknown) {
    throw new AppError(
      `تعذّر الاتصال بالسنترال، مفيش أي رقم اتوزّع: ${pbxErrorMessage(e)}`,
      502,
    );
  }

  // ٣) الموظفين النشطين في الشركة اللي لسه من غير رقم داخلي، بترتيب ثابت
  const users = await prisma.user.findMany({
    where: {
      isActive: true,
      pbxExtension: null,
      ...companyUsersWhere(companyId),
    },
    select: { id: true, name: true, email: true },
    orderBy: { id: "asc" },
  });

  const results: PbxBackfillOutcome[] = [];
  let stoppedEarly = false;
  let poolEmpty = false;
  let stopReason: string | null = null;

  for (const user of users) {
    const base = { userId: user.id, name: user.name ?? null, email: user.email ?? null };

    try {
      const outcome = await autoAssignPbxExtension(user.id);

      if (outcome.status === "skipped") {
        results.push({ ...base, status: "skipped", reason: outcome.reason });
        continue;
      }

      if (outcome.status === "pool-empty") {
        // الأرقام المتاحة خلصت: بنوقف على طول. مفيش أي رقم جديد بيتعمل في نص
        // التشغيل، والباقي بيفضل من غير رقم لحد ما حد يعمل أرقام من الشاشة.
        stoppedEarly = true;
        poolEmpty = true;
        stopReason = poolEmptyMessage(
          results.filter((r) => r.status === "assigned").length,
          users.length - results.length,
          users.length,
        );
        console.warn(`[توزيع الأكستنشنز] ${stopReason}`);
        break;
      }

      results.push({
        ...base,
        status: "assigned",
        extension: outcome.extension,
        // التوزيع التلقائي مابيعملش أرقام جديدة، فالقيمة دي دايمًا false.
        // سبناها في شكل الرد عشان أي واجهة بتقراها ماتتكسرش.
        createdOnPbx: false,
        ...(outcome.secretStored !== undefined ? { secretStored: outcome.secretStored } : {}),
      });
    } catch (e: unknown) {
      const reason = pbxErrorMessage(e);

      // الموظف اللي فشل بنسجله الأول، وبعدين نشوف السبب: مشكلة في الموظف نفسه
      // ولا السنترال وقع؟ لو السنترال واقع بنوقف، غير كده بنكمّل عادي.
      results.push({ ...base, status: "failed", reason });

      if (!(await isPbxReachable(companyId))) {
        stoppedEarly = true;
        stopReason = `السنترال مش متاح، وقفنا بعد ${results.length} من ${users.length} موظف: ${reason}`;
        break;
      }
    }
  }

  const assigned = results.filter((r) => r.status === "assigned").length;
  const skipped = results.filter((r) => r.status === "skipped").length;
  const failed = results.filter((r) => r.status === "failed").length;

  return {
    companyId,
    total: users.length,
    assigned,
    skipped,
    failed,
    remaining: users.length - results.length,
    stoppedEarly,
    poolEmpty,
    stopReason,
    failures: results
      .filter((r): r is Extract<PbxBackfillOutcome, { status: "failed" }> => r.status === "failed")
      .map((r) => ({ userId: r.userId, name: r.name, email: r.email, reason: r.reason })),
    results,
  };
}
