import express, { type Request, type RequestHandler } from "express";
import { z } from "zod";
import { protect, authorize } from "../../middlewares/protectRoutes.js";
import { validate } from "../../middlewares/validate.js";
import { Permissions, type Permission } from "../../constants/permissions.js";
import { expandRolePermissions } from "../../lib/authCache.js";
import { prisma } from "../../lib/prisma.js";
import { AppError } from "../../utils/appError.js";
import { successResponse } from "../../utils/responseHandler.js";
import { getUserCompanyId } from "../customers/customers.routes.js";
import { optionalCompanyId } from "../customers/customer.schema.js";
import { Roles } from "../../constants/roles.js";
import { resolveTargetCompanyId } from "../../utils/scope.js";
import { createMetaWhatsAppTemplate, deleteMetaWhatsAppTemplate, editMetaWhatsAppTemplate, getMetaWhatsAppTemplate, listMetaWhatsAppTemplates } from "../../utils/whatsapp.js";
import { buildTemplateMessage, mapMetaTemplateStatus, templateParamsShape } from "../../utils/whatsappTemplate.js";
import { messageQueue } from "../../queues/message.queue.js";

const anyPlaceholder = /\{\{.*?\}\}/g;
const buttonSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("QUICK_REPLY"), text: z.string().min(1).max(25) }),
  z.object({ type: z.literal("URL"), text: z.string().min(1).max(25), url: z.string().url(), example: z.string().min(1).optional() }),
  z.object({ type: z.literal("PHONE_NUMBER"), text: z.string().min(1).max(25), phone_number: z.string().min(5).max(20) }),
]);
const companyIdSchema = z.object({ companyId: optionalCompanyId });
// Sync usually has no body at all, which Express leaves undefined.
const optionalBodySchema = z.preprocess((body) => body ?? {}, companyIdSchema);
// Meta fixes the text of AUTHENTICATION templates, so this form cannot create them.
const categorySchema = z.enum(["MARKETING", "UTILITY"], "قوالب المصادقة تُنشأ من WhatsApp Manager ثم تتم مزامنتها");
const contentSchema = z.object({
  header: z.string().min(1).max(60).optional(),
  headerExample: z.string().min(1).optional(),
  body: z.object({ text: z.string().min(1).max(1024), examples: z.array(z.array(z.string().min(1))).optional() }),
  footer: z.string().min(1).max(60).optional(),
  buttons: z.array(buttonSchema).max(3).optional(),
});
type TemplateContent = z.infer<typeof contentSchema>;
function checkContent(input: TemplateContent, ctx: z.RefinementCtx) {
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
  if (input.body.text.match(anyPlaceholder)?.some((found) => !/^\{\{\d+\}\}$/.test(found))) {
    issue(["body", "text"], "استخدم متغيرات رقمية فقط مثل {{1}}");
  }
  const headerVariables = input.header?.match(anyPlaceholder) ?? [];
  if (headerVariables.length > 1 || (headerVariables[0] && headerVariables[0] !== "{{1}}")) {
    issue(["header"], "العنوان يدعم متغيرًا واحدًا فقط وهو {{1}}");
  } else if (headerVariables.length && !input.headerExample) {
    issue(["headerExample"], "مثال لمتغير العنوان مطلوب");
  }
  if (input.footer?.match(anyPlaceholder)) issue(["footer"], "التذييل لا يدعم المتغيرات");
  const urlButtons = input.buttons?.filter((button) => button.type === "URL") ?? [];
  if (urlButtons.length > 2) issue(["buttons"], "الحد الأقصى زران من نوع رابط");
  input.buttons?.forEach((button, index) => {
    if (button.type !== "URL") return;
    const found = button.url.match(anyPlaceholder) ?? [];
    if (!found.length) return;
    if (found.length > 1 || !button.url.endsWith("{{1}}")) {
      issue(["buttons", index, "url"], "الرابط يدعم متغيرًا واحدًا {{1}} في نهايته");
    } else if (!button.example) {
      issue(["buttons", index, "example"], "مثال لمتغير الرابط مطلوب");
    }
  });
  const indexes = [...input.body.text.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
  const count = indexes.length ? Math.max(...indexes) : 0;
  if ([...new Set(indexes)].length !== count || indexes.some((n) => n < 1)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["body", "text"], message: "متغيرات النص يجب أن تكون متسلسلة بدءًا من {{1}}" });
  }
  if (count && (!input.body.examples?.length || input.body.examples.some((example) => example.length !== count))) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["body", "examples"], message: "أمثلة لجميع متغيرات النص مطلوبة" });
  }
}
const createSchema = contentSchema.extend({
  companyId: optionalCompanyId,
  name: z.string().regex(/^[a-z0-9_]+$/).min(1).max(512),
  language: z.string().min(2).max(35),
  category: categorySchema,
}).superRefine(checkContent);
// Name and language cannot change on Meta, so they are refused instead of being ignored.
const editSchema = contentSchema.extend({
  category: categorySchema.optional(),
  name: z.undefined("لا يمكن تغيير اسم القالب").optional(),
  language: z.undefined("لا يمكن تغيير لغة القالب").optional(),
}).superRefine(checkContent);
const sendSchema = z.object({ companyId: optionalCompanyId, templateId: z.string().uuid(), ...templateParamsShape });
const router = express.Router();
router.use(protect);

