import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";

vi.mock("../../../middlewares/protectRoutes.js", () => ({
  protect: (req: any, _res: any, next: any) => {
    req.user = {
      id: "leader-user-id",
      name: "Test Leader",
      role: {
        name: "TEAM_LEADER",
        permissions: [
          "READ_DEAL_WARNINGS",
          "CREATE_DEAL_WARNING",
          "READ_ALL_DEAL_WARNINGS",
          "EXPORT_DEAL_WARNINGS",
        ],
      },
      teamId: "team-1",
      companyId: "company-1",
    };
    next();
  },
  authorize: () => (_req: any, _res: any, next: any) => next(),
  restrictTo: () => (_req: any, _res: any, next: any) => next(),
}));

vi.mock("../../../services/notification.service.js", () => ({
  sendNotification: vi.fn().mockResolvedValue({}),
}));

vi.mock("../../groups/group.service.js", () => ({
  ensureTeamDefaultGroup: vi.fn().mockResolvedValue({ id: "group-1", name: "Sales Team Group" }),
}));

vi.mock("../../../socket.js", () => ({
  io: {
    to: vi.fn().mockReturnValue({
      emit: vi.fn(),
    }),
  },
}));

import dealWarningRoutes from "../deal-warning.routes.js";
import { prisma } from "../../../lib/prisma.js";

const app = express();
app.use(express.json());
app.use("/api/deal-warnings", dealWarningRoutes);

