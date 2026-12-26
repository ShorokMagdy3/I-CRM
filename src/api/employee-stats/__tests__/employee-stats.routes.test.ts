import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";

let mockActor: any = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Company Manager",
  companyId: "22222222-2222-4222-8222-222222222222",
  role: {
    name: "MANAGER",
    permissions: ["READ_EMPLOYEE_STATS", "EXPORT_EMPLOYEE_STATS"],
  },
};

vi.mock("../../../middlewares/protectRoutes.js", () => ({
  protect: (req: any, _res: any, next: any) => {
    req.user = mockActor;
    next();
  },
  authorize:
    (...required: string[]) =>
    (req: any, res: any, next: any) => {
      const perms: string[] = req.user?.role?.permissions ?? [];
      const ok = required.every((p) => perms.includes(p));
      if (!ok) {
        return res.status(403).json({ status: "fail", message: "ممنوع: صلاحيات غير كافية" });
      }
      next();
    },
}));

import employeeStatsRoutes from "../employee-stats.routes.js";
import { prisma } from "../../../lib/prisma.js";

const app = express();
app.use(express.json());
app.use("/api/employee-stats", employeeStatsRoutes);
app.use((err: any, _req: any, res: any, _next: any) => {
  res.status(err.statusCode || 500).json({
    status: err.status || "error",
    message: err.message || "Internal Server Error",
  });
});

const EMP_1_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const EMP_2_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const sampleEmployee1 = {
  id: EMP_1_ID,
  name: "أحمد علي",
  email: "ahmed@company.com",
  jobTitle: "Sales Rep",
  profileImageUrl: null,
  availability: "ONLINE",
  role: { id: "role-1", name: "USER" },
  company: { id: "22222222-2222-4222-8222-222222222222", name: "شركة النور" },
  department: { id: "dept-1", name: "المبيعات" },
  team: { id: "team-1", name: "فريق أ" },
};

const sampleEmployee2 = {
  id: EMP_2_ID,
  name: "سارة محمد",
  email: "sara@company.com",
  jobTitle: "Sales Rep",
  profileImageUrl: null,
  availability: "BUSY",
  role: { id: "role-1", name: "USER" },
  company: { id: "22222222-2222-4222-8222-222222222222", name: "شركة النور" },
  department: { id: "dept-1", name: "المبيعات" },
  team: { id: "team-1", name: "فريق أ" },
};

function mockBatchStatsQueries() {
  vi.spyOn(prisma.request, "groupBy").mockResolvedValueOnce([
    { assignedToId: EMP_1_ID, status: "ASSIGNED", _count: { _all: 3 } },
    { assignedToId: EMP_1_ID, status: "CLOSED", _count: { _all: 7 } },
    { assignedToId: EMP_2_ID, status: "ASSIGNED", _count: { _all: 2 } },
  ] as any);

  vi.spyOn(prisma.requestAssignment, "groupBy").mockResolvedValueOnce([
    { userId: EMP_1_ID, action: "TIMED_OUT", _count: { _all: 1 } },
    { userId: EMP_2_ID, action: "REJECTED", _count: { _all: 2 } },
  ] as any);

  vi.spyOn(prisma.deal, "groupBy").mockResolvedValueOnce([
    { assignedToId: EMP_1_ID, status: "WON", _count: { _all: 4 }, _sum: { value: 20000 } },
    { assignedToId: EMP_1_ID, status: "LOST", _count: { _all: 1 }, _sum: { value: 5000 } },
    { assignedToId: EMP_2_ID, status: "IN_PROGRESS", _count: { _all: 2 }, _sum: { value: 8000 } },
  ] as any);

  vi.spyOn(prisma.request, "findMany").mockResolvedValueOnce([
    { assignedToId: EMP_1_ID, customerId: "cust-1" },
    { assignedToId: EMP_1_ID, customerId: "cust-2" },
    { assignedToId: EMP_2_ID, customerId: "cust-2" },
  ] as any);

  vi.spyOn(prisma.deal, "findMany").mockResolvedValueOnce([
    { assignedToId: EMP_1_ID, customerId: "cust-3" },
  ] as any);

  vi.spyOn(prisma.dealWarning, "groupBy").mockResolvedValueOnce([
    { employeeId: EMP_1_ID, type: "NOTE", _count: { _all: 1 } },
    { employeeId: EMP_2_ID, type: "PENALTY", _count: { _all: 2 } },
  ] as any);

  vi.spyOn(prisma.task, "findMany").mockResolvedValueOnce([
    { id: "task-1", status: "COMPLETED", assignedTo: [{ id: EMP_1_ID }] },
    { id: "task-2", status: "OVERDUE", assignedTo: [{ id: EMP_1_ID }, { id: EMP_2_ID }] },
  ] as any);

  vi.spyOn(prisma.chat, "findMany").mockResolvedValueOnce([
    { id: "chat-1", userId: EMP_1_ID, assignedTo: EMP_1_ID, channel: "WHATSAPP", isArchived: false },
    { id: "chat-2", userId: EMP_2_ID, assignedTo: null, channel: "INSTAGRAM", isArchived: true },
  ] as any);
}