// Anyone who can send a template needs to list them; authorize() only supports "all of".
const canListTemplates: RequestHandler = (req, res, next) => {
  const permissions = expandRolePermissions(req.user?.role?.permissions as Permission[] | undefined);
  const allowed = [Permissions.MANAGE_TEMPLATES, Permissions.READ_WRITE_WHATSAPP, Permissions.BROADCAST_CUSTOMERS]
    .some((permission) => permissions.includes(permission));
  if (!allowed) return res.status(403).json({ message: "ممنوع: صلاحيات غير كافية" });
  next();
};

function requestedCompanyId(req: Request): string | undefined {
  return (req.query.companyId as string | undefined) ?? req.body?.companyId;
}

async function companyContext(user: any, requested?: string | null) {
  const companyId = resolveTargetCompanyId(user, await getUserCompanyId(user), requested);
  if (!companyId && user?.role?.name === Roles.ADMIN) throw new AppError("يجب تحديد معرف الشركة (companyId)", 400);
  if (!companyId) throw new AppError("المستخدم غير مرتبط بشركة", 403);
  const company = await prisma.company.findUnique({ where: { id: companyId }, select: { id: true, whatsappBusinessAccountId: true, phoneNumberId: true, whatsappToken: true } });
  if (!company) throw new AppError("الشركة غير موجودة", 404);
  return company;
}
// Meta's own text for these is vague, so say what the user should do instead.
function friendlyMetaMessage(subcode: number, reason: string): string | null {
  if (subcode === 2388023 || /being deleted/i.test(reason)) {
    return "تم حذف قالب بهذا الاسم مؤخرًا، وتمنع Meta إعادة استخدام الاسم لمدة 30 يومًا تقريبًا. اختر اسمًا آخر";
  }
  if (subcode === 2388024 || /language already exists/i.test(reason)) {
    return "يوجد قالب بنفس الاسم واللغة على Meta. اختر اسمًا آخر، أو قم بمزامنة القوالب لعرضه هنا";
  }
  if (subcode === 2388039) {
    return "لا يمكن تعديل القالب الآن: قد يكون قيد المراجعة أو تجاوز الحد المسموح من التعديلات (مرة كل 24 ساعة للقالب المعتمد)";
  }
  return null;
}
function metaError(error: any): AppError {
  const details = error?.response?.data?.error;
  // "message" is often just "Invalid parameter"; the real reason is in the other fields.
  const reason = [details?.error_user_title, details?.error_user_msg, details?.error_data?.details].filter(Boolean).join(" - ") || details?.message;
  const friendly = reason ? friendlyMetaMessage(Number(details?.error_subcode), reason) : null;
  if (friendly) console.warn("[whatsapp-template] Meta refused the request:", details?.code, details?.error_subcode, reason);
  // Meta's 401/403 is about the company's token; passing it on would look like our own session expired.
  const status = error?.response?.status;
  return new AppError(friendly ?? (reason ? `فشل طلب واتساب من Meta: ${reason}` : "تعذر الاتصال بخدمات Meta لإدارة قوالب واتساب"), [400, 404, 429].includes(status) ? status : 502);
}
// Editing replaces the whole template, so anything the form cannot express would be silently lost.
function canEditHere(components: any): boolean {
  if (!Array.isArray(components)) return false;
  return components.every((component) => {
    const type = String(component?.type).toUpperCase();
    const texts = [component?.text, ...(component?.buttons ?? []).map((button: any) => button?.url)];
    if (texts.some((text) => String(text ?? "").match(anyPlaceholder)?.some((found) => !/^\{\{\d+\}\}$/.test(found)))) return false;
    if (type === "HEADER") return String(component.format ?? "TEXT").toUpperCase() === "TEXT";
    if (type === "BUTTONS") return (component.buttons ?? []).every((button: any) => ["QUICK_REPLY", "URL", "PHONE_NUMBER"].includes(String(button?.type).toUpperCase()));
    return type === "BODY" || type === "FOOTER";
  });
}
/** Loads a template the user may manage. ADMIN can manage any company's, and the template says which. */
async function templateContext(user: any, id: string) {
  const ownCompany = user?.role?.name === Roles.ADMIN ? null : await companyContext(user);
  const template = await prisma.whatsAppTemplate.findFirst({ where: { id, ...(ownCompany ? { companyId: ownCompany.id } : {}) } });
  if (!template) throw new AppError("القالب غير موجود", 404);
  const { whatsappBusinessAccountId: wabaId, whatsappToken } = ownCompany ?? (await companyContext(user, template.companyId));
  if (!wabaId || !whatsappToken) throw new AppError("يجب إعداد معرف حساب واتساب للأعمال ورمز الوصول للشركة", 400);
  return { template, wabaId, options: { whatsappToken } };
}
/** Older rows have no stored Meta ID. Returns null when Meta has no such name and language. */
async function findMetaTemplateId(template: { metaTemplateId: string | null; name: string; language: string }, wabaId: string, options: { whatsappToken: string }) {
  if (template.metaTemplateId) return template.metaTemplateId;
  const remote = await listMetaWhatsAppTemplates(wabaId, options);
  const match = remote.data.data.find((item) => item.name === template.name && item.language === template.language);
  return match?.id ? String(match.id) : null;
}
function metaComponents(input: TemplateContent) {
  const components: any[] = [];
  if (input.header) components.push({ type: "HEADER", format: "TEXT", text: input.header, ...(input.header.match(anyPlaceholder) ? { example: { header_text: [input.headerExample] } } : {}) });
  components.push({ type: "BODY", text: input.body.text, ...(input.body.examples?.length ? { example: { body_text: input.body.examples } } : {}) });
  if (input.footer) components.push({ type: "FOOTER", text: input.footer });
  if (input.buttons?.length) components.push({ type: "BUTTONS", buttons: input.buttons.map((button) => {
    if (button.type !== "URL") return button;
    const { example, ...rest } = button;
    return button.url.match(anyPlaceholder) ? { ...rest, example: [example] } : rest;
  }) });
  return components;
}

