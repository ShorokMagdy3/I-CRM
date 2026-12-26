import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const mocks = vi.hoisted(() => ({
  user: { id: "user-1", companyId: "company-1", role: { name: "MANAGER", permissions: ["MANAGE_TEMPLATES", "READ_WRITE_WHATSAPP"] } } as { id: string; companyId: string | null; role: { name: string; permissions: string[] } },
  company: { id: "company-1", whatsappBusinessAccountId: "waba-1", phoneNumberId: "phone-id-1", whatsappToken: "secret" },
  template: { id: "template-1", companyId: "company-1", name: "order_update", language: "en", category: "UTILITY", status: "APPROVED", components: [{ type: "BODY", text: "Hello {{1}}" }] },
  createMeta: vi.fn(), editMeta: vi.fn(), getMeta: vi.fn(), templateUpdate: vi.fn(), deleteMeta: vi.fn(), listMeta: vi.fn(),
  companyFind: vi.fn(), templateCreate: vi.fn(), templateFind: vi.fn(), templateFindFirst: vi.fn(), templateDelete: vi.fn(), templateUpsert: vi.fn(), templateDeleteMany: vi.fn(),
  chatFind: vi.fn(), chatFindUnique: vi.fn(), queueAdd: vi.fn(),
}));

vi.mock("../../../middlewares/protectRoutes.js", () => ({ protect: (req: any, _res: any, next: any) => { req.user = mocks.user; next(); }, authorize: (...needed: string[]) => (req: any, res: any, next: any) => needed.every((p) => req.user.role.permissions.includes(p)) ? next() : res.status(403).json({}) }));
vi.mock("../../customers/customers.routes.js", () => ({ getUserCompanyId: vi.fn(async () => mocks.user.companyId) }));
vi.mock("../../../lib/prisma.js", () => ({ prisma: {
  company: { findUnique: mocks.companyFind },
  whatsAppTemplate: { create: mocks.templateCreate, update: mocks.templateUpdate, findMany: mocks.templateFind, findFirst: mocks.templateFindFirst, delete: mocks.templateDelete, upsert: mocks.templateUpsert, deleteMany: mocks.templateDeleteMany },
  chat: { findFirst: mocks.chatFind, findUnique: mocks.chatFindUnique },
} }));
vi.mock("../../../queues/message.queue.js", () => ({ messageQueue: { add: mocks.queueAdd } }));
vi.mock("../../../utils/whatsapp.js", () => ({ createMetaWhatsAppTemplate: mocks.createMeta, editMetaWhatsAppTemplate: mocks.editMeta, getMetaWhatsAppTemplate: mocks.getMeta, deleteMetaWhatsAppTemplate: mocks.deleteMeta, listMetaWhatsAppTemplates: mocks.listMeta }));

import router from "../whatsapp-template.routes.js";
const app = express();
app.use(express.json());
app.use("/whatsapp", router);
app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ message: err.message }));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.user.companyId = "company-1";
  mocks.user.role.name = "MANAGER";
  mocks.user.role.permissions = ["MANAGE_TEMPLATES", "READ_WRITE_WHATSAPP"];
  mocks.templateFind.mockResolvedValue([mocks.template]);
  mocks.companyFind.mockResolvedValue(mocks.company);
  mocks.createMeta.mockResolvedValue({ data: { id: "meta-1" } });
  mocks.templateCreate.mockImplementation(async ({ data }: any) => ({ ...mocks.template, ...data }));
  mocks.templateFindFirst.mockResolvedValue(mocks.template);
  mocks.chatFind.mockResolvedValue({ id: "chat-1", assignedTo: "user-1", channel: "WHATSAPP", customer: { companyId: "company-1" } });
  mocks.queueAdd.mockResolvedValue({ id: "job-1" });
});

