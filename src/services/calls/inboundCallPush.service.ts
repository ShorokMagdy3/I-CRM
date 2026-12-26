import { prisma } from "../../lib/prisma.js";
import { getPbxClient } from "../pbx/index.js";
import { sendCallPushToUser } from "../fcm.service.js";
import { extractChannelExtAndPhone } from "./calls.service.js";
import { companyUsersWhere } from "./pbxExtensions.service.js";
import { pickPushRingUserIds, resolveInboundRing } from "./inboundRingResolver.js";
import type { InboundAvailabilityCheck } from "./inboundRingResolver.js";
import type { PbxActiveChannel } from "../pbx/pbx.types.js";

interface ActiveRingingEntry {
  /** الـ id اللي بيتبعت للموبايل: id سجل المكالمة في /calls (أو مفتاح الرنين لو السجل مش اتكوّن) */
  callKey: string;
  /** id سجل المكالمة، وبيستخدمه الموبايل في POST /calls/{id}/end لما الموظف يرفض */
  callId: string | null;
  /**
   * وقت بداية الرنين: من سجل المكالمة لو موجود، وإلا لحظة ما شفنا الرنين.
   * بيتنقل في الـ push (startedAt) عشان التطبيق يعرف إذا كان الرنين لسه طازة.
   */
  startedAt: Date;
  companyId: string;
  userIds: string[];
  phone: string;
  extension: string | null;
  customerName: string | null;
  customerId: string | null;
  /** EXTERNAL لمكالمة جاية من ترنك، INTERNAL بين موظفين */
  callType: "EXTERNAL" | "INTERNAL";
  /** داخلي المتصل في المكالمة الداخلية */
  callerExtension: string | null;
  /** اسم المتصل في المكالمة الداخلية */
  callerName: string | null;
}

const activeRingingCalls = new Map<string, ActiveRingingEntry>();

export function resetInboundCallPushStateForTests() {
  activeRingingCalls.clear();
}

/**
 * بيعمل سجل Call بحالة RINGING أول ما التليفون يرن، عشان الـ push يبقى فيه callId حقيقي
 * والموبايل يقدر يرفض المكالمة وهو مقفول عن طريق POST /calls/{callId}/end.
 */
async function createRingingCallRow(p: {
  companyId: string;
  customerId: string | null;
  extension: string | null;
  phone: string;
  pbxCallId: string | null;
  /** INTERNAL للمكالمات بين الموظفين، الافتراضي INBOUND */
  direction?: "INBOUND" | "INTERNAL";
  /** صاحب المكالمة: المتصل في الداخلية */
  userId?: string | null;
  /** الطرف اللي بيرن في الداخلية */
  calleeUserId?: string | null;
}): Promise<{ id: string; startedAt: Date } | null> {
  try {
    const created = await prisma.call.create({
      data: {
        companyId: p.companyId,
        customerId: p.customerId,
        userId: p.userId ?? null,
        ...(p.calleeUserId ? { calleeUserId: p.calleeUserId } : {}),
        extension: p.extension,
        phone: p.phone,
        direction: p.direction ?? "INBOUND",
        status: "RINGING",
        ...(p.pbxCallId ? { pbxCallId: p.pbxCallId } : {}),
      },
      select: { id: true, startedAt: true },
    });
    return { id: created.id, startedAt: created.startedAt };
  } catch (error: any) {
    // (companyId, pbxCallId) فريد — لو السجل موجود بالفعل نستخدمه
    if (error?.code === "P2002" && p.pbxCallId) {
      try {
        const existing = await prisma.call.findFirst({
          where: { companyId: p.companyId, pbxCallId: p.pbxCallId },
          select: { id: true, startedAt: true },
        });
        return existing ? { id: existing.id, startedAt: existing.startedAt } : null;
      } catch (lookupError) {
        console.error("[inboundCallPush] Failed to look up existing call row:", lookupError);
        return null;
      }
    }
    console.error("[inboundCallPush] Failed to create ringing call row:", error?.message || error);
    return null;
  }
}

async function markCallRowEnded(
  callId: string,
  status: "NO_ANSWER" | "BUSY" | "FAILED" | "COMPLETED",
): Promise<void> {
  try {
    // بس لو لسه RINGING: لو حد رد عليها بالفعل السجل بيبقى ANSWERED ومش بنلمسه
    await prisma.call.updateMany({
      where: { id: callId, status: "RINGING" },
      data: { status, endedAt: new Date() },
    });
  } catch (error) {
    console.error(`[inboundCallPush] Failed to close call ${callId}:`, error);
  }
}

