import express from "express";
import { protect, authorize } from "../../middlewares/protectRoutes.js";
import { validate } from "../../middlewares/validate.js";
import { Permissions } from "../../constants/permissions.js";
import { prisma } from "../../lib/prisma.js";
import { broadcastQueue } from "../../queues/message.queue.js";
import { getChatMessages } from "../whatsapp/whats.servises.js";
import { getDepartmentUserIds, resolveTargetCompanyId } from "../../utils/scope.js";
import { AppError } from "../../utils/appError.js";
import { successResponse, errorResponse } from "../../utils/responseHandler.js";
import {
  broadcastCustomersQuerySchema,
  broadcastCustomersSchema,
  createCustomerSchema,
  customerMessagesQuerySchema,
  customerIdParamsSchema,
  listCustomersQuerySchema,
  updateCustomerStatusSchema,
  updateCustomerProfileSchema,
  exportCustomersQuerySchema,
  summaryCustomersQuerySchema,
} from "./customer.schema.js";
import { formatCustomerInfo } from "../../utils/customerInfo.js";
import { upload } from "../../utils/upload.js";
import { uploadToS3 } from "../../utils/s3.js";
import { assertBroadcastTemplate, countChatsNeedingTemplate } from "../../utils/broadcastWindow.js";
import { templateParamsSchema } from "../../utils/whatsappTemplate.js";
import type z from "zod";
import ExcelJS from "exceljs";
import { buildCustomersPdf } from "./customer.pdf.js";
import { Roles } from "../../constants/roles.js";
import {
  createCustomerScopedNoteBodySchema,
  listNotesQuerySchema,
} from "../notes/note.schema.js";
import {
  createNoteForCustomer,
  getNotesForCustomer,
} from "../notes/note.services.js";
import { getNoteFiles, uploadNoteFiles } from "../notes/note.attachments.js";

const router = express.Router();
router.use(protect);

export async function getUserCompanyId(user: any): Promise<string | null> {
  if (user.companyId) return user.companyId;
  const c = await prisma.company.findFirst({
    where: { managerId: user.id },
    select: { id: true },
  });
  return c?.id ?? null;
}

async function chatScope(user: any) {
  const isAdmin = user.role?.name === Roles.ADMIN;
  const companyId = await getUserCompanyId(user);
  const hasAll = user.role?.permissions.includes(Permissions.READ_ALL_CHATS);

  if (isAdmin) return {};
  if (!companyId) return { id: "__none__" };

  if (!hasAll) {
    return { assignedTo: user.id, customer: { companyId } };
  }
  const ids = await getDepartmentUserIds(user);
  return ids ? { userId: { in: ids }, customer: { companyId } } : { customer: { companyId } };
}

async function isGlobalUser(user: any): Promise<boolean> {
  if (user.role?.name !== Roles.ADMIN) return false;
  const hasAll = user.role?.permissions.includes(Permissions.READ_ALL_CHATS);
  if (!hasAll) return false;
  if (await getUserCompanyId(user)) return false;
  return !(await getDepartmentUserIds(user));
}

async function customerScope(user: any): Promise<any> {
  const isAdmin = user.role?.name === Roles.ADMIN;
  if (isAdmin) return {};

  const companyId = await getUserCompanyId(user);
  const hasAll = user.role?.permissions.includes(Permissions.READ_ALL_CHATS);
  const ids = hasAll ? await getDepartmentUserIds(user) : null;

  if (!companyId) return { id: "__none__" };

  if (!hasAll) return { companyId, chats: { some: { assignedTo: user.id } } };
  if (!ids) return { companyId };
  return {
    companyId,
    OR: [{ chats: { some: { userId: { in: ids } } } }, { chats: { none: {} } }],
  };
}

async function buildCustomerWhere(
  user: any,
  f: {
    status?: string[] | undefined;
    search?: string | undefined;
    channel?: string | undefined;
    companyId?: string | undefined;
  } = {},
) {
  const and: any[] = [await customerScope(user)];
  if (user?.role?.name === Roles.ADMIN && f.companyId) {
    and.push({ companyId: f.companyId });
  }
  if (f.status) and.push({ status: { in: f.status } });
  if (f.channel) and.push({ attribution: { is: { channel: f.channel } } });
  if (f.search)
    and.push({
      OR: [
        { name: { contains: f.search, mode: "insensitive" } },
        { phone: { contains: f.search } },
      ],
    });
  return { AND: and };
}


