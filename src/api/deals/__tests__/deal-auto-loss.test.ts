import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: {
    $queryRaw: vi.fn(),
    dealActivity: { create: vi.fn(), findMany: vi.fn() },
    team: { findUnique: vi.fn() },
    deal: { updateMany: vi.fn(), count: vi.fn() },
    customer: { update: vi.fn() },
    request: { updateMany: vi.fn() },
    chat: { updateMany: vi.fn() },
    user: { findMany: vi.fn() },
  },
  sendNotification: vi.fn(),
  notifyCompanyManager: vi.fn(),
  getCompanyManagerIds: vi.fn(),
  sendQualifiedLeadEvent: vi.fn(),
  sendPurchaseEvent: vi.fn(),
  sendTikTokPurchaseEvent: vi.fn(),
  autoLoseInactiveDeal: vi.fn(),
}));

vi.mock("../../../lib/prisma.js", () => ({ prisma: mocks.prisma }));
vi.mock("../../../services/notification.service.js", () => ({
  sendNotification: mocks.sendNotification,
  notifyCompanyManager: mocks.notifyCompanyManager,
  getCompanyManagerIds: mocks.getCompanyManagerIds,
}));
vi.mock("../../../services/facebook/facebook.attribution.js", () => ({
  sendQualifiedLeadEvent: mocks.sendQualifiedLeadEvent,
  sendPurchaseEvent: mocks.sendPurchaseEvent,
}));
vi.mock("../../../services/tiktok/tiktok.purchase.js", () => ({
  sendTikTokPurchaseEvent: mocks.sendTikTokPurchaseEvent,
}));
vi.mock("../../requests/request.services.js", () => ({
  autoLoseInactiveDeal: mocks.autoLoseInactiveDeal,
}));

import {
  AUTO_APPROVE_WARNING_ACTION,
  AUTO_LOSS_WARNING_ACTION,
  AUTO_LOST_ACTION,
  processInactiveDeals,
  processStalePendingDeals,
} from "../deal.services.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-22T12:00:00.000Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY);

function row(idleDays: number, overrides: Record<string, unknown> = {}) {
  return {
    dealId: "deal-1",
    requestId: "req-1",
    companyId: "comp-1",
    assignedToId: "sales-1",
    teamId: "team-1",
    customerName: "Mona",
    customerPhone: "201000000000",
    lastActivityAt: daysAgo(idleDays),
    afterDays: 15,
    warnDays: 2,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.prisma.$queryRaw.mockResolvedValue([]);
  mocks.prisma.dealActivity.create.mockResolvedValue({});
  mocks.prisma.dealActivity.findMany.mockResolvedValue([]);
  mocks.prisma.team.findUnique.mockResolvedValue({ leaderId: "leader-1" });
  mocks.sendNotification.mockResolvedValue({});
  mocks.autoLoseInactiveDeal.mockResolvedValue(true);
  mocks.prisma.deal.updateMany.mockResolvedValue({ count: 1 });
  mocks.prisma.deal.count.mockResolvedValue(0);
  mocks.prisma.customer.update.mockResolvedValue({});
  mocks.prisma.request.updateMany.mockResolvedValue({ count: 1 });
  mocks.prisma.chat.updateMany.mockResolvedValue({ count: 1 });
  mocks.prisma.user.findMany.mockResolvedValue([]);
  mocks.getCompanyManagerIds.mockResolvedValue([]);
  mocks.notifyCompanyManager.mockResolvedValue(undefined);
  mocks.sendQualifiedLeadEvent.mockResolvedValue(undefined);
  mocks.sendPurchaseEvent.mockResolvedValue(undefined);
  mocks.sendTikTokPurchaseEvent.mockResolvedValue(null);
});