router.post("/templates", authorize(Permissions.MANAGE_TEMPLATES), validate({ query: companyIdSchema, body: createSchema }), async (req, res) => {
  const company = await companyContext(req.user, requestedCompanyId(req));
  if (!company.whatsappBusinessAccountId || !company.whatsappToken) throw new AppError("يجب إعداد معرف حساب واتساب للأعمال ورمز الوصول للشركة", 400);
  const input = createSchema.parse(req.body);
  const components = metaComponents(input);
  let meta: any;
  try {
    meta = await createMetaWhatsAppTemplate(company.whatsappBusinessAccountId, { name: input.name, language: input.language, category: input.category, components }, { whatsappToken: company.whatsappToken });
  } catch (error) { throw metaError(error); }
  const initialStatus = mapMetaTemplateStatus(meta.data?.status) ?? "PENDING";
  const rawMetaCategory = String(meta.data?.category ?? input.category).toUpperCase();
  const initialCategory = ["MARKETING", "UTILITY", "AUTHENTICATION"].includes(rawMetaCategory)
    ? rawMetaCategory
    : input.category;
  const metaTemplateId =
    meta.data?.id !== undefined && meta.data?.id !== null && String(meta.data.id).trim() !== ""
      ? String(meta.data.id).trim()
      : null;
  const template = await prisma.whatsAppTemplate.create({
    data: {
      companyId: company.id,
      name: input.name,
      language: input.language,
      category: initialCategory as any,
      components,
      status: initialStatus,
      metaTemplateId,
      createdById: req.user!.id,
    },
  });
  return successResponse(res, 201, "تم إرسال القالب إلى Meta للمراجعة", template);
});

