import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: {
    deal: { findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn(), count: vi.fn() },
    dealStage: { findUnique: vi.fn() },
    customer: { update: vi.fn() },
    chat: { updateMany: vi.fn() },
    request: { updateMany: vi.fn() },
    dealActivity: { create: vi.fn(), findFirst: vi.fn() },
    userReviewTarget: { findMany: vi.fn() },
    teamReviewTarget: { findMany: vi.fn() },
    team: { findUnique: vi.fn() },
    company: { findUnique: vi.fn() },
    user: { findMany: vi.fn() },
  },
  sendNotification: vi.fn(),
  notifyCompanyManager: vi.fn(),
  getCompanyManagerIds: vi.fn(),
}));

vi.mock("../../../lib/prisma.js", () => ({ prisma: mocks.prisma }));
vi.mock("../../../services/notification.service.js", () => ({
  sendNotification: mocks.sendNotification,
  notifyCompanyManager: mocks.notifyCompanyManager,
  getCompanyManagerIds: mocks.getCompanyManagerIds,
}));
vi.mock("../../../services/facebook/facebook.attribution.js", () => ({
  sendQualifiedLeadEvent: vi.fn().mockResolvedValue(undefined),
  sendPurchaseEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../../services/tiktok/tiktok.purchase.js", () => ({
  sendTikTokPurchaseEvent: vi.fn().mockResolvedValue(null),
}));

import {
  changeDealStage,
  markCustomerInterested,
  markCustomerNotInterested,
  submitDealLossProposal,
  approveCustomerLoss,
  approveDealConfirmation,
  approveDealClosing,
  processTravelDateReminders,
} from "../deal.services.js";
import { expandRolePermissions } from "../../../lib/authCache.js";
import { Permissions } from "../../../constants/permissions.js";

const salesUser = {
  id: "sales-1",
  name: "Ahmed",
  companyId: "comp-1",
  role: { name: "USER", permissions: [Permissions.RECEIVE_REQUESTS] },
};

const leaderUser = {
  id: "leader-1",
  name: "Salma",
  companyId: "comp-1",
  teamId: "team-1",
  role: { name: "TEAM_LEADER", permissions: [Permissions.MANAGE_DEALS_STATUS] },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.prisma.dealActivity.create.mockResolvedValue({});
  mocks.prisma.dealActivity.findFirst.mockResolvedValue(null);
  mocks.prisma.customer.update.mockResolvedValue({});
  mocks.prisma.chat.updateMany.mockResolvedValue({ count: 0 });
  mocks.prisma.request.updateMany.mockResolvedValue({ count: 0 });
  mocks.prisma.deal.count.mockResolvedValue(0);
  mocks.prisma.userReviewTarget.findMany.mockResolvedValue([]);
  mocks.prisma.teamReviewTarget.findMany.mockResolvedValue([]);
  mocks.prisma.team.findUnique.mockResolvedValue(null);
  mocks.getCompanyManagerIds.mockResolvedValue([]);
  mocks.prisma.user.findMany.mockResolvedValue([]);
  mocks.sendNotification.mockResolvedValue({});
  mocks.notifyCompanyManager.mockResolvedValue(undefined);
});