describe("processInactiveDeals (auto-loss of inactive IN_PROGRESS deals)", () => {
  it("does nothing when no deal is inactive", async () => {
    await expect(processInactiveDeals(NOW)).resolves.toEqual({ warned: 0, lost: 0 });
    expect(mocks.prisma.dealActivity.findMany).not.toHaveBeenCalled();
  });

  it("queries only IN_PROGRESS deals with an open request in companies where auto-loss is enabled", async () => {
    await processInactiveDeals(NOW);
    const [strings, ...values] = mocks.prisma.$queryRaw.mock.calls[0]!;
    const sql = (strings as string[]).join("?");
    expect(sql).toContain(`d."status" = 'IN_PROGRESS'`);
    expect(sql).toContain(`r."status" IN ('NEW', 'ASSIGNED')`);
    expect(sql).toContain(`t."afterDays" > 0`);
    expect(sql).toContain(`msg."isInternal" = false`);
    expect(values).toEqual([NOW.toISOString()]);
  });

  it("warns the assignee once a deal is idle for (afterDays - warnDays) days", async () => {
    mocks.prisma.$queryRaw.mockResolvedValue([row(13)]);

    await expect(processInactiveDeals(NOW)).resolves.toEqual({ warned: 1, lost: 0 });

    expect(mocks.prisma.dealActivity.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        dealId: "deal-1",
        userId: null,
        action: AUTO_LOSS_WARNING_ACTION,
        details: expect.objectContaining({ loseAt: daysAgo(-2).toISOString() }),
      }),
    });
    expect(mocks.sendNotification).toHaveBeenCalledOnce();
    expect(mocks.sendNotification).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "sales-1", type: "DEAL_AUTO_LOSS_WARNING", link: "/deals/deal-1" }),
    );
    expect(mocks.autoLoseInactiveDeal).not.toHaveBeenCalled();
  });

  it("does not warn twice for the same idle period", async () => {
    mocks.prisma.$queryRaw.mockResolvedValue([row(14)]);
    mocks.prisma.dealActivity.findMany.mockResolvedValue([
      { dealId: "deal-1", createdAt: daysAgo(1) },
    ]);

    await expect(processInactiveDeals(NOW)).resolves.toEqual({ warned: 0, lost: 0 });
    expect(mocks.sendNotification).not.toHaveBeenCalled();
    expect(mocks.prisma.dealActivity.create).not.toHaveBeenCalled();
  });

  it("loses the deal after afterDays of inactivity when the warning is old enough", async () => {
    mocks.prisma.$queryRaw.mockResolvedValue([row(15)]);
    mocks.prisma.dealActivity.findMany.mockResolvedValue([
      { dealId: "deal-1", createdAt: daysAgo(2) },
    ]);

    await expect(processInactiveDeals(NOW)).resolves.toEqual({ warned: 0, lost: 1 });

    expect(mocks.autoLoseInactiveDeal).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId: "comp-1",
        dealId: "deal-1",
        requestId: "req-1",
        inactiveSince: new Date(daysAgo(15).getTime() + 1),
        now: NOW,
      }),
    );
    expect(mocks.prisma.dealActivity.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: AUTO_LOST_ACTION }),
    });
    const notified = mocks.sendNotification.mock.calls.map(([n]) => n.userId).sort();
    expect(notified).toEqual(["leader-1", "sales-1"]);
    expect(mocks.sendNotification).toHaveBeenCalledWith(
      expect.objectContaining({ type: "DEAL_AUTO_LOST" }),
    );
  });

  it("only warns (never loses at once) a deal that was already long idle without a warning", async () => {
    mocks.prisma.$queryRaw.mockResolvedValue([row(40)]);

    await expect(processInactiveDeals(NOW)).resolves.toEqual({ warned: 1, lost: 0 });
    expect(mocks.autoLoseInactiveDeal).not.toHaveBeenCalled();
    // Lose date is pushed to now + warnDays, not in the past
    expect(mocks.prisma.dealActivity.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        details: expect.objectContaining({ loseAt: daysAgo(-2).toISOString() }),
      }),
    });
  });

  it("waits for the full warning period even when the deal is past afterDays", async () => {
    mocks.prisma.$queryRaw.mockResolvedValue([row(40)]);
    mocks.prisma.dealActivity.findMany.mockResolvedValue([
      { dealId: "deal-1", createdAt: daysAgo(1) },
    ]);

    await expect(processInactiveDeals(NOW)).resolves.toEqual({ warned: 0, lost: 0 });
    expect(mocks.autoLoseInactiveDeal).not.toHaveBeenCalled();
  });

  it("ignores a warning from an earlier idle period and warns again", async () => {
    // Warned 20 days ago, then activity 14 days ago reset the clock
    mocks.prisma.$queryRaw.mockResolvedValue([row(14)]);
    mocks.prisma.dealActivity.findMany.mockResolvedValue([
      { dealId: "deal-1", createdAt: daysAgo(20) },
    ]);

    await expect(processInactiveDeals(NOW)).resolves.toEqual({ warned: 1, lost: 0 });
    expect(mocks.autoLoseInactiveDeal).not.toHaveBeenCalled();
  });

  it("does not log or notify when the locked re-check finds the deal active again", async () => {
    mocks.prisma.$queryRaw.mockResolvedValue([row(16)]);
    mocks.prisma.dealActivity.findMany.mockResolvedValue([
      { dealId: "deal-1", createdAt: daysAgo(3) },
    ]);
    mocks.autoLoseInactiveDeal.mockResolvedValue(false);

    await expect(processInactiveDeals(NOW)).resolves.toEqual({ warned: 0, lost: 0 });
    expect(mocks.prisma.dealActivity.create).not.toHaveBeenCalled();
    expect(mocks.sendNotification).not.toHaveBeenCalled();
  });

  it("keeps processing other deals when one fails", async () => {
    mocks.prisma.$queryRaw.mockResolvedValue([
      row(16, { dealId: "deal-bad" }),
      row(13, { dealId: "deal-ok" }),
    ]);
    mocks.prisma.dealActivity.findMany.mockResolvedValue([
      { dealId: "deal-bad", createdAt: daysAgo(3) },
    ]);
    mocks.autoLoseInactiveDeal.mockRejectedValueOnce(new Error("db down"));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(processInactiveDeals(NOW)).resolves.toEqual({ warned: 1, lost: 0 });
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
});