async function wonTotals(customerIds: string[]) {
  const rows = await prisma.deal.groupBy({
    by: ["customerId"],
    where: { customerId: { in: customerIds }, status: "WON" },
    _sum: { value: true },
    _count: { _all: true },
  });
  return new Map(
    rows.map((r) => [
      r.customerId,
      { total: Number(r._sum.value ?? 0), count: r._count._all },
    ]),
  );
}

/** POST /api/customers { phone, phoneCode?, name? } -> يضيف عميل + شات مسند للي أضافه */
router.post(
  "/",
  authorize(Permissions.CREATE_CUSTOMER),
  validate({ body: createCustomerSchema }),
  async (req: any, res) => {
    const phone: string = req.body.phone;

    const isAdmin = req.user?.role?.name === Roles.ADMIN;
    let companyId: string | null = isAdmin
      ? (req.body.companyId ?? (await getUserCompanyId(req.user)))
      : await getUserCompanyId(req.user);

    if (!companyId) {
      if (!(await isGlobalUser(req.user))) {
        return errorResponse(res, 400, "المستخدم غير مرتبط بشركة");
      }

      companyId = req.body.companyId ?? null;

      if (!companyId) {
        return errorResponse(res, 400, "companyId مطلوب (كل عميل لازم يتبع شركة)");
      }
    }

    if (isAdmin && req.body.companyId) {
      const exists = await prisma.company.findUnique({
        where: { id: companyId },
        select: { id: true },
      });

      if (!exists) {
        return errorResponse(res, 404, "الشركة غير موجودة");
      }
    }

    const existing = await prisma.customer.findUnique({
      where: {
        companyId_phone: {
          companyId,
          phone,
        },
      },
    });

    if (existing) {
      return errorResponse(res, 409, "العميل موجود بالفعل في هذه الشركة");
    }

    const customer = await prisma.customer.create({
      data: {
        phone,
        name: req.body.name || "غير معروف",
        companyId,
        chats: {
          create: {
            userId: req.user.id,
            assignedTo: req.user.id,
          },
        },
      },
      include: {
        chats: {
          select: { id: true },
        },
      },
    });

    return successResponse(res, 201, "تم إضافة العميل", formatCustomerInfo(customer));
  },
);

/** GET /api/customers?status=&search=&channel=&companyId=&page=&limit= */
router.get(
  "/",
  authorize(Permissions.READ_CUSTOMERS),
  validate({ query: listCustomersQuerySchema }),
  async (req: any, res) => {
    const { status, search, channel, companyId, page, limit } = listCustomersQuerySchema.parse(req.query);
    const [where, scope] = await Promise.all([
      buildCustomerWhere(req.user, { status, search, channel, companyId }),
      chatScope(req.user),
    ]);

    const [total, customers] = await Promise.all([
      prisma.customer.count({ where }),
      prisma.customer.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          company: { select: { id: true, name: true, logoUrl: true } },
          attribution: true,
          chats: {
            where: scope,
            take: 1,
            select: {
              id: true,
              channel: true,
              assignedTo: true,
              messages: {
                orderBy: { createdAt: "desc" },
                take: 1,
                select: { id: true, content: true, type: true, direction: true, createdAt: true },
              },
            },
          },
        },
      }),
    ]);

    const totals = customers.length > 0 ? await wonTotals(customers.map((c) => c.id)) : new Map();
    const data = customers.map((c) => {
      const t = totals.get(c.id) ?? { total: 0, count: 0 };
      return {
        ...formatCustomerInfo(c),
        confirmedTotal: t.total,
        confirmedDealsCount: t.count,
        chat: c.chats[0] ?? null,
        chats: undefined,
      };
    });

    return successResponse(res, 200, undefined, {
      customers: data,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    });
  },
);
/** GET /api/customers/export?status=CONFIRMED,NEW&search=&channel= -> ملف Excel */
router.get(
  "/export",
  authorize(Permissions.EXPORT_CUSTOMERS),
  validate({ query: exportCustomersQuerySchema }),
  async (req: any, res, next) => {
    try {
      const { status, search, channel, companyId } = req.query;
      const where = await buildCustomerWhere(req.user, { status, search, channel, companyId });

      const customers = await prisma.customer.findMany({
        where,
        orderBy: { createdAt: "desc" },
        take: 10000,
        include: { attribution: true },
      });
      const totals = await wonTotals(customers.map((c) => c.id));

      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet("Customers", { views: [{ rightToLeft: true }] });
      ws.columns = [
        { header: "الاسم", key: "name", width: 25 },
        { header: "الهاتف", key: "phone", width: 18 },
        { header: "الحالة", key: "status", width: 14 },
        { header: "المصدر", key: "channel", width: 14 },
        { header: "الحملة", key: "campaignId", width: 24 },
        { header: "الإعلان", key: "adId", width: 24 },
        { header: "عدد الصفقات المؤكدة", key: "wonCount", width: 20 },
        { header: "إجمالي المؤكد", key: "wonTotal", width: 16 },
        { header: "تاريخ الإضافة", key: "createdAt", width: 20 },
      ];
      ws.getRow(1).font = { bold: true };

      for (const c of customers) {
        const t = totals.get(c.id) ?? { total: 0, count: 0 };
        ws.addRow({
          name: c.name ?? "",
          phone: c.phone,
          status: c.status,
          channel: c.attribution?.channel ?? "",
          campaignId: c.attribution?.campaignId ?? "",
          adId: c.attribution?.adId ?? "",
          wonCount: t.count,
          wonTotal: t.total,
          createdAt: c.createdAt,
        });
      }
      ws.getColumn("phone").numFmt = "@";
      ws.getColumn("createdAt").numFmt = "yyyy-mm-dd hh:mm";

      const file = `customers-${new Date().toISOString().slice(0, 10)}.xlsx`;
      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      );
      res.setHeader("Content-Disposition", `attachment; filename="${file}"`);
      await wb.xlsx.write(res);
      res.end();
    } catch (err) {
      next(err);
    }
  },
);

