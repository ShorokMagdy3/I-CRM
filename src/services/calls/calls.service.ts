import path from "node:path";
import { prisma } from "../../lib/prisma.js";
import { normalizePhoneNumber } from "../../utils/normalizePhone.js";
import { AppError } from "../../utils/appError.js";
import { getPbxClient } from "../pbx/index.js";
import { parsePbxDate } from "../../utils/pbxDate.js";
import type { PbxActiveChannel, PbxCdrRecord } from "../pbx/pbx.types.js";
import { io } from "../../socket.js";
import { recordingKey, uploadRecording } from "./recordings.js";
import { canCallCustomer, canListen, canAccessCall, callsWhere, companyOf, isAdmin, isManager } from "./calls.access.js";
import { companyUsersWhere } from "./pbxExtensions.service.js";
import { userScope } from "../../utils/scope.js";
import {
  INBOUND_RING_USER_SELECT,
  buildInboundCheckResponse,
  resolveInboundRing,
} from "./inboundRingResolver.js";
import type { InboundUnavailableReason } from "./inboundRingResolver.js";

export type LiveListenMode = "LISTEN" | "WHISPER" | "BARGE";

const SPY_FEATURE_CODES: Record<LiveListenMode, string> = {
  LISTEN: "*54",
  WHISPER: "*55",
  BARGE: "*56",
};

const STATUS: Record<PbxCdrRecord["disposition"], "COMPLETED" | "NO_ANSWER" | "BUSY" | "FAILED"> = {
  ANSWERED: "COMPLETED", "NO ANSWER": "NO_ANSWER", BUSY: "BUSY", FAILED: "FAILED",
};

// الرقم السعودي ممكن يتحول لصيغة محلية (LOCAL_SA)، وأي رقم دولة تانية دايمًا بصيغة دولية (00 + الرقم).
function formatDial(digits: string, format: string, prefix: string) {
  const saudi = digits.startsWith("966");
  let n = digits;
  if (format === "LOCAL_SA") n = saudi ? "0" + digits.slice(3) : "00" + digits;
  else if (format === "INTL_00") n = "00" + digits;
  return prefix + n;
}

const notify = (c: { id: string; userId: string | null; companyId: string }, event: string) => {
  if (c.userId) io.to(`user:${c.userId}`).emit(event, { callId: c.id });
  io.to(`company-admins:${c.companyId}`).emit(event, { callId: c.id });
};

type CallOriginPlatform = "WEB" | "APP" | "UNKNOWN";

async function prepareCallRecord(p: { companyId: string | null; userId: string; customerId: string; originPlatform?: CallOriginPlatform }) {
  const user = await prisma.user.findUnique({
    where: { id: p.userId },
    select: { id: true, pbxExtension: true, role: { select: { name: true, permissions: true } } },
  });
  if (!user?.pbxExtension) throw new AppError("لم يتم ربط داخلي (Extension) بحسابك", 400);

  const customer = await prisma.customer.findFirst({
    where: p.companyId ? { id: p.customerId, companyId: p.companyId } : { id: p.customerId },
  });
  if (!customer) throw new AppError("العميل غير موجود", 404);
  const effectiveCompanyId = p.companyId ?? customer.companyId;
  if (!effectiveCompanyId) throw new AppError("العميل غير مرتبط بشركة", 400);
  if (!(await canCallCustomer(user, customer.id))) {
    throw new AppError("غير مسموح بالاتصال بعميل غير مُسنَد إليك", 403);
  }
  if (!customer.phone) throw new AppError("العميل ليس له رقم هاتف", 400);

  // لا يُتَّصل بمن طلب عدم الاتصال
  const dnc = await prisma.call.findFirst({ where: { customerId: customer.id, outcome: "DO_NOT_CALL" } });
  if (dnc) throw new AppError("هذا العميل طلب عدم الاتصال به", 403);

  // لا يتم بدء مكالمة جديدة لنفس السيلز وهي لسه بترن
  const open = await prisma.call.findFirst({ where: { userId: p.userId, status: "RINGING", startedAt: { gt: new Date(Date.now() - 2 * 60_000) } } });
  if (open) throw new AppError("لديك مكالمة جارية بالفعل", 409);

  const digits = normalizePhoneNumber(customer.phone);
  const cfg = await prisma.pbxConfig.findUnique({ where: { companyId: effectiveCompanyId } });
  const dialNumber = formatDial(digits, cfg?.dialFormat ?? "E164", cfg?.dialPrefix ?? "");

  const call = await prisma.call.create({
    data: { companyId: effectiveCompanyId, customerId: customer.id, userId: p.userId, extension: user.pbxExtension, phone: digits, originPlatform: p.originPlatform ?? "UNKNOWN" },
  });
  return { call, dialNumber, extension: user.pbxExtension, cfg, companyId: effectiveCompanyId };
}

export async function startCall(p: { companyId: string | null; userId: string; customerId: string; originPlatform?: CallOriginPlatform }) {
  let { call, dialNumber, extension, companyId } = await prepareCallRecord(p);
  try {
    const pbx = await getPbxClient(companyId);
    const r = await pbx.dial(extension, dialNumber);
    if (r.pbxCallId) call = await prisma.call.update({ where: { id: call.id }, data: { pbxCallId: r.pbxCallId } });
  } catch (e: any) {
    await prisma.call.update({ where: { id: call.id }, data: { status: "FAILED", endedAt: new Date() } });
    throw new AppError(`تعذّر بدء المكالمة: ${e.message}`, 502);
  }
  notify(call, "call:started");
  return call;
}

// قرار الرنين (خيار أ) اتنقل لـ inboundRingResolver عشان السايت والموبايل يستخدموا نفس القاعدة
// النوع لسه بيتبعت من هنا عشان أي كود قديم بيستورده ميتكسرش
export type { InboundUnavailableReason };

const RING_LIST_USER_SELECT = {
  id: true,
  name: true,
  email: true,
  pbxExtension: true,
  isActive: true,
  availability: true,
} as const;

async function hasActiveCall(userId: string): Promise<boolean> {
  const now = Date.now();
  const active = await prisma.call.findFirst({
    where: {
      userId,
      endedAt: null,
      OR: [
        { status: "RINGING", startedAt: { gt: new Date(now - 3 * 60_000) } },
        { status: "ANSWERED", startedAt: { gt: new Date(now - 2 * 60 * 60_000) } },
      ],
    },
    select: { id: true },
  });
  return Boolean(active);
}

async function isSocketConnected(userId: string): Promise<boolean | null> {
  if (typeof (io as any)?.in !== "function") return null;
  const sockets = await (io as any).in(`user:${userId}`).fetchSockets().catch(() => null);
  return Array.isArray(sockets) ? sockets.length > 0 : null;
}

type InboundUserCheck = {
  id: string;
  isActive: boolean;
  availability: "ONLINE" | "BUSY" | "OFFLINE";
  role?: { permissions: string[] } | null;
};

async function getUserUnavailableReason(
  user: InboundUserCheck | null,
  assumeSocketOpen: boolean,
): Promise<InboundUnavailableReason | null> {
  if (!user || !user.isActive) return "INACTIVE";
  if (user.availability === "BUSY") return "BUSY";
  if (await hasActiveCall(user.id)) return "IN_CALL";

  const connected = assumeSocketOpen ? true : await isSocketConnected(user.id);
  if (connected === false) return "OFFLINE";

  const usesAvailability = user.role?.permissions?.includes("RECEIVE_REQUESTS") ?? false;
  if (usesAvailability && user.availability === "OFFLINE") return "OFFLINE";

  return null;
}

export async function getInboundRingUsers(companyId: string) {
  const cfg = await prisma.pbxConfig.findUnique({
    where: { companyId },
    select: { inboundRingUserIds: true },
  });
  const ids = cfg?.inboundRingUserIds ?? [];
  if (ids.length === 0) {
    return { mode: "ALL" as const, userIds: [] as string[], users: [] as any[] };
  }

  const users = await prisma.user.findMany({
    where: {
      id: { in: ids },
      OR: [{ companyId }, { managedCompany: { id: companyId } }],
    },
    select: RING_LIST_USER_SELECT,
    orderBy: { name: "asc" },
  });

  const validIds = users.map((u) => u.id);
  return {
    mode: validIds.length > 0 ? ("SELECTED" as const) : ("ALL" as const),
    userIds: validIds,
    users,
  };
}

