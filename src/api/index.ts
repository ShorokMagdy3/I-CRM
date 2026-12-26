import express from 'express'
const router = express.Router()
import authRoutes from './auth/auth.routes.js'
import adminRoutes from './admin/admin.routes.js'
import rolesRoutes from './roles/role.routes.js'
import usersRoutes from './users/user.routes.js'
import accountDeletionRoutes from './account-deletion/accountDeletion.routes.js'
import { protect, authorize } from '../middlewares/protectRoutes.js'
import { Permissions } from '../constants/permissions.js'
import { successResponse } from '../utils/responseHandler.js'
import whatsRoutes from './whatsapp/whats.routes.js'
import whatsappTemplateRoutes from './whatsapp/whatsapp-template.routes.js'
import whatsappUsageRoutes from './whatsapp/whatsapp-usage.routes.js'
import tasksRoutes from './tasks/tasks.routes.js'
import { getDashboardStats, resolveStatsCompanyId } from './dashboard/dashboard.service.js'
import { getSalesLeaderboard, getUserLastTop1Month } from './dashboard/leaderboard.service.js'
import { leaderboardQuerySchema, type LeaderboardQuery } from './dashboard/leaderboard.schema.js'
import { validate } from '../middlewares/validate.js'
import chatRoutes from './chatbot/chatbot.routes.js'
import departmentRoutes from './departments/department.routes.js'
import teamRoutes from './teams/team.routes.js'
import companyRoutes from './companies/company.routes.js'
import dealRoutes from './deals/deal.routes.js'
import pipelineRoutes from './pipelines/pipeline.routes.js'
import notificationRoutes from './notifications/notification.routes.js'
import { getTikTokLeadStats } from '../services/tiktok/tiktok.attribution.js'
import { getFacebookLeadStats } from '../services/facebook/facebook.attribution.js'
import customerRoutes from './customers/customers.routes.js'
import groupRoutes from './groups/groups.routes.js'
import requestRoutes from './requests/request.routes.js'
import structureRoutes from './structure/structure.routes.js'
import dealWarningRoutes from './deal-warnings/deal-warning.routes.js'
import directMessageRoutes from './direct-messages/direct-message.routes.js'
import tikTokAppRoutes from './tiktok-apps/tiktok-app.routes.js'
import employeeStatsRoutes from './employee-stats/employee-stats.routes.js'
import quranVerseRoutes from './quran-verses/quran-verse.routes.js'
import callsRoutes from "./calls/calls.routes.js";
import supplierWaRoutes from "./supplier-whatsapp/supplier-whatsapp.routes.js";
import companyNumbersRoutes from "./company-numbers/company-numbers.routes.js";
import trackingRoutes from "./tracking/tracking.routes.js";
import noteRoutes from "./notes/note.routes.js";

router.get('/', (req, res) => {
    res.status(200).json({
        message: 'مرحباً من واجهة البرمجة.'
    })
})

router.get('/me', protect, async (req, res, next) => {
    try {
        const user = req.user!
        const userCompanyId = user.companyId || user.managedCompany?.id || null
        const lastTop1 = await getUserLastTop1Month(user.id, userCompanyId, user.role?.name)
        return successResponse(res, 200, undefined, {
            ...user,
            lastTop1,
            lastTop1Month: lastTop1?.month ?? null,
        })
    } catch (err) {
        next(err)
    }
})

router.use('/auth', authRoutes)
router.use('/auth/admin', adminRoutes)
router.use('/roles', rolesRoutes)
router.use('/account', accountDeletionRoutes)
router.use('/users', usersRoutes)
router.use('/chats', whatsRoutes)
router.use('/whatsapp', whatsappUsageRoutes)
router.use('/whatsapp', whatsappTemplateRoutes)
router.use('/tasks', tasksRoutes)
router.use('/departments', departmentRoutes)
router.use('/teams', teamRoutes)
router.use('/chat', chatRoutes)
router.use('/deals', dealRoutes)
router.use('/pipelines', pipelineRoutes)
router.use('/notifications', notificationRoutes)
router.use('/customers', customerRoutes)
router.use('/groups', groupRoutes)
router.use('/direct-messages', directMessageRoutes)
router.use('/requests', requestRoutes)
router.use('/organizational-structure', structureRoutes)
router.use('/deal-warnings', dealWarningRoutes)

