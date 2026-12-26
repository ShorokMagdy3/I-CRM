import express from "express";
import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { prisma } from "../../lib/prisma.js";
import { protect } from "../../middlewares/protectRoutes.js";
import { getSessionId } from "../../middlewares/protectRoutes.js";
import { successResponse } from "../../utils/responseHandler.js";
import { AppError } from "../../utils/appError.js";
import { isAdmin, companyOf, canManagePbx, canManageInboundCalls, canListen, callsWhere, canAccessCall } from "../../services/calls/calls.access.js";
import { startCall, prepareWebrtcCall, answerInboundCall, routeRingingCallToRegisteredExtension, checkInboundCall, getInboundRingUsers, setInboundRingUsers, processRecordings, pullRecordingForCall, getLiveListenInfo, ingestCdrWebhook, parseCallDateFilter, getActiveCalls } from "../../services/calls/calls.service.js";
import { listCompanyPbxExtensions, getCompanyPbxExtension, createCompanyPbxExtension, updateCompanyPbxExtension, deleteCompanyPbxExtension, setExtensionListenAccess, reassignCompanyPbxExtension, backfillCompanyPbxExtensions } from "../../services/calls/pbxExtensions.service.js";
import { recordingKey, recordingUrl, uploadRecording, getRecordingStream } from "../../services/calls/recordings.js";
import { upload } from "../../utils/upload.js";
import { decryptSecret } from "../../utils/secretBox.js";
import { getCompanyPbxConfig, upsertCompanyPbxConfig, testCompanyPbxConfig } from "./pbxConfig.handlers.js";
import { sendCallPushToUser } from "../../services/fcm.service.js";
import { hangupRingingCall } from "../../services/calls/inboundCallPush.service.js";
import { hideCustomerPhoneInResponse } from "../../utils/customerPhoneVisibility.js";

const router = express.Router();
// Display only: dialNumber stays so WebRTC calls still work
router.use(hideCustomerPhoneInResponse);

// Explicit client hint: `x-platform: app | web` (mobile sends `app`). Takes priority over the session.
function getHeaderOriginPlatform(req: express.Request): "WEB" | "APP" | null {
    const raw = req.get("x-platform")?.trim().toLowerCase();
    if (raw === "web") return "WEB";
    if (raw === "app" || raw === "android" || raw === "ios" || raw === "mobile") return "APP";
    return null;
}

// Fallback by User-Agent: Flutter (dart:io / Dio) sends "Dart/x.y (dart:io)", browsers send "Mozilla/5.0 ...".
function getUserAgentOriginPlatform(req: express.Request): "WEB" | "APP" | null {
    const ua = req.get("user-agent")?.toLowerCase() ?? "";
    if (!ua) return null;
    if (ua.includes("dart") || ua.includes("okhttp") || ua.includes("cfnetwork")) return "APP";
    if (ua.startsWith("mozilla/")) return "WEB";
    return null;
}

async function getCallOriginPlatform(
    req: express.Request,
    fallback: "WEB" | "APP" | "UNKNOWN" = "UNKNOWN",
): Promise<"WEB" | "APP" | "UNKNOWN"> {
    const fromRequest = getHeaderOriginPlatform(req) ?? getUserAgentOriginPlatform(req);
    if (fromRequest) return fromRequest;
    const sessionId = getSessionId(req);
    if (!sessionId || !req.user?.id) return fallback;
    const session = await prisma.refreshToken.findFirst({
        where: { sessionId, userId: req.user.id, revoked: false, expiresAt: { gt: new Date() } },
        orderBy: { updatedAt: "desc" },
        select: { platform: true },
    });
    if (!session) return fallback;
    return session.platform.trim().toLowerCase() === "web" ? "WEB" : "APP";
}

// Constant-time comparison, so the secret cannot be guessed from response timing
function secretMatches(received: unknown, expected: string): boolean {
    if (typeof received !== "string") return false;
    const a = createHash("sha256").update(received).digest();
    const b = createHash("sha256").update(expected).digest();
    return timingSafeEqual(a, b);
}