/** GET /api/customers/export/pdf?status=CONFIRMED,NEW&search=&channel= -> ملف PDF */
router.get(
  "/export/pdf",
  authorize(Permissions.EXPORT_CUSTOMERS),
  validate({ query: exportCustomersQuerySchema }),
  async (req: any, res, next) => {
    try {
      const { status, search, channel, companyId } = req.query;
      const where = await buildCustomerWhere(req.user, { status, search, channel, companyId });

      const customers = await prisma.customer.findMany({
        where,
        orderBy: { createdAt: "desc" },
        take: 5000,
        include: { attribution: true },
      });
      const totals = await wonTotals(customers.map((c) => c.id));
      const rows = customers.map((c) => {
        const t = totals.get(c.id) ?? { total: 0, count: 0 };
        return {
          name: c.name,
          phone: c.phone,
          status: c.status,
          channel: c.attribution?.channel ?? null,
          confirmedCount: t.count,
          confirmedTotal: t.total,
          createdAt: c.createdAt,
        };
      });

      const doc = buildCustomersPdf(rows, {
        filterLabel: `الحالة: ${status ? status.join("، ") : "الكل"}`,
        total: rows.length,
        confirmedTotal: rows.reduce((a, r) => a + r.confirmedTotal, 0),
      });

      const file = `customers-${new Date().toISOString().slice(0, 10)}.pdf`;
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${file}"`);
      doc.pipe(res);
      doc.end();
    } catch (err) {
      next(err);
    }
  },
);

/** GET /api/customers/summary?companyId= -> عدد كل status + إجمالي المؤكد */
router.get(
  "/summary",
  authorize(Permissions.READ_CUSTOMERS),
  validate({ query: summaryCustomersQuerySchema }),
  async (req: any, res) => {
    const base = await buildCustomerWhere(req.user, { companyId: req.query.companyId });
  const [byStatus, won] = await Promise.all([
    prisma.customer.groupBy({
      by: ["status"],
      where: base,
      _count: { _all: true },
    }),
    prisma.deal.aggregate({
      where: { status: "WON", customer: base },
      _sum: { value: true },
      _count: { _all: true },
    }),
  ]);
  return successResponse(res, 200, undefined, {
    byStatus: Object.fromEntries(byStatus.map((s) => [s.status, s._count._all])),
    confirmedTotal: Number(won._sum.value ?? 0),
    confirmedDeals: won._count._all,
  });
});