describe("Deals flow v2 (decoupled interest, confirmation, closing, travel reminders & simplified permissions)", () => {
  it("expands MANAGE_DEALS_STATUS and RECEIVE_REQUESTS cleanly", () => {
    const reviewerPerms = expandRolePermissions([Permissions.MANAGE_DEALS_STATUS]);
    expect(reviewerPerms).toContain(Permissions.APPROVE_DEAL_CLOSING);
    expect(reviewerPerms).toContain(Permissions.MANAGE_DEAL_CONFIRMATION);
    expect(reviewerPerms).toContain(Permissions.APPROVE_CUSTOMER_LOSS);

    const salesPerms = expandRolePermissions([Permissions.RECEIVE_REQUESTS]);
    expect(salesPerms).toContain(Permissions.UPDATE_DEAL);
    expect(salesPerms).toContain(Permissions.SUBMIT_DEAL_PROPOSAL);
    expect(salesPerms).toContain(Permissions.MARK_CUSTOMER_INTERESTED);
  });

  it("markCustomerInterested updates ONLY customer.status even when deal is LOST", async () => {
    mocks.prisma.deal.findUnique.mockResolvedValue({
      id: "d1",
      status: "LOST",
      companyId: "comp-1",
      assignedToId: "sales-1",
      customerId: "cust-1",
      customer: { id: "cust-1", status: "NEW" },
    });

    const result = await markCustomerInterested("d1", salesUser);

    expect(mocks.prisma.deal.update).not.toHaveBeenCalled();
    expect(mocks.prisma.customer.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "cust-1" },
        data: expect.objectContaining({ status: "INTERESTED" }),
      }),
    );
    expect(result.status).toBe("LOST");
    expect(result.customer.status).toBe("INTERESTED");
  });

  it("markCustomerNotInterested updates ONLY customer.status without changing deal.status", async () => {
    mocks.prisma.deal.findUnique.mockResolvedValue({
      id: "d1",
      status: "IN_PROGRESS",
      companyId: "comp-1",
      assignedToId: "sales-1",
      customerId: "cust-1",
      customer: { id: "cust-1", status: "NEW" },
    });

    const result = await markCustomerNotInterested("d1", salesUser);

    expect(mocks.prisma.deal.update).not.toHaveBeenCalled();
    expect(mocks.prisma.customer.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "cust-1" },
        data: expect.objectContaining({ status: "NOT_INTERESTED" }),
      }),
    );
    expect(result.status).toBe("IN_PROGRESS");
  });

  it("allows submitDealLossProposal at any open stage and approveCustomerLoss preserves customer.status", async () => {
    mocks.prisma.deal.findUnique.mockResolvedValueOnce({
      id: "d1",
      status: "IN_PROGRESS",
      companyId: "comp-1",
      assignedToId: "sales-1",
      customerId: "cust-1",
      customer: { id: "cust-1", name: "Nora", phone: "2010", status: "INTERESTED" },
      team: null,
    });
    mocks.prisma.deal.update.mockResolvedValueOnce({ id: "d1", status: "PENDING_LOSS_APPROVAL" });

    const pending = await submitDealLossProposal("d1", "السعر مرتفع", salesUser);
    expect(pending.status).toBe("PENDING_LOSS_APPROVAL");

    mocks.prisma.deal.findUnique.mockResolvedValueOnce({
      id: "d1",
      status: "PENDING_LOSS_APPROVAL",
      companyId: "comp-1",
      teamId: "team-1",
      assignedToId: "sales-1",
      customerId: "cust-1",
      customer: { id: "cust-1", name: "Nora", phone: "2010", status: "INTERESTED" },
    });
    mocks.prisma.deal.update.mockResolvedValueOnce({ id: "d1", status: "LOST" });

    await approveCustomerLoss("d1", leaderUser);
    expect(mocks.prisma.customer.update).not.toHaveBeenCalled();
  });

  it("approveDealConfirmation marks customer as CONFIRMED immediately", async () => {
    mocks.prisma.deal.findUnique.mockResolvedValue({
      id: "d1",
      status: "PENDING_CONFIRMATION",
      companyId: "comp-1",
      teamId: "team-1",
      assignedToId: "sales-1",
      customerId: "cust-1",
      customer: { id: "cust-1", name: "Nora", phone: "2010" },
    });
    mocks.prisma.deal.update.mockResolvedValue({ id: "d1", status: "CONFIRMED" });

    await approveDealConfirmation("d1", leaderUser);

    expect(mocks.prisma.customer.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "cust-1" },
        data: expect.objectContaining({ status: "CONFIRMED" }),
      }),
    );
  });

  it("approveDealClosing notifies company managers in addition to assigned sales rep", async () => {
    mocks.prisma.deal.findUnique.mockResolvedValue({
      id: "d1",
      status: "PENDING_APPROVAL",
      companyId: "comp-1",
      teamId: "team-1",
      assignedToId: "sales-1",
      customerId: "cust-1",
      customer: { id: "cust-1", name: "Nora", phone: "2010" },
    });
    mocks.prisma.deal.update.mockResolvedValue({ id: "d1", status: "WON" });

    await approveDealClosing("d1", leaderUser);

    expect(mocks.notifyCompanyManager).toHaveBeenCalledWith(
      "comp-1",
      expect.objectContaining({ type: "DEAL_APPROVED", link: "/deals/d1" }),
    );
  });

  it("processTravelDateReminders notifies sales rep, team leader, dept head, and reviewers on travelDate", async () => {
    mocks.prisma.deal.findMany.mockResolvedValue([
      {
        id: "d-travel",
        companyId: "comp-1",
        teamId: "team-1",
        assignedToId: "sales-1",
        travelDate: new Date("2026-12-01T00:00:00.000Z"),
        customer: { name: "Nora", phone: "2010" },
        company: { timezone: "Africa/Cairo" },
        team: { leaderId: "leader-1", department: { headId: "head-1" } },
      },
    ]);
    mocks.prisma.userReviewTarget.findMany.mockResolvedValue([{ reviewerId: "reviewer-1" }]);
    mocks.prisma.teamReviewTarget.findMany.mockResolvedValue([{ reviewerId: "reviewer-2" }]);

    const count = await processTravelDateReminders(new Date("2026-12-01T09:00:00.000Z"));

    expect(count).toBe(1);
    const notifiedIds = mocks.sendNotification.mock.calls.map((c) => c[0].userId).sort();
    expect(notifiedIds).toEqual(["head-1", "leader-1", "reviewer-1", "reviewer-2", "sales-1"]);
    expect(mocks.notifyCompanyManager).not.toHaveBeenCalled();
  });

  it("changeDealStage allows moving forward and blocks moving backward to an earlier stage", async () => {
    mocks.prisma.deal.findUnique.mockResolvedValue({
      id: "d1",
      companyId: "comp-1",
      assignedToId: "sales-1",
      pipelineId: "pipe-1",
      stage: { id: "stage-2", name: "تم التواصل", order: 2, pipelineId: "pipe-1" },
    });

    // Backward move (order 1 < order 2) -> rejected
    mocks.prisma.dealStage.findUnique.mockResolvedValueOnce({
      id: "stage-1",
      name: "جديد",
      order: 1,
      pipelineId: "pipe-1",
    });
    await expect(changeDealStage("d1", "stage-1", salesUser)).rejects.toThrow(
      "لا يمكن إرجاع الصفقة إلى مرحلة سابقة",
    );
    expect(mocks.prisma.deal.update).not.toHaveBeenCalled();

    // Forward move (order 3 > order 2) -> allowed
    mocks.prisma.dealStage.findUnique.mockResolvedValueOnce({
      id: "stage-3",
      name: "عرض سعر",
      order: 3,
      pipelineId: "pipe-1",
    });
    mocks.prisma.deal.update.mockResolvedValueOnce({ id: "d1", stageId: "stage-3" });
    const updated = await changeDealStage("d1", "stage-3", salesUser);
    expect(updated.stageId).toBe("stage-3");
  });
});