describe("Deal Warnings API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("POST /api/deal-warnings/deals/:dealId — creates private warning on deal with type and messageIds", async () => {
    vi.spyOn(prisma.deal, "findUnique").mockResolvedValueOnce({
      id: "deal-1",
      title: "صفقة شركة الفهد",
      assignedToId: "sales-user-1",
      teamId: "team-1",
      customer: { id: "c1", name: "شركة الفهد", phone: "201011112222" },
      team: { id: "team-1", name: "فريق المبيعات" },
      assignedTo: { id: "sales-user-1", name: "محمود حسن", email: "mahmoud@test.com" },
    } as any);

    vi.spyOn(prisma.dealWarning, "create").mockResolvedValueOnce({
      id: "warn-1",
      dealId: "deal-1",
      employeeId: "sales-user-1",
      authorId: "leader-user-id",
      content: "تأخير في الرد على استفسار العميل لمدة 48 ساعة",
      type: "PENALTY",
      visibility: "PRIVATE",
      messageIds: ["msg-1"],
      createdAt: new Date(),
      employee: { id: "sales-user-1", name: "محمود حسن", email: "mahmoud@test.com" },
      author: { id: "leader-user-id", name: "Test Leader", email: "leader@test.com" },
      deal: {
        id: "deal-1",
        title: "صفقة شركة الفهد",
        team: { id: "team-1", name: "فريق المبيعات" },
        customer: { id: "c1", name: "شركة الفهد", phone: "201011112222" },
      },
    } as any);

    vi.spyOn(prisma.message, "findMany").mockResolvedValueOnce([
      { id: "msg-1", text: "أين الرد؟", from: "customer", timestamp: new Date() },
    ] as any);

    vi.spyOn(prisma.dealActivity, "create").mockResolvedValueOnce({} as any);

    const res = await request(app)
      .post("/api/deal-warnings/deals/deal-1")
      .send({
        content: "تأخير في الرد على استفسار العميل لمدة 48 ساعة",
        type: "PENALTY",
        visibility: "PRIVATE",
        messageIds: ["msg-1"],
      });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data.id).toBe("warn-1");
    expect(res.body.data.type).toBe("PENALTY");
    expect(res.body.data.visibility).toBe("PRIVATE");
    expect(res.body.data.messages).toHaveLength(1);
  });

  it("POST /api/deal-warnings/deals/:dealId — blocks issuing a warning on yourself", async () => {
    vi.spyOn(prisma.deal, "findUnique").mockResolvedValueOnce({
      id: "deal-self",
      title: "صفقتي",
      assignedToId: "leader-user-id",
      teamId: "team-1",
      customer: { id: "c1", name: "عميل", phone: "201011112222" },
      team: { id: "team-1", name: "فريق المبيعات" },
      assignedTo: { id: "leader-user-id", name: "Test Leader", email: "leader@test.com" },
    } as any);

    const createSpy = vi.spyOn(prisma.dealWarning, "create");

    const res = await request(app)
      .post("/api/deal-warnings/deals/deal-self")
      .send({
        content: "محاولة إضافة إنذار على نفسي",
        type: "WARNING",
        visibility: "PRIVATE",
      });

    expect(res.status).toBe(400);
    expect(createSpy).not.toHaveBeenCalled();
  });

  it("POST /api/deal-warnings/deals/:dealId — creates public warning and posts to group", async () => {
    vi.spyOn(prisma.deal, "findUnique").mockResolvedValueOnce({
      id: "deal-1",
      title: "صفقة شركة الفهد",
      assignedToId: "sales-user-1",
      teamId: "team-1",
      customer: { id: "c1", name: "شركة الفهد", phone: "201011112222" },
      team: { id: "team-1", name: "فريق المبيعات" },
      assignedTo: { id: "sales-user-1", name: "محمود حسن", email: "mahmoud@test.com" },
    } as any);

    vi.spyOn(prisma.dealWarning, "create").mockResolvedValueOnce({
      id: "warn-2",
      dealId: "deal-1",
      employeeId: "sales-user-1",
      authorId: "leader-user-id",
      content: "إهمال متابعة العميل وتفويت موعد الاجتماع",
      type: "WARNING",
      visibility: "TEAM_PUBLIC",
      messageIds: [],
      createdAt: new Date(),
      employee: { id: "sales-user-1", name: "محمود حسن", email: "mahmoud@test.com" },
      author: { id: "leader-user-id", name: "Test Leader", email: "leader@test.com" },
      deal: {
        id: "deal-1",
        title: "صفقة شركة الفهد",
        team: { id: "team-1", name: "فريق المبيعات" },
        customer: { id: "c1", name: "شركة الفهد", phone: "201011112222" },
      },
    } as any);

    vi.spyOn(prisma.dealActivity, "create").mockResolvedValueOnce({} as any);
    vi.spyOn(prisma.groupMessage, "create").mockResolvedValueOnce({
      id: "msg-warn-1",
      groupId: "group-1",
      content: "⚠️ [تنبيه إداري بخصوص الصفقة]...",
    } as any);
    vi.spyOn(prisma.groupMember, "findMany").mockResolvedValueOnce([
      { userId: "sales-user-1" },
      { userId: "leader-user-id" },
    ] as any);

    const res = await request(app)
      .post("/api/deal-warnings/deals/deal-1")
      .send({
        content: "إهمال متابعة العميل وتفويت موعد الاجتماع",
        type: "WARNING",
        visibility: "TEAM_PUBLIC",
      });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data.id).toBe("warn-2");
    expect(res.body.data.visibility).toBe("TEAM_PUBLIC");
    expect(prisma.groupMessage.create).toHaveBeenCalled();
  });

  it("PATCH /api/deal-warnings/:id — escalates warning from NOTE to PENALTY", async () => {
    vi.spyOn(prisma.dealWarning, "findUnique").mockResolvedValueOnce({
      id: "warn-1",
      dealId: "deal-1",
      employeeId: "sales-user-1",
      authorId: "leader-user-id",
      type: "NOTE",
      deal: { id: "deal-1", title: "صفقة 1", teamId: "team-1" },
      employee: { id: "sales-user-1", name: "محمود حسن" },
    } as any);

    vi.spyOn(prisma.dealWarning, "update").mockResolvedValueOnce({
      id: "warn-1",
      dealId: "deal-1",
      employeeId: "sales-user-1",
      authorId: "leader-user-id",
      content: "تم تصعيد الملاحظة لإنذار بسبب التكرار",
      type: "PENALTY",
      visibility: "PRIVATE",
      messageIds: [],
      createdAt: new Date(),
      employee: { id: "sales-user-1", name: "محمود حسن", email: "mahmoud@test.com" },
      author: { id: "leader-user-id", name: "Test Leader", email: "leader@test.com" },
      deal: {
        id: "deal-1",
        title: "صفقة 1",
        team: { id: "team-1", name: "فريق المبيعات" },
        customer: { id: "c1", name: "العميل", phone: "2010" },
      },
    } as any);

    vi.spyOn(prisma.dealActivity, "create").mockResolvedValueOnce({} as any);

    const res = await request(app)
      .patch("/api/deal-warnings/warn-1")
      .send({
        type: "PENALTY",
        content: "تم تصعيد الملاحظة لإنذار بسبب التكرار",
      });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.type).toBe("PENALTY");
  });

  it("GET /api/deal-warnings — lists warnings with pagination", async () => {
    vi.spyOn(prisma.dealWarning, "findMany").mockResolvedValueOnce([
      {
        id: "warn-1",
        dealId: "deal-1",
        employeeId: "sales-user-1",
        content: "ملاحظة أولى",
        type: "NOTE",
        visibility: "PRIVATE",
        messageIds: [],
        createdAt: new Date(),
        employee: { id: "sales-user-1", name: "محمود حسن", email: "mahmoud@test.com" },
        author: { id: "leader-user-id", name: "Test Leader", email: "leader@test.com" },
        deal: { id: "deal-1", title: "صفقة 1" },
      },
    ] as any);
    vi.spyOn(prisma.dealWarning, "count").mockResolvedValueOnce(1);

    const res = await request(app).get("/api/deal-warnings?page=1&limit=10");

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.warnings).toHaveLength(1);
    expect(res.body.data.total).toBe(1);
    expect(prisma.dealWarning.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          deal: expect.objectContaining({
            companyId: "company-1",
            teamId: "team-1",
          }),
        }),
      }),
    );
  });

  it("GET /api/deal-warnings/summary — returns grouped evaluation summary per employee with counts", async () => {
    vi.spyOn(prisma.dealWarning, "findMany").mockResolvedValueOnce([
      {
        id: "warn-1",
        employeeId: "sales-user-1",
        visibility: "TEAM_PUBLIC",
        type: "WARNING",
        content: "تحذير علني",
        messageIds: [],
        createdAt: new Date(),
        employee: {
          id: "sales-user-1",
          name: "محمود حسن",
          email: "mahmoud@test.com",
          jobTitle: "Sales Rep",
          team: { id: "team-1", name: "فريق المبيعات" },
        },
        author: { id: "leader-user-id", name: "Test Leader" },
        deal: { id: "deal-1", title: "صفقة 1" },
      },
      {
        id: "warn-2",
        employeeId: "sales-user-1",
        visibility: "PRIVATE",
        type: "NOTE",
        content: "ملاحظة خاصة",
        messageIds: [],
        createdAt: new Date(),
        employee: {
          id: "sales-user-1",
          name: "محمود حسن",
          email: "mahmoud@test.com",
          jobTitle: "Sales Rep",
          team: { id: "team-1", name: "فريق المبيعات" },
        },
        author: { id: "leader-user-id", name: "Test Leader" },
        deal: { id: "deal-2", title: "صفقة 2" },
      },
    ] as any);

    const res = await request(app).get("/api/deal-warnings/summary");

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].employee.name).toBe("محمود حسن");
    expect(res.body.data[0].totalWarnings).toBe(2);
    expect(res.body.data[0].notesCount).toBe(1);
    expect(res.body.data[0].warningsCount).toBe(1);
    expect(res.body.data[0].penaltiesCount).toBe(0);
    expect(res.body.data[0].publicWarnings).toBe(1);
    expect(res.body.data[0].privateWarnings).toBe(1);
  });

  it("GET /api/deal-warnings/export — exports Excel file", async () => {
    vi.spyOn(prisma.dealWarning, "findMany").mockResolvedValueOnce([
      {
        id: "warn-1",
        employeeId: "sales-user-1",
        visibility: "TEAM_PUBLIC",
        type: "WARNING",
        content: "تحذير علني",
        messageIds: [],
        createdAt: new Date(),
        employee: {
          id: "sales-user-1",
          name: "محمود حسن",
          email: "mahmoud@test.com",
          jobTitle: "Sales Rep",
          team: { id: "team-1", name: "فريق المبيعات" },
        },
        author: { id: "leader-user-id", name: "Test Leader" },
        deal: { id: "deal-1", title: "صفقة 1" },
      },
    ] as any);

    const res = await request(app).get("/api/deal-warnings/export");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    expect(res.headers["content-disposition"]).toContain("deal-warnings-");
  });

  it("GET /api/deal-warnings/export-pdf — exports PDF file", async () => {
    vi.spyOn(prisma.dealWarning, "findMany").mockResolvedValueOnce([
      {
        id: "warn-1",
        employeeId: "sales-user-1",
        visibility: "TEAM_PUBLIC",
        type: "PENALTY",
        content: "إنذار مسجل على الموظف",
        messageIds: [],
        createdAt: new Date(),
        employee: {
          id: "sales-user-1",
          name: "محمود حسن",
          email: "mahmoud@test.com",
          team: { id: "team-1", name: "فريق المبيعات" },
        },
        author: { id: "leader-user-id", name: "Test Leader" },
        deal: { id: "deal-1", title: "صفقة 1" },
      },
    ] as any);

    const res = await request(app).get("/api/deal-warnings/export-pdf");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("application/pdf");
    expect(res.headers["content-disposition"]).toContain("deal-warnings-");
  });
});