async function readCallStatus(callId: string): Promise<string | null> {
  try {
    const row = await prisma.call.findUnique({
      where: { id: callId },
      select: { status: true },
    });
    return row?.status ?? null;
  } catch (error) {
    console.error(`[inboundCallPush] Failed to read call ${callId}:`, error);
    return null;
  }
}

async function pushCallEvent(
  entry: ActiveRingingEntry,
  event: "INCOMING_CALL" | "CALL_ENDED",
): Promise<void> {
  for (const userId of entry.userIds) {
    // fire-and-forget مع التقاط الخطأ: fcm بترمي لو الإرسال وقع، والـ rejection
    // من غير catch بيقفل العملية على Node
    void sendCallPushToUser(userId, {
      callKey: entry.callKey,
      callId: entry.callId,
      phone: entry.phone,
      companyId: entry.companyId,
      extension: entry.extension,
      customerName: entry.customerName,
      customerId: entry.customerId,
      startedAt: entry.startedAt,
      callType: entry.callType,
      callerExtension: entry.callerExtension,
      callerName: entry.callerName,
      event,
    }).catch((error) => {
      console.error(`[call-push] push failed for user ${userId} (${event}):`, error);
    });
  }
}

async function closeRingingEntry(
  mapKey: string,
  entry: ActiveRingingEntry,
  finalStatus?: "NO_ANSWER" | "BUSY" | "FAILED" | "COMPLETED",
): Promise<void> {
  activeRingingCalls.delete(mapKey);
  if (entry.callId && finalStatus) {
    await markCallRowEnded(entry.callId, finalStatus);
  }
  await pushCallEvent(entry, "CALL_ENDED");
}

/** أسماء القنوات اللي المفروض تتقفل لمكالمة رنين واحدة: قناة الترنك الأول وبعدها قناة الداخلي */
function pickChannelsToHangUp(ch: PbxActiveChannel, extension: string | null): string[] {
  const c1 = ch.channel1?.trim() || "";
  const c2 = ch.channel2?.trim() || "";
  const c1IsTrunk = Boolean(c1) && (/trunk/i.test(c1) || (Boolean(extension) && !c1.includes(extension!)));
  const out: string[] = [];
  if (c1IsTrunk) out.push(c1);
  if (c2 && c2 !== c1) out.push(c2);
  if (c1 && !c1IsTrunk && c1 !== c2) out.push(c1);
  return out;
}

/**
 * بتقفل المكالمة الواردة عند السنترال نفسه، مش سجل الكروم بس.
 *
 * من غيرها الرفض من شاشة الرنين بيقفل السجل ويوقف الرنين على موبايلات الزمايل،
 * لكن السنترال بيسيب المتصل يرن لحد مهلة الرنين (٢٥-٣٠ ثانية).
 *
 * بنستخدم أمر Hangup في UCM على قناة الرنين: قناة الترنك الأول عشان مكالمة المتصل
 * تقفل ويتوقف رنين الباقيين، وبعدها قناة الداخلي لو لسه موجودة.
 * بترجع أسماء القنوات اللي اتقفلت فعلاً (فاضية لو مفيش رنين مطابق).
 */
export async function hangupRingingCall(p: {
  companyId: string;
  phone: string | null;
  extension: string | null;
}): Promise<string[]> {
  const pbx = await getPbxClient(p.companyId);
  if (typeof pbx.hangupChannel !== "function" || typeof pbx.listActiveChannels !== "function") {
    return [];
  }

  const digits = (p.phone ?? "").replace(/\D/g, "").slice(-9);
  const extension = p.extension?.trim() || null;
  const channels = await pbx.listActiveChannels();

  // المكالمة الداخلية مالهاش رقم متصل: اللي بيوصلنا داخلي الطرف التاني (٤ أرقام عادة)
  const isInternal = digits.length > 0 && digits.length < 6;

  const samePhone = (value: string | undefined): boolean => {
    const d = (value ?? "").replace(/\D/g, "");
    return digits.length >= 6 && d.length >= 6 && d.endsWith(digits);
  };

  const extInChannel = (ch: PbxActiveChannel, ext: string): boolean =>
    [ch.channel1, ch.channel2].some((c) => typeof c === "string" && c.includes(`/${ext}-`)) ||
    ch.callerId1.trim() === ext ||
    ch.callerId2.trim() === ext;

  const ringing = channels.filter((ch) => {
    if (ch.state !== "RINGING") return false;
    if (isInternal) {
      // نطابق بداخلي الكالي (extension) أو بداخلي المتصل (phone)
      const calleeHit = extension ? extInChannel(ch, extension) : false;
      const callerHit = digits ? extInChannel(ch, digits) : false;
      return calleeHit || callerHit;
    }
    const extHit = extension ? extInChannel(ch, extension) : false;
    return (samePhone(ch.callerId1) || samePhone(ch.callerId2)) && (!extension || extHit);
  });

  const hungUp: string[] = [];
  for (const ch of ringing) {
    // الداخلي: نقفل قناة الكالي الأول عشان الرنين يقف عند الطرفين
    const targets = isInternal
      ? [ch.channel1, ch.channel2].filter((c): c is string => Boolean(c && c.trim()))
      : pickChannelsToHangUp(ch, extension);
    for (const channel of targets) {
      if (hungUp.includes(channel)) continue;
      try {
        await pbx.hangupChannel(channel);
        hungUp.push(channel);
      } catch (error: any) {
        console.error(`[inboundCallPush] UCM hangup failed for ${channel}:`, error?.message || error);
      }
    }
  }
  return hungUp;
}