describe("processStalePendingDeals (auto-approval of unreviewed submissions)", () => {
  const dealUpdatedAt = daysAgo(31);

  function pending(status: string, pendingDays: number, overrides: Record<string, unknown> = {}) {
    return {
      dealId: "deal-p",
      status,
      companyId: "comp-1",
      teamId: "team-1",
      assignedToId: "sales-1",
      customerId: "cust-1",
      customerName: "Mona",
      customerPhone: "201000000000",
      dealUpdatedAt,
      submittedAt: daysAgo(pendingDays),
      afterDays: 30,
      warnDays: 2,
      ...overrides,
    };
  }

  it("queries only the three pending statuses, measured from the matching submission activity", async () => {
    await processStalePendingDeals(NOW);
    const sql = (mocks.prisma.$queryRaw.mock.calls[0]![0] as string[]).join("?");
    expect(sql).toContain(`d."status" IN ('PENDING_LOSS_APPROVAL', 'PENDING_CONFIRMATION', 'PENDING_APPROVAL')`);
    expect(sql).toContain(`'QUALIFIED_NOT_INTERESTED'`);
    expect(sql).toContain(`'CONFIRMATION_PROPOSAL_SUBMITTED'`);
    expect(sql).toContain(`'PROPOSAL_SUBMITTED'`);
    expect(sql).toContain(`t."afterDays" > 0`);
  });

  it("warns the agent and the reviewer (team leader) before auto-approving", async () => {
    mocks.prisma.$queryRaw.mockResolvedValue([pending("PENDING_LOSS_APPROVAL", 28)]);

    await expect(processStalePendingDeals(NOW)).resolves.toEqual({ warned: 1, approved: 0 });

    expect(mocks.prisma.dealActivity.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: AUTO_APPROVE_WARNING_ACTION,
        details: expect.objectContaining({ status: "PENDING_LOSS_APPROVAL" }),
      }),
    });
    const notified = mocks.sendNotification.mock.calls.map(([n]) => n.userId).sort();
    expect(notified).toEqual(["leader-1", "sales-1"]);
    expect(mocks.sendNotification).toHaveBeenCalledWith(
      expect.objectContaining({ type: "DEAL_AUTO_APPROVE_WARNING" }),
    );
    expect(mocks.prisma.deal.updateMany).not.toHaveBeenCalled();
  });

  it("does not warn twice for the same submission", async () => {
    mocks.prisma.$queryRaw.mockResolvedValue([pending("PENDING_LOSS_APPROVAL", 29)]);
    mocks.prisma.dealActivity.findMany.mockResolvedValue([{ dealId: "deal-p", createdAt: daysAgo(1) }]);

    await expect(processStalePendingDeals(NOW)).resolves.toEqual({ warned: 0, approved: 0 });
    expect(mocks.sendNotification).not.toHaveBeenCalled();
  });

  it("auto-approves a pending loss after 30 days: LOST, request closed, LOSS_APPROVED logged as auto", async () => {
    mocks.prisma.$queryRaw.mockResolvedValue([pending("PENDING_LOSS_APPROVAL", 30)]);
    mocks.prisma.dealActivity.findMany.mockResolvedValue([{ dealId: "deal-p", createdAt: daysAgo(2) }]);

    await expect(processStalePendingDeals(NOW)).resolves.toEqual({ warned: 0, approved: 1 });

    expect(mocks.prisma.deal.updateMany).toHaveBeenCalledWith({
      where: { id: "deal-p", status: "PENDING_LOSS_APPROVAL", updatedAt: dealUpdatedAt },
      data: { status: "LOST", reviewedById: null, reviewedAt: NOW },
    });
    expect(mocks.prisma.request.updateMany).toHaveBeenCalledWith({
      where: { dealId: "deal-p", status: { in: ["NEW", "ASSIGNED"] } },
      data: expect.objectContaining({ status: "CLOSED", activeKey: null }),
    });
    expect(mocks.prisma.dealActivity.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "LOSS_APPROVED", userId: null, details: { auto: true, afterDays: 30 },
      }),
    });
    expect(mocks.sendNotification).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "sales-1", type: "LOSS_APPROVED" }),
    );
  });

  it("auto-approves a pending confirmation: CONFIRMED and customer marked CONFIRMED, request stays open", async () => {
    mocks.prisma.$queryRaw.mockResolvedValue([pending("PENDING_CONFIRMATION", 31)]);
    mocks.prisma.dealActivity.findMany.mockResolvedValue([{ dealId: "deal-p", createdAt: daysAgo(3) }]);

    await expect(processStalePendingDeals(NOW)).resolves.toEqual({ warned: 0, approved: 1 });

    expect(mocks.prisma.deal.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "CONFIRMED" }),
    }));
    expect(mocks.prisma.customer.update).toHaveBeenCalledWith({
      where: { id: "cust-1" },
      data: expect.objectContaining({ status: "CONFIRMED", statusUpdatedBy: null }),
    });
    expect(mocks.prisma.request.updateMany).not.toHaveBeenCalled();
    expect(mocks.sendNotification).toHaveBeenCalledWith(
      expect.objectContaining({ type: "DEAL_CONFIRMATION_APPROVED" }),
    );
  });

  it("auto-approves a pending win: WON, request closed, ad conversion events sent, managers notified", async () => {
    mocks.prisma.$queryRaw.mockResolvedValue([pending("PENDING_APPROVAL", 30)]);
    mocks.prisma.dealActivity.findMany.mockResolvedValue([{ dealId: "deal-p", createdAt: daysAgo(2) }]);

    await expect(processStalePendingDeals(NOW)).resolves.toEqual({ warned: 0, approved: 1 });

    expect(mocks.prisma.deal.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "WON" }),
    }));
    expect(mocks.prisma.request.updateMany).toHaveBeenCalled();
    expect(mocks.sendQualifiedLeadEvent).toHaveBeenCalledWith("cust-1", "comp-1");
    expect(mocks.sendPurchaseEvent).toHaveBeenCalledWith("deal-p");
    expect(mocks.sendTikTokPurchaseEvent).toHaveBeenCalledWith("deal-p");
    expect(mocks.notifyCompanyManager).toHaveBeenCalledWith("comp-1", expect.objectContaining({ type: "DEAL_APPROVED" }));
  });

  it("never approves at once a submission that was already old without a warning", async () => {
    mocks.prisma.$queryRaw.mockResolvedValue([pending("PENDING_APPROVAL", 90)]);

    await expect(processStalePendingDeals(NOW)).resolves.toEqual({ warned: 1, approved: 0 });
    expect(mocks.prisma.deal.updateMany).not.toHaveBeenCalled();
  });

  it("re-warns when the warning belongs to an earlier submission", async () => {
    mocks.prisma.$queryRaw.mockResolvedValue([pending("PENDING_APPROVAL", 29)]);
    mocks.prisma.dealActivity.findMany.mockResolvedValue([{ dealId: "deal-p", createdAt: daysAgo(40) }]);

    await expect(processStalePendingDeals(NOW)).resolves.toEqual({ warned: 1, approved: 0 });
  });

  it("skips side effects when a reviewer acted or the deal changed meanwhile", async () => {
    mocks.prisma.$queryRaw.mockResolvedValue([pending("PENDING_APPROVAL", 30)]);
    mocks.prisma.dealActivity.findMany.mockResolvedValue([{ dealId: "deal-p", createdAt: daysAgo(2) }]);
    mocks.prisma.deal.updateMany.mockResolvedValue({ count: 0 });

    await expect(processStalePendingDeals(NOW)).resolves.toEqual({ warned: 0, approved: 0 });
    expect(mocks.sendPurchaseEvent).not.toHaveBeenCalled();
    expect(mocks.sendTikTokPurchaseEvent).not.toHaveBeenCalled();
    expect(mocks.prisma.request.updateMany).not.toHaveBeenCalled();
    expect(mocks.sendNotification).not.toHaveBeenCalled();
  });
});