export async function setInboundRingUsers(companyId: string, rawUserIds: string[]) {
  const uniqueIds = Array.from(new Set(rawUserIds.map((id) => id.trim()).filter(Boolean)));

  const cfg = await prisma.pbxConfig.findUnique({
    where: { companyId },
    select: { id: true },
  });
  if (!cfg) {
    throw new AppError("يرجى إعداد بيانات السنترال (PBX Config) للشركة أولاً", 400);
  }

  let users: Array<{
    id: string;
    name: string | null;
    email: string;
    pbxExtension: string | null;
    isActive: boolean;
    availability: "ONLINE" | "BUSY" | "OFFLINE";
  }> = [];

  if (uniqueIds.length > 0) {
    users = await prisma.user.findMany({
      where: {
        id: { in: uniqueIds },
        OR: [{ companyId }, { managedCompany: { id: companyId } }],
      },
      select: RING_LIST_USER_SELECT,
      orderBy: { name: "asc" },
    });

    if (users.length !== uniqueIds.length) {
      throw new AppError("جميع الموظفين المحددين يجب أن ينتموا لنفس الشركة", 400);
    }

    const inactive = users.find((u) => !u.isActive);
    if (inactive) {
      throw new AppError(`الموظف ${inactive.name || inactive.email} غير نشط`, 400);
    }

    const missingExt = users.find((u) => !u.pbxExtension);
    if (missingExt) {
      throw new AppError(
        `الموظف ${missingExt.name || missingExt.email} ليس لديه رقم داخلي (Extension)`,
        400,
      );
    }
  }

  await prisma.pbxConfig.update({
    where: { companyId },
    data: { inboundRingUserIds: uniqueIds },
  });

  return {
    mode: uniqueIds.length > 0 ? ("SELECTED" as const) : ("ALL" as const),
    userIds: uniqueIds,
    users,
  };
}

export async function checkInboundCall(p: { companyId: string | null; userId: string; phone: string }) {
  const caller = await prisma.user.findUnique({
    where: { id: p.userId },
    select: INBOUND_RING_USER_SELECT,
  });

  // إتاحة الموظف صاحب الطلب: الطلب جاي من شاشته، فبنفترض السوكت مفتوح (زي ما كانت)
  const callerUnavailable = await getUserUnavailableReason(caller, true);

  // نفس القرار المشترك اللي الموبايل بيستخدمه في الرنين
  const plan = await resolveInboundRing({
    companyId: p.companyId,
    phone: p.phone,
    // إتاحة الموظف المُسنَد: لو هو نفسه صاحب الطلب بنستخدم نتيجة الفحص اللي فوق
    isUnavailable: (user) =>
      user && user.id === p.userId
        ? Promise.resolve(callerUnavailable)
        : getUserUnavailableReason(user, false),
  });

  return buildInboundCheckResponse({
    plan,
    userId: p.userId,
    userUnavailable: callerUnavailable,
  });
}

function normalizeInboundPhone(raw: string): string {
  const cleaned = raw.trim().replace(/[\s\-\(\)\.]/g, "");
  try {
    return normalizePhoneNumber(cleaned);
  } catch {
    if (/^0[15]\d{8}$/.test(cleaned)) {
      try {
        return normalizePhoneNumber("966" + cleaned.slice(1));
      } catch {
        // fallback below
      }
    }
    return cleaned.replace(/^\+/, "") || raw.trim();
  }
}

export async function answerInboundCall(p: {
  companyId: string | null;
  userId: string;
  phone: string;
  customerId?: string | undefined;
  originPlatform?: CallOriginPlatform;
}) {
  const user = await prisma.user.findUnique({
    where: { id: p.userId },
    select: { id: true, pbxExtension: true },
  });
  if (!user?.pbxExtension) throw new AppError("لم يتم ربط داخلي (Extension) بحسابك", 400);

  let customer = p.customerId
    ? await prisma.customer.findFirst({
        where: p.companyId ? { id: p.customerId, companyId: p.companyId } : { id: p.customerId },
        select: { id: true, name: true, phone: true, companyId: true },
      })
    : null;

  const digits = p.phone.replace(/\D/g, "").slice(-9);
  if (!customer && digits) {
    customer = await prisma.customer.findFirst({
      where: p.companyId ? { companyId: p.companyId, phone: { endsWith: digits } } : { phone: { endsWith: digits } },
      select: { id: true, name: true, phone: true, companyId: true },
    });
  }

  const effectiveCompanyId = p.companyId ?? customer?.companyId ?? null;
  if (!effectiveCompanyId) throw new AppError("حسابك غير مرتبط بشركة", 400);

  const normalizedPhone = normalizeInboundPhone(p.phone);
  if (!customer) {
    customer = await prisma.customer.upsert({
      where: { companyId_phone: { companyId: effectiveCompanyId, phone: normalizedPhone } },
      update: {},
      create: { companyId: effectiveCompanyId, phone: normalizedPhone },
      select: { id: true, name: true, phone: true, companyId: true },
    });
  }

  // إذا كان العميل غير مُسنَد لأحد، يُسنَد لمن رد عليه
  const existingAssigned = await prisma.chat.findFirst({
    where: { customerId: customer.id, assignedTo: { not: null } },
    select: { id: true },
  });
  if (!existingAssigned) {
    await prisma.chat.create({
      data: {
        customerId: customer.id,
        userId: user.id,
        assignedTo: user.id,
        assignedAt: new Date(),
      },
    });
  }

  // لو الموبايل كان بيرن بسبب push وارد، فيه سجل مكالمة RINGING اتعمل وقت الرنين —
  // بنستخدمه بدل ما نعمل سجل تاني، فيبقى نفس الـ callId اللي الموبايل عارفه.
  const ringingDigits9 = normalizedPhone.replace(/\D/g, "").slice(-9);
  const ringingCall = ringingDigits9.length >= 6
    ? await prisma.call.findFirst({
        where: {
          companyId: effectiveCompanyId,
          direction: "INBOUND",
          status: "RINGING",
          userId: null,
          endedAt: null,
          startedAt: { gt: new Date(Date.now() - 3 * 60_000) },
          phone: { endsWith: ringingDigits9 },
        },
        orderBy: { startedAt: "desc" },
      })
    : null;
  if (ringingCall) {
    const adopted = await prisma.call.update({
      where: { id: ringingCall.id },
      data: {
        userId: user.id,
        extension: user.pbxExtension,
        customerId: customer.id,
        originPlatform: p.originPlatform ?? "UNKNOWN",
      },
    });
    notify(adopted, "call:started");
    return { call: adopted, customer, extension: user.pbxExtension };
  }

  // منع تكرار إنشاء سجل مكالمة لو نفس الموظف ضغط رد مرتين
  const existingCall = await prisma.call.findFirst({
    where: {
      companyId: effectiveCompanyId,
      userId: user.id,
      customerId: customer.id,
      direction: "INBOUND",
      status: { in: ["RINGING", "ANSWERED"] },
      endedAt: null,
      startedAt: { gt: new Date(Date.now() - 2 * 60_000) },
    },
    orderBy: { startedAt: "desc" },
  });
  if (existingCall) {
    const updated = await prisma.call.update({
      where: { id: existingCall.id },
      data: { originPlatform: p.originPlatform ?? existingCall.originPlatform },
    });
    return { call: updated, customer, extension: user.pbxExtension };
  }

  const call = await prisma.call.create({
    data: {
      companyId: effectiveCompanyId,
      customerId: customer.id,
      userId: user.id,
      extension: user.pbxExtension,
      phone: customer.phone ?? normalizedPhone,
      direction: "INBOUND",
      originPlatform: p.originPlatform ?? "UNKNOWN",
      status: "ANSWERED",
      answeredAt: new Date(),
    },
  });
  notify(call, "call:started");

  return { call, customer, extension: user.pbxExtension };
}

/**
 * Re-route a call only after the answering handset has completed SIP registration.
 * The initial push answer cannot do this: UCM may already have sent its INVITE
 * to the contacts registered when the call started.
 */