/** داخلي القناة من اسمها (PJSIP/1042-xxxx)، بنستخدم نفس helper المستخدم في الخارجي */
function channelExtension(channel: string | null): string | null {
  if (!channel) return null;
  const probe: PbxActiveChannel = {
    bridgeId: null,
    callerId1: "",
    callerId2: "",
    channel1: channel,
    channel2: null,
    state: "RINGING",
    bridgeTime: null,
    duration: null,
  };
  return extractChannelExtAndPhone(probe, new Set<string>()).extension;
}

/**
 * مكالمة داخلية: قناة رنين من غير ترنك، والطرفين امتدادات معروفة عندنا.
 * الكالي هو صاحب القناة اللي بترن (channel1)، والمتصل هو الطرف التاني.
 * الرنين بيتبعت للكالي بس، والرفض بيقفل السنترال عن طريق hangupRingingCall.
 */
async function handleInternalRingingChannel(p: {
  ch: PbxActiveChannel;
  companyId: string;
  companyUsers: { id: string; name: string | null; pbxExtension: string | null; isActive: boolean }[];
  pushAvailableUserIds: string[];
  stillRinging: Set<string>;
}): Promise<void> {
  const { ch, companyId, companyUsers, pushAvailableUserIds, stillRinging } = p;

  // أي ناحية فيها ترنك معناها مكالمة خارجية، مش شغلنا هنا
  if (/trunk/i.test(ch.channel1)) return;
  if (ch.channel2 && /trunk/i.test(ch.channel2)) return;

  const knownExtensions = new Set<string>();
  for (const u of companyUsers) {
    const ext = u.pbxExtension?.trim();
    if (ext) knownExtensions.add(ext);
  }

  const callerChannelExt = channelExtension(ch.channel1);
  const calledCandidates = [channelExtension(ch.channel2), ch.callerId2.trim() || null];
  const calleeExt = calledCandidates.find((v) => v && knownExtensions.has(v)) ?? null;
  if (!calleeExt || !knownExtensions.has(calleeExt)) return;

  // المتصل: أول داخلي معروف في القناة التانية أو في الـ callerId ومختلف عن الكالي
  const callerCandidates = [callerChannelExt, ch.callerId1.trim() || null];
  const callerExt = callerCandidates.find((v) => v && v !== calleeExt) ?? null;
  if (!callerExt) return;

  const callee = companyUsers.find(
    (u) => u.isActive && u.pbxExtension?.trim() === calleeExt && pushAvailableUserIds.includes(u.id),
  );
  if (!callee) return;

  // Caller name lookup must include employees without an app/FCM token too.
  const caller = companyUsers.find((u) => u.pbxExtension?.trim() === callerExt) ?? null;

  const channelKey = `${companyId}:internal:${calleeExt}:${ch.bridgeId || callerExt}`;
  stillRinging.add(channelKey);

  const existing = activeRingingCalls.get(channelKey);
  if (existing) {
    // نفس فحص الخارجي: لو الكالي رفض من شاشة الرنين السجل بيبقى BUSY
    if (existing.callId) {
      const status = await readCallStatus(existing.callId);
      if (status && status !== "RINGING") {
        await closeRingingEntry(channelKey, existing);
      }
    }
    return;
  }

  const ringing = await createRingingCallRow({
    companyId,
    customerId: null,
    extension: calleeExt,
    phone: callerExt,
    pbxCallId: ch.bridgeId?.trim() || null,
    direction: "INTERNAL",
    userId: caller?.id ?? null,
    calleeUserId: callee.id,
  });

  const entry: ActiveRingingEntry = {
    callKey: ringing?.id ?? channelKey,
    callId: ringing?.id ?? null,
    startedAt: ringing?.startedAt ?? new Date(),
    companyId,
    userIds: [callee.id],
    phone: callerExt,
    extension: calleeExt,
    customerName: null,
    customerId: null,
    callType: "INTERNAL",
    callerExtension: callerExt,
    callerName: caller?.name?.trim() || callerExt,
  };
  activeRingingCalls.set(channelKey, entry);

  // سطر واحد لكل رنين داخلي جديد، فيه القنوات الخام عشان أي مطابقة غلط تبان من اللوج
  console.log(
    `[call-push][internal] channel1=${ch.channel1} channel2=${ch.channel2 ?? "-"} ` +
      `callerId1=${ch.callerId1} callerId2=${ch.callerId2} callee=${calleeExt} caller=${callerExt} ` +
      `bridge=${ch.bridgeId ?? "-"}`,
  );

  await pushCallEvent(entry, "INCOMING_CALL");
}

