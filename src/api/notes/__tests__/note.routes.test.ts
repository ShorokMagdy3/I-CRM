import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";

let mockCurrentUser: any = {
  id: "sales-user-1",
  name: "Sales Rep",
  companyId: "company-1",
  teamId: "team-1",
  role: {
    name: "USER",
    permissions: ["READ_DEALS", "READ_CUSTOMERS"],
  },
};

vi.mock("../../../middlewares/protectRoutes.js", () => ({
  protect: (req: any, _res: any, next: any) => {
    req.user = mockCurrentUser;
    next();
  },
  authorize: () => (_req: any, _res: any, next: any) => next(),
  restrictTo: () => (_req: any, _res: any, next: any) => next(),
}));

vi.mock("../../../socket.js", () => ({
  io: {
    to: vi.fn().mockReturnValue({
      emit: vi.fn(),
    }),
  },
}));

vi.mock("../../../queues/message.queue.js", () => ({
  broadcastQueue: { add: vi.fn() },
  messageQueue: { add: vi.fn() },
}));

vi.mock("../../../utils/s3.js", () => ({
  uploadToS3: vi.fn(async (_b: Buffer, name: string) => `https://cdn.test/${name}`),
}));

vi.mock("../../../utils/convertFile.js", () => ({
  convertVoiceBuffer: vi.fn(async () => Buffer.from("ogg-data")),
  convertImageBuffer: vi.fn(),
}));

import noteRoutes from "../note.routes.js";
import dealRoutes from "../../deals/deal.routes.js";
import customerRoutes from "../../customers/customers.routes.js";
import errorHandler from "../../../middlewares/errorHandler.js";
import { prisma } from "../../../lib/prisma.js";
import { uploadToS3 } from "../../../utils/s3.js";

const app = express();
app.use(express.json());
app.use("/api/notes", noteRoutes);
app.use("/api/deals", dealRoutes);
app.use("/api/customers", customerRoutes);
app.use(errorHandler);

const DEAL_ID = "11111111-1111-4111-8111-111111111111";
const CUSTOMER_ID = "22222222-2222-4222-8222-222222222222";
const NOTE_ID = "33333333-3333-4333-8333-333333333333";