router.get("/templates", canListTemplates, validate({ query: companyIdSchema.extend({ status: z.enum(["PENDING", "APPROVED", "REJECTED", "PAUSED", "DISABLED"]).optional() }) }), async (req, res) => {
  const company = await companyContext(req.user, requestedCompanyId(req));
  const status = req.query.status as any;
  const templates = await prisma.whatsAppTemplate.findMany({ where: { companyId: company.id, ...(status ? { status } : {}) }, orderBy: { createdAt: "desc" } });
  return successResponse(res, 200, undefined, templates);
});

router.post("/templates/sync", authorize(Permissions.MANAGE_TEMPLATES), validate({ query: companyIdSchema, body: optionalBodySchema }), async (req, res) => {
  const company = await companyContext(req.user, requestedCompanyId(req));
  if (!company.whatsappBusinessAccountId || !company.whatsappToken) throw new AppError("يجب إعداد معرف حساب واتساب للأعمال ورمز الوصول للشركة", 400);
  const syncStartedAt = Date.now();
  let response: any;
  try { response = await listMetaWhatsAppTemplates(company.whatsappBusinessAccountId, { whatsappToken: company.whatsappToken }); }
  catch (error) { throw metaError(error); }
  const rows = response.data?.data ?? [];
  for (const item of rows) {
    const status = mapMetaTemplateStatus(item.status) ?? "PENDING";
    const normalizedCategory = String(item.category ?? "").toUpperCase();
    const validCategory = ["MARKETING", "UTILITY", "AUTHENTICATION"].includes(normalizedCategory)
      ? normalizedCategory
      : null;
    const metaTemplateId =
      item.id !== undefined && item.id !== null && String(item.id).trim() !== ""
        ? String(item.id).trim()
        : null;
    await prisma.whatsAppTemplate.upsert({
      where: { companyId_name_language: { companyId: company.id, name: item.name, language: item.language } },
      create: {
        companyId: company.id,
        name: item.name,
        language: item.language,
        category: (validCategory ?? "UTILITY") as any,
        components: item.components ?? [],
        status,
        metaTemplateId,
        rejectedReason: status === "REJECTED" ? (item.rejected_reason ?? null) : null,
        createdById: req.user!.id,
      },
      update: {
        status,
        ...(validCategory ? { category: validCategory as any } : {}),
        metaTemplateId,
        rejectedReason: status === "REJECTED" ? (item.rejected_reason ?? null) : null,
        components: item.components ?? [],
      },
    });
  }
  // Remove templates that no longer exist on Meta. Very recent ones may not be listed there yet.
  const remoteKeys = new Set(rows.map((item: any) => JSON.stringify([item.name, item.language])));
  const localTemplates = await prisma.whatsAppTemplate.findMany({
    where: { companyId: company.id, createdAt: { lt: new Date(syncStartedAt - 10 * 60 * 1000) } },
    select: { id: true, name: true, language: true },
  });
  const staleIds = localTemplates
    .filter((item) => !remoteKeys.has(JSON.stringify([item.name, item.language])))
    .map((item) => item.id);
  if (staleIds.length) {
    await prisma.whatsAppTemplate.deleteMany({ where: { companyId: company.id, id: { in: staleIds } } });
  }
  return successResponse(res, 200, "تمت مزامنة القوالب", { synced: rows.length, removed: staleIds.length });
});

router.put("/templates/:id", authorize(Permissions.MANAGE_TEMPLATES), validate({ params: z.object({ id: z.string().uuid() }), body: editSchema }), async (req, res) => {
  const { template, wabaId, options } = await templateContext(req.user, req.params.id!);
  const input = editSchema.parse(req.body);
  if (!["APPROVED", "REJECTED", "PAUSED"].includes(template.status)) {
    throw new AppError("يمكن تعديل القوالب المعتمدة أو المرفوضة أو المتوقفة مؤقتًا فقط", 400);
  }
  if (template.category === "AUTHENTICATION" || !canEditHere(template.components)) {
    throw new AppError("يحتوي هذا القالب على عناصر لا يمكن تعديلها من هنا. عدّله من WhatsApp Manager ثم قم بالمزامنة", 400);
  }
  const newCategory = input.category && input.category !== template.category ? input.category : undefined;
  if (newCategory && template.status === "APPROVED") throw new AppError("لا يمكن تغيير فئة قالب معتمد", 400);

  const components = metaComponents(input);
  let metaTemplateId: string | null;
  try {
    metaTemplateId = await findMetaTemplateId(template, wabaId, options);
    if (metaTemplateId) await editMetaWhatsAppTemplate(metaTemplateId, { components, ...(newCategory ? { category: newCategory } : {}) }, options);
  } catch (error) { throw metaError(error); }
  if (!metaTemplateId) throw new AppError("القالب لم يعد موجودًا على Meta. قم بمزامنة القوالب", 404);

  // Meta may re-approve at once or review first, so ask. If that fails, block sending until the webhook or a sync.
  const current: any = await getMetaWhatsAppTemplate(metaTemplateId, options).then((response) => response.data, () => null);
  const status = mapMetaTemplateStatus(current?.status) ?? "PENDING";
  const metaCategory = String(current?.category ?? "").toUpperCase();
  const category = ["MARKETING", "UTILITY"].includes(metaCategory) ? metaCategory : newCategory;
  const updated = await prisma.whatsAppTemplate.update({
    where: { id: template.id },
    data: {
      components,
      status,
      metaTemplateId,
      rejectedReason: status === "REJECTED" ? (current?.rejected_reason ?? null) : null,
      ...(category ? { category: category as any } : {}),
    },
  });
  return successResponse(res, 200, status === "APPROVED" ? "تم تعديل القالب" : "تم إرسال التعديل إلى Meta للمراجعة", updated);
});

