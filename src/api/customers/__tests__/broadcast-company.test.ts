import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const mocks = vi.hoisted(() => ({
  user: {} as any,
  chatFindMany: vi.fn(), companyFind: vi.fn(), templateFindFirst: vi.fn(), addBulk: vi.fn(),
}));

vi.mock("../../../middlewares/protectRoutes.js", () => ({
  protect: (req: any, _res: any, next: any) => { req.user = mocks.user; next(); },
  authorize: () => (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../../../lib/prisma.js", () => ({ prisma: {
  chat: { findMany: mocks.chatFindMany },
  company: { findUnique: mocks.companyFind, findFirst: vi.fn(async () => null) },
  user: { findMany: vi.fn(async () => []) },
  whatsAppTemplate: { findFirst: mocks.templateFindFirst },
} }));
vi.mock("../../../queues/message.queue.js", () => ({ broadcastQueue: { addBulk: mocks.addBulk } }));
vi.mock("../../whatsapp/whats.servises.js", () => ({ getChatMessages: vi.fn() }));
vi.mock("../../notes/note.services.js", () => ({ createNoteForCustomer: vi.fn(), getNotesForCustomer: vi.fn() }));
vi.mock("../../../utils/s3.js", () => ({ uploadToS3: vi.fn() }));

import router from "../customers.routes.js";
const app = express();
app.use(express.json());
app.use("/customers", router);
app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ message: err.message }));

const companyId = "423e4567-e89b-42d3-a456-426614174003";
const templateId = "223e4567-e89b-42d3-a456-426614174001";
const closedChat = { id: "chat-1", assignedTo: null, channel: "WHATSAPP", lastCustomerMessageAt: null };
const send = (body: object, query = "") => request(app).post(`/customers/broadcast${query}`).send({ content: "Hi", ...body });
const customerFilter = () => mocks.chatFindMany.mock.calls[0]![0].where.AND[1].customer;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.user = { id: "admin-1", companyId: null, email: "a@example.com", role: { name: "ADMIN", permissions: ["READ_ALL_CHATS"] } };
  mocks.chatFindMany.mockResolvedValue([closedChat]);
  mocks.companyFind.mockResolvedValue({ id: companyId });
  mocks.templateFindFirst.mockResolvedValue({ name: "promo", language: "ar", components: [{ type: "BODY", text: "Hi" }] });
});

describe("customers broadcast company", () => {
  it.each([["body", { companyId }, ""], ["query", {}, `?companyId=${companyId}`]])("limits ADMIN to the company in the %s", async (_where, body, query) => {
    const response = await send({ templateId, ...body }, query);
    expect(response.status).toBe(200);
    expect(customerFilter()).toEqual({ companyId });
    expect(mocks.templateFindFirst.mock.calls[0]![0].where.companyId).toBe(companyId);
    expect(mocks.addBulk).toHaveBeenCalledTimes(1);
  });

  it("requires a company from ADMIN when a template is needed", async () => {
    const response = await send({ templateId });
    expect(response.status).toBe(400);
    expect(response.body.message).toContain("companyId");
    expect(mocks.addBulk).not.toHaveBeenCalled();
  });

  it("still allows a dry run, and open chats, without a company", async () => {
    const preview = await send({ dryRun: true });
    expect(preview.body.data).toMatchObject({ total: 1, needsTemplate: 1 });
    expect(mocks.addBulk).not.toHaveBeenCalled();
    mocks.chatFindMany.mockResolvedValue([{ ...closedChat, lastCustomerMessageAt: new Date() }]);
    expect((await send({})).status).toBe(200);
    expect(mocks.addBulk).toHaveBeenCalledTimes(1);
  });

  it("returns 404 for an unknown company", async () => {
    mocks.companyFind.mockResolvedValue(null);
    expect((await send({ templateId, companyId })).status).toBe(404);
    expect(mocks.addBulk).not.toHaveBeenCalled();
  });

  it("refuses a manager who names another company", async () => {
    mocks.user = { ...mocks.user, companyId: "company-1", role: { name: "MANAGER", permissions: ["READ_ALL_CHATS"] } };
    expect((await send({ templateId, companyId })).status).toBe(403);
    expect(mocks.chatFindMany).not.toHaveBeenCalled();
    expect(mocks.addBulk).not.toHaveBeenCalled();
  });
});