router.use('/companies', companyRoutes)
router.use('/tiktok-apps', tikTokAppRoutes)
router.use('/employee-stats', employeeStatsRoutes)
router.use('/quran-verses', quranVerseRoutes)

router.use("/calls", callsRoutes);
router.use("/supplier-wa", supplierWaRoutes);
router.use("/company-numbers", companyNumbersRoutes);
router.use("/attribution", trackingRoutes);
router.use("/notes", noteRoutes);

router.get("/dashboard", protect, async (req, res, next) => {
    try {
        const rawCompanyIds: string[] = [];
        const appendCompanyQuery = (val: unknown) => {
            if (typeof val === "string") {
                rawCompanyIds.push(...val.split(",").map((s) => s.trim()).filter(Boolean));
            } else if (Array.isArray(val)) {
                for (const item of val) appendCompanyQuery(item);
            }
        };
        appendCompanyQuery(req.query.companyId);
        appendCompanyQuery(req.query.companyIds);
        const requestedCompanyIds = Array.from(new Set(rawCompanyIds));
        const requestedCompanyParam =
            requestedCompanyIds.length === 0
                ? undefined
                : requestedCompanyIds.length === 1
                    ? requestedCompanyIds[0]
                    : requestedCompanyIds;

        const dashboardQuery: Omit<LeaderboardQuery, "companyId" | "page" | "limit"> & { date?: string } = {
            ...(typeof req.query.period === "string" && (req.query.period === "current_month" || req.query.period === "all_time")
                ? { period: req.query.period }
                : {}),
            ...(typeof req.query.month === "string" ? { month: req.query.month } : {}),
            ...(typeof req.query.date === "string" ? { date: req.query.date } : {}),
            ...(typeof req.query.from === "string" ? { from: req.query.from } : {}),
            ...(typeof req.query.to === "string" ? { to: req.query.to } : {}),
            ...(typeof req.query.startDate === "string" ? { startDate: req.query.startDate } : {}),
            ...(typeof req.query.endDate === "string" ? { endDate: req.query.endDate } : {}),
        };
        const data = await getDashboardStats(req.user!, requestedCompanyParam, dashboardQuery);
        return successResponse(res, 200, "تم جلب إحصائيات لوحة التحكم بنجاح", data);
    } catch (err) {
        next(err);
    }
});

router.get("/leaderboard", protect, validate({ query: leaderboardQuerySchema }), async (req, res, next) => {
    try {
        const query = req.query as unknown as LeaderboardQuery;
        const data = await getSalesLeaderboard(req.user!, query);
        return successResponse(res, 200, "تم جلب قائمة المتصدرين بنجاح", data);
    } catch (err) {
        next(err);
    }
});

router.get("/tiktok/stats", protect, authorize(Permissions.READ_TIKTOK), async (req, res, next) => {
    try {
        const requestedCompanyId = typeof req.query.companyId === "string" ? req.query.companyId : undefined;
        const companyId = resolveStatsCompanyId(req.user!, requestedCompanyId);
        const stats = await getTikTokLeadStats(companyId);
        return successResponse(res, 200, "تم جلب إحصائيات تيك توك بنجاح", stats);
    } catch (err) {
        next(err);
    }
});
router.get("/facebook/stats", protect, authorize(Permissions.MANAGE_META_ADS), async (req, res, next) => {
    try {
        const requestedCompanyId = typeof req.query.companyId === "string" ? req.query.companyId : undefined;
        const companyId = resolveStatsCompanyId(req.user!, requestedCompanyId);
        const stats = await getFacebookLeadStats(companyId);
        return successResponse(res, 200, "تم جلب إحصائيات فيسبوك بنجاح", stats);
    } catch (err) {
        next(err);
    }
});

export default router