/** POST /api/customers/broadcast -> رسالة جماعية حسب الـ status */
router.post(
  "/broadcast",
  authorize(Permissions.BROADCAST_CUSTOMERS),
  validate({ query: broadcastCustomersQuerySchema, body: broadcastCustomersSchema }),
  async (req: any, res) => {
    const { content, type, statuses, customerIds, dryRun, includeSenderName, templateId } = req.body;
    const templateParams = templateParamsSchema.parse(req.body);
    const scope = await chatScope(req.user);

    const shouldIncludeSenderName =
      includeSenderName !== undefined
        ? includeSenderName === true || includeSenderName === "true"
      : Boolean((req.user as any)?.showNameInMessages);

    const customerWhere: any = {};
    if (statuses !== "ALL") customerWhere.status = { in: statuses };
    if (customerIds?.length) customerWhere.id = { in: customerIds };

    // ADMIN chats span every company; companyId limits the broadcast to one of them.
    const requestedCompanyId = req.query.companyId ?? req.body.companyId;
    const companyId = resolveTargetCompanyId(req.user, await getUserCompanyId(req.user), requestedCompanyId);
    if (requestedCompanyId && companyId) {
      const company = await prisma.company.findUnique({ where: { id: companyId }, select: { id: true } });
      if (!company) throw new AppError("الشركة غير موجودة", 404);
      customerWhere.companyId = companyId;
    }

    const chats = await prisma.chat.findMany({
      where: { AND: [scope, { customer: customerWhere }] },
      select: { id: true, assignedTo: true, channel: true, lastCustomerMessageAt: true },
    });
    if (!dryRun) {
      // A template belongs to one company, so it cannot reach the chats of the others.
      if (!companyId && countChatsNeedingTemplate(chats) > 0) {
        throw new AppError("يجب تحديد معرف الشركة (companyId) لإرسال بث يحتاج إلى قالب", 400);
      }
      await assertBroadcastTemplate(chats, templateId, templateParams, companyId);
    }

    if (!dryRun && chats.length > 0) {
      const BULK_CHUNK_SIZE = 500;
      for (let i = 0; i < chats.length; i += BULK_CHUNK_SIZE) {
        const chunk = chats.slice(i, i + BULK_CHUNK_SIZE);
        await broadcastQueue.addBulk(
          chunk.map((chat) => ({
            name: "broadcast-send",
            data: {
              chatId: chat.id,
              from: req.user.email,
              assignedTo: chat.assignedTo,
              type,
              content,
              templateId,
              ...templateParams,
              senderId: req.user.id,
              senderName: req.user.name,
              includeSenderName: shouldIncludeSenderName,
            },
            opts: { delay: 300 },
          })),
        );
      }
    }
    return successResponse(
      res,
      200,
      dryRun ? "معاينة: لم يتم الإرسال" : "تمت إضافة البث إلى قائمة الانتظار",
      { total: chats.length, needsTemplate: countChatsNeedingTemplate(chats), statuses, dryRun },
    );
  },
);

/** GET /api/customers/:id/messages?cursor= -> شات العميل (20 رسالة كل مرة) */
router.get(
  "/:id/messages",
  authorize(Permissions.READ_CUSTOMERS),
  validate({ params: customerIdParamsSchema, query: customerMessagesQuerySchema }),
  async (req: any, res) => {
    const scope = await chatScope(req.user);
    const chat = await prisma.chat.findFirst({
      where: { customerId: req.params.id, ...scope },
      select: { id: true },
    });
    if (!chat) return errorResponse(res, 404, "المحادثة غير موجودة");
    const data = await getChatMessages(chat.id, req.query.cursor);
    return successResponse(res, 200, undefined, { chatId: chat.id, ...data });
  },
);