router.delete("/templates/:id", authorize(Permissions.MANAGE_TEMPLATES), validate({ params: z.object({ id: z.string().uuid() }) }), async (req, res) => {
  const { template, wabaId, options } = await templateContext(req.user, req.params.id!);
  try {
    // Deleting by name alone would remove every language, so the version's own ID is needed.
    const metaTemplateId = await findMetaTemplateId(template, wabaId, options);
    // No match means it is already gone from Meta; only the local row is left to remove.
    if (metaTemplateId) await deleteMetaWhatsAppTemplate(wabaId, template.name, metaTemplateId, options);
  } catch (error) { throw metaError(error); }
  await prisma.whatsAppTemplate.delete({ where: { id: template.id } });
  return successResponse(res, 200, "تم حذف القالب", { id: template.id });
});

router.post("/chats/:chatId/template", authorize(Permissions.READ_WRITE_WHATSAPP), validate({ query: companyIdSchema, params: z.object({ chatId: z.string().uuid() }), body: sendSchema }), async (req, res) => {
  const { templateId, companyId: _companyId, ...params } = sendSchema.parse(req.body);
  let targetCompanyId = requestedCompanyId(req);
  if (!targetCompanyId && req.user?.role?.name === Roles.ADMIN) {
    // ADMIN can reach every chat, so the chat itself says which company is sending.
    const target = await prisma.chat.findUnique({ where: { id: req.params.chatId! }, select: { customer: { select: { companyId: true } } } });
    if (!target) throw new AppError("المحادثة غير موجودة", 404);
    if (!target.customer?.companyId) throw new AppError("لا يمكن إرسال قالب دون شركة مرتبطة بالمحادثة", 400);
    targetCompanyId = target.customer.companyId;
  }
  const company = await companyContext(req.user, targetCompanyId);
  const [chat, template] = await Promise.all([
    prisma.chat.findFirst({ where: { id: req.params.chatId!, customer: { companyId: company.id } }, include: { customer: { select: { companyId: true } } } }),
    prisma.whatsAppTemplate.findFirst({ where: { id: templateId, companyId: company.id } }),
  ]);
  if (!chat) throw new AppError("المحادثة غير موجودة ضمن شركتك", 404);
  if (chat.channel !== "WHATSAPP") throw new AppError("إرسال القوالب متاح لمحادثات واتساب فقط", 400);
  if (!template) throw new AppError("القالب غير موجود ضمن شركتك", 404);
  if (template.status !== "APPROVED") throw new AppError("لا يمكن إرسال قالب لم تتم الموافقة عليه", 400);
  if (!company.phoneNumberId || !company.whatsappToken) throw new AppError("يجب إعداد رقم واتساب ورمز الوصول للشركة", 400);
  const { payload, renderedText } = buildTemplateMessage(template, params);
  const job = await messageQueue.add("send-message", {
    user: req.user, chatId: chat.id, type: "template", templateName: template.name,
    languageCode: template.language, templateComponents: payload.components,
    content: renderedText, renderedTemplateText: renderedText, assignedTo: (chat as any).assignedTo,
  });
  return successResponse(res, 202, "تمت إضافة رسالة القالب إلى قائمة الإرسال", { jobId: job.id });
});

export default router;