describe("WhatsApp templates", () => {
  it("creates a pending Meta template with body examples", async () => {
    const response = await request(app).post("/whatsapp/templates").send({
      name: "order_update", language: "en", category: "UTILITY",
      body: { text: "Hello {{1}}", examples: [["Sara"]] },
    });
    expect(response.status).toBe(201);
    expect(mocks.createMeta).toHaveBeenCalledWith("waba-1", expect.objectContaining({ name: "order_update", components: expect.arrayContaining([expect.objectContaining({ type: "BODY", example: { body_text: [["Sara"]] } })]) }), { whatsappToken: "secret" });
    expect(mocks.templateCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "PENDING", metaTemplateId: "meta-1", companyId: "company-1" }) }));
  });

  it("queues sending only for an approved template in the actor company", async () => {
    const response = await request(app).post("/whatsapp/chats/123e4567-e89b-12d3-a456-426614174000/template").send({ templateId: "223e4567-e89b-12d3-a456-426614174001", variables: ["Sara"] });
    expect(response.status).toBe(202);
    expect(mocks.templateFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: "223e4567-e89b-12d3-a456-426614174001", companyId: "company-1" }) }));
    expect(mocks.queueAdd).toHaveBeenCalledWith("send-message", expect.objectContaining({ type: "template", renderedTemplateText: "Hello Sara" }));
  });

  it("rejects unapproved or cross-company templates", async () => {
    mocks.templateFindFirst.mockResolvedValueOnce({ ...mocks.template, status: "PENDING" });
    const notApproved = await request(app).post("/whatsapp/chats/123e4567-e89b-12d3-a456-426614174000/template").send({ templateId: "223e4567-e89b-12d3-a456-426614174001", variables: ["Sara"] });
    expect(notApproved.status).toBe(400);
    mocks.templateFindFirst.mockResolvedValueOnce(null);
    const isolated = await request(app).post("/whatsapp/chats/123e4567-e89b-12d3-a456-426614174000/template").send({ templateId: "323e4567-e89b-12d3-a456-426614174002", variables: ["Sara"] });
    expect(isolated.status).toBe(404);
    expect(mocks.queueAdd).not.toHaveBeenCalled();
  });

  describe("creating", () => {
    const create = (extra: object) => request(app).post("/whatsapp/templates").send({
      name: "promo", language: "ar", category: "MARKETING", body: { text: "Hi" }, ...extra,
    });
    const url = (extra: object) => ({ buttons: [{ type: "URL", text: "Open", url: "https://x.com/{{1}}", ...extra }] });

    it("sends header and URL examples in Meta's format", async () => {
      expect((await create({ header: "Order {{1}}", headerExample: "42", ...url({ example: "abc" }) })).status).toBe(201);
      expect(mocks.createMeta.mock.calls[0]![1].components).toEqual([
        { type: "HEADER", format: "TEXT", text: "Order {{1}}", example: { header_text: ["42"] } },
        { type: "BODY", text: "Hi" },
        { type: "BUTTONS", buttons: [{ type: "URL", text: "Open", url: "https://x.com/{{1}}", example: ["abc"] }] },
      ]);
    });

    it.each([
      ["a header over 60 characters", { header: "x".repeat(61) }],
      ["a header variable without an example", { header: "Order {{1}}" }],
      ["a URL variable without an example", url({})],
      ["a URL variable in the middle", url({ url: "https://x.com/{{1}}/a", example: "b" })],
      ["a named variable", { body: { text: "Hi {{name}}" } }],
      ["a footer variable", { footer: "{{1}}" }],
      ["the AUTHENTICATION category", { category: "AUTHENTICATION" }],
    ])("rejects %s before calling Meta", async (_label, extra) => {
      expect((await create(extra)).status).toBeGreaterThanOrEqual(400);
      expect(mocks.createMeta).not.toHaveBeenCalled();
    });

    it("does not pass Meta's 401 on as our own", async () => {
      mocks.createMeta.mockRejectedValueOnce({ response: { status: 401, data: { error: { message: "token expired" } } } });
      const response = await create({});
      expect(response.status).toBe(502);
      expect(response.body.message).toContain("token expired");
    });
  });

  it("sync saves the rejection reason and removes templates that are gone from Meta", async () => {
    mocks.listMeta.mockResolvedValue({ data: { data: [{ id: "1", name: "kept", language: "ar", status: "REJECTED", category: "UTILITY", rejected_reason: "SCAM" }] } });
    mocks.templateFind.mockResolvedValue([{ id: "a", name: "kept", language: "ar" }, { id: "b", name: "kept", language: "en" }]);
    const response = await request(app).post("/whatsapp/templates/sync");
    expect(response.body.data).toEqual({ synced: 1, removed: 1 });
    expect(mocks.templateUpsert).toHaveBeenCalledWith(expect.objectContaining({ update: expect.objectContaining({ status: "REJECTED", rejectedReason: "SCAM" }) }));
    expect(mocks.templateDeleteMany).toHaveBeenCalledWith({ where: { companyId: "company-1", id: { in: ["b"] } } });
  });

  it("sync removes nothing when Meta cannot be reached", async () => {
    mocks.listMeta.mockRejectedValue(new Error("down"));
    expect((await request(app).post("/whatsapp/templates/sync")).status).toBe(502);
    expect(mocks.templateDeleteMany).not.toHaveBeenCalled();
  });

  describe("deleting", () => {
    const remove = () => request(app).delete("/whatsapp/templates/223e4567-e89b-12d3-a456-426614174001");

    it("deletes only the chosen language on Meta", async () => {
      mocks.templateFindFirst.mockResolvedValue({ ...mocks.template, metaTemplateId: "meta-en" });
      expect((await remove()).status).toBe(200);
      expect(mocks.deleteMeta).toHaveBeenCalledWith("waba-1", "order_update", "meta-en", { whatsappToken: "secret" });
      expect(mocks.listMeta).not.toHaveBeenCalled();
      expect(mocks.templateDelete).toHaveBeenCalledWith({ where: { id: "template-1" } });
    });

    it("looks up the Meta ID by name and language when it is not stored", async () => {
      mocks.templateFindFirst.mockResolvedValue({ ...mocks.template, metaTemplateId: null });
      mocks.listMeta.mockResolvedValue({ data: { data: [{ id: "meta-ar", name: "order_update", language: "ar" }, { id: "meta-en", name: "order_update", language: "en" }] } });
      expect((await remove()).status).toBe(200);
      expect(mocks.deleteMeta).toHaveBeenCalledWith("waba-1", "order_update", "meta-en", { whatsappToken: "secret" });
    });

    it("never deletes by name alone when Meta has no such version", async () => {
      mocks.templateFindFirst.mockResolvedValue({ ...mocks.template, metaTemplateId: null });
      mocks.listMeta.mockResolvedValue({ data: { data: [{ id: "meta-ar", name: "order_update", language: "ar" }] } });
      expect((await remove()).status).toBe(200);
      expect(mocks.deleteMeta).not.toHaveBeenCalled();
      expect(mocks.templateDelete).toHaveBeenCalled();
    });

    it("keeps the local row when Meta refuses the delete", async () => {
      mocks.templateFindFirst.mockResolvedValue({ ...mocks.template, metaTemplateId: "meta-en" });
      mocks.deleteMeta.mockRejectedValueOnce({ response: { status: 400, data: { error: { message: "nope" } } } });
      expect((await remove()).status).toBe(400);
      expect(mocks.templateDelete).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["a recently deleted name", { error_subcode: 2388023, message: "Invalid parameter" }, "30 يوم"],
    ["a recently deleted name without a subcode", { message: "Invalid parameter", error_user_msg: "New English content can't be added while the existing English content is being deleted." }, "30 يوم"],
    ["a name that is already used", { error_subcode: 2388024, message: "Invalid parameter" }, "بنفس الاسم واللغة"],
    ["any other reason, using Meta's detailed text", { message: "Invalid parameter", error_user_msg: "Too many emojis" }, "Too many emojis"],
  ])("explains %s", async (_label, error, expected) => {
    mocks.createMeta.mockRejectedValueOnce({ response: { status: 400, data: { error } } });
    const response = await request(app).post("/whatsapp/templates").send({ name: "promo", language: "en", category: "MARKETING", body: { text: "Hi" } });
    expect(response.status).toBe(400);
    expect(response.body.message).toContain(expected);
    expect(mocks.templateCreate).not.toHaveBeenCalled();
  });

  describe("editing", () => {
    const id = "223e4567-e89b-12d3-a456-426614174001";
    const edit = (extra: object = {}) => request(app).put(`/whatsapp/templates/${id}`).send({ body: { text: "New text" }, ...extra });
    const stored = (extra: object) => mocks.templateFindFirst.mockResolvedValue({ ...mocks.template, metaTemplateId: "meta-en", ...extra });

    beforeEach(() => {
      stored({});
      mocks.editMeta.mockResolvedValue({ data: { success: true } });
      mocks.getMeta.mockResolvedValue({ data: { status: "APPROVED", category: "UTILITY" } });
      mocks.templateUpdate.mockImplementation(async ({ data }: any) => ({ ...mocks.template, ...data }));
    });

    it("replaces the content on Meta and saves the status Meta reports", async () => {
      const components = [{ type: "BODY", text: "New text" }, { type: "FOOTER", text: "Bye" }];
      const response = await edit({ footer: "Bye", category: "UTILITY" });
      expect(response.status).toBe(200);
      expect(mocks.editMeta).toHaveBeenCalledWith("meta-en", { components }, { whatsappToken: "secret" });
      expect(mocks.templateUpdate).toHaveBeenCalledWith({ where: { id: "template-1" }, data: expect.objectContaining({ components, status: "APPROVED", rejectedReason: null }) });
    });

    it("blocks sending when the new status cannot be read", async () => {
      mocks.getMeta.mockRejectedValue(new Error("down"));
      expect((await edit()).body.data.status).toBe("PENDING");
    });

    it("can change the category of a rejected template only", async () => {
      expect((await edit({ category: "MARKETING" })).status).toBe(400);
      expect(mocks.editMeta).not.toHaveBeenCalled();
      stored({ status: "REJECTED" });
      mocks.getMeta.mockResolvedValue({ data: { status: "PENDING", category: "MARKETING" } });
      expect((await edit({ category: "MARKETING" })).body.data).toMatchObject({ status: "PENDING", category: "MARKETING" });
      expect(mocks.editMeta.mock.calls[0]![1].category).toBe("MARKETING");
    });

    it.each([
      ["a pending template", { status: "PENDING" }, {}],
      ["a disabled template", { status: "DISABLED" }, {}],
      ["an AUTHENTICATION template", { category: "AUTHENTICATION" }, {}],
      ["a media header, which would be lost", { components: [{ type: "HEADER", format: "IMAGE" }, { type: "BODY", text: "Hi" }] }, {}],
      ["a copy-code button, which would be lost", { components: [{ type: "BODY", text: "Hi" }, { type: "BUTTONS", buttons: [{ type: "COPY_CODE" }] }] }, {}],
      ["named variables", { components: [{ type: "BODY", text: "Hi {{first_name}}" }] }, {}],
      ["a new name", {}, { name: "other" }],
      ["a new language", {}, { language: "ar" }],
      ["a variable without an example", {}, { body: { text: "Hi {{1}}" } }],
    ])("refuses %s", async (_label, template, body) => {
      stored(template);
      expect((await edit(body)).status).toBe(400);
      expect(mocks.editMeta).not.toHaveBeenCalled();
      expect(mocks.templateUpdate).not.toHaveBeenCalled();
    });

    it("keeps the local template when Meta refuses the edit", async () => {
      mocks.editMeta.mockRejectedValue({ response: { status: 400, data: { error: { error_subcode: 2388039, message: "x" } } } });
      const response = await edit();
      expect(response.status).toBe(400);
      expect(response.body.message).toContain("لا يمكن تعديل القالب الآن");
      expect(mocks.templateUpdate).not.toHaveBeenCalled();
    });

    it("returns 404 when the template is gone from Meta", async () => {
      stored({ metaTemplateId: null });
      mocks.listMeta.mockResolvedValue({ data: { data: [] } });
      expect((await edit()).status).toBe(404);
    });

    it("needs MANAGE_TEMPLATES, and a manager stays inside their company", async () => {
      await edit();
      expect(mocks.templateFindFirst).toHaveBeenCalledWith({ where: { id, companyId: "company-1" } });
      mocks.user.role.permissions = ["READ_WRITE_WHATSAPP"];
      expect((await edit()).status).toBe(403);
    });
  });

  describe("choosing the company", () => {
    const companyId = "423e4567-e89b-42d3-a456-426614174003";
    const id = "223e4567-e89b-12d3-a456-426614174001";
    const newTemplate = { name: "promo", language: "ar", category: "MARKETING", body: { text: "Hi" } };
    const calls = {
      create: (query = "", body: object = {}) => request(app).post(`/whatsapp/templates${query}`).send({ ...newTemplate, ...body }),
      list: (query = "") => request(app).get(`/whatsapp/templates${query}`),
      sync: (query = "", body?: object) => request(app).post(`/whatsapp/templates/sync${query}`).send(body),
    };
    const send = (query = "", body: object = {}) => request(app).post(`/whatsapp/chats/${id}/template${query}`).send({ templateId: id, variables: ["Sara"], ...body });
    const names = ["create", "list", "sync"] as const;
    const bodyNames = ["create", "sync"] as const;

    beforeEach(() => {
      mocks.user.companyId = null;
      mocks.user.role.name = "ADMIN";
      mocks.companyFind.mockImplementation(async ({ where }: any) => ({ ...mocks.company, id: where.id }));
      mocks.listMeta.mockResolvedValue({ data: { data: [] } });
      mocks.deleteMeta.mockResolvedValue({ data: {} });
    });

    it.each(names)("ADMIN can %s with companyId in the query", async (name) => {
      expect((await calls[name](`?companyId=${companyId}`)).status).toBeLessThan(300);
      expect(mocks.companyFind).toHaveBeenCalledWith(expect.objectContaining({ where: { id: companyId } }));
    });

    it.each(bodyNames)("ADMIN can %s with companyId in the body", async (name) => {
      expect((await calls[name]("", { companyId })).status).toBeLessThan(300);
      expect(mocks.companyFind).toHaveBeenCalledWith(expect.objectContaining({ where: { id: companyId } }));
    });

    it.each(names)("ADMIN must name a company to %s", async (name) => {
      const response = await calls[name]();
      expect(response.status).toBe(400);
      expect(response.body.message).toContain("companyId");
    });

    it("rejects an unknown or malformed companyId", async () => {
      expect((await calls.list("?companyId=abc")).status).toBe(400);
      mocks.companyFind.mockResolvedValue(null);
      expect((await calls.list(`?companyId=${companyId}`)).status).toBe(404);
    });

    it("saves the template for the chosen company without sending companyId to Meta", async () => {
      await calls.create("", { companyId });
      expect(mocks.templateCreate.mock.calls[0]![0].data.companyId).toBe(companyId);
      expect(JSON.stringify(mocks.createMeta.mock.calls[0])).not.toContain(companyId);
    });

    it("ADMIN deletes by template id alone, using the template's company", async () => {
      mocks.templateFindFirst.mockResolvedValue({ ...mocks.template, companyId, metaTemplateId: "meta-en" });
      expect((await request(app).delete(`/whatsapp/templates/${id}`)).status).toBe(200);
      expect(mocks.companyFind).toHaveBeenCalledWith(expect.objectContaining({ where: { id: companyId } }));
      expect(mocks.deleteMeta).toHaveBeenCalledTimes(1);
    });

    it("a manager can only delete their own company's template, whatever companyId they send", async () => {
      mocks.user.role.name = "MANAGER";
      mocks.user.companyId = "company-1";
      mocks.templateFindFirst.mockResolvedValue(null);
      expect((await request(app).delete(`/whatsapp/templates/${id}?companyId=${companyId}`)).status).toBe(404);
      expect(mocks.templateFindFirst).toHaveBeenCalledWith({ where: { id, companyId: "company-1" } });
      expect(mocks.deleteMeta).not.toHaveBeenCalled();
    });

    it("ADMIN sends with the chat's company when companyId is missing", async () => {
      mocks.chatFindUnique.mockResolvedValue({ customer: { companyId } });
      expect((await send()).status).toBe(202);
      expect(mocks.templateFindFirst).toHaveBeenCalledWith({ where: { id, companyId } });
      mocks.templateFindFirst.mockResolvedValue(null);
      expect((await send()).status).toBe(404);
    });

    it("ADMIN sending with companyId is limited to that company's chats", async () => {
      mocks.chatFind.mockResolvedValue(null);
      expect((await send("", { companyId })).status).toBe(404);
      expect(mocks.chatFind).toHaveBeenCalledWith(expect.objectContaining({ where: { id, customer: { companyId } } }));
      expect(mocks.queueAdd).not.toHaveBeenCalled();
    });

    it.each([["company-1"], [null]])("refuses a non-admin of company %s who names another company", async (own) => {
      mocks.user.role.name = "MANAGER";
      mocks.user.companyId = own;
      for (const name of names) expect((await calls[name](`?companyId=${companyId}`)).status).toBe(403);
      for (const name of bodyNames) expect((await calls[name]("", { companyId })).status).toBe(403);
      expect((await send("", { companyId })).status).toBe(403);
      for (const fn of [mocks.createMeta, mocks.listMeta, mocks.deleteMeta, mocks.queueAdd, mocks.templateFind]) expect(fn).not.toHaveBeenCalled();
    });
  });

  describe("permissions", () => {
    const id = "223e4567-e89b-12d3-a456-426614174001";

    it("lets an agent list and send but not create, sync or delete", async () => {
      mocks.user.role.permissions = ["READ_WRITE_WHATSAPP"];
      expect((await request(app).get("/whatsapp/templates")).status).toBe(200);
      expect((await request(app).post(`/whatsapp/chats/${id}/template`).send({ templateId: id, variables: ["Sara"] })).status).toBe(202);
      expect((await request(app).post("/whatsapp/templates").send({})).status).toBe(403);
      expect((await request(app).post("/whatsapp/templates/sync")).status).toBe(403);
      expect((await request(app).delete(`/whatsapp/templates/${id}`)).status).toBe(403);
      expect(mocks.deleteMeta).not.toHaveBeenCalled();
    });

    it("rejects a user with no template-related permission", async () => {
      mocks.user.role.permissions = ["READ_WHATSAPP"];
      expect((await request(app).get("/whatsapp/templates")).status).toBe(403);
      expect((await request(app).post(`/whatsapp/chats/${id}/template`).send({ templateId: id })).status).toBe(403);
    });
  });
});
