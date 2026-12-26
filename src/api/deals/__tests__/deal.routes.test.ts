import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";

const mockAuthUser = vi.hoisted(() => ({
  current: {
    id: "manager-user-id",
    name: "Test Manager",
    role: {
      name: "MANAGER",
      permissions: [
        "READ_DEALS",
        "DISTRIBUTE_CUSTOMER_TO_TEAM",
        "DISTRIBUTE_CUSTOMER_TO_SALES",
        "CHANGE_DEAL_STAGE",
        "MARK_CUSTOMER_NOT_INTERESTED",
        "MARK_CUSTOMER_INTERESTED",
        "SUBMIT_DEAL_PROPOSAL",
        "APPROVE_DEAL_CLOSING",
        "REJECT_DEAL_CLOSING",
        "APPROVE_CUSTOMER_LOSS",
        "REJECT_CUSTOMER_LOSS",
      ],
    },
    companyId: "company-1",
  } as any,
}));

// Mock auth middleware BEFORE importing router
vi.mock("../../../middlewares/protectRoutes.js", () => ({
  protect: (req: any, _res: any, next: any) => {
    req.user = mockAuthUser.current;
    next();
  },
  authorize: () => (_req: any, _res: any, next: any) => next(),
  restrictTo: () => (_req: any, _res: any, next: any) => next(),
}));

vi.mock("../../../services/notification.service.js", () => ({
  sendNotification: vi.fn().mockResolvedValue({}),
  getCompanyManagerIds: vi.fn().mockResolvedValue([]),
  notifyTeamLeader: vi.fn().mockResolvedValue({}),
  notifySalesUser: vi.fn().mockResolvedValue({}),
  notifyDepartmentHead: vi.fn().mockResolvedValue({}),
}));

vi.mock("../../../services/facebook/facebook.attribution.js", () => ({
  sendQualifiedLeadEvent: vi.fn().mockResolvedValue(undefined),
  sendPurchaseEvent: vi.fn().mockResolvedValue(undefined),
}));

import dealRoutes from "../deal.routes.js";
import { prisma } from "../../../lib/prisma.js";
import { DEAL_STATUS } from "../../../constants/permissions.js";

const app = express();
app.use(express.json());
app.use("/api/deals", dealRoutes);
app.use((err: any, _req: any, res: any, _next: any) => {
  res.status(err.statusCode || 500).json({
    success: false,
    status: "error",
    message: err.message,
  });
});

const defaultManagerUser = { ...mockAuthUser.current };