/**
 * بيتابع قنوات الرنين في UCM للشركات اللي عندها أجهزة مسجلة،
 * وبيبعت INCOMING_CALL / CALL_ENDED بنفس callKey.
 */
export async function pollIncomingCallsForPush(): Promise<void> {
  if ((process.env.PBX_MODE || "mock") !== "ucm") return;

  const pbxCompanies = await prisma.pbxConfig.findMany({
    where: { enabled: true },
    select: { companyId: true },
  });
  if (!pbxCompanies.length) return;

  const stillRinging = new Set<string>();
  // الشركات اللي قنواتها اتقرأت فعلاً: أي شركة وقعت في القراءة منسيبش رنها يتقفل
  const polledCompanyIds = new Set<string>();

  for (const cfg of pbxCompanies) {
    const companyUsers = await prisma.user.findMany({
      where: {
        pbxExtension: { not: null },
        ...companyUsersWhere(cfg.companyId),
      },
      select: { id: true, name: true, pbxExtension: true, isActive: true },
    });
    const usersWithDevices = await prisma.user.findMany({
      where: {
        deviceTokens: { some: {} },
        ...companyUsersWhere(cfg.companyId),
      },
      select: { id: true, name: true, pbxExtension: true, isActive: true },
    });
    if (!usersWithDevices.length) continue;

    let channels;
    try {
      const pbx = await getPbxClient(cfg.companyId);
      if (typeof pbx.listActiveChannels !== "function") continue;
      channels = await pbx.listActiveChannels();
    } catch {
      continue;
    }
    polledCompanyIds.add(cfg.companyId);

    const knownExtensions = new Set<string>();
    for (const u of companyUsers) {
      const ext = u.pbxExtension?.trim();
      if (!ext) continue;
      knownExtensions.add(ext);
    }

    // المتاحين للرنين على الموبايل: حساب مفعّل وعنده جهاز مسجل
    const pushAvailableUserIds = usersWithDevices.filter((u) => u.isActive).map((u) => u.id);
    const pushAvailableSet = new Set(pushAvailableUserIds);

    /**
     * إتاحة الموظف للـ push = عنده جهاز مسجل، مش حالة التواجد على السايت.
     * نفس القاعدة (خيار أ) بتتطبق، بس الفحص هنا بجهاز الإشعارات.
     */
    const isUnavailableForPush: InboundAvailabilityCheck = async (user) => {
      if (!user || !user.isActive) return "INACTIVE";
      return pushAvailableSet.has(user.id) ? null : "OFFLINE";
    };

    for (const ch of channels) {
      if (ch.state === "ANSWERED") {
        const ext1 = channelExtension(ch.channel1);
        const ext2 = channelExtension(ch.channel2);
        const internalLegs = !/trunk/i.test(ch.channel1) && !/trunk/i.test(ch.channel2 ?? "") &&
          ext1 && ext2 && knownExtensions.has(ext1) && knownExtensions.has(ext2);
        const external = internalLegs ? null : extractChannelExtAndPhone(ch, knownExtensions);
        const answeredEntry = Array.from(activeRingingCalls.entries()).find(([, entry]) => {
          if (entry.companyId !== cfg.companyId) return false;
          if (internalLegs) {
            return entry.callType === "INTERNAL" && entry.extension === ext2 && entry.callerExtension === ext1;
          }
          if (entry.callType !== "EXTERNAL" || !external?.extension || !external.phone) return false;
          const digits = (value: string) => value.replace(/\D/g, "").slice(-9);
          const a = digits(entry.phone);
          const b = digits(external.phone);
          return entry.extension === external.extension && a.length >= 6 && b.length >= 6 && (a.endsWith(b) || b.endsWith(a));
        });
        if (answeredEntry) {
          const [key, entry] = answeredEntry;
          stillRinging.add(key);
          if (entry.callId) {
            await prisma.call.updateMany({
              where: { id: entry.callId, status: "RINGING" },
              data: { status: "ANSWERED", answeredAt: new Date() },
            }).catch((error) => console.error(`[call-push] failed to mark answered ${entry.callId}:`, error));
          }
        }
        continue;
      }
      if (ch.state !== "RINGING") continue;

      // UCM may omit the caller from usersWithDevices when the caller has no app token.
      // Do not infer an external call from that: channel2 can still identify the internal callee.
      const channel1Ext = channelExtension(ch.channel1);
      const channel2Ext = channelExtension(ch.channel2);
      if (
        !/trunk/i.test(ch.channel1) &&
        !/trunk/i.test(ch.channel2 ?? "") &&
        channel1Ext &&
        channel2Ext &&
        knownExtensions.has(channel2Ext)
      ) {
        await handleInternalRingingChannel({
          ch,
          companyId: cfg.companyId,
          companyUsers,
          pushAvailableUserIds,
          stillRinging,
        });
        continue;
      }

      const { extension, phone } = extractChannelExtAndPhone(ch, knownExtensions);

      const ch1IsTrunk = /trunk/i.test(ch.channel1) || (Boolean(extension) && !ch.channel1.includes(extension!));
      if (!ch1IsTrunk) {
        // مفيش ترنك = مكالمة داخلية بين موظفين: الكالي يرن على موبايله
        await handleInternalRingingChannel({
          ch,
          companyId: cfg.companyId,
          companyUsers,
          pushAvailableUserIds,
          stillRinging,
        });
        continue;
      }

      if (!phone) continue;

      // نفس قرار السايت (خيار أ): المُسنَد المتاح يرن لوحده، وإلا قائمة الاستقبال
      const plan = await resolveInboundRing({
        companyId: cfg.companyId,
        phone,
        isUnavailable: isUnavailableForPush,
      });
      const targetUserIds = pickPushRingUserIds({ plan, deviceUserIds: pushAvailableUserIds });

      if (!targetUserIds.length) continue;

      const channelKey = `${cfg.companyId}:${ch.channel1 || ch.bridgeId || phone}:${extension ?? ""}`;
      stillRinging.add(channelKey);

      const existing = activeRingingCalls.get(channelKey);
      if (existing) {
        // لو الموظف رفض من شاشة الرنين، السجل بيبقى BUSY → نقفل الرنين على الباقيين
        if (existing.callId) {
          const status = await readCallStatus(existing.callId);
          if (status && status !== "RINGING") {
            await closeRingingEntry(channelKey, existing);
          }
        }
        continue;
      }

      // العميل جاي من نفس القرار، فمفيش استعلام تاني للرقم
      const customer = plan.customer;

      const ringing = await createRingingCallRow({
        companyId: cfg.companyId,
        customerId: customer?.id ?? null,
        extension,
        phone,
        pbxCallId: ch.bridgeId?.trim() || null,
      });

      const entry: ActiveRingingEntry = {
        callKey: ringing?.id ?? channelKey,
        callId: ringing?.id ?? null,
        // وقت الرنين من سجل المكالمة، وإلا لحظة ما اكتشفنا الرنين
        startedAt: ringing?.startedAt ?? new Date(),
        companyId: cfg.companyId,
        userIds: targetUserIds,
        phone,
        extension,
        customerName: customer?.name ?? null,
        customerId: customer?.id ?? null,
        callType: "EXTERNAL",
        callerExtension: null,
        callerName: null,
      };
      activeRingingCalls.set(channelKey, entry);

      await pushCallEvent(entry, "INCOMING_CALL");
    }
  }

  for (const [key, entry] of activeRingingCalls.entries()) {
    if (stillRinging.has(key)) continue;
    // لو شركة الرنين ده متقرأتش في اللفة دي، منقفلش: ممكن يكون خطأ شبكة لحظي
    if (!polledCompanyIds.has(entry.companyId)) continue;
    await closeRingingEntry(key, entry, "NO_ANSWER");
  }
}

let watcherStarted = false;
let watcherBusy = false;

export function startInboundCallPushWatcher(everyMs = 3_000): void {
  if (watcherStarted) return;
  watcherStarted = true;

  setInterval(async () => {
    if (watcherBusy) return;
    watcherBusy = true;
    try {
      await pollIncomingCallsForPush();
    } catch (err: any) {
      console.error("[inboundCallPush] poll error:", err?.message || err);
    } finally {
      watcherBusy = false;
    }
  }, everyMs);
}