// Webhook لاستقبال تقارير المكالمات (CDR Real-Time Output) من Grandstream UCM
router.post("/cdr-webhook/:companySlug", async (req, res, next) => {
    try {
        const expected = process.env.UCM_WEBHOOK_SECRET;
        if (expected && !secretMatches(req.query.secret, expected) && !secretMatches(req.headers["x-webhook-secret"], expected)) {
            throw new AppError("Unauthorized webhook", 401);
        }
        const key = req.params.companySlug as string;
        const company = await prisma.company.findFirst({
            where: { OR: [{ slug: key }, { id: key }] },
            select: { id: true },
        });
        if (!company) throw new AppError("الشركة غير موجودة", 404);
        const result = await ingestCdrWebhook(company.id, req.body);
        return successResponse(res, 200, "تم استقبال CDR", result);
    } catch (e) { next(e); }
});

router.use(protect);

const myCompany = (u: any, bodyCompany?: string) => (isAdmin(u) ? (bodyCompany ?? companyOf(u)) : companyOf(u));

const requirePbxAdmin: express.RequestHandler = (req, _res, next) =>
    canManagePbx(req.user!) ? next() : next(new AppError("ممنوع: صلاحيات غير كافية", 403));

const requireInboundCallManager: express.RequestHandler = (req, _res, next) =>
    canManageInboundCalls(req.user!) ? next() : next(new AppError("ممنوع: صلاحيات غير كافية", 403));

/* ---------- إعدادات السنترال (مدير فقط) ---------- */
router.get("/pbx-config", requirePbxAdmin, async (req, res, next) => {
    try {
        const companyId = myCompany(req.user!, req.query.companyId as string);
        if (!companyId) throw new AppError("حدد الشركة", 400);
        const cfg = await getCompanyPbxConfig(companyId);
        return successResponse(res, 200, "تم", cfg);
    } catch (e) { next(e); }
});

router.put("/pbx-config", requirePbxAdmin, async (req, res, next) => {
    try {
        const companyId = myCompany(req.user!, req.body?.companyId);
        if (!companyId) throw new AppError("حدد الشركة", 400);
        await upsertCompanyPbxConfig(companyId, req.body);
        return successResponse(res, 200, "تم حفظ إعدادات السنترال", null);
    } catch (e) { next(e); }
});

// اختبار تسجيل الدخول فقط. لا يغيّر أي شيء على السنترال.
router.post("/pbx-config/test", requirePbxAdmin, async (req, res, next) => {
    try {
        const companyId = myCompany(req.user!, req.body?.companyId);
        if (!companyId) throw new AppError("حدد الشركة", 400);
        await testCompanyPbxConfig(companyId);
        return successResponse(res, 200, "الاتصال بالسنترال ناجح", null);
    } catch (e) { next(e); }
});