describe("Deals & Pipeline Lifecycle API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthUser.current = { ...defaultManagerUser };
  });

  it("GET /api/deals — returns list of deals", async () => {
    vi.spyOn(prisma.deal, "findMany").mockResolvedValueOnce([
      {
        id: "deal-1",
        title: "صفقة تجريبية",
        status: DEAL_STATUS.IN_PROGRESS,
        customerId: "cust-1",
        companyId: "company-1",
        customer: { id: "cust-1", name: "محمد أحمد", phone: "201012345678", chats: [] },
        stage: null,
        team: null,
        assignedTo: null,
        reviewedBy: null,
      } as any,
    ]);
    vi.spyOn(prisma.deal, "count").mockResolvedValueOnce(1);

    const res = await request(app).get("/api/deals");
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.deals).toHaveLength(1);
    expect(res.body.data.deals[0].title).toBe("صفقة تجريبية");
  });

  it("GET /api/deals — filters by company and multiple statuses", async () => {
    const findMany = vi.spyOn(prisma.deal, "findMany").mockResolvedValueOnce([] as any);
    vi.spyOn(prisma.deal, "count").mockResolvedValueOnce(0);

    const res = await request(app)
      .get("/api/deals")
      .query({ companyId: "company-1", status: "IN_PROGRESS,PENDING_APPROVAL" });

    expect(res.status).toBe(200);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          companyId: "company-1",
          status: { in: [DEAL_STATUS.IN_PROGRESS, DEAL_STATUS.PENDING_APPROVAL] },
        }),
      }),
    );
  });

  it("GET /api/deals — does not let a manager filter outside their company", async () => {
    const findMany = vi.spyOn(prisma.deal, "findMany").mockResolvedValueOnce([] as any);
    vi.spyOn(prisma.deal, "count").mockResolvedValueOnce(0);

    const res = await request(app).get("/api/deals?companyId=company-2");

    expect(res.status).toBe(200);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ companyId: "__NO_COMPANY__" }),
      }),
    );
  });

  it("GET /api/deals — rejects unknown status values", async () => {
    const findMany = vi.spyOn(prisma.deal, "findMany");

    const res = await request(app).get("/api/deals?status=NOT_A_STATUS");

    expect(res.status).toBe(400);
    expect(findMany).not.toHaveBeenCalled();
  });

  it("PUT /api/deals/:id/stage — changes deal stage", async () => {
    vi.spyOn(prisma.deal, "findUnique").mockResolvedValueOnce({
      id: "deal-1",
      customerId: "cust-1",
      teamId: "team-1",
      stageId: "stage-old",
    } as any);

    vi.spyOn(prisma.dealStage, "findUnique").mockResolvedValueOnce({
      id: "00000000-0000-4000-8000-000000000002",
      name: "مرحلة التفاوض",
    } as any);

    vi.spyOn(prisma.deal, "update").mockResolvedValueOnce({
      id: "deal-1",
      stageId: "00000000-0000-4000-8000-000000000002",
      status: DEAL_STATUS.IN_PROGRESS,
    } as any);
    vi.spyOn(prisma.dealActivity, "create").mockResolvedValueOnce({} as any);

    const res = await request(app)
      .put("/api/deals/deal-1/stage")
      .send({ stageId: "00000000-0000-4000-8000-000000000002" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(prisma.deal.update).toHaveBeenCalled();
  });

  it("POST /api/deals/:id/not-interested — marks deal as pending loss without archiving chat", async () => {
    vi.spyOn(prisma.deal, "findUnique").mockResolvedValueOnce({
      id: "deal-1",
      customerId: "cust-1",
      teamId: "team-1",
      customer: { id: "cust-1", name: "عميل", phone: "201012345678" },
      team: { id: "team-1", name: "فريق المبيعات" },
    } as any);

    vi.spyOn(prisma.deal, "update").mockResolvedValueOnce({
      id: "deal-1",
      status: DEAL_STATUS.PENDING_LOSS_APPROVAL,
      lossReason: "السعر مرتفع جداً مقارنة بالمنافسين",
    } as any);

    const chatUpdateSpy = vi.spyOn(prisma.chat, "updateMany");
    vi.spyOn(prisma.dealActivity, "create").mockResolvedValueOnce({} as any);

    const res = await request(app)
      .post("/api/deals/deal-1/not-interested")
      .send({ lossReason: "السعر مرتفع جداً مقارنة بالمنافسين" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(chatUpdateSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { isArchived: true } }),
    );
  });

  it("POST /api/deals/:id/reject-loss — rejects loss, unarchives chat and returns deal to sales", async () => {
    vi.spyOn(prisma.deal, "findUnique").mockResolvedValueOnce({
      id: "deal-1",
      customerId: "cust-1",
      assignedToId: "sales-1",
      customer: { id: "cust-1", name: "عميل", phone: "201012345678" },
    } as any);

    vi.spyOn(prisma.dealActivity, "findFirst").mockResolvedValueOnce({ userId: "sales-1", action: "QUALIFIED_NOT_INTERESTED" } as any);
    vi.spyOn(prisma.deal, "update").mockResolvedValueOnce({
      id: "deal-1",
      status: DEAL_STATUS.IN_PROGRESS,
      leaderReviewNote: "تواصل معه وقدم خصم 10% للباقة السنوية",
    } as any);

    vi.spyOn(prisma.chat, "updateMany").mockResolvedValueOnce({ count: 1 });
    vi.spyOn(prisma.dealActivity, "create").mockResolvedValueOnce({} as any);

    const res = await request(app)
      .post("/api/deals/deal-1/reject-loss")
      .send({ reviewNote: "تواصل معه وقدم خصم 10% للباقة السنوية" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(prisma.chat.updateMany).toHaveBeenCalledWith({
      where: { customerId: "cust-1" },
      data: { isArchived: false },
    });
  });

  it("POST /api/deals/:id/submit-proposal — sales submits deal details for approval", async () => {
    vi.spyOn(prisma.deal, "findUnique").mockResolvedValueOnce({
      id: "deal-1",
      customerId: "cust-1",
      teamId: "team-1",
      customer: { id: "cust-1", name: "شركة الأمل", phone: "201012345678" },
      team: { id: "team-1", name: "فريق المبيعات" },
    } as any);

    vi.spyOn(prisma.deal, "update").mockResolvedValueOnce({
      id: "deal-1",
      status: DEAL_STATUS.PENDING_APPROVAL,
      value: 15000,
      currency: "EGP",
      notes: "تم الاتفاق على باقة المؤسسات 5 حسابات",
    } as any);

    vi.spyOn(prisma.dealActivity, "create").mockResolvedValueOnce({} as any);

    const res = await request(app).post("/api/deals/deal-1/submit-proposal").send({
      value: 15000,
      currency: "EGP",
      notes: "تم الاتفاق على باقة المؤسسات 5 حسابات",
    });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.status).toBe(DEAL_STATUS.PENDING_APPROVAL);
  });

  it("POST /api/deals/:id/approve-closing — leader approves deal as WON", async () => {
    vi.spyOn(prisma.deal, "findUnique").mockResolvedValueOnce({
      id: "deal-1",
      customerId: "cust-1",
      assignedToId: "sales-1",
      customer: { id: "cust-1", name: "شركة الأمل", phone: "201012345678" },
    } as any);

    vi.spyOn(prisma.dealActivity, "findFirst").mockResolvedValueOnce({ userId: "sales-1", action: "PROPOSAL_SUBMITTED" } as any);
    vi.spyOn(prisma.deal, "update").mockResolvedValueOnce({
      id: "deal-1",
      status: DEAL_STATUS.WON,
    } as any);

    vi.spyOn(prisma.dealActivity, "create").mockResolvedValueOnce({} as any);
    vi.spyOn(prisma.customer, "update").mockResolvedValueOnce({} as any);
    vi.spyOn(prisma.deal, "count").mockResolvedValueOnce(0);
    vi.spyOn(prisma.chat, "updateMany").mockResolvedValueOnce({ count: 1 });
    const requestUpdateSpy = vi.spyOn(prisma.request, "updateMany").mockResolvedValueOnce({ count: 1 });

    const res = await request(app).post("/api/deals/deal-1/approve-closing");

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.status).toBe(DEAL_STATUS.WON);
    expect(requestUpdateSpy).toHaveBeenCalledWith({
      where: { dealId: "deal-1", status: { in: ["NEW", "ASSIGNED"] } },
      data: { status: "CLOSED", activeKey: null, closedAt: expect.any(Date) },
    });
  });

  it("POST /api/deals/:id/approve-closing — blocks non-ADMIN from approving their own deal", async () => {
    vi.spyOn(prisma.deal, "findUnique").mockResolvedValueOnce({
      id: "deal-1",
      customerId: "cust-1",
      assignedToId: "manager-user-id",
      status: DEAL_STATUS.PENDING_APPROVAL,
      customer: { id: "cust-1", name: "شركة الأمل", phone: "201012345678" },
    } as any);

    const res = await request(app).post("/api/deals/deal-1/approve-closing");

    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
  });

  it("POST /api/deals/:id/approve-closing — allows ADMIN to approve their own deal", async () => {
    mockAuthUser.current = {
      ...defaultManagerUser,
      id: "admin-user-id",
      role: { ...defaultManagerUser.role, name: "ADMIN" },
    };

    vi.spyOn(prisma.deal, "findUnique").mockResolvedValueOnce({
      id: "deal-1",
      customerId: "cust-1",
      assignedToId: "admin-user-id",
      status: DEAL_STATUS.PENDING_APPROVAL,
      customer: { id: "cust-1", name: "شركة الأمل", phone: "201012345678" },
    } as any);
    vi.spyOn(prisma.deal, "update").mockResolvedValueOnce({
      id: "deal-1",
      status: DEAL_STATUS.WON,
    } as any);
    vi.spyOn(prisma.dealActivity, "create").mockResolvedValueOnce({} as any);
    vi.spyOn(prisma.customer, "update").mockResolvedValueOnce({} as any);
    vi.spyOn(prisma.deal, "count").mockResolvedValueOnce(0);
    vi.spyOn(prisma.chat, "updateMany").mockResolvedValueOnce({ count: 1 });
    vi.spyOn(prisma.request, "updateMany").mockResolvedValueOnce({ count: 1 });

    const res = await request(app).post("/api/deals/deal-1/approve-closing");

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe(DEAL_STATUS.WON);
  });

  it("POST /api/deals/:id/approve-loss — marks deal as LOST and closes linked request with closedAt", async () => {
    vi.spyOn(prisma.deal, "findUnique").mockResolvedValueOnce({
      id: "deal-1",
      customerId: "cust-1",
      companyId: "company-1",
      assignedToId: "sales-1",
      status: DEAL_STATUS.PENDING_LOSS_APPROVAL,
      customer: { id: "cust-1", name: "عميل", phone: "201012345678" },
    } as any);
    vi.spyOn(prisma.dealActivity, "findFirst").mockResolvedValueOnce({
      userId: "sales-1",
      action: "QUALIFIED_NOT_INTERESTED",
    } as any);
    vi.spyOn(prisma.deal, "update").mockResolvedValueOnce({
      id: "deal-1",
      status: DEAL_STATUS.LOST,
    } as any);
    vi.spyOn(prisma.dealActivity, "create").mockResolvedValueOnce({} as any);
    vi.spyOn(prisma.customer, "update").mockResolvedValueOnce({} as any);
    vi.spyOn(prisma.deal, "count").mockResolvedValueOnce(0);
    const chatArchiveSpy = vi.spyOn(prisma.chat, "updateMany").mockResolvedValueOnce({ count: 1 });
    const requestUpdateSpy = vi.spyOn(prisma.request, "updateMany").mockResolvedValueOnce({ count: 1 });

    const res = await request(app).post("/api/deals/deal-1/approve-loss");

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe(DEAL_STATUS.LOST);
    expect(chatArchiveSpy).toHaveBeenCalledWith({
      where: { customerId: "cust-1" },
      data: { isArchived: true },
    });
    expect(requestUpdateSpy).toHaveBeenCalledWith({
      where: { dealId: "deal-1", status: { in: ["NEW", "ASSIGNED"] } },
      data: { status: "CLOSED", activeKey: null, closedAt: expect.any(Date) },
    });
  });

  it("POST /api/deals/:id/withdraw-request — submitter withdraws pending loss request and unarchives chat", async () => {
    vi.spyOn(prisma.deal, "findUnique").mockResolvedValueOnce({
      id: "deal-1",
      customerId: "cust-1",
      assignedToId: "manager-user-id",
      status: DEAL_STATUS.PENDING_LOSS_APPROVAL,
      customer: { id: "cust-1", name: "شركة الأمل", phone: "201012345678" },
    } as any);
    vi.spyOn(prisma.deal, "update").mockResolvedValueOnce({
      id: "deal-1",
      status: DEAL_STATUS.IN_PROGRESS,
      lossReason: null,
    } as any);
    vi.spyOn(prisma.chat, "updateMany").mockResolvedValueOnce({ count: 1 });
    vi.spyOn(prisma.dealActivity, "create").mockResolvedValueOnce({} as any);

    const res = await request(app).post("/api/deals/deal-1/withdraw-request");

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.status).toBe(DEAL_STATUS.IN_PROGRESS);
    expect(prisma.chat.updateMany).toHaveBeenCalledWith({
      where: { customerId: "cust-1" },
      data: { isArchived: false },
    });
  });

  it("GET /api/deals — sets canReview=false and canWithdraw=true for own pending deal", async () => {
    vi.spyOn(prisma.deal, "findMany").mockResolvedValueOnce([
      {
        id: "deal-own",
        title: "صفقتي",
        status: DEAL_STATUS.PENDING_APPROVAL,
        assignedToId: "manager-user-id",
        customerId: "cust-1",
        companyId: "company-1",
        activities: [{ userId: "manager-user-id", action: "PROPOSAL_SUBMITTED" }],
        customer: { id: "cust-1", name: "عميل", phone: "201012345678", chats: [] },
      } as any,
      {
        id: "deal-other",
        title: "صفقة موظف",
        status: DEAL_STATUS.PENDING_APPROVAL,
        assignedToId: "sales-1",
        customerId: "cust-2",
        companyId: "company-1",
        activities: [{ userId: "sales-1", action: "PROPOSAL_SUBMITTED" }],
        customer: { id: "cust-2", name: "عميل 2", phone: "201012345679", chats: [] },
      } as any,
    ]);
    vi.spyOn(prisma.deal, "count").mockResolvedValueOnce(2);

    const res = await request(app).get("/api/deals");

    expect(res.status).toBe(200);
    expect(res.body.data.deals[0].canReview).toBe(false);
    expect(res.body.data.deals[0].canWithdraw).toBe(true);
    expect(res.body.data.deals[1].canReview).toBe(true);
    expect(res.body.data.deals[1].canWithdraw).toBe(false);
  });
});