/** GET /api/customers/:id (بيانات العميل + الشات + آخر 20 رسالة + صفقاته) */
router.get(
  "/:id",
  authorize(Permissions.READ_CUSTOMERS),
  validate({ params: customerIdParamsSchema }),
  async (req: any, res) => {
    const scope = await chatScope(req.user);
    const customer = await prisma.customer.findFirst({
      where: { id: req.params.id, chats: { some: scope } },
      include: {
        attribution: true,
        deals: {
          select: { id: true, title: true, status: true, value: true, currency: true, createdAt: true },
          orderBy: { createdAt: "desc" },
        },
        chats: {
          where: scope,
          select: {
            id: true,
            assignedTo: true,
            messages: {
              orderBy: { createdAt: "desc" },
              take: 20,
              include: {
                sender: {
                  select: { id: true, name: true, email: true, profileImageUrl: true },
                },
                replyTo: {
                  select: {
                    id: true,
                    content: true,
                    caption: true,
                    type: true,
                    senderType: true,
                    senderName: true,
                    direction: true,
                    filesURL: true,
                    createdAt: true,
                    reactions: true,
                    sender: {
                      select: { id: true, name: true },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
    if (!customer) return errorResponse(res, 404, "العميل غير موجود");

    const t = (await wonTotals([customer.id])).get(customer.id) ?? { total: 0, count: 0 };
    const chat = customer.chats[0] ?? null;
    if (chat) {
      chat.messages = (chat.messages as any[]).reverse().map((msg: any) => ({
        ...msg,
        senderName:
          msg.senderName ||
          msg.sender?.name ||
          (msg.direction === "OUTGOING" ? msg.from : null),
        replyTo: msg.replyTo
          ? {
              ...msg.replyTo,
              senderName:
                msg.replyTo.senderName ||
                msg.replyTo.sender?.name ||
                (msg.replyTo.direction === "OUTGOING" ? "أنا" : "العميل"),
            }
          : null,
      }));
    }
    return successResponse(res, 200, undefined, {
      ...formatCustomerInfo(customer),
      chats: undefined,
      chat,
      confirmedTotal: t.total,
      confirmedDealsCount: t.count,
    });
  },
);

/** PATCH /api/customers/:id/status { status } */
router.patch(
  "/:id/status",
  authorize(Permissions.UPDATE_CUSTOMER_STATUS),
  validate({ params: customerIdParamsSchema, body: updateCustomerStatusSchema }),
  async (req: any, res) => {
    const scope = await chatScope(req.user);
    const exists = await prisma.customer.findFirst({
      where: { id: req.params.id, chats: { some: scope } },
      select: { id: true },
    });
    if (!exists) return errorResponse(res, 404, "العميل غير موجود");

    const updated = await prisma.customer.update({
      where: { id: req.params.id },
      data: {
        status: req.body.status,
        statusUpdatedAt: new Date(),
        statusUpdatedBy: req.user.id,
      },
      select: { id: true, status: true, statusUpdatedAt: true, statusUpdatedBy: true },
    });
    return successResponse(res, 200, "تم تحديث حالة العميل", updated);
  },
);

/** PATCH /api/customers/:id (تحديث بيانات العميل: الاسم، الإيميل، الملاحظات، الصورة، الهاتف) */
router.patch(
  "/:id",
  authorize(Permissions.READ_CUSTOMERS),
  upload.single("avatar"),
  validate({ params: customerIdParamsSchema, body: updateCustomerProfileSchema }),
  async (req: any, res) => {
    const scope = await customerScope(req.user);
    const exists = await prisma.customer.findFirst({
      where: { id: req.params.id, ...scope },
      select: { id: true, companyId: true, phone: true },
    });
    if (!exists) return errorResponse(res, 404, "العميل غير موجود");

    const { name, email, notes, phone } = req.body;
    let avatarUrl = req.body.avatarUrl;

    if (req.file) {
      avatarUrl = await uploadToS3(req.file.buffer, req.file.originalname, req.file.mimetype);
    }

    const data: any = {};
    if (name !== undefined) data.name = name;
    if (email !== undefined) data.email = email === "" ? null : email;
    if (notes !== undefined) data.notes = notes === "" ? null : notes;
    if (avatarUrl !== undefined) data.avatarUrl = avatarUrl === "" ? null : avatarUrl;
    if (phone !== undefined && phone !== exists.phone) {
      if (exists.companyId) {
        const duplicate = await prisma.customer.findUnique({
          where: { companyId_phone: { companyId: exists.companyId, phone } },
          select: { id: true },
        });
        if (duplicate && duplicate.id !== exists.id) {
          return errorResponse(res, 409, "يوجد عميل آخر بنفس رقم الهاتف في هذه الشركة");
        }
      }
      data.phone = phone;
    }

    const updated = await prisma.customer.update({
      where: { id: req.params.id },
      data,
      include: { attribution: true },
    });

    return successResponse(res, 200, "تم تحديث بيانات العميل بنجاح", formatCustomerInfo(updated));
  },
);

/**
 * POST /api/customers/:id/notes
 * Add a personal or shared note on a customer (optionally linked to a dealId)
 */
router.post(
  "/:id/notes",
  uploadNoteFiles,
  validate({ params: customerIdParamsSchema, body: createCustomerScopedNoteBodySchema }),
  async (req: any, res, next) => {
    try {
      const note = await createNoteForCustomer(req.params.id, req.body, req.user, getNoteFiles(req));
      return successResponse(res, 201, "تم إضافة الملاحظة على العميل بنجاح", note);
    } catch (err) {
      next(err);
    }
  },
);

/**
 * GET /api/customers/:id/notes
 * List notes for a customer (author's PRIVATE notes + all SHARED notes)
 */
router.get(
  "/:id/notes",
  validate({ params: customerIdParamsSchema, query: listNotesQuerySchema }),
  async (req: any, res, next) => {
    try {
      const result = await getNotesForCustomer(req.params.id, req.query, req.user);
      return successResponse(res, 200, "تم جلب ملاحظات العميل بنجاح", result);
    } catch (err) {
      next(err);
    }
  },
);

export default router;