/* ---------- إدارة الأكستنشنز مباشرة على السنترال (UCM) ---------- */
const extensionParamsSchema = z.object({
    extension: z.string().trim().regex(/^[0-9*#]{2,16}$/, "رقم الداخلي غير صالح"),
});

const extensionFieldsSchema = z.object({
    companyId: z.string().optional(),
    secret: z.string().min(4, "كلمة مرور SIP قصيرة جداً").max(128).optional(),
    userPassword: z.string().min(4).max(128).optional(),
    vmSecret: z.string().min(4).max(32).optional(),
    fullname: z.string().trim().min(1).max(120).optional(),
    firstName: z.string().trim().min(1).max(60).optional(),
    lastName: z.string().trim().min(1).max(60).optional(),
    email: z.string().trim().email("بريد إلكتروني غير صالح").optional(),
    permission: z.enum(["internal", "local", "national", "international"]).optional(),
    enableWebrtc: z.boolean().optional(),
    maxContacts: z.coerce.number().int().min(1).max(10).optional(),
    enCallbarging: z.boolean().optional(),
    enableMonitor: z.boolean().optional(),
    callbargingMonitor: z.string().trim().max(500).optional(),
    autoRecord: z.enum(["all", "external", "internal", "off"]).optional(),
});

// نقل/تعديل الرقم الداخلي لموظف: extension فاضي أو null معناها فك الربط
const extensionAssignSchema = z.object({
    companyId: z.string().optional(),
    userId: z.string().uuid("معرف الموظف غير صالح"),
    extension: z.union([
        z.string().trim().regex(/^[0-9*#]{2,16}$/, "رقم الداخلي غير صالح"),
        z.literal(""),
    ]).nullish(),
    secret: z.string().min(4, "كلمة مرور SIP قصيرة جداً").max(128).optional(),
});

router.get("/pbx-extensions", requirePbxAdmin, async (req, res, next) => {
    try {
        const companyId = myCompany(req.user!, req.query.companyId as string);
        if (!companyId) throw new AppError("حدد الشركة", 400);
        const availableOnly = req.query.availableOnly === "true" || req.query.availableOnly === "1";
        const data = await listCompanyPbxExtensions(companyId, { availableOnly });
        return successResponse(res, 200, "تم", data);
    } catch (e) { next(e); }
});

router.get("/pbx-extensions/:extension", requirePbxAdmin, async (req, res, next) => {
    try {
        const { extension } = extensionParamsSchema.parse(req.params);
        const companyId = myCompany(req.user!, req.query.companyId as string);
        if (!companyId) throw new AppError("حدد الشركة", 400);
        const data = await getCompanyPbxExtension(companyId, extension);
        return successResponse(res, 200, "تم", data);
    } catch (e) { next(e); }
});

router.post("/pbx-extensions", requirePbxAdmin, async (req, res, next) => {
    try {
        const b = extensionFieldsSchema.extend({
            extension: z.string().trim().regex(/^[0-9*#]{2,16}$/, "رقم الداخلي غير صالح").optional(),
            userId: z.string().uuid("معرف الموظف غير صالح").optional(),
        }).parse(req.body ?? {});
        const companyId = myCompany(req.user!, b.companyId);
        if (!companyId) throw new AppError("حدد الشركة", 400);
        const data = await createCompanyPbxExtension(companyId, b);
        return successResponse(res, 201, "تم إنشاء الداخلي وتفعيله على السنترال بنجاح", data);
    } catch (e) { next(e); }
});

router.post("/pbx-extensions/assign", requirePbxAdmin, async (req, res, next) => {
    try {
        const b = extensionAssignSchema.parse(req.body ?? {});
        const companyId = myCompany(req.user!, b.companyId);
        if (!companyId) throw new AppError("حدد الشركة", 400);
        const data = await reassignCompanyPbxExtension(companyId, {
            userId: b.userId,
            extension: b.extension ? b.extension : null,
            secret: b.secret,
        });
        return successResponse(
            res,
            200,
            b.extension ? "تم ربط الرقم الداخلي بالموظف بنجاح" : "تم فك ربط الرقم الداخلي عن الموظف",
            data,
        );
    } catch (e) { next(e); }
});

// توزيع رقم داخلي على كل موظفين الشركة اللي من غير رقم: المدير بيشغّله مرة واحدة
// وكل واحد بياخد رقمه بنفس مسار التسجيل، واللي عنده رقم بالفعل بيتخطى
router.post("/pbx-extensions/assign-missing", requirePbxAdmin, async (req, res, next) => {
    try {
        const b = z.object({ companyId: z.string().optional() }).parse(req.body ?? {});
        const companyId = myCompany(req.user!, b.companyId);
        if (!companyId) throw new AppError("حدد الشركة", 400);
        const data = await backfillCompanyPbxExtensions(companyId);
        // الأرقام خلصت: الرد بيقول نفس صيغة اللوج بالظبط
        const message = data.poolEmpty
            ? (data.stopReason ?? "الأرقام المتاحة على السنترال خلصت")
            : data.stoppedEarly
                ? "اتوزّعت أرقام على جزء من الموظفين، ووقفنا لأن السنترال مش متاح"
                : "تم توزيع الأرقام على الموظفين اللي كانوا من غير رقم";
        return successResponse(res, 200, message, data);
    } catch (e) { next(e); }
});

router.patch("/pbx-extensions/:extension", requirePbxAdmin, async (req, res, next) => {
    try {
        const { extension } = extensionParamsSchema.parse(req.params);
        const b = extensionFieldsSchema.parse(req.body ?? {});
        const companyId = myCompany(req.user!, b.companyId);
        if (!companyId) throw new AppError("حدد الشركة", 400);
        const data = await updateCompanyPbxExtension(companyId, extension, b);
        return successResponse(res, 200, "تم تحديث الداخلي على السنترال بنجاح", data);
    } catch (e) { next(e); }
});

router.delete("/pbx-extensions/:extension", requirePbxAdmin, async (req, res, next) => {
    try {
        const { extension } = extensionParamsSchema.parse(req.params);
        const companyId = myCompany(req.user!, (req.query.companyId as string) ?? req.body?.companyId);
        if (!companyId) throw new AppError("حدد الشركة", 400);
        const data = await deleteCompanyPbxExtension(companyId, extension);
        return successResponse(res, 200, "تم حذف الداخلي من السنترال بنجاح", data);
    } catch (e) { next(e); }
});

router.post("/pbx-extensions/:extension/allow-listen", requirePbxAdmin, async (req, res, next) => {
    try {
        const { extension } = extensionParamsSchema.parse(req.params);
        const b = z.object({
            companyId: z.string().optional(),
            targetExtensions: z.array(z.string().trim().regex(/^[0-9*#]{2,16}$/)).optional(),
            allow: z.boolean().default(true),
        }).parse(req.body ?? {});
        const companyId = myCompany(req.user!, b.companyId);
        if (!companyId) throw new AppError("حدد الشركة", 400);
        const data = await setExtensionListenAccess(companyId, extension, {
            targetExtensions: b.targetExtensions,
            allow: b.allow,
        });
        return successResponse(
            res,
            200,
            b.allow ? "تم تفعيل صلاحية الاستماع على السنترال بنجاح" : "تم إلغاء صلاحية الاستماع من السنترال بنجاح",
            data,
        );
    } catch (e) { next(e); }
});

/* ---------- المكالمات ---------- */
router.post("/dial", async (req, res, next) => {
    try {
        const { customerId, companyId: bodyCompany } = z.object({
            customerId: z.string(),
            companyId: z.string().optional(),
        }).parse(req.body);
        const companyId = myCompany(req.user!, bodyCompany);
        if (!isAdmin(req.user!) && !companyId) throw new AppError("حسابك غير مرتبط بشركة", 400);
        const call = await startCall({ companyId, userId: req.user!.id, customerId, originPlatform: await getCallOriginPlatform(req) });
        return successResponse(res, 201, "جاري الاتصال... سيرن هاتفك أولًا", call);
    } catch (e) { next(e); }
});

// تجهيز مكالمة WebRTC (المتصفح يتصل مباشرة عبر ticket.a.gdms.cloud)
router.post("/webrtc/dial", async (req, res, next) => {
    try {
        const { customerId, companyId: bodyCompany } = z.object({
            customerId: z.string(),
            companyId: z.string().optional(),
        }).parse(req.body);
        const companyId = myCompany(req.user!, bodyCompany);
        if (!isAdmin(req.user!) && !companyId) throw new AppError("حسابك غير مرتبط بشركة", 400);
        const data = await prepareWebrtcCall({ companyId, userId: req.user!.id, customerId, originPlatform: await getCallOriginPlatform(req, "WEB") });
        return successResponse(res, 201, "جاهز للاتصال عبر المتصفح", data);
    } catch (e) { next(e); }
});

// بيانات تسجيل الدخول بالصوت (WebRTC SIP) للمستخدم الحالي فقط
router.get("/webrtc/credentials", async (req, res, next) => {
    try {
        const user = await prisma.user.findUnique({
            where: { id: req.user!.id },
            select: { pbxExtension: true, pbxSipPasswordEnc: true },
        });
        if (!user?.pbxExtension) throw new AppError("لم يتم ربط داخلي (Extension) بحسابك", 400);

        const companyId = myCompany(req.user!, req.query.companyId as string);
        const cfg = companyId
            ? await prisma.pbxConfig.findUnique({ where: { companyId }, select: { host: true, enabled: true } })
            : isAdmin(req.user!)
                ? await prisma.pbxConfig.findFirst({ where: { enabled: true }, select: { host: true, enabled: true } })
                : null;
        const pbxHost = cfg?.host ?? null;

        return successResponse(res, 200, "تم", {
            extension: user.pbxExtension,
            sipPassword: user.pbxSipPasswordEnc ? decryptSecret(user.pbxSipPasswordEnc) : null,
            pbxHost,
            wssUrl: pbxHost ? `wss://${pbxHost}/ws` : null,
        });
    } catch (e) { next(e); }
});

// فحص المكالمة الواردة في المتصفح: ترن عند السيلز المسئول فقط، أو عند القائمة المحددة/الكل لو غير متاح أو عميل جديد
router.get("/inbound-check", async (req, res, next) => {
    try {
        const { phone, companyId: queryCompany } = z.object({
            phone: z.string().min(1),
            companyId: z.string().optional(),
        }).parse(req.query);
        const companyId = myCompany(req.user!, queryCompany);
        if (!isAdmin(req.user!) && !companyId) throw new AppError("حسابك غير مرتبط بشركة", 400);
        const data = await checkInboundCall({ companyId, userId: req.user!.id, phone });
        return successResponse(res, 200, "تم", data);
    } catch (e) { next(e); }
});

// يناديه فقط الموظف اللي ضغط "رد" على المكالمة الواردة لإنشاء سجل Call واحد وإرجاع callId
router.post("/inbound/answer", async (req, res, next) => {
    try {
        const { phone, customerId, companyId: bodyCompany } = z.object({
            phone: z.string().min(1),
            customerId: z.string().optional(),
            companyId: z.string().optional(),
        }).parse(req.body ?? {});
        const companyId = myCompany(req.user!, bodyCompany);
        if (!isAdmin(req.user!) && !companyId) throw new AppError("حسابك غير مرتبط بشركة", 400);
        const data = await answerInboundCall({ companyId, userId: req.user!.id, phone, customerId, originPlatform: await getCallOriginPlatform(req) });
        return successResponse(res, 201, "تم بدء المكالمة الواردة", data);
    } catch (e) { next(e); }
});

// Mobile invokes this only after SIP REGISTER succeeds, so a cold-start answer
// can redirect the still-ringing PBX call to the newly registered contact.
router.post("/:id/answer-ready", async (req, res, next) => {
    try {
        const data = await routeRingingCallToRegisteredExtension({ callId: req.params.id as string, userId: req.user!.id });
        return successResponse(res, 200, "تم توصيل المكالمة بالتحويلة", data);
    } catch (e) { next(e); }
});

// عرض وتحديد موظفي الشركة اللي يرن عندهم المكالمات الواردة (بصلاحية MANAGE_INBOUND_CALLS)
router.get("/inbound-ring-users", requireInboundCallManager, async (req, res, next) => {
    try {
        const companyId = myCompany(req.user!, req.query.companyId as string);
        if (!companyId) throw new AppError("حدد الشركة", 400);
        const data = await getInboundRingUsers(companyId);
        return successResponse(res, 200, "تم", data);
    } catch (e) { next(e); }
});

router.put("/inbound-ring-users", requireInboundCallManager, async (req, res, next) => {
    try {
        const body = z.object({
            userIds: z.array(z.string().min(1)).max(200),
            companyId: z.string().optional(),
        }).parse(req.body);
        const companyId = myCompany(req.user!, body.companyId);
        if (!companyId) throw new AppError("حدد الشركة", 400);
        const data = await setInboundRingUsers(companyId, body.userIds);
        return successResponse(res, 200, "تم تحديث قائمة استقبال المكالمات بنجاح", data);
    } catch (e) { next(e); }
});

router.get("/", async (req, res, next) => {
    try {
        const u = req.user!;
        const page = Math.max(1, parseInt(req.query.page as string) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));
        const companyId = req.query.companyId as string | undefined;
        const userId = req.query.userId as string | undefined;
        const customerId = req.query.customerId as string | undefined;
        const recordingStatus = req.query.recordingStatus as string | undefined;
        const recordingSource = req.query.recordingSource as string | undefined;
        const originPlatform = z.enum(["WEB", "APP", "UNKNOWN"]).optional().parse(req.query.originPlatform);
        const status = req.query.status as string | undefined;
        const direction = req.query.direction as string | undefined;
        const startedAt = parseCallDateFilter({
            date: req.query.date as string | undefined,
            from: req.query.from as string | undefined,
            to: req.query.to as string | undefined,
            startDate: req.query.startDate as string | undefined,
            endDate: req.query.endDate as string | undefined,
        });
        const where = {
            ...callsWhere(u, {
                ...(companyId ? { companyId } : {}),
                ...(userId ? { userId } : {}),
                ...(customerId ? { customerId } : {}),
            }),
            ...(recordingStatus ? { recordingStatus: recordingStatus as any } : {}),
            ...(recordingSource ? { recordingSource } : {}),
            ...(originPlatform ? { originPlatform } : {}),
            ...(status ? { status: status as any } : {}),
            ...(direction ? { direction: direction as any } : {}),
            ...(startedAt ? { startedAt } : {}),
        };
        const [rawCalls, total] = await Promise.all([
            prisma.call.findMany({
                where,
                include: {
                    user: { select: { id: true, name: true, email: true, pbxExtension: true, profileImageUrl: true } },
                    calleeUser: { select: { id: true, name: true, email: true, pbxExtension: true, profileImageUrl: true } },
                    customer: { select: { id: true, name: true, phone: true } },
                },
                orderBy: { startedAt: "desc" },
                skip: (page - 1) * limit,
                take: limit,
            }),
            prisma.call.count({ where }),
        ]);
        const calls = rawCalls.map((c) =>
            toCallResponse({
                ...c,
                extension: c.extension || c.user?.pbxExtension || null,
                salesName: c.user?.name ?? null,
                calleeName: c.calleeUser?.name ?? null,
            }),
        );
        return successResponse(res, 200, "تم", { calls, total, page, totalPages: Math.ceil(total / limit), canListen: canListen(u) });
    } catch (e) { next(e); }
});

// المكالمات الحالية الآن (سواء من CRM أو مباشرة من Wave / UCM)
router.get("/active", async (req, res, next) => {
    try {
        const companyId = req.query.companyId as string | undefined;
        const data = await getActiveCalls(req.user!, companyId);
        return successResponse(res, 200, "تم", data);
    } catch (e) { next(e); }
});


// مفتاح S3 الداخلي مالوش لازمة في الفرونت — بنشيله ونبعت علم بسيط بدله
function toCallResponse<T extends Record<string, any>>(call: T) {
    const rest: Record<string, any> = { ...call };
    delete rest.recordingKey;
    return { ...rest, hasRecording: Boolean((call as any).recordingKey) };
}

async function loadCall(req: express.Request) {
    const call = await prisma.call.findUnique({ where: { id: req.params.id as string } });
    if (!call || !(await canAccessCall(req.user!, call))) throw new AppError("المكالمة غير موجودة", 404);
    return call;
}

async function canEndRingingCall(user: any, call: { companyId: string; extension: string | null }) {
    if (call.companyId !== companyOf(user)) return false;
    const cfg = await prisma.pbxConfig.findUnique({
        where: { companyId: call.companyId },
        select: { inboundRingUserIds: true },
    });
    if (cfg?.inboundRingUserIds?.includes(user.id)) return true;
    return Boolean(
        call.extension &&
        user.pbxExtension &&
        String(user.pbxExtension).trim() === String(call.extension).trim(),
    );
}

router.put("/:id/outcome", async (req, res, next) => {
    try {
        const b = z.object({
            outcome: z.enum(["INTERESTED", "QUOTE_REQUESTED", "CALL_LATER", "NOT_INTERESTED", "WRONG_NUMBER", "DO_NOT_CALL", "NO_ANSWER"]),
            notes: z.string().max(4000).optional(), callbackAt: z.coerce.date().optional(),
        }).parse(req.body);
        const call = await loadCall(req);
        const updated = await prisma.call.update({
            where: { id: call.id },
            data: {
                outcome: b.outcome,
                ...(b.notes !== undefined ? { notes: b.notes } : {}),
                ...(b.callbackAt !== undefined ? { callbackAt: b.callbackAt } : {}),
            },
        });
        return successResponse(res, 200, "تم حفظ نتيجة المكالمة", toCallResponse(updated));
    } catch (e) { next(e); }
});

// إغلاق المكالمة من المتصفح فوراً عند فشل أو انتهاء WebRTC لمنع تعليقها على RINGING
router.post("/:id/end", async (req, res, next) => {
    try {
        const { status } = z.object({
            status: z.enum(["COMPLETED", "NO_ANSWER", "BUSY", "FAILED"]).default("FAILED"),
        }).parse(req.body ?? {});
        const call = await prisma.call.findUnique({ where: { id: req.params.id as string } });
        if (!call) throw new AppError("المكالمة غير موجودة", 404);
        const canEndCall =
            (await canAccessCall(req.user!, call)) ||
            (call.status === "RINGING" &&
                !call.userId &&
                (await canEndRingingCall(req.user!, call)));
        if (!canEndCall) throw new AppError("المكالمة غير موجودة", 404);
        if (call.status !== "RINGING" && call.status !== "ANSWERED") {
            return successResponse(res, 200, "المكالمة منتهية بالفعل", call);
        }
        const endedAt = new Date();
        const computedDuration =
            status === "COMPLETED" && call.answeredAt && call.durationSec == null
                ? Math.max(0, Math.round((endedAt.getTime() - call.answeredAt.getTime()) / 1000))
                : undefined;
        const updated = await prisma.call.update({
            where: { id: call.id },
            data: {
                status,
                endedAt,
                ...(computedDuration !== undefined ? { durationSec: computedDuration } : {}),
            },
        });
        // الرفض من شاشة الرنين (والتطبيق مقفول) لازم يقفل المكالمة عند السنترال كمان،
        // مش سجل الكروم بس. بعد ما السجل اتقفل بننادي أمر Hangup على قناة الرنين في UCM.
        // fire-and-forget: رد الموبايل مبيستناش السنترال، وأي فشل بيتسجل في اللوج.
        if (call.status === "RINGING" && call.companyId) {
            void hangupRingingCall({
                companyId: call.companyId,
                phone: call.phone,
                extension: call.extension,
            }).catch((error: any) => {
                console.error("[calls] UCM hangup on reject failed:", error?.message || error);
            });
        }
        return successResponse(res, 200, "تم إنهاء المكالمة", updated);
    } catch (e) { next(e); }
});

// سماع التسجيل: للمشرفين، أو السيلز لمكالماته. اللينك مؤقت (5 دقايق).
router.get("/:id/recording", async (req, res, next) => {
    try {
        const call = await loadCall(req);
        if (call.recordingStatus !== "READY" || !call.recordingKey) throw new AppError("التسجيل غير جاهز", 404);
        return successResponse(res, 200, "تم", { url: await recordingUrl(call.recordingKey), expiresInSec: 300 });
    } catch (e) { next(e); }
});

// نفس التسجيل بس متدفق من الباك، عشان يشتغل من الفرونت من غير CORS على S3.
router.get("/:id/recording/file", async (req, res, next) => {
    try {
        const call = await loadCall(req);
        if (call.recordingStatus !== "READY" || !call.recordingKey) throw new AppError("التسجيل غير جاهز", 404);
        const range = typeof req.headers.range === "string" ? req.headers.range : undefined;
        const file = await getRecordingStream(call.recordingKey, range);
        res.setHeader("Content-Type", file.contentType);
        res.setHeader("Accept-Ranges", file.acceptRanges);
        if (file.contentRange) {
            res.status(206);
            res.setHeader("Content-Range", file.contentRange);
        }
        if (file.contentLength != null) res.setHeader("Content-Length", String(file.contentLength));
        file.body.pipe(res);
    } catch (e) { next(e); }
});

// رفع تسجيل المكالمة من المتصفح (WebRTC MediaRecorder) إلى S3
router.post("/:id/recording", upload.single("recording"), async (req, res, next) => {
    try {
        const call = await loadCall(req);
        // Only someone in the call records it from the browser; supervisors may listen, not replace it.
        if (call.userId !== req.user!.id && call.calleeUserId !== req.user!.id) {
            throw new AppError("غير مسموح برفع تسجيل لمكالمة لست طرفاً فيها", 403);
        }
        if (!req.file) throw new AppError("ملف التسجيل مطلوب (field: recording)", 400);

        const mime = req.file.mimetype || "audio/webm";
        if (!mime.startsWith("audio/") && mime !== "video/webm" && mime !== "application/ogg") {
            throw new AppError("نوع الملف غير مدعوم، يرجى رفع ملف صوتي", 400);
        }

        const extMap: Record<string, string> = {
            "audio/mpeg": "mp3",
            "audio/mp3": "mp3",
            "audio/wav": "wav",
            "audio/x-wav": "wav",
            "audio/ogg": "ogg",
            "application/ogg": "ogg",
            "audio/mp4": "m4a",
            "audio/m4a": "m4a",
            "audio/webm": "webm",
            "video/webm": "webm",
        };
        const baseMime = mime.split(";")[0]!.trim().toLowerCase();
        const ext = extMap[baseMime] || "webm";
        const key = recordingKey(call.companyId, call.id, ext);

        await uploadRecording(key, req.file.buffer, baseMime);
        await prisma.call.update({
            where: { id: call.id },
            data: { recordingKey: key, recordingStatus: "READY", recordingSource: "CRM" },
        });

        return successResponse(res, 200, "تم رفع التسجيل بنجاح", {
            callId: call.id,
            recordingStatus: "READY",
        });
    } catch (e) { next(e); }
});

router.post("/:id/recording/retry", requirePbxAdmin, async (req, res, next) => {
    try {
        const call = await loadCall(req);
        await prisma.call.update({ where: { id: call.id }, data: { recordingStatus: "PENDING" } });
        if ((process.env.PBX_MODE || "mock") === "ucm") {
            await pullRecordingForCall(call.companyId, call.id, 0, true);
            const latest = await prisma.call.findUnique({ where: { id: call.id }, select: { recordingStatus: true } });
            return successResponse(res, 200, "تم طلب التسجيل مباشرة من السنترال", {
                callId: call.id,
                recordingStatus: latest?.recordingStatus ?? "PENDING",
            });
        }
        if (!call.recordingFile) throw new AppError("لا يوجد تسجيل لهذه المكالمة", 404);
        await processRecordings(call.companyId);
        return successResponse(res, 200, "تمت إعادة المحاولة", null);
    } catch (e) { next(e); }
});

router.post("/:id/listen-live", async (req, res, next) => {
    try {
        const { mode } = z.object({
            mode: z.enum(["LISTEN", "WHISPER", "BARGE"]).default("LISTEN"),
        }).parse(req.body ?? {});
        const data = await getLiveListenInfo({
            user: req.user!,
            callId: req.params.id as string,
            mode,
        });
        return successResponse(res, 200, "تم", data);
    } catch (e) { next(e); }
});

// إرسال إشعار تجربة مكالمة واردة للموبايل (لتجربة CallKit في Flutter)
router.post("/test-incoming-push", async (req, res, next) => {
    try {
        const body = z.object({
            phone: z.string().trim().min(1).default("01000000000"),
            customerName: z.string().trim().optional(),
            event: z.enum(["INCOMING_CALL", "CALL_ENDED"]).default("INCOMING_CALL"),
        }).parse(req.body ?? {});

        const companyId = req.user!.companyId || req.user!.managedCompany?.id || "";
        const callKey = `test:${req.user!.id}:${Date.now()}`;
        await sendCallPushToUser(req.user!.id, {
            callKey,
            phone: body.phone,
            companyId,
            extension: req.user!.pbxExtension ?? null,
            customerName: body.customerName ?? null,
            event: body.event,
        });
        return successResponse(res, 200, "تم إرسال إشعار المكالمة التجريبي", { callKey, event: body.event });
    } catch (e) { next(e); }
});

export default router;