describe("Customer & Deal Notes API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCurrentUser = {
      id: "sales-user-1",
      name: "Sales Rep",
      companyId: "company-1",
      teamId: "team-1",
      role: {
        name: "USER",
        permissions: ["READ_DEALS", "READ_CUSTOMERS"],
      },
    };
  });

  it("POST /api/deals/:id/notes — creates a PRIVATE note by default for assigned employee", async () => {
    vi.spyOn(prisma.deal, "findUnique").mockResolvedValueOnce({
      id: DEAL_ID,
      customerId: CUSTOMER_ID,
      companyId: "company-1",
      teamId: "team-1",
      assignedToId: "sales-user-1",
      customer: { companyId: "company-1" },
    } as any);

    const createSpy = vi.spyOn(prisma.customerNote, "create").mockResolvedValueOnce({
      id: NOTE_ID,
      companyId: "company-1",
      customerId: CUSTOMER_ID,
      dealId: DEAL_ID,
      authorId: "sales-user-1",
      content: "العميل بيفضل التواصل بعد الساعة 6 مساءً",
      isPinned: false,
      visibility: "PRIVATE",
      createdAt: new Date(),
      updatedAt: new Date(),
      author: { id: "sales-user-1", name: "Sales Rep", email: "s@test.com", profileImageUrl: null },
      deal: { id: DEAL_ID, title: "رحلة دبي", status: "IN_PROGRESS" },
    } as any);

    const res = await request(app)
      .post(`/api/deals/${DEAL_ID}/notes`)
      .send({ content: "العميل بيفضل التواصل بعد الساعة 6 مساءً" });

    expect(res.status).toBe(201);
    expect(res.body.data.visibility).toBe("PRIVATE");
    expect(res.body.data.isPinned).toBe(false);
    expect(res.body.data.isOwner).toBe(true);
    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          companyId: "company-1",
          customerId: CUSTOMER_ID,
          dealId: DEAL_ID,
          authorId: "sales-user-1",
          visibility: "PRIVATE",
          isPinned: false,
        }),
      }),
    );
  });

  it("POST /api/deals/:id/notes — returns 403 when deal is not assigned to the employee", async () => {
    vi.spyOn(prisma.deal, "findUnique").mockResolvedValueOnce({
      id: DEAL_ID,
      customerId: CUSTOMER_ID,
      companyId: "company-1",
      teamId: "team-1",
      assignedToId: "other-sales-user",
      customer: { companyId: "company-1" },
    } as any);

    const res = await request(app)
      .post(`/api/deals/${DEAL_ID}/notes`)
      .send({ content: "ملاحظة غير مصرح بها" });

    expect(res.status).toBe(403);
  });

  it("GET /api/deals/:id/notes — enforces visibility (own PRIVATE + all SHARED) and supports includeCustomerNotes", async () => {
    vi.spyOn(prisma.deal, "findUnique").mockResolvedValueOnce({
      id: DEAL_ID,
      customerId: CUSTOMER_ID,
      companyId: "company-1",
      teamId: "team-1",
      assignedToId: "sales-user-1",
    } as any);

    const findManySpy = vi.spyOn(prisma.customerNote, "findMany").mockResolvedValueOnce([
      {
        id: NOTE_ID,
        companyId: "company-1",
        customerId: CUSTOMER_ID,
        dealId: DEAL_ID,
        authorId: "sales-user-1",
        content: "ملاحظة مثبتة",
        isPinned: true,
        visibility: "PRIVATE",
        createdAt: new Date(),
        updatedAt: new Date(),
        author: { id: "sales-user-1", name: "Sales Rep", email: "s@test.com", profileImageUrl: null },
        deal: { id: DEAL_ID, title: "رحلة دبي", status: "IN_PROGRESS" },
      },
      {
        id: "44444444-4444-4444-8444-444444444444",
        companyId: "company-1",
        customerId: CUSTOMER_ID,
        dealId: null,
        authorId: "other-user",
        content: "ملاحظة عامة مشتركة",
        isPinned: false,
        visibility: "SHARED",
        createdAt: new Date(),
        updatedAt: new Date(),
        author: { id: "other-user", name: "Colleague", email: "c@test.com", profileImageUrl: null },
        deal: null,
      },
    ] as any);
    vi.spyOn(prisma.customerNote, "count").mockResolvedValueOnce(2);

    const res = await request(app).get(
      `/api/deals/${DEAL_ID}/notes?includeCustomerNotes=true`,
    );

    expect(res.status).toBe(200);
    expect(res.body.data.notes).toHaveLength(2);
    expect(res.body.data.notes[0].isOwner).toBe(true);
    expect(res.body.data.notes[1].isOwner).toBe(false);
    expect(findManySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: [{ isPinned: "desc" }, { createdAt: "desc" }],
        where: {
          AND: expect.arrayContaining([
            { customerId: CUSTOMER_ID },
            { OR: [{ authorId: "sales-user-1" }, { visibility: "SHARED" }] },
          ]),
        },
      }),
    );
  });

  it("POST /api/customers/:id/notes — creates a SHARED pinned general note on customer", async () => {
    vi.spyOn(prisma.customer, "findUnique").mockResolvedValueOnce({
      id: CUSTOMER_ID,
      companyId: "company-1",
    } as any);
    vi.spyOn(prisma.deal, "findFirst").mockResolvedValueOnce({ id: DEAL_ID } as any);
    vi.spyOn(prisma.chat, "findFirst").mockResolvedValueOnce(null);

    vi.spyOn(prisma.customerNote, "create").mockResolvedValueOnce({
      id: NOTE_ID,
      companyId: "company-1",
      customerId: CUSTOMER_ID,
      dealId: null,
      authorId: "sales-user-1",
      content: "عميل VIP دائم",
      isPinned: true,
      visibility: "SHARED",
      createdAt: new Date(),
      updatedAt: new Date(),
      author: { id: "sales-user-1", name: "Sales Rep", email: "s@test.com", profileImageUrl: null },
      deal: null,
    } as any);

    const res = await request(app)
      .post(`/api/customers/${CUSTOMER_ID}/notes`)
      .send({ content: "عميل VIP دائم", visibility: "SHARED", isPinned: true });

    expect(res.status).toBe(201);
    expect(res.body.data.visibility).toBe("SHARED");
    expect(res.body.data.isPinned).toBe(true);
    expect(res.body.data.dealId).toBeNull();
  });

  it("PATCH /api/notes/:id — allows author to edit content and visibility, blocks others", async () => {
    vi.spyOn(prisma.customerNote, "findUnique").mockResolvedValueOnce({
      id: NOTE_ID,
      authorId: "sales-user-1",
      content: "ملاحظة",
      attachments: [],
    } as any);
    vi.spyOn(prisma.customerNote, "update").mockResolvedValueOnce({
      id: NOTE_ID,
      companyId: "company-1",
      customerId: CUSTOMER_ID,
      dealId: DEAL_ID,
      authorId: "sales-user-1",
      content: "ملاحظة معدلة",
      isPinned: false,
      visibility: "SHARED",
      createdAt: new Date(),
      updatedAt: new Date(),
      author: { id: "sales-user-1", name: "Sales Rep", email: "s@test.com", profileImageUrl: null },
      deal: { id: DEAL_ID, title: "رحلة دبي", status: "IN_PROGRESS" },
    } as any);

    const okRes = await request(app)
      .patch(`/api/notes/${NOTE_ID}`)
      .send({ content: "ملاحظة معدلة", visibility: "SHARED" });
    expect(okRes.status).toBe(200);
    expect(okRes.body.data.visibility).toBe("SHARED");

    vi.spyOn(prisma.customerNote, "findUnique").mockResolvedValueOnce({
      id: NOTE_ID,
      authorId: "someone-else",
    } as any);
    const forbiddenRes = await request(app)
      .patch(`/api/notes/${NOTE_ID}`)
      .send({ content: "محاولة تعديل" });
    expect(forbiddenRes.status).toBe(403);
  });

  it("PATCH /api/notes/:id/pin — toggles isPinned for author", async () => {
    vi.spyOn(prisma.customerNote, "findUnique").mockResolvedValueOnce({
      id: NOTE_ID,
      authorId: "sales-user-1",
      isPinned: false,
    } as any);
    vi.spyOn(prisma.customerNote, "update").mockResolvedValueOnce({
      id: NOTE_ID,
      companyId: "company-1",
      customerId: CUSTOMER_ID,
      dealId: DEAL_ID,
      authorId: "sales-user-1",
      content: "ملاحظة",
      isPinned: true,
      visibility: "PRIVATE",
      createdAt: new Date(),
      updatedAt: new Date(),
      author: { id: "sales-user-1", name: "Sales Rep", email: "s@test.com", profileImageUrl: null },
      deal: null,
    } as any);

    const res = await request(app).patch(`/api/notes/${NOTE_ID}/pin`).send({});
    expect(res.status).toBe(200);
    expect(res.body.data.isPinned).toBe(true);
  });

  const ownDeal = {
    id: DEAL_ID,
    customerId: CUSTOMER_ID,
    companyId: "company-1",
    teamId: "team-1",
    assignedToId: "sales-user-1",
    customer: { companyId: "company-1" },
  } as any;

  it("POST /api/deals/:id/notes — stores image, voice and document without text", async () => {
    vi.spyOn(prisma.deal, "findUnique").mockResolvedValueOnce(ownDeal);
    const createSpy = vi
      .spyOn(prisma.customerNote, "create")
      .mockResolvedValueOnce({ id: NOTE_ID, authorId: "sales-user-1" } as any);

    const res = await request(app)
      .post(`/api/deals/${DEAL_ID}/notes`)
      .field("visibility", "SHARED")
      .field("isPinned", "false")
      .attach("files", Buffer.from("img"), { filename: "a.png", contentType: "image/png" })
      .attach("files", Buffer.from("rec"), { filename: "voice.webm", contentType: "audio/webm;codecs=opus" })
      .attach("files", Buffer.from("pdf"), { filename: "عقد.pdf", contentType: "application/pdf" });

    expect(res.status).toBe(201);
    const data = createSpy.mock.calls[0]![0].data as any;
    expect(data).toMatchObject({ content: "", visibility: "SHARED", isPinned: false });
    expect(data.attachments.create).toMatchObject([
      { type: "IMAGE", fileName: "a.png", mimeType: "image/png", position: 0 },
      { type: "AUDIO", fileName: "voice.ogg", mimeType: "audio/ogg", size: 8, position: 1 },
      { type: "DOCUMENT", fileName: "عقد.pdf", mimeType: "application/pdf", position: 2 },
    ]);
    expect(data.attachments.create[2].url).toMatch(/note-[0-9a-f-]+\.pdf$/);
  });

  it("POST /api/customers/:id/notes — accepts an attachment", async () => {
    vi.spyOn(prisma.customer, "findUnique").mockResolvedValueOnce({ id: CUSTOMER_ID, companyId: "company-1" } as any);
    vi.spyOn(prisma.deal, "findFirst").mockResolvedValueOnce({ id: DEAL_ID } as any);
    vi.spyOn(prisma.chat, "findFirst").mockResolvedValueOnce(null);
    const createSpy = vi
      .spyOn(prisma.customerNote, "create")
      .mockResolvedValueOnce({ id: NOTE_ID, authorId: "sales-user-1" } as any);

    const res = await request(app)
      .post(`/api/customers/${CUSTOMER_ID}/notes`)
      .field("content", "صورة الباسبور")
      .attach("files", Buffer.from("img"), { filename: "p.jpg", contentType: "image/jpeg" });

    expect(res.status).toBe(201);
    expect((createSpy.mock.calls[0]![0].data as any).attachments.create).toHaveLength(1);
  });

  it("rejects empty notes, oversized files, and does not store files without access", async () => {
    expect((await request(app).post(`/api/deals/${DEAL_ID}/notes`).send({ content: " " })).status).toBe(400);

    const big = await request(app)
      .post(`/api/deals/${DEAL_ID}/notes`)
      .attach("files", Buffer.alloc(20 * 1024 * 1024 + 1), { filename: "b.pdf", contentType: "application/pdf" });
    expect(big.status).toBe(400);

    vi.spyOn(prisma.deal, "findUnique").mockResolvedValueOnce({ ...ownDeal, assignedToId: "other" });
    const denied = await request(app)
      .post(`/api/deals/${DEAL_ID}/notes`)
      .attach("files", Buffer.from("img"), { filename: "a.png", contentType: "image/png" });
    expect(denied.status).toBe(403);
    expect(uploadToS3).not.toHaveBeenCalled();
  });

  it("PATCH /api/notes/:id — adds and removes attachments, never leaving the note empty", async () => {
    const ATT_ID = "55555555-5555-4555-8555-555555555555";
    const existing = { id: NOTE_ID, authorId: "sales-user-1", content: "", attachments: [{ id: ATT_ID }] } as any;
    const updateSpy = vi
      .spyOn(prisma.customerNote, "update")
      .mockResolvedValueOnce({ id: NOTE_ID, authorId: "sales-user-1" } as any);

    vi.spyOn(prisma.customerNote, "findUnique").mockResolvedValueOnce(existing);
    const ok = await request(app)
      .patch(`/api/notes/${NOTE_ID}`)
      .field("removeAttachmentIds", ATT_ID)
      .attach("files", Buffer.from("img"), { filename: "new.png", contentType: "image/png" });
    expect(ok.status).toBe(200);
    expect(updateSpy.mock.calls[0]![0].data).toMatchObject({
      attachments: { deleteMany: { id: { in: [ATT_ID] } }, create: [{ type: "IMAGE", fileName: "new.png" }] },
    });

    vi.spyOn(prisma.customerNote, "findUnique").mockResolvedValueOnce(existing);
    const empty = await request(app).patch(`/api/notes/${NOTE_ID}`).send({ removeAttachmentIds: [ATT_ID] });
    expect(empty.status).toBe(400);
    expect((await request(app).patch(`/api/notes/${NOTE_ID}`).send({})).status).toBe(400);
  });

  it("DELETE /api/notes/:id — allows author, allows ADMIN on SHARED, blocks ADMIN on another user's PRIVATE note", async () => {
    // 1. Author deletes own note
    vi.spyOn(prisma.customerNote, "findUnique").mockResolvedValueOnce({
      id: NOTE_ID,
      authorId: "sales-user-1",
      visibility: "PRIVATE",
    } as any);
    vi.spyOn(prisma.customerNote, "delete").mockResolvedValueOnce({ id: NOTE_ID } as any);

    const authorRes = await request(app).delete(`/api/notes/${NOTE_ID}`);
    expect(authorRes.status).toBe(200);

    // 2. Admin tries to delete another user's PRIVATE note -> 403
    mockCurrentUser = {
      id: "admin-1",
      name: "Admin",
      role: { name: "ADMIN", permissions: [] },
    };
    vi.spyOn(prisma.customerNote, "findUnique").mockResolvedValueOnce({
      id: NOTE_ID,
      authorId: "sales-user-1",
      visibility: "PRIVATE",
    } as any);

    const adminPrivateRes = await request(app).delete(`/api/notes/${NOTE_ID}`);
    expect(adminPrivateRes.status).toBe(403);

    // 3. Admin deletes a SHARED note -> 200
    vi.spyOn(prisma.customerNote, "findUnique").mockResolvedValueOnce({
      id: NOTE_ID,
      authorId: "sales-user-1",
      visibility: "SHARED",
    } as any);
    vi.spyOn(prisma.customerNote, "delete").mockResolvedValueOnce({ id: NOTE_ID } as any);

    const adminSharedRes = await request(app).delete(`/api/notes/${NOTE_ID}`);
    expect(adminSharedRes.status).toBe(200);
  });
});