describe("Employee Stats API", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockActor = {
      id: "11111111-1111-4111-8111-111111111111",
      name: "Company Manager",
      companyId: "22222222-2222-4222-8222-222222222222",
      role: {
        name: "MANAGER",
        permissions: ["READ_EMPLOYEE_STATS", "EXPORT_EMPLOYEE_STATS"],
      },
    };
  });

  it("GET /api/employee-stats — returns per-employee stats, totals, and applies date filters", async () => {
    const findUsersSpy = vi
      .spyOn(prisma.user, "findMany")
      .mockResolvedValueOnce([sampleEmployee1, sampleEmployee2] as any);
    mockBatchStatsQueries();

    const res = await request(app)
      .get("/api/employee-stats?from=2026-11-01&to=2026-11-25")
      .expect(200);

    expect(res.body.message).toBe("تم جلب إحصائيات الموظفين بنجاح");
    expect(res.body.data.totals.employeesCount).toBe(2);
    expect(res.body.data.totals.requests.total).toBe(12);
    expect(res.body.data.totals.requests.timedOut).toBe(1);
    expect(res.body.data.totals.requests.rejected).toBe(2);
    expect(res.body.data.totals.deals.won).toBe(4);
    expect(res.body.data.totals.deals.lost).toBe(1);
    expect(res.body.data.totals.deals.wonValue).toBe(20000);
    expect(res.body.data.totals.deals.totalValue).toBe(33000);
    expect(res.body.data.totals.deals.winRate).toBe("80.0%");
    // Deduplicated unique customers across both employees (cust-1, cust-2, cust-3)
    expect(res.body.data.totals.customers.totalHandled).toBe(3);
    // Deduplicated tasks (task-1 COMPLETED, task-2 OVERDUE shared by both)
    expect(res.body.data.totals.tasks).toEqual({
      total: 2,
      inProgress: 0,
      completed: 1,
      overdue: 1,
    });
    expect(res.body.data.totals.chats).toEqual({
      total: 2,
      active: 1,
      archived: 1,
      whatsapp: 1,
      instagram: 1,
    });

    // Default filter includes RECEIVE_REQUESTS
    const whereArg = findUsersSpy.mock.calls[0]?.[0]?.where;
    expect(JSON.stringify(whereArg)).toContain("RECEIVE_REQUESTS");

    // Sorted by wonDeals desc by default -> EMP_1 first
    expect(res.body.data.employees[0].employee.id).toBe(EMP_1_ID);
    expect(res.body.data.employees[0].stats.deals.winRate).toBe("80.0%");
    expect(res.body.data.employees[1].stats.warnings.alertLevel).toBe("مرتفع جداً (حرج)");
  });

  it("GET /api/employee-stats — rejects when from > to", async () => {
    const res = await request(app)
      .get("/api/employee-stats?from=2026-11-25&to=2026-11-01")
      .expect(400);

    expect(res.body.message).toContain("تاريخ البداية");
  });

  it("GET /api/employee-stats — returns 403 without READ_EMPLOYEE_STATS", async () => {
    mockActor.role.permissions = [];
    await request(app).get("/api/employee-stats").expect(403);
  });

  it("GET /api/employee-stats/:userId — returns unified Requests+Deals table and KPIs", async () => {
    vi.spyOn(prisma.user, "findUnique").mockResolvedValueOnce(sampleEmployee1 as any);
    vi.spyOn(prisma.user, "findFirst").mockResolvedValueOnce({ id: EMP_1_ID } as any);

    // Batch stats for single user
    vi.spyOn(prisma.request, "groupBy").mockResolvedValueOnce([
      { assignedToId: EMP_1_ID, status: "ASSIGNED", _count: { _all: 1 } },
    ] as any);
    vi.spyOn(prisma.requestAssignment, "groupBy").mockResolvedValueOnce([] as any);
    vi.spyOn(prisma.deal, "groupBy").mockResolvedValueOnce([
      { assignedToId: EMP_1_ID, status: "WON", _count: { _all: 1 }, _sum: { value: 12000 } },
    ] as any);
    vi.spyOn(prisma.request, "findMany")
      // First call: distinct customers for batch stats
      .mockResolvedValueOnce([{ assignedToId: EMP_1_ID, customerId: "cust-1" }] as any)
      // Second call: detailed requests with linked deals
      .mockResolvedValueOnce([
        {
          id: "req-1",
          status: "ASSIGNED",
          assignedAt: new Date("2026-11-20T10:00:00Z"),
          createdAt: new Date("2026-11-20T09:50:00Z"),
          closedAt: null,
          lastMessageAt: new Date("2026-11-20T10:05:00Z"),
          customer: { id: "cust-1", name: "عميل 1", phone: "201000000001", status: "INTERESTED" },
          chat: { channel: "WHATSAPP" },
          assignments: [],
          deal: {
            id: "deal-1",
            title: "صفقة شقة التجمع",
            status: "WON",
            value: 12000,
            currency: "EGP",
            notes: "تم الإغلاق بنجاح",
            lossReason: null,
            leaderReviewNote: "ممتاز",
            reviewedAt: new Date("2026-11-21T12:00:00Z"),
            reviewedBy: { id: "leader-1", name: "قائد الفريق" },
            createdAt: new Date("2026-11-20T10:01:00Z"),
            updatedAt: new Date("2026-11-21T12:00:00Z"),
            stage: { id: "st-1", name: "مغلق رابح", color: "#15803d", order: 4 },
            pipeline: { id: "pipe-1", name: "مبيعات العقارات" },
            team: { id: "team-1", name: "فريق أ" },
            _count: { warnings: 0, activities: 3 },
          },
        },
      ] as any);
    vi.spyOn(prisma.deal, "findMany")
      // First call: distinct customers for batch stats
      .mockResolvedValueOnce([{ assignedToId: EMP_1_ID, customerId: "cust-1" }] as any)
      // Second call: standalone deals
      .mockResolvedValueOnce([
        {
          id: "deal-2",
          title: "صفقة مباشرة",
          status: "IN_PROGRESS",
          value: 5000,
          currency: "EGP",
          notes: null,
          lossReason: null,
          leaderReviewNote: null,
          reviewedAt: null,
          reviewedBy: null,
          createdAt: new Date("2026-11-18T08:00:00Z"),
          updatedAt: new Date("2026-11-18T08:00:00Z"),
          customer: { id: "cust-2", name: "عميل 2", phone: "201000000002", status: "NEW" },
          stage: { id: "st-0", name: "تواصل", color: "#0369a1", order: 1 },
          pipeline: { id: "pipe-1", name: "مبيعات العقارات" },
          team: { id: "team-1", name: "فريق أ" },
          _count: { warnings: 1, activities: 1 },
        },
      ] as any)
      // Third call: confirmed/won deals for lastTop1 month calculation
      .mockResolvedValueOnce([
        {
          customerId: "cust-1",
          assignedToId: EMP_1_ID,
          reviewedAt: new Date("2026-11-21T12:00:00Z"),
          updatedAt: new Date("2026-11-21T12:00:00Z"),
          assignedTo: { id: EMP_1_ID, name: "أحمد علي" },
        },
      ] as any);
    vi.spyOn(prisma.dealWarning, "groupBy").mockResolvedValueOnce([] as any);
    vi.spyOn(prisma.task, "findMany").mockResolvedValueOnce([] as any);
    vi.spyOn(prisma.chat, "findMany").mockResolvedValueOnce([] as any);

    const res = await request(app)
      .get(`/api/employee-stats/${EMP_1_ID}?from=2026-11-01&to=2026-11-25`)
      .expect(200);

    expect(res.body.data.employee.id).toBe(EMP_1_ID);
    expect(res.body.data.employee.lastTop1Month).toBe("2026-11");
    expect(res.body.data.records).toHaveLength(2);
    expect(res.body.data.records[0].recordType).toBe("REQUEST_WITH_DEAL");
    expect(res.body.data.records[0].deal.status).toBe("WON");
    expect(res.body.data.records[1].recordType).toBe("DEAL_ONLY");
    expect(res.body.data.records[1].deal.title).toBe("صفقة مباشرة");
  });

  it("GET /api/employee-stats/:userId — returns 403 when employee is outside actor scope", async () => {
    vi.spyOn(prisma.user, "findUnique").mockResolvedValueOnce(sampleEmployee1 as any);
    vi.spyOn(prisma.user, "findFirst").mockResolvedValueOnce(null);

    await request(app).get(`/api/employee-stats/${EMP_1_ID}`).expect(403);
  });

  it("GET /api/employee-stats/export/excel & /pdf — generates downloadable Excel and PDF reports", async () => {
    vi.spyOn(prisma.user, "findMany").mockResolvedValueOnce([sampleEmployee1] as any);
    mockBatchStatsQueries();

    const excelRes = await request(app)
      .get("/api/employee-stats/export/excel?from=2026-11-01&to=2026-11-25")
      .expect(200);
    expect(excelRes.headers["content-type"]).toContain("spreadsheetml.sheet");
    expect(excelRes.headers["content-disposition"]).toContain(".xlsx");

    vi.spyOn(prisma.user, "findMany").mockResolvedValueOnce([sampleEmployee1] as any);
    mockBatchStatsQueries();

    const pdfRes = await request(app)
      .get("/api/employee-stats/export/pdf?from=2026-11-01&to=2026-11-25")
      .expect(200);
    expect(pdfRes.headers["content-type"]).toContain("application/pdf");
    expect(pdfRes.headers["content-disposition"]).toContain(".pdf");
  });

  it("GET /api/employee-stats/:userId/export/pdf — enforces EXPORT_EMPLOYEE_STATS permission", async () => {
    mockActor.role.permissions = ["READ_EMPLOYEE_STATS"];
    await request(app).get(`/api/employee-stats/${EMP_1_ID}/export/pdf`).expect(403);
  });
});