export async function routeRingingCallToRegisteredExtension(p: { callId: string; userId: string }) {
  const user = await prisma.user.findUnique({ where: { id: p.userId }, select: { id: true, pbxExtension: true } });
  if (!user?.pbxExtension) throw new AppError("حسابك غير مربوط بتحويلة", 400);

  const call = await prisma.call.findUnique({ where: { id: p.callId } });
  if (!call || call.endedAt || !["RINGING", "ANSWERED"].includes(call.status)) {
    throw new AppError("المكالمة لم تعد ترن أو انتهت", 409);
  }
  if (Date.now() - call.startedAt.getTime() > 3 * 60_000) throw new AppError("انتهت مهلة الرد على المكالمة", 409);
  if (call.direction === "INBOUND") {
    if (call.userId !== user.id || call.extension !== user.pbxExtension) throw new AppError("المكالمة ليست موجهة لتحويلتك", 403);
  } else if (call.direction === "INTERNAL") {
    if (call.calleeUserId !== user.id || call.extension !== user.pbxExtension) throw new AppError("المكالمة ليست موجهة لتحويلتك", 403);
  } else {
    throw new AppError("نوع المكالمة لا يدعم إعادة التوجيه", 400);
  }

  const pbx = await getPbxClient(call.companyId);
  if (!pbx.listActiveChannels) throw new AppError("السنترال لا يدعم فحص المكالمات الجارية", 501);
  const channels = await pbx.listActiveChannels();
  const ext = (value: string | null | undefined) => value?.match(/(?:PJSIP|SIP|Local)\/([0-9*#]{2,16})(?:[-@]|$)/i)?.[1] ?? null;
  const phoneDigits = (value: string) => value.replace(/\D/g, "").slice(-9);
  const wantedPhone = phoneDigits(call.phone);

  if (call.direction === "INBOUND") {
    const matching = channels.filter((ch) => {
      if (ch.state !== "RINGING") return false;
      const ids = [ch.callerId1, ch.callerId2].map(phoneDigits);
      const hasPhone = wantedPhone.length >= 6 && ids.some((id) => id.length >= 6 && (id.endsWith(wantedPhone) || wantedPhone.endsWith(id)));
      const hasExtension = [ch.callerId1, ch.callerId2, ext(ch.channel1), ext(ch.channel2)].includes(user.pbxExtension!);
      return hasPhone && hasExtension;
    });
    if (matching.length !== 1) throw new AppError(matching.length ? "وجدت أكثر من مكالمة مطابقة؛ لم يتم التحويل" : "المكالمة لم تعد ظاهرة كرنين على السنترال", 409);
    const matchedCall = matching[0]!;
    const channel = matchedCall.channel1;
    if (!pbx.transferInboundCall) throw new AppError("كلاينت السنترال لا يدعم تحويل المكالمة الواردة", 501);
    await pbx.transferInboundCall(channel, user.pbxExtension);
  } else {
    const callerExtension = call.userId
      ? (await prisma.user.findUnique({ where: { id: call.userId }, select: { pbxExtension: true } }))?.pbxExtension
      : null;
    if (!callerExtension) throw new AppError("تعذر تحديد تحويلة الموظف المتصل", 409);
    const matching = channels.filter((ch) => ch.state === "RINGING" &&
      [ch.callerId1, ch.callerId2, ext(ch.channel1), ext(ch.channel2)].includes(callerExtension) &&
      [ch.callerId1, ch.callerId2, ext(ch.channel1), ext(ch.channel2)].includes(user.pbxExtension!));
    if (matching.length !== 1) throw new AppError(matching.length ? "وجدت أكثر من مكالمة داخلية مطابقة؛ لم يتم التحويل" : "المكالمة الداخلية لم تعد ظاهرة كرنين على السنترال", 409);
    if (!pbx.transferInternalCall) throw new AppError("كلاينت السنترال لا يدعم تحويل المكالمة الداخلية", 501);
    const matchedCall = matching[0]!;
    const callerChannel = [matchedCall.channel1, matchedCall.channel2].find((channel) => ext(channel) === callerExtension);
    if (!callerChannel) throw new AppError("تعذر تحديد قناة الموظف المتصل", 409);
    await pbx.transferInternalCall(callerChannel, user.pbxExtension);
  }

  const updated = await prisma.call.update({
    where: { id: call.id },
    data: { status: "ANSWERED", answeredAt: new Date(), originPlatform: "APP" },
  });
  return { callId: updated.id, extension: user.pbxExtension, transferred: true };
}

export async function prepareWebrtcCall(p: { companyId: string | null; userId: string; customerId: string; originPlatform?: CallOriginPlatform }) {
  const { call, dialNumber, extension, cfg } = await prepareCallRecord(p);
  notify(call, "call:started");
  return {
    call,
    dialNumber,
    extension,
    pbxHost: cfg?.host ?? null,
  };
}

export async function getLiveListenInfo(p: { user: any; callId: string; mode: LiveListenMode }) {
  if (!canListen(p.user)) {
    throw new AppError("ممنوع: صلاحيات الاستماع غير كافية", 403);
  }
  if (!p.user?.pbxExtension) {
    throw new AppError("لم يتم ربط داخلي (Extension) بحسابك", 400);
  }

  const call = await prisma.call.findUnique({ where: { id: p.callId } });
  if (!call || !(await canAccessCall(p.user, call))) {
    throw new AppError("المكالمة غير موجودة", 404);
  }

  if (call.status !== "RINGING" && call.status !== "ANSWERED") {
    throw new AppError("المكالمة غير نشطة حالياً", 400);
  }
  if (!call.extension) {
    throw new AppError("لا يوجد داخلي (Extension) مرتبط بهذه المكالمة", 400);
  }

  const cfg = await prisma.pbxConfig.findUnique({
    where: { companyId: call.companyId },
    select: { host: true, enabled: true },
  });
  const isMock = (process.env.PBX_MODE || "mock") === "mock";
  if (!isMock && (!cfg || !cfg.enabled)) {
    throw new AppError("PBX غير مُفعّل لهذه الشركة", 400);
  }

  const featureCode = SPY_FEATURE_CODES[p.mode];
  return {
    callId: call.id,
    mode: p.mode,
    featureCode,
    targetExtension: call.extension,
    dialTarget: `${featureCode}${call.extension}`,
    supervisorExtension: p.user.pbxExtension as string,
    pbxHost: cfg?.host ?? null,
  };
}

export async function syncCompany(companyId: string) {
  const cfg = await prisma.pbxConfig.findUnique({ where: { companyId } });
  const pbx = await getPbxClient(companyId);
  const to = new Date();
  const from = new Date((cfg?.lastCdrSyncAt ?? new Date(Date.now() - 60 * 60_000)).getTime() - 5 * 60_000);

  for (const r of await pbx.listCdr(from, to)) {
    let call = r.pbxCallId
      ? await prisma.call.findFirst({ where: { companyId, pbxCallId: r.pbxCallId } })
      : null;
    if (!call) {
      // UCM may return a different ID from the live channel/webhook. Match both
      // external directions and internal extension pairs around the call time.
      const candidates = await prisma.call.findMany({
        where: {
          companyId,
          pbxCallId: null,
          startedAt: {
            gte: new Date(r.startTime.getTime() - 5 * 60_000),
            lte: new Date(r.startTime.getTime() + 5 * 60_000),
          },
        },
        orderBy: { startedAt: "desc" },
        take: 50,
      });
      const caller = String(r.caller ?? "").trim();
      const callee = String(r.callee ?? "").trim();
      const callerTail = phoneTail(caller);
      const calleeTail = phoneTail(callee);
      const pairMatches = (candidate: any) => {
        const ext = String(candidate.extension ?? "").trim();
        const phone = String(candidate.phone ?? "").trim();
        if (candidate.direction === "INTERNAL") {
          return (ext === callee && phone === caller) || (ext === caller && phone === callee);
        }
        if (candidate.direction === "INBOUND") {
          return ext === callee && phoneTail(phone) === callerTail;
        }
        return ext === caller && phoneTail(phone) === calleeTail;
      };
      call = candidates.find(pairMatches) ?? null;
    }
    if (!call) {
      // Wave/desk phone calls can be valid UCM calls even when nobody started
      // them from CRM. Persist calls involving a known company extension so
      // their UCM recordings can be matched and downloaded as well.
      const caller = String(r.caller ?? "").trim();
      const callee = String(r.callee ?? "").trim();
      if (!caller || !callee) continue;
      const users = await prisma.user.findMany({
        where: {
          ...companyUsersWhere(companyId),
          pbxExtension: { in: [caller, callee] },
        },
        select: { id: true, pbxExtension: true },
      });
      const callerUser = users.find((u) => u.pbxExtension === caller);
      const calleeUser = users.find((u) => u.pbxExtension === callee);
      const isInternal = Boolean(callerUser && calleeUser);
      if (!callerUser && !calleeUser) continue;

      const direction = isInternal ? "INTERNAL" : callerUser ? "OUTBOUND" : "INBOUND";
      const remoteNumber = direction === "INBOUND" ? caller : direction === "OUTBOUND" ? callee : callee;
      const remoteDigits = phoneTail(remoteNumber);
      const customer = !isInternal && remoteDigits.length >= 6
        ? await prisma.customer.findFirst({
            where: { companyId, phone: { endsWith: remoteDigits } },
            select: { id: true, phone: true },
          })
        : null;
      const recordingFile = r.recordingFile ? extractRecordingPath(r.recordingFile) : null;
      try {
        const created = await prisma.call.create({
          data: {
            companyId,
            customerId: customer?.id ?? null,
            userId: direction === "INBOUND" ? calleeUser!.id : callerUser!.id,
            ...(isInternal ? { calleeUserId: calleeUser!.id } : {}),
            extension: direction === "INBOUND" ? calleeUser!.pbxExtension! : callerUser!.pbxExtension!,
            phone: isInternal ? callee : customer?.phone ?? remoteNumber,
            direction,
            status: STATUS[r.disposition] ?? "FAILED",
            pbxCallId: r.pbxCallId || null,
            startedAt: r.startTime,
            answeredAt: r.answerTime ?? null,
            endedAt: r.endTime ?? null,
            durationSec: r.durationSec,
            recordingFile,
            recordingStatus: recordingFile ? "PENDING" : "NONE",
          },
        });
        notify(created, "call:updated");
        if (created.status === "COMPLETED") void pullRecordingForCall(companyId, created.id);
      } catch (error: any) {
        // A real-time CDR webhook may have inserted this call at the same time.
        if (error?.code !== "P2002" || !r.pbxCallId) throw error;
      }
      continue;
    }
    const updated = await prisma.call.update({
      where: { id: call.id },
      data: {
        pbxCallId: call.pbxCallId ?? r.pbxCallId, status: STATUS[r.disposition] ?? "FAILED",
        answeredAt: r.answerTime ?? null, endedAt: r.endTime ?? null, durationSec: r.durationSec,
        ...(r.recordingFile && call.recordingStatus === "NONE" ? { recordingFile: r.recordingFile, recordingStatus: "PENDING" as const } : {}),
      },
    });
    notify(updated, "call:updated");
    if (updated.status === "COMPLETED" && !updated.recordingKey) {
      void pullRecordingForCall(companyId, updated.id);
    }
  }
  if (cfg) await prisma.pbxConfig.update({ where: { companyId }, data: { lastCdrSyncAt: to } });
  // Recording downloads are queued per call when its CDR is finalized.
}

export function extractRecordingPath(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const first = String(raw)
    .split(/[;@]/)
    .map((s) => s.trim())
    .find(Boolean);
  return first || null;
}

const DEFAULT_RECORDING_MAX_AGE_DAYS = 2;

function getPositiveDays(envName: string, fallback: number): number {
  const raw = Number(process.env[envName]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

function recentRecordingCutoff(days = getPositiveDays("UCM_RECORDINGS_MAX_AGE_DAYS", DEFAULT_RECORDING_MAX_AGE_DAYS)): Date {
  return new Date(Date.now() - days * 24 * 60 * 60_000);
}

export async function processRecordings(companyId: string) {
  const since = recentRecordingCutoff();
  const pending = await prisma.call.findMany({
    where: {
      companyId,
      recordingStatus: "PENDING",
      recordingFile: { not: null },
      recordingKey: null,
      startedAt: { gte: since },
    },
    orderBy: { startedAt: "desc" },
    take: 10,
  });
  if (!pending.length) return;
  const pbx = await getPbxClient(companyId);
  for (const c of pending) {
    const cleanFile = extractRecordingPath(c.recordingFile);
    if (!cleanFile) continue;
    try {
      const { data, mime } = await pbx.downloadRecording(cleanFile);
      const key = recordingKey(companyId, c.id, mime.includes("mpeg") ? "mp3" : "wav");
      await uploadRecording(key, data, mime);
      await prisma.call.update({ where: { id: c.id }, data: { recordingKey: key, recordingStatus: "READY", recordingSource: "UCM" } });
    } catch (e) {
      console.error(`[calls] recording ${c.id} failed:`, (e as Error).message);
      await prisma.call.update({ where: { id: c.id }, data: { recordingStatus: "FAILED" } });
    }
  }
}


// ===== تسجيل المكالمات الداخلة =====
// الـ CDR الوارد من السنترال بييجي غالباً من غير اسم ملف التسجيل، فالمكالمة بتفضل
// من غير recordingFile، ومسار السحب الموجود (processRecordings) بيتخطاها.
// الدالة دي بتسأل الـ CDR API عن اسم الملف وتحطه، وبعدها السحب العادي بيكمّل.
// بنحاول مرة واحدة لكل مكالمة في عمر العملية عشان الـ webhook بيتكرر كتير.
const inboundLookupTried = new Set<string>();

async function resolveInboundRecordingFile(
  companyId: string,
  call: { id: string; pbxCallId?: string | null; phone: string; startedAt: Date; durationSec?: number | null },
): Promise<void> {
  if ((process.env.PBX_MODE || "mock") !== "ucm") return;
  if (inboundLookupTried.has(call.id)) return;
  inboundLookupTried.add(call.id);
  if (inboundLookupTried.size > 2000) inboundLookupTried.clear();

  try {
    const pbx = await getPbxClient(companyId);
    const from = new Date(call.startedAt.getTime() - 2 * 60_000);
    const to = new Date(call.startedAt.getTime() + ((call.durationSec ?? 0) + 180) * 1000);
    const rows = await pbx.listCdr(from, to);
    const byId = call.pbxCallId
      ? rows.find((r) => r.pbxCallId && r.pbxCallId === call.pbxCallId)
      : undefined;
    const tail = phoneTail(call.phone);
    const hit =
      byId ??
      rows.find(
        (r) =>
          tail &&
          phoneTail(r.caller) === tail &&
          Math.abs(r.startTime.getTime() - call.startedAt.getTime()) < 120_000,
      );
    const file = hit?.recordingFile ? extractRecordingPath(String(hit.recordingFile)) : null;
    if (!file) return;

    await prisma.call.update({
      where: { id: call.id },
      data: { recordingFile: file, recordingStatus: "PENDING" },
    });
    void pullRecordingForCall(companyId, call.id);
  } catch (e) {
    console.warn(`[calls] inbound recording lookup ${call.id}:`, (e as Error).message);
  }
}

export async function ingestCdrWebhook(companyId: string, payload: any) {
  const rows: any[] = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.cdr_root)
      ? payload.cdr_root
      : payload ? [payload] : [];

  const allowPullRecording = (process.env.PBX_MODE || "mock") === "ucm";
  let processed = 0;

  for (const x of rows) {
    const pbxCallId = String(x.session ?? x.uniqueid ?? x.AcctId ?? "");
    const src = String(x.src ?? x.caller_num ?? "");
    const dst = String(x.dst ?? x.callee_num ?? "");
    if (!src && !dst) continue;

    // تواريخ السنترال بتوقيت السنترال مش UTC، فبنفسّرها بالمنطقة الزمنية بتاعته
    const parseDate = (v: unknown): Date | null => parsePbxDate(v);
    const startTime = parseDate(x.start) ?? new Date();
    const answerTime = parseDate(x.answer);
    const endTime = parseDate(x.end) ?? new Date();
    const durationSec = Number(x.billsec ?? x.duration ?? 0);
    const disp = String(x.disposition ?? "").toUpperCase() as PbxCdrRecord["disposition"];
    const status = STATUS[disp] ?? "FAILED";
    const recordingFile = extractRecordingPath(x.recordfiles ? String(x.recordfiles) : null);
    const shouldQueuePull = allowPullRecording && startTime >= recentRecordingCutoff();

    let call = pbxCallId
      ? await prisma.call.findFirst({ where: { companyId, pbxCallId } })
      : null;

    if (!call && src && dst) {
      const dstDigits = dst.replace(/\D/g, "").slice(-9);
      const srcDigits = src.replace(/\D/g, "").slice(-9);
      const pairFilters: any[] = [];
      if (dstDigits) pairFilters.push({ extension: src, phone: { endsWith: dstDigits } });
      if (srcDigits) pairFilters.push({ direction: "INBOUND", extension: dst, phone: { endsWith: srcDigits } });
      if (src && dst) {
        pairFilters.push(
          { direction: "INTERNAL", extension: src, phone: dst },
          { direction: "INTERNAL", extension: dst, phone: src },
        );
      }

      if (pairFilters.length > 0) {
        call = await prisma.call.findFirst({
          where: {
            companyId,
            OR: pairFilters,
            startedAt: {
              gte: new Date(startTime.getTime() - 5 * 60_000),
              lte: new Date(startTime.getTime() + 5 * 60_000),
            },
          },
          orderBy: { startedAt: "desc" },
        });
        // Fallback لو توقيت جهاز UCM مختلف عن UTC بتاع السيرفر (مثلاً +2 أو +3)
        if (!call) {
          call = await prisma.call.findFirst({
            where: {
              companyId,
              pbxCallId: null,
              status: { in: ["RINGING", "ANSWERED", "COMPLETED"] },
              OR: pairFilters,
              startedAt: { gte: new Date(Date.now() - 24 * 60 * 60_000) },
            },
            orderBy: { startedAt: "desc" },
          });
        }
      }
    }

    if (call) {
      const updated = await prisma.call.update({
        where: { id: call.id },
        data: {
          ...(pbxCallId ? { pbxCallId } : {}),
          status,
          answeredAt: answerTime ?? call.answeredAt,
          endedAt: endTime,
          durationSec,
          ...(recordingFile && !call.recordingFile ? { recordingFile } : {}),
          ...(recordingFile && call.recordingStatus === "NONE"
            ? { recordingStatus: shouldQueuePull ? ("PENDING" as const) : ("NONE" as const) }
            : {}),
        },
      });
      notify(updated, "call:updated");
      if (!updated.recordingFile && updated.direction === "INBOUND" && updated.status === "COMPLETED") {
        void resolveInboundRecordingFile(companyId, updated);
      }
      if (updated.status === "COMPLETED" && !updated.recordingKey) {
        void pullRecordingForCall(companyId, updated.id);
      }
      processed++;
      continue;
    }

    // مكالمة جديدة من السنترال (واردة INBOUND أو صادرة مباشرة من Wave)
    const users = await prisma.user.findMany({
      where: {
        ...companyUsersWhere(companyId),
        pbxExtension: { in: [src, dst].filter(Boolean) },
      },
      select: { id: true, pbxExtension: true },
    });
    const outUser = users.find((u) => u.pbxExtension === src);
    const inUser = users.find((u) => u.pbxExtension === dst);
    const direction = inUser && !outUser ? "INBOUND" : "OUTBOUND";
    const matchedUser = inUser && !outUser ? inUser : outUser;
    const remotePhone = direction === "INBOUND" ? src : dst;
    const remoteDigits = remotePhone.replace(/\D/g, "").slice(-9);
    if (!matchedUser || !remoteDigits) continue;

    let customer = await prisma.customer.findFirst({
      where: { companyId, phone: { endsWith: remoteDigits } },
      select: { id: true, phone: true },
    });

    if (!customer && direction === "INBOUND") {
      const normalized = normalizePhoneNumber(remotePhone) || remotePhone;
      customer = await prisma.customer.upsert({
        where: { companyId_phone: { companyId, phone: normalized } },
        update: {},
        create: { companyId, phone: normalized },
        select: { id: true, phone: true },
      });
    }
    // مكالمة داخلية: الاتنين أطرافها داخليات في نفس الشركة ومفيش عميل مطابق.
    // بنسجّلها بدل ما نرميها، والطرف التاني (الكالي) بيتخزن في calleeUserId.
    if (!customer) {
      if (!outUser || !inUser || outUser.id === inUser.id) continue;
      const internal = await prisma.call.create({
        data: {
          companyId,
          customerId: null,
          userId: outUser.id,
          calleeUserId: inUser.id,
          extension: outUser.pbxExtension!,
          phone: inUser.pbxExtension!,
          direction: "INTERNAL",
          status,
          pbxCallId: pbxCallId || null,
          startedAt: startTime,
          answeredAt: answerTime,
          endedAt: endTime,
          durationSec,
          recordingFile,
          recordingStatus: recordingFile && shouldQueuePull ? "PENDING" : "NONE",
        },
      });
      notify(internal, "call:updated");
      if (internal.status === "COMPLETED" && !internal.recordingKey) {
        void pullRecordingForCall(companyId, internal.id);
      }
      processed++;
      continue;
    }

    // لو المكالمة الواردة اترد عليها والعميل مش مُسنَد لحد، نسنده للي رد عليه
    if (direction === "INBOUND" && status === "COMPLETED") {
      const existingAssigned = await prisma.chat.findFirst({
        where: { customerId: customer.id, assignedTo: { not: null } },
        select: { id: true },
      });
      if (!existingAssigned) {
        await prisma.chat.create({
          data: {
            customerId: customer.id,
            userId: matchedUser.id,
            assignedTo: matchedUser.id,
            assignedAt: new Date(),
          },
        });
      }
    }

    const created = await prisma.call.create({
      data: {
        companyId,
        customerId: customer.id,
        userId: matchedUser.id,
        extension: matchedUser.pbxExtension!,
        phone: customer.phone ?? remotePhone,
        direction,
        status,
        pbxCallId: pbxCallId || null,
        startedAt: startTime,
        answeredAt: answerTime,
        endedAt: endTime,
        durationSec,
        recordingFile,
        recordingStatus: recordingFile && shouldQueuePull ? "PENDING" : "NONE",
      },
    });
    notify(created, "call:updated");
    if (!created.recordingFile && direction === "INBOUND" && status === "COMPLETED") {
      void resolveInboundRecordingFile(companyId, created);
    }
    if (created.status === "COMPLETED" && !created.recordingKey) {
      void pullRecordingForCall(companyId, created.id);
    }
    processed++;
  }

  return { processed };
}



// السنترال بيسمي التسجيل: auto-{unix seconds}-{extension}-{رقم العميل}.wav
// بنستخدم الاسم ده للمطابقة لما الـ CDR ميلحقش يسجل اسم الملف نفسه.
const UCM_AUTO_FILE_RE = /^auto-(\d+)-([0-9*#]+)-(\d+)\.[a-z0-9]+$/i;
// النافذة ضيقة عن قصد: عشان ما نربطش تسجيل بمكالمة غلط
const UCM_AUTO_MATCH_WINDOW_SEC = 30;

/** آخر ٩ أرقام من أي رقم، عشان نقارن بغض النظر عن كود الدولة أو الأصفار */
function phoneTail(value: string | null | undefined): string {
  return String(value ?? "").replace(/\D/g, "").slice(-9);
}

function parseUcmAutoFileName(name: string): { startedAt: Date; extension: string; phone: string } | null {
  const m = UCM_AUTO_FILE_RE.exec(name);
  if (!m) return null;
  const seconds = Number(m[1]);
  const extension = String(m[2] ?? "").trim();
  const phone = String(m[3] ?? "").trim();
  if (!Number.isFinite(seconds) || !extension || !phoneTail(phone)) return null;
  return { startedAt: new Date(seconds * 1000), extension, phone };
}

function autoRecordingMatchesCall(
  parsed: { startedAt: Date; extension: string; phone: string },
  call: { direction: string; extension: string | null; phone: string; startedAt: Date; answeredAt?: Date | null },
): boolean {
  // السنترال بيبدأ التسجيل وقت الرد مش وقت الرنين، فبنقبل أقرب مرجعين
  const fileAt = parsed.startedAt.getTime();
  const windowMs = UCM_AUTO_MATCH_WINDOW_SEC * 1000;
  const nearStart = Math.abs(fileAt - call.startedAt.getTime()) <= windowMs;
  const nearAnswer = call.answeredAt ? Math.abs(fileAt - call.answeredAt.getTime()) <= windowMs : false;
  if (!nearStart && !nearAnswer) {
    return false;
  }
  const callExt = String(call.extension ?? "").trim();
  const callPhone = String(call.phone ?? "").trim();
  const fileA = String(parsed.extension).trim();
  const fileB = String(parsed.phone).trim();
  if (call.direction === "INTERNAL") {
    return (fileA === callExt && fileB === callPhone) || (fileA === callPhone && fileB === callExt);
  }
  return (
    (fileA === callExt && phoneTail(fileB) === phoneTail(callPhone)) ||
    (fileB === callExt && phoneTail(fileA) === phoneTail(callPhone))
  );
}


// مزامنة الـ CDR ومسح التسجيلات بقوا مؤقتين منفصلين، كل واحد ليه guard لوحده،
// عشان مسح التسجيلات البطيء ما يأخرش سحب المكالمات من السنترال.
// لو التشغيلة لسه شغالة لما يجي الـ tick اللي بعده، الـ tick ده بيتخطى (مش بيتزحم في طابور).
let cdrRunning = false;
let recordingsRunning = false;

async function runCdrSyncTick() {
  if (cdrRunning) return;
  cdrRunning = true;
  try {
    const mode = process.env.PBX_MODE || "mock";
    if (mode === "webrtc") return;
    const mock = mode === "mock";
    const ids = mock
      ? (await prisma.call.findMany({ where: { OR: [{ status: "RINGING" }, { recordingStatus: "PENDING" }] }, distinct: ["companyId"], select: { companyId: true } })).map((x) => x.companyId)
      : (await prisma.pbxConfig.findMany({ where: { enabled: true }, select: { companyId: true } })).map((x) => x.companyId);
    for (const id of ids) await syncCompany(id).catch((e) => console.error(`[calls] sync ${id}:`, e.message));
  } finally { cdrRunning = false; }
}


// ===== سحب تسجيل المكالمة بعد ما تخلص =====
// الزناد الأساسي هو الـ CDR webhook / المزامنة (لحظة القفلة)، وشبكة الأمان الدورية (runRecordingsSweep) بتكمّل اللي فشل.
// السنترال بيتأخر ثواني قبل ما يحط الملف، فبنجرب ٣ مرات وبعدها بنستسلم.
const RECORDING_RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 20_000];
const RECORDING_PULL_TTL_MS = 10 * 60_000;
const recordingPullsInFlight = new Set<string>();
const recordingPullStartedAt = new Map<string, number>();

function scheduleRecordingRetry(companyId: string, callId: string, attempt: number): void {
  const delay = RECORDING_RETRY_DELAYS_MS[attempt];
  if (delay === undefined) return;
  const timer = setTimeout(() => { void pullRecordingForCall(companyId, callId, attempt + 1); }, delay);
  if (typeof (timer as any).unref === "function") (timer as any).unref();
}

/** بيسحب تسجيل مكالمة واحدة من السنترال فورًا بعد قفلها. */
export async function pullRecordingForCall(
  companyId: string,
  callId: string,
  attempt = 0,
  force = false,
  // The sweep passes one listing per company per tick instead of one per call.
  fileListing?: string[],
): Promise<void> {
  if ((process.env.PBX_MODE || "mock") !== "ucm") return;
  if (recordingPullsInFlight.has(callId)) return;

  if (attempt === 0 && !force) {
    const startedAt = recordingPullStartedAt.get(callId);
    if (startedAt && Date.now() - startedAt < RECORDING_PULL_TTL_MS) return;
    recordingPullStartedAt.set(callId, Date.now());
    if (recordingPullStartedAt.size > 5000) recordingPullStartedAt.clear();
  }

  const call = await prisma.call.findUnique({
    where: { id: callId },
    select: { id: true, recordingKey: true, recordingFile: true, status: true, direction: true, extension: true, phone: true, startedAt: true, answeredAt: true, durationSec: true },
  });
  if (!call || call.recordingKey || call.status !== "COMPLETED") return;

  recordingPullsInFlight.add(callId);
  try {
    const pbx = await getPbxClient(companyId);
    let chosenFile = call.recordingFile ? path.basename(extractRecordingPath(call.recordingFile) ?? "") : "";
    let downloaded: { data: Buffer; mime: string } | null = null;

    // An explicit filename from CDR can retrieve an older recording even when
    // it falls outside the automatic recent-recording scan window.
    if (chosenFile) {
      try {
        downloaded = await pbx.downloadRecording(chosenFile);
      } catch (error: any) {
        console.warn(`[calls] direct UCM file ${chosenFile} unavailable for ${callId}:`, error?.message || error);
        chosenFile = "";
      }
    }

    if (!downloaded && typeof pbx.listRecordingFiles === "function") {
      const files = fileListing ?? (await pbx.listRecordingFiles());
      const matches = files
        .map((file) => ({ file, parsed: parseUcmAutoFileName(path.basename(file)) }))
        .filter((x): x is { file: string; parsed: { startedAt: Date; extension: string; phone: string } } => Boolean(x.parsed))
        .filter((x) => autoRecordingMatchesCall(x.parsed, call));

      if (!matches.length) {
        console.warn(`[calls] مفيش تسجيل لـ ${callId} (محاولة ${attempt + 1}) — هيعيد`);
        scheduleRecordingRetry(companyId, callId, attempt);
        return;
      }

      // لو أكتر من ملف طابق، الأقرب في الوقت هو الصح
      matches.sort(
        (a, b) =>
          Math.abs(a.parsed.startedAt.getTime() - call.startedAt.getTime()) -
          Math.abs(b.parsed.startedAt.getTime() - call.startedAt.getTime()),
      );
      chosenFile = matches[0]!.file;
      downloaded = await pbx.downloadRecording(chosenFile);
    }

    if (!downloaded || !chosenFile) {
      console.warn(`[calls] UCM recording unavailable for ${callId} (attempt ${attempt + 1})`);
      scheduleRecordingRetry(companyId, callId, attempt);
      return;
    }

    const { data, mime } = downloaded;
    const ext = path.extname(chosenFile).slice(1).toLowerCase() || (mime.includes("mpeg") ? "mp3" : "wav");
    const key = recordingKey(companyId, callId, ext);
    await uploadRecording(key, data, mime || "audio/wav");
    const updated = await prisma.call.update({
      where: { id: callId },
      data: { recordingFile: chosenFile, recordingKey: key, recordingStatus: "READY", recordingSource: "UCM" },
      select: { id: true, companyId: true, userId: true },
    });
    notify(updated, "call:updated");
    console.log(`[calls] تسجيل ${callId} اتسحب: ${chosenFile}`);
  } catch (e) {
    console.warn(`[calls] سحب تسجيل ${callId} (محاولة ${attempt + 1}):`, (e as Error).message);
    scheduleRecordingRetry(companyId, callId, attempt);
  } finally {
    recordingPullsInFlight.delete(callId);
  }
}

// ===== شبكة أمان: إعادة سحب التسجيلات اللي ماتسحبتش =====
// السحب اللحظي بيحاول ~37 ثانية بس. لو الـ VPN أو السنترال كانوا مش متاحين وقتها،
// المهمة دي بتعيد المحاولة كل شوية (والانتظار بيزيد) لحد ما التسجيل يتسحب،
// وبعد مدة الاستسلام المكالمة اللي كانت مستنية تسجيل (PENDING) بتتعلم FAILED
// عشان الفرونت يظهر زرار "إعادة المحاولة" بدل ما تفضل معلقة.
const RECORDING_SWEEP_EVERY_MS = 60_000;
const RECORDING_SWEEP_BATCH_PER_COMPANY = 10;
const RECORDING_SWEEP_MIN_AGE_MS = 60_000; // سيب أول دقيقة للسحب اللحظي
const RECORDING_SWEEP_MAX_BACKOFF_MS = 30 * 60_000;
const DEFAULT_RECORDING_GIVE_UP_HOURS = 6;
const recordingSweepState = new Map<string, { attempts: number; nextAt: number }>();

function recordingGiveUpMs(): number {
  const raw = Number(process.env.UCM_RECORDING_GIVE_UP_HOURS);
  const hours = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_RECORDING_GIVE_UP_HOURS;
  return hours * 60 * 60_000;
}

/** Exported for tests. */
export async function runRecordingsSweep(now = Date.now()): Promise<void> {
  if ((process.env.PBX_MODE || "mock") !== "ucm") return;
  if (recordingsRunning) return;
  recordingsRunning = true;
  try {
    const giveUpMs = recordingGiveUpMs();
    const companies = await prisma.pbxConfig.findMany({ where: { enabled: true }, select: { companyId: true } });

    for (const { companyId } of companies) {
      try {
        const candidates = await prisma.call.findMany({
          where: {
            companyId,
            status: "COMPLETED",
            recordingKey: null,
            recordingStatus: { in: ["PENDING", "NONE"] },
            // +1 يوم عشان نلحق نعلّم اللي عدّى مدة الاستسلام FAILED
            startedAt: { gte: new Date(now - giveUpMs - 24 * 60 * 60_000) },
          },
          select: { id: true, userId: true, companyId: true, recordingStatus: true, startedAt: true, endedAt: true },
          orderBy: { startedAt: "desc" },
          take: 100,
        });

        const due: typeof candidates = [];
        for (const c of candidates) {
          const endedMs = (c.endedAt ?? c.startedAt).getTime();
          if (now - endedMs > giveUpMs) {
            recordingSweepState.delete(c.id);
            // NONE = السنترال ماقالش إن فيه تسجيل أصلاً (مثلاً التسجيل مقفول للداخلي): نسيبها NONE
            if (c.recordingStatus === "PENDING") {
              await prisma.call.update({ where: { id: c.id }, data: { recordingStatus: "FAILED" } });
              notify(c, "call:updated");
              console.warn(`[calls] تسجيل ${c.id} ماتسحبش بعد ${giveUpMs / 3_600_000} ساعة — اتعلم FAILED`);
            }
            continue;
          }
          if (now - endedMs < RECORDING_SWEEP_MIN_AGE_MS) continue;
          const state = recordingSweepState.get(c.id);
          if (state && state.nextAt > now) continue;
          due.push(c);
          if (due.length >= RECORDING_SWEEP_BATCH_PER_COMPANY) break;
        }
        if (!due.length) continue;

        // قائمة ملفات واحدة للشركة في الدورة دي. لو فشلت (VPN/السنترال مش متاح) نتخطى
        // الشركة كلها بدل ما كل مكالمة تستنى مهلتها لوحدها.
        const pbx = await getPbxClient(companyId);
        let listing: string[] | undefined;
        if (typeof pbx.listRecordingFiles === "function") {
          try {
            listing = await pbx.listRecordingFiles();
          } catch (e) {
            console.warn(`[calls] recordings sweep ${companyId}: السنترال مش متاح (${(e as Error).message}) — هيعيد الدورة الجاية`);
            continue;
          }
        }

        for (const c of due) {
          const attempts = (recordingSweepState.get(c.id)?.attempts ?? 0) + 1;
          recordingSweepState.set(c.id, {
            attempts,
            nextAt: now + Math.min(RECORDING_SWEEP_MAX_BACKOFF_MS, 60_000 * 2 ** (attempts - 1)),
          });
          // attempt = طول قائمة المحاولات => مفيش retry داخلي؛ الشبكة دي هي اللي بتعيد
          await pullRecordingForCall(companyId, c.id, RECORDING_RETRY_DELAYS_MS.length, true, listing);
        }
      } catch (e) {
        console.error(`[calls] recordings sweep ${companyId}:`, (e as Error).message);
      }
    }
    if (recordingSweepState.size > 5000) recordingSweepState.clear();
  } finally { recordingsRunning = false; }
}

export function startCallsScheduler(cdrEveryMs = 10_000) {
  setInterval(() => { void runCdrSyncTick(); }, cdrEveryMs);
  setInterval(() => { void runRecordingsSweep(); }, RECORDING_SWEEP_EVERY_MS);
}

const ISO_DATE_ONLY_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;
const DMY_DATE_ONLY_RE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;

function buildValidatedUtcDate(year: number, month: number, day: number, endOfDay: boolean, raw: string): Date {
  const ms = Date.UTC(year, month - 1, day, endOfDay ? 23 : 0, endOfDay ? 59 : 0, endOfDay ? 59 : 0, endOfDay ? 999 : 0);
  const date = new Date(ms);
  if (
    Number.isNaN(date.getTime()) ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new AppError(`صيغة التاريخ غير صالحة: ${raw}`, 400);
  }
  return date;
}

function parseCallDateValue(raw: string, endOfDay: boolean): Date {
  const isoMatch = ISO_DATE_ONLY_RE.exec(raw);
  if (isoMatch) {
    return buildValidatedUtcDate(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]), endOfDay, raw);
  }
  const dmyMatch = DMY_DATE_ONLY_RE.exec(raw);
  if (dmyMatch) {
    return buildValidatedUtcDate(Number(dmyMatch[3]), Number(dmyMatch[2]), Number(dmyMatch[1]), endOfDay, raw);
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new AppError(`صيغة التاريخ غير صالحة: ${raw}`, 400);
  }
  return parsed;
}

/**
 * Parses `date`, `from`/`to`, and `startDate`/`endDate` query filters into a Prisma `DateTimeFilter`.
 */
export function parseCallDateFilter(query: {
  date?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  startDate?: string | undefined;
  endDate?: string | undefined;
}): { gte?: Date; lte?: Date } | undefined {
  const fromRaw = (query.from || query.startDate || query.date || "").trim() || null;
  const toRaw = (query.to || query.endDate || query.date || "").trim() || null;
  if (!fromRaw && !toRaw) return undefined;

  const from = fromRaw ? parseCallDateValue(fromRaw, false) : undefined;
  const to = toRaw ? parseCallDateValue(toRaw, true) : undefined;
  if (from && to && from > to) {
    throw new AppError("تاريخ البداية لا يمكن أن يكون بعد تاريخ النهاية", 400);
  }

  return {
    ...(from ? { gte: from } : {}),
    ...(to ? { lte: to } : {}),
  };
}

const CHANNEL_EXT_RE = /(?:PJSIP|SIP|Local)\/([0-9*#]{2,16})(?:[-@]|$)/i;

export function extractChannelExtAndPhone(
  ch: PbxActiveChannel,
  knownExtensions: Set<string>,
): { extension: string | null; phone: string | null } {
  const fromCh1 = CHANNEL_EXT_RE.exec(ch.channel1)?.[1]?.trim() ?? null;
  const fromCh2 = ch.channel2 ? CHANNEL_EXT_RE.exec(ch.channel2)?.[1]?.trim() ?? null : null;
  const c1 = ch.callerId1.trim();
  const c2 = ch.callerId2.trim();

  const candidates = [fromCh1, fromCh2, c1, c2].filter((v): v is string => Boolean(v));
  const extension = candidates.find((v) => knownExtensions.has(v)) ?? fromCh1 ?? fromCh2 ?? null;
  const phoneCandidate = [c2, c1].find((v) => v && v !== extension) ?? null;

  return { extension, phone: phoneCandidate };
}

/**
 * Returns live active calls combining CRM DB active calls and live UCM channels (Wave / desk phone).
 */
export async function getActiveCalls(user: any, requestedCompanyId?: string) {
  const effectiveCompanyId = isAdmin(user)
    ? requestedCompanyId ||
      companyOf(user) ||
      (await prisma.pbxConfig.findFirst({ where: { enabled: true }, select: { companyId: true } }))?.companyId ||
      null
    : companyOf(user);

  const activeSince = new Date(Date.now() - 3 * 60 * 60_000);
  const dbCalls = await prisma.call.findMany({
    where: {
      ...callsWhere(user, { ...(requestedCompanyId ? { companyId: requestedCompanyId } : {}) }),
      status: { in: ["RINGING", "ANSWERED"] },
      endedAt: null,
      startedAt: { gte: activeSince },
    },
    include: {
      user: { select: { id: true, name: true, email: true, pbxExtension: true, profileImageUrl: true } },
      calleeUser: { select: { id: true, name: true, email: true, pbxExtension: true, profileImageUrl: true } },
      customer: { select: { id: true, name: true, phone: true } },
    },
    orderBy: { startedAt: "desc" },
  });

  const merged: Array<Record<string, any>> = dbCalls.map((c) => ({
    ...c,
    extension: c.extension || c.user?.pbxExtension || null,
    salesName: c.user?.name ?? null,
    calleeName: c.calleeUser?.name ?? null,
    source: "CRM" as const,
    liveDuration: null as string | null,
    canListenLive: Boolean((c.extension || c.user?.pbxExtension) && canListen(user)),
  }));

  let ucmSynced = false;
  let ucmError: string | null = null;
  let ucmChannels: PbxActiveChannel[] = [];

  if (effectiveCompanyId) {
    try {
      const pbx = await getPbxClient(effectiveCompanyId);
      if (typeof pbx.listActiveChannels === "function") {
        ucmChannels = await pbx.listActiveChannels();
        ucmSynced = true;
      }
    } catch (e: any) {
      ucmError = e?.message || "تعذّر جلب المكالمات الحالية من السنترال";
    }
  }

  if (ucmChannels.length > 0 && effectiveCompanyId) {
    const companyUsers = await prisma.user.findMany({
      where: {
        pbxExtension: { not: null },
        ...companyUsersWhere(effectiveCompanyId),
      },
      select: { id: true, name: true, email: true, pbxExtension: true, profileImageUrl: true },
    });

    const extToUser = new Map<string, (typeof companyUsers)[number]>();
    for (const cu of companyUsers) {
      const key = cu.pbxExtension?.trim();
      if (key) extToUser.set(key, cu);
    }
    const knownExtensions = new Set(extToUser.keys());

    let allowedUserIds: Set<string> | null = null;
    if (!isAdmin(user) && !isManager(user)) {
      if (canListen(user)) {
        const scoped = await prisma.user.findMany({
          where: { OR: [{ id: user.id }, userScope(user)] },
          select: { id: true },
        });
        allowedUserIds = new Set(scoped.map((s) => s.id));
      } else {
        allowedUserIds = new Set([user.id]);
      }
    }

    const unmatched: Array<{
      ch: PbxActiveChannel;
      extension: string | null;
      phone: string | null;
      matchedUser: (typeof companyUsers)[number] | null;
      digits9: string | null;
    }> = [];

    for (const ch of ucmChannels) {
      const { extension, phone } = extractChannelExtAndPhone(ch, knownExtensions);
      const digits9 = phone ? phone.replace(/\D/g, "").slice(-9) : "";

      const dbMatch = merged.find((item) => {
        const samePbxCall = Boolean(
          ch.bridgeId && item.pbxCallId && String(item.pbxCallId) === ch.bridgeId,
        );
        const sameExt = extension && item.extension && String(item.extension).trim() === extension;
        const itemDigits = item.phone ? String(item.phone).replace(/\D/g, "").slice(-9) : "";
        const samePhone = digits9.length >= 6 && itemDigits === digits9;
        return Boolean(samePbxCall || sameExt || samePhone);
      });

      if (dbMatch) {
        if (ch.state === "ANSWERED") dbMatch.status = "ANSWERED";
        if (ch.duration) dbMatch.liveDuration = ch.duration;
        continue;
      }

      // An active extension-to-extension call has two employee legs. The generic
      // channel parser chooses channel1, which hides the call from the callee.
      const channel1Ext = CHANNEL_EXT_RE.exec(ch.channel1)?.[1]?.trim() ?? null;
      const channel2Ext = ch.channel2 ? CHANNEL_EXT_RE.exec(ch.channel2)?.[1]?.trim() ?? null : null;
      const callerUser = channel1Ext ? extToUser.get(channel1Ext) ?? null : null;
      const calleeUser = channel2Ext ? extToUser.get(channel2Ext) ?? null : null;
      if (
        !/trunk/i.test(ch.channel1) &&
        !/trunk/i.test(ch.channel2 ?? "") &&
        callerUser && calleeUser &&
        callerUser.id !== calleeUser.id
      ) {
        if (allowedUserIds && !allowedUserIds.has(callerUser.id) && !allowedUserIds.has(calleeUser.id)) {
          continue;
        }
        const userIsCallee = user.id === calleeUser.id;
        const parsedStart = ch.bridgeTime ? new Date(ch.bridgeTime) : null;
        merged.push({
          id: null,
          ucmBridgeId: ch.bridgeId,
          source: "WAVE" as const,
          companyId: effectiveCompanyId,
          direction: "INTERNAL",
          status: ch.state,
          startedAt: parsedStart && !Number.isNaN(parsedStart.getTime()) ? parsedStart : new Date(),
          userId: callerUser.id,
          calleeUserId: calleeUser.id,
          user: callerUser,
          calleeUser,
          extension: userIsCallee ? channel2Ext : channel1Ext,
          phone: userIsCallee ? channel1Ext : channel2Ext,
          salesName: callerUser.name,
          liveDuration: ch.duration,
          canListenLive: canListen(user),
        });
        continue;
      }

      const matchedUser = extension ? extToUser.get(extension) ?? null : null;
      if (allowedUserIds) {
        const isOwnExt = Boolean(user.pbxExtension && extension === String(user.pbxExtension).trim());
        const inScope = matchedUser ? allowedUserIds.has(matchedUser.id) : false;
        if (!isOwnExt && !inScope) continue;
      }

      unmatched.push({
        ch,
        extension,
        phone,
        matchedUser,
        digits9: digits9.length >= 6 ? digits9 : null,
      });
    }

    const phoneFilters = Array.from(new Set(unmatched.map((u) => u.digits9).filter((d): d is string => Boolean(d))));
    const customers =
      phoneFilters.length > 0
        ? await prisma.customer.findMany({
            where: {
              companyId: effectiveCompanyId,
              OR: phoneFilters.map((d) => ({ phone: { endsWith: d } })),
            },
            select: { id: true, name: true, phone: true },
          })
        : [];

    for (const u of unmatched) {
      const matchedCustomer = u.digits9
        ? customers.find((c) => c.phone?.replace(/\D/g, "").endsWith(u.digits9!)) ?? null
        : null;
      const parsedStart = u.ch.bridgeTime ? new Date(u.ch.bridgeTime) : null;
      const startedAt = parsedStart && !Number.isNaN(parsedStart.getTime()) ? parsedStart : new Date();
      const ch1IsTrunk = /trunk/i.test(u.ch.channel1) || (Boolean(u.extension) && !u.ch.channel1.includes(u.extension!));

      merged.push({
        id: null,
        ucmBridgeId: u.ch.bridgeId,
        source: "WAVE" as const,
        companyId: effectiveCompanyId,
        extension: u.extension,
        salesName: u.matchedUser?.name ?? null,
        userId: u.matchedUser?.id ?? null,
        user: u.matchedUser,
        phone: u.phone,
        customerId: matchedCustomer?.id ?? null,
        customer: matchedCustomer,
        direction: ch1IsTrunk ? "INBOUND" : "OUTBOUND",
        status: u.ch.state,
        startedAt,
        liveDuration: u.ch.duration,
        canListenLive: Boolean(u.extension && canListen(user)),
      });
    }
  }

  const crmCount = merged.filter((c) => c.source === "CRM").length;
  const waveCount = merged.filter((c) => c.source === "WAVE").length;

  return {
    calls: merged,
    total: merged.length,
    crmCount,
    waveCount,
    ucmSynced,
    ...(ucmError ? { ucmError } : {}),
    canListen: canListen(user),
  };
}
