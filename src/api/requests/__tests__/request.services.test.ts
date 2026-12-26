import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../services/notification.service.js", () => ({
  sendNotification: vi.fn().mockResolvedValue({}),
}));
const socketMock = vi.hoisted(() => {
  const emit = vi.fn();
  return { emit, to: vi.fn(() => ({ emit })) };
});
vi.mock("../../../socket.js", () => ({ io: { to: socketMock.to } }));
vi.mock("../../../lib/prisma.js", () => {
  const model = () => ({
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    count: vi.fn(),
    groupBy: vi.fn(),
    upsert: vi.fn(),
  });
  const client: any = {
    user: model(),
    company: model(),
    team: model(),
    customer: model(),
    chat: model(),
    message: model(),
    deal: model(),
    request: model(),
    requestAssignment: model(),
    requestDistributionSettings: model(),
    pullRequest: model(),
    notification: model(),
    userReviewTarget: model(),
    teamReviewTarget: model(),
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
  };
  client.$transaction = vi.fn(async (callback: (tx: any) => unknown) => callback(client));
  return { prisma: client };
});

import { prisma } from "../../../lib/prisma.js";
import { sendNotification } from "../../../services/notification.service.js";
import {
  assignRequestManually,
  attachIncomingMessageToRequest,
  autoDistributeRequests,
  autoLoseInactiveDeal,
  closeRequest,
  createManualRequest,
  createPullRequest,
  drainRequestQueue,
  listRequests,
  resolvePullRequest,
  selectNextAgent,
  startRequestQueueScheduler,
  unassignRequest,
  updateAgentRequestLimit,
  updateAvailability,
  updateDistributionSettings,
} from "../request.services.js";
import { AppError } from "../../../utils/appError.js";

const companyId = "company-1";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("request lifecycle and assignment", () => {
  it("does not let a requester approve their own pull request", async () => {
    vi.mocked(prisma.pullRequest.findFirst).mockResolvedValueOnce({
      id: "pull-own", companyId, requesterId: "sales-1", status: "PENDING",
    } as never);

    await expect(resolvePullRequest(
      "pull-own", companyId,
      { id: "sales-1", role: { permissions: ["ASSIGN_REQUESTS"] } },
      "APPROVED",
    )).rejects.toMatchObject({ statusCode: 403 });

    expect(prisma.request.findFirst).not.toHaveBeenCalled();
    expect(prisma.pullRequest.update).not.toHaveBeenCalled();
  });

  it("limits a sales user's request list to their assigned requests without READ_ALL_REQUESTS", async () => {
    vi.mocked(prisma.request.findMany).mockResolvedValue([] as never);
    vi.mocked(prisma.request.count).mockResolvedValue(0 as never);

    await listRequests(companyId, { id: "sales-1", role: { permissions: [] } }, 1, 20);

    expect(prisma.request.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { companyId, assignedToId: "sales-1" },
    }));
  });

  it("allows company-wide request listing only with READ_ALL_REQUESTS", async () => {
    vi.mocked(prisma.request.findMany).mockResolvedValue([] as never);
    vi.mocked(prisma.request.count).mockResolvedValue(0 as never);

    await listRequests(companyId, { id: "manager-1", role: { name: "MANAGER", permissions: ["READ_ALL_REQUESTS"] } }, 1, 20);

    expect(prisma.request.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { companyId } }));
  });

  it("scopes TEAM_LEADER request list to own team members plus team-assigned NEW pool (excluding company overflow)", async () => {
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([
      { id: "member-1" },
      { id: "member-2" },
    ] as never);
    vi.mocked(prisma.request.findMany).mockResolvedValue([] as never);
    vi.mocked(prisma.request.count).mockResolvedValue(0 as never);

    await listRequests(
      companyId,
      {
        id: "tl-1",
        companyId,
        teamId: "team-1",
        ledTeam: { id: "team-1" },
        role: { name: "TEAM_LEADER", permissions: ["READ_ALL_REQUESTS", "ASSIGN_REQUESTS"] },
      },
      1,
      20,
    );

    expect(prisma.request.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        companyId,
        OR: [
          { assignedToId: { in: ["tl-1", "member-1", "member-2"] } },
          { status: "NEW", assignedToId: null, teamId: { in: ["team-1"] } },
        ],
      },
    }));
  });

  it("scopes HEAD_OF_DEPARTMENT request list to department members plus department-team NEW pool", async () => {
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([
      { id: "dept-user-1" },
      { id: "dept-user-2" },
    ] as never);
    vi.mocked(prisma.team.findMany).mockResolvedValueOnce([
      { id: "team-1" },
      { id: "team-2" },
    ] as never);
    vi.mocked(prisma.request.findMany).mockResolvedValue([] as never);
    vi.mocked(prisma.request.count).mockResolvedValue(0 as never);

    await listRequests(
      companyId,
      {
        id: "hod-1",
        companyId,
        departmentId: "dept-1",
        headedDepartment: { id: "dept-1" },
        role: { name: "HEAD_OF_DEPARTMENT", permissions: ["READ_ALL_REQUESTS", "ASSIGN_REQUESTS"] },
      },
      1,
      20,
    );

    expect(prisma.request.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        companyId,
        OR: [
          { assignedToId: { in: ["hod-1", "dept-user-1", "dept-user-2"] } },
          { status: "NEW", assignedToId: null, teamId: { in: ["team-1", "team-2"] } },
        ],
      },
    }));
  });

  it("scopes reviewer request list to themselves and their reviewable users only", async () => {
    vi.mocked(prisma.userReviewTarget.findMany).mockResolvedValueOnce([
      { targetUserId: "rep-1" },
    ] as never);
    vi.mocked(prisma.teamReviewTarget.findMany).mockResolvedValueOnce([
      { team: { users: [{ id: "rep-2" }] } },
    ] as never);
    vi.mocked(prisma.request.findMany).mockResolvedValue([] as never);
    vi.mocked(prisma.request.count).mockResolvedValue(0 as never);

    await listRequests(
      companyId,
      {
        id: "reviewer-1",
        companyId,
        role: { name: "QA", permissions: ["REVIEW_USERS"] },
      },
      1,
      20,
    );

    expect(prisma.request.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        companyId,
        assignedToId: { in: ["reviewer-1", "rep-1", "rep-2"] },
      },
    }));
  });

  it("blocks TEAM_LEADER from assigning a request to a user outside their team or stealing another team's request", async () => {
    const teamLeader = {
      id: "tl-1",
      companyId,
      teamId: "team-1",
      ledTeam: { id: "team-1" },
      role: { name: "TEAM_LEADER", permissions: ["ASSIGN_REQUESTS"] },
    };

    // Case 1: unassigned NEW request, but target user is outside team -> 403
    vi.mocked(prisma.request.findFirst).mockResolvedValueOnce({
      id: "req-new",
      companyId,
      status: "NEW",
      assignedToId: null,
    } as never);
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([{ id: "member-1" }] as never);

    await expect(
      assignRequestManually("req-new", companyId, teamLeader, "other-team-user"),
    ).rejects.toMatchObject({ statusCode: 403 });

    // Case 2: request already assigned to another team -> 403
    vi.mocked(prisma.request.findFirst).mockResolvedValueOnce({
      id: "req-other-team",
      companyId,
      status: "ASSIGNED",
      assignedToId: "other-team-user",
    } as never);
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([{ id: "member-1" }] as never);

    await expect(
      assignRequestManually("req-other-team", companyId, teamLeader, "member-1"),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it("blocks TEAM_LEADER from approving a pull request for a user outside their team", async () => {
    vi.mocked(prisma.pullRequest.findFirst).mockResolvedValueOnce({
      id: "pull-other",
      companyId,
      requesterId: "other-team-user",
      status: "PENDING",
    } as never);
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([{ id: "member-1" }] as never);

    await expect(
      resolvePullRequest(
        "pull-other",
        companyId,
        {
          id: "tl-1",
          companyId,
          teamId: "team-1",
          ledTeam: { id: "team-1" },
          role: { name: "TEAM_LEADER", permissions: ["ASSIGN_REQUESTS"] },
        },
        "APPROVED",
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it("does not let a sales user close an unassigned request even with ASSIGN_REQUESTS", async () => {
    vi.mocked(prisma.request.findFirst).mockResolvedValueOnce(null as never);

    await expect(closeRequest("request-1", companyId, {
      id: "sales-1",
      role: { permissions: ["ASSIGN_REQUESTS"] },
    })).rejects.toMatchObject({ statusCode: 404 });

    expect(prisma.request.findFirst).toHaveBeenCalledWith({
      where: {
        id: "request-1",
        companyId,
        assignedToId: "sales-1",
        status: { in: ["NEW", "ASSIGNED"] },
      },
    });
    expect(prisma.request.update).not.toHaveBeenCalled();
  });

  it("pauses queue draining when the Request table is not migrated", async () => {
    vi.useFakeTimers();
    vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([
      { requestTableExists: false },
    ] as never);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const scheduler = startRequestQueueScheduler();

    try {
      await vi.advanceTimersByTimeAsync(30_000);

      expect(prisma.request.findMany).not.toHaveBeenCalled();
      expect(warning).toHaveBeenCalledOnce();
    } finally {
      clearInterval(scheduler);
      vi.useRealTimers();
      warning.mockRestore();
    }
  });

  it("attaches messages to an existing open request without creating another deal", async () => {
    const request = {
      id: "request-1",
      companyId,
      customerId: "customer-1",
      chatId: "chat-1",
      assignedToId: "agent-1",
    };
    vi.mocked(prisma.request.findFirst).mockResolvedValueOnce(request as never);
    vi.mocked(prisma.request.findUnique).mockResolvedValueOnce(request as never);
    vi.mocked(prisma.request.update).mockResolvedValueOnce(request as never);

    const attached = await attachIncomingMessageToRequest({
      companyId,
      customerId: "customer-1",
      chatId: "chat-1",
      customerName: "عميل",
    });

    expect(attached).toMatchObject({ id: request.id, assignedToId: request.assignedToId });
    expect(prisma.request.create).not.toHaveBeenCalled();
    expect(prisma.deal.create).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).toHaveBeenCalled();
  });

  it("creates a fresh request and routes to sticky agent when returning customer has a previous deal and agent is online", async () => {
    vi.mocked(prisma.request.findFirst).mockResolvedValueOnce(null as never);
    vi.mocked(prisma.deal.findFirst).mockResolvedValueOnce({
      id: "deal-old",
      assignedToId: "agent-prev",
      teamId: "team-1",
    } as never);
    vi.mocked(prisma.user.findFirst).mockResolvedValueOnce({
      id: "agent-prev",
      teamId: "team-1",
      availability: "ONLINE",
    } as never);
    vi.mocked(prisma.deal.create).mockResolvedValueOnce({ id: "deal-sticky" } as never);
    vi.mocked(prisma.request.create).mockResolvedValueOnce({
      id: "request-sticky",
      companyId,
      customerId: "customer-1",
      dealId: "deal-sticky",
      assignedToId: "agent-prev",
      status: "ASSIGNED",
    } as never);
    vi.mocked(prisma.request.findUnique)
      .mockResolvedValueOnce({ id: "request-sticky", assignedToId: "agent-prev" } as never);

    const result = await attachIncomingMessageToRequest({
      companyId,
      customerId: "customer-1",
      chatId: "chat-1",
      customerName: "عميل قديم",
    });

    expect(prisma.deal.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        companyId,
        customerId: "customer-1",
        assignedToId: "agent-prev",
        status: "IN_PROGRESS",
      }),
    }));
    expect(prisma.request.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        dealId: "deal-sticky",
        assignedToId: "agent-prev",
        status: "ASSIGNED",
      }),
    }));
    expect(sendNotification).toHaveBeenCalledWith(expect.objectContaining({
      userId: "agent-prev",
    }));
    expect(result.id).toBe("request-sticky");
  });

  it("routes a returning customer to their previous agent even when that agent is OFFLINE", async () => {
    vi.mocked(prisma.request.findFirst).mockResolvedValueOnce(null as never);
    // Priority 1: WON deal check -> returns previous WON agent
    vi.mocked(prisma.deal.findFirst).mockResolvedValueOnce({
      assignedToId: "agent-offline",
    } as never);
    vi.mocked(prisma.user.findFirst).mockResolvedValueOnce({
      id: "agent-offline",
      teamId: "team-1",
      availability: "OFFLINE",
    } as never);
    vi.mocked(prisma.deal.create).mockResolvedValueOnce({ id: "deal-sticky-offline" } as never);
    vi.mocked(prisma.request.create).mockResolvedValueOnce({
      id: "request-sticky-offline",
      companyId,
      customerId: "customer-1",
      dealId: "deal-sticky-offline",
      assignedToId: "agent-offline",
      status: "ASSIGNED",
    } as never);
    vi.mocked(prisma.request.findUnique)
      .mockResolvedValueOnce({ id: "request-sticky-offline", assignedToId: "agent-offline" } as never);

    const result = await attachIncomingMessageToRequest({
      companyId,
      customerId: "customer-1",
      chatId: "chat-1",
      customerName: "عميل سابق",
    });

    expect(prisma.deal.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        assignedToId: "agent-offline",
      }),
    }));
    expect(prisma.request.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        dealId: "deal-sticky-offline",
        status: "ASSIGNED",
        assignedToId: "agent-offline",
      }),
    }));
    expect(prisma.requestAssignment.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        action: "AUTO_ASSIGNED",
        details: { sticky: true, wasWonCustomer: true, wasOffline: true },
      }),
    }));
    expect(result.id).toBe("request-sticky-offline");
  });

  it("assigns the FIFO queue by fewest open requests", async () => {
    const queue = [
      { id: "request-1", dealId: "deal-1", chatId: null, assignments: [{ userId: "agent-old" }] },
      { id: "request-2", dealId: "deal-2", chatId: null, assignments: [] },
    ];
    vi.mocked(prisma.requestDistributionSettings.findUnique).mockResolvedValueOnce({
      maxOpenPerAgent: 2,
    } as never);
    vi.mocked(prisma.request.findMany)
      .mockResolvedValueOnce(queue as never)
      .mockResolvedValueOnce([
        { id: "request-1", companyId, customer: { name: "عميل", phone: null } },
        { id: "request-2", companyId, customer: { name: "عميل", phone: null } },
      ] as never);
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([
      { id: "agent-b", onlineSince: new Date(Date.now() - 60_000) },
      { id: "agent-a", onlineSince: new Date(Date.now() - 120_000) },
    ] as never);
    vi.mocked(prisma.request.groupBy).mockResolvedValueOnce([
      { assignedToId: "agent-a", _count: { _all: 1 } },
    ] as never);
    vi.mocked(prisma.request.updateMany).mockResolvedValue({ count: 1 } as never);
    vi.mocked(prisma.request.findUnique).mockResolvedValue({
      id: "request-result",
      companyId,
      customer: { name: "عميل", phone: null },
    } as never);

    const assignments = await drainRequestQueue(companyId);

    expect(assignments).toEqual([
      { requestId: "request-1", userId: "agent-b" },
      { requestId: "request-2", userId: "agent-a" },
    ]);
    expect(prisma.user.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        OR: [
          { companyId },
          { managedCompany: { is: { id: companyId } } },
        ],
        availability: "ONLINE",
        role: { permissions: { has: "RECEIVE_REQUESTS" } },
      }),
    }));
    expect(prisma.request.updateMany).toHaveBeenNthCalledWith(1, expect.objectContaining({
      where: expect.objectContaining({ id: "request-1" }),
    }));
    expect(prisma.request.updateMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
      where: expect.objectContaining({ id: "request-2" }),
    }));
  });

  it("drains large queues in short locked batches", async () => {
    let remaining = Array.from({ length: 26 }, (_, index) => ({
      id: `request-${index}`,
      dealId: `deal-${index}`,
      chatId: null,
    }));
    const requestFindMany = prisma.request.findMany as unknown as ReturnType<typeof vi.fn>;
    const requestUpdateMany = prisma.request.updateMany as unknown as ReturnType<typeof vi.fn>;
    vi.mocked(prisma.requestDistributionSettings.findUnique).mockResolvedValue({
      maxOpenPerAgent: 30,
    } as never);
    requestFindMany.mockImplementation(async (args: any) => {
      return remaining.slice(0, args.take) as never;
    });
    vi.mocked(prisma.user.findMany).mockResolvedValue([
      { id: "agent-1", onlineSince: new Date() },
    ] as never);
    vi.mocked(prisma.request.groupBy).mockResolvedValue([] as never);
    requestUpdateMany.mockImplementation(async (args: any) => {
      const previousLength = remaining.length;
      remaining = remaining.filter((item) => item.id !== args.where.id);
      return { count: previousLength - remaining.length } as never;
    });
    vi.mocked(prisma.request.findUnique).mockResolvedValue({
      id: "request",
      companyId,
      customer: { name: "عميل", phone: null },
    } as never);

    const assignments = await drainRequestQueue(companyId);

    expect(assignments).toHaveLength(26);
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(prisma.request.findMany).toHaveBeenNthCalledWith(1, expect.objectContaining({
      take: 25,
    }));
    expect(prisma.request.findMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
      take: 25,
    }));
  });

  it("serializes concurrent inbound messages so one customer gets one open request", async () => {
    let tail = Promise.resolve();
    const tx = prisma.$transaction as unknown as ReturnType<typeof vi.fn>;
    tx.mockImplementation(async (callback: (tx: typeof prisma) => unknown) => {
      let release!: () => void;
      const previous = tail;
      tail = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      try {
        return await callback(prisma);
      } finally {
        release();
      }
    });

    let openRequest: { id: string; companyId: string; customerId: string; chatId: string; dealId: string } | null = null;
    const requestFindFirst = prisma.request.findFirst as unknown as ReturnType<typeof vi.fn>;
    const requestCreate = prisma.request.create as unknown as ReturnType<typeof vi.fn>;
    const requestFindUnique = prisma.request.findUnique as unknown as ReturnType<typeof vi.fn>;
    const requestUpdate = prisma.request.update as unknown as ReturnType<typeof vi.fn>;
    requestFindFirst.mockImplementation(async (args: any) => {
      if (args.where.status === "CLOSED") return null as never;
      return openRequest as never;
    });
    vi.mocked(prisma.requestDistributionSettings.findUnique).mockResolvedValue(null as never);
    vi.mocked(prisma.deal.findFirst).mockResolvedValueOnce(null as never);
    vi.mocked(prisma.deal.create).mockResolvedValueOnce({ id: "deal-1" } as never);
    requestCreate.mockImplementation(async () => {
      openRequest = {
        id: "request-1",
        companyId,
        customerId: "customer-1",
        chatId: "chat-1",
        dealId: "deal-1",
      };
      return openRequest as never;
    });
    requestFindUnique.mockImplementation(async () => openRequest as never);
    requestUpdate.mockImplementation(async () => ({
      id: openRequest!.id,
      assignedToId: null,
    } as never));
    vi.mocked(prisma.request.findMany).mockResolvedValue([] as never);

    const inputs = {
      companyId,
      customerId: "customer-1",
      chatId: "chat-1",
      customerName: "عميل",
    };
    const [first, second] = await Promise.all([
      attachIncomingMessageToRequest(inputs),
      attachIncomingMessageToRequest(inputs),
    ]);

    expect(first.id).toBe(second.id);
    expect(prisma.request.create).toHaveBeenCalledTimes(1);
    expect(prisma.$executeRaw).toHaveBeenCalled();
  });

  it("serializes an offline presence change with assignment eligibility", async () => {
    const previousOnlineSince = new Date("2026-12-01T07:00:00.000Z");
    vi.mocked(prisma.user.findUnique)
      .mockResolvedValueOnce({
        id: "agent-1",
        companyId,
        availability: "ONLINE",
        onlineSince: previousOnlineSince,
        lastOfflineAt: null,
        role: { permissions: ["RECEIVE_REQUESTS"] },
      } as never)
      .mockResolvedValueOnce({
        id: "agent-1",
        companyId,
        availability: "ONLINE",
        onlineSince: previousOnlineSince,
        lastOfflineAt: null,
        role: { permissions: ["RECEIVE_REQUESTS"] },
      } as never);
    vi.mocked(prisma.user.update).mockResolvedValueOnce({
      id: "agent-1",
      companyId,
      availability: "OFFLINE",
      onlineSince: previousOnlineSince,
      lastOfflineAt: new Date(),
    } as never);
    vi.mocked(prisma.requestDistributionSettings.findUnique).mockResolvedValueOnce(null as never);
    vi.mocked(prisma.request.findMany).mockResolvedValueOnce([] as never);

    const result = await updateAvailability("agent-1", "OFFLINE");

    expect(prisma.$executeRaw).toHaveBeenCalled();
    expect(prisma.user.update).toHaveBeenCalledWith(expect.objectContaining({
      data: {
        availability: "OFFLINE",
        onlineSince: previousOnlineSince,
        lastOfflineAt: expect.any(Date),
      },
    }));
    expect(result.availability).toBe("OFFLINE");
  });

  it("does not assign to an agent whose offline change wins the company lock", async () => {
    let tail = Promise.resolve();
    const tx = prisma.$transaction as unknown as ReturnType<typeof vi.fn>;
    tx.mockImplementation(async (callback: (tx: typeof prisma) => unknown) => {
      let release!: () => void;
      const previous = tail;
      tail = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      try {
        return await callback(prisma);
      } finally {
        release();
      }
    });
    let availability = "ONLINE";
    const userFindUnique = prisma.user.findUnique as unknown as ReturnType<typeof vi.fn>;
    const userUpdate = prisma.user.update as unknown as ReturnType<typeof vi.fn>;
    userFindUnique.mockImplementation(async () => ({
      id: "agent-1",
      companyId,
      availability,
      onlineSince: new Date(),
    }));
    userUpdate.mockImplementation(async (args: any) => {
      availability = args.data.availability;
      return { id: "agent-1", companyId, availability, onlineSince: null };
    });
    vi.mocked(prisma.requestDistributionSettings.findUnique).mockResolvedValue(null as never);
    vi.mocked(prisma.request.findMany)
      .mockResolvedValueOnce([{
        id: "request-1",
        dealId: "deal-1",
        chatId: null,
        assignments: [],
      }] as never)
      .mockResolvedValueOnce([{
        id: "request-1",
        dealId: "deal-1",
        chatId: null,
        assignments: [],
      }] as never);
    vi.mocked(prisma.user.findMany).mockResolvedValue([] as never);

    await Promise.all([
      updateAvailability("agent-1", "OFFLINE"),
      drainRequestQueue(companyId),
    ]);

    expect(availability).toBe("OFFLINE");
    expect(prisma.request.updateMany).not.toHaveBeenCalled();
  });

  it("rejects manual duplicates and only allows same-company manual assignment", async () => {
    vi.mocked(prisma.customer.findUnique).mockResolvedValueOnce({
      id: "customer-1",
      companyId,
      phone: "+201012345678",
    } as never);
    vi.mocked(prisma.request.findFirst).mockResolvedValueOnce({ id: "request-existing" } as never);

    await expect(createManualRequest(
      { companyId, phone: "+201012345678" },
      { id: "creator", companyId },
    )).rejects.toMatchObject({ statusCode: 409 });
    expect(prisma.request.create).not.toHaveBeenCalled();

    vi.mocked(prisma.customer.findUnique).mockResolvedValueOnce(null as never);
    vi.mocked(prisma.customer.create).mockResolvedValueOnce({
      id: "customer-2",
      companyId,
      phone: "+201011111111",
      name: "عميل",
    } as never);
    vi.mocked(prisma.request.findFirst).mockResolvedValueOnce(null as never);
    vi.mocked(prisma.user.findFirst).mockResolvedValueOnce(null as never);
    await expect(createManualRequest(
      { companyId, phone: "+201011111111", assignedToId: "other-company-agent" },
      { id: "creator", companyId },
    )).rejects.toBeInstanceOf(AppError);
  });

  it("creates a deal and records MANUAL_CREATE for a manually assigned request", async () => {
    vi.mocked(prisma.customer.findFirst).mockResolvedValueOnce({
      id: "customer-1",
      companyId,
      phone: "+201012345678",
      name: "عميل",
    } as never);
    vi.mocked(prisma.request.findFirst).mockResolvedValueOnce(null as never);
    vi.mocked(prisma.user.findFirst).mockResolvedValueOnce({
      id: "agent-2",
      name: "Agent 2",
    } as never);
    vi.mocked(prisma.chat.findFirst).mockResolvedValueOnce(null as never);
    vi.mocked(prisma.chat.create).mockResolvedValueOnce({ id: "chat-1" } as never);
    vi.mocked(prisma.deal.create).mockResolvedValueOnce({ id: "deal-1" } as never);
    vi.mocked(prisma.request.create).mockResolvedValueOnce({
      id: "request-1",
      companyId,
      assignedToId: "agent-2",
      customer: { name: "عميل" },
      deal: { id: "deal-1" },
    } as never);

    const result = await createManualRequest(
      { companyId, customerId: "customer-1", assignedToId: "agent-2" },
      { id: "creator", companyId },
    );

    expect(prisma.deal.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ companyId, customerId: "customer-1" }),
    }));
    expect(prisma.requestAssignment.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ requestId: "request-1", action: "MANUAL_CREATE" }),
    }));
    expect(prisma.requestAssignment.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ requestId: "request-1", userId: "agent-2", action: "MANUAL_ASSIGNED" }),
    }));
    expect(result.id).toBe("request-1");
  });

  it("manually assigns an open request to a same-company RECEIVE_REQUESTS user", async () => {
    const current = {
      id: "request-1",
      companyId,
      status: "NEW",
      dealId: "deal-1",
      chatId: "chat-1",
    };
    const assigned = {
      ...current,
      status: "ASSIGNED",
      assignedToId: "agent-2",
      customer: { name: "عميل", phone: "+201012345678" },
      deal: { id: "deal-1", assignedToId: "agent-2" },
    };
    vi.mocked(prisma.request.findFirst).mockResolvedValueOnce(current as never);
    vi.mocked(prisma.user.findFirst).mockResolvedValueOnce({ id: "agent-2" } as never);
    vi.mocked(prisma.deal.update).mockResolvedValueOnce(assigned.deal as never);
    vi.mocked(prisma.chat.updateMany).mockResolvedValueOnce({ count: 1 } as never);
    vi.mocked(prisma.request.update).mockResolvedValueOnce(assigned as never);

    const result = await assignRequestManually(
      "request-1",
      companyId,
      { id: "leader-1" },
      "agent-2",
    );

    expect(result).toMatchObject({ id: "request-1", status: "ASSIGNED", assignedToId: "agent-2" });
    expect(prisma.$executeRaw).toHaveBeenCalled();
    expect(prisma.request.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "request-1", companyId, status: { in: ["NEW", "ASSIGNED"] } },
    }));
    expect(prisma.user.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        AND: [{ id: "agent-2" }, expect.objectContaining({ OR: expect.any(Array) })],
        role: { permissions: { has: "RECEIVE_REQUESTS" } },
      }),
    }));
    expect(prisma.request.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "request-1" },
      data: expect.objectContaining({
        assignedToId: "agent-2",
        status: "ASSIGNED",
        assignedAt: expect.any(Date),
      }),
    }));
    expect(prisma.deal.update).toHaveBeenCalledWith({
      where: { id: "deal-1" },
      data: { assignedToId: "agent-2", status: "IN_PROGRESS" },
    });
    expect(prisma.chat.updateMany).toHaveBeenCalledWith({
      where: { id: "chat-1" },
      data: { userId: "agent-2", assignedTo: "agent-2", assignedAt: expect.any(Date), isArchived: false },
    });
    expect(prisma.requestAssignment.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        requestId: "request-1",
        userId: "agent-2",
        assignedById: "leader-1",
        action: "MANUAL_ASSIGNED",
      }),
    }));
    expect(socketMock.to).toHaveBeenCalledWith("user:agent-2");
    expect(socketMock.to).toHaveBeenCalledWith(`company:${companyId}`);
    expect(socketMock.emit).toHaveBeenCalledWith("requestAssigned", expect.any(Object));
    expect(socketMock.emit).toHaveBeenCalledWith("requestUpdated", expect.any(Object));
    expect(sendNotification).toHaveBeenCalledWith(expect.objectContaining({
      userId: "agent-2",
      type: "REQUEST_ASSIGNED",
    }));
  });

  it("rejects manual assignment when the target lacks RECEIVE_REQUESTS", async () => {
    vi.mocked(prisma.request.findFirst).mockResolvedValueOnce({
      id: "request-1",
      companyId,
      status: "NEW",
      dealId: "deal-1",
      chatId: null,
    } as never);
    vi.mocked(prisma.user.findFirst).mockResolvedValueOnce(null as never);

    await expect(assignRequestManually(
      "request-1",
      companyId,
      { id: "leader-1" },
      "agent-2",
    )).rejects.toMatchObject({ statusCode: 400 });

    expect(prisma.request.update).not.toHaveBeenCalled();
    expect(prisma.deal.update).not.toHaveBeenCalled();
    expect(prisma.requestAssignment.create).not.toHaveBeenCalled();
  });

  it("creates a new-request pull for an online eligible user and notifies reviewers", async () => {
    const createdPull = {
      id: "pull-1",
      requestId: null,
      requesterId: "agent-1",
      pendingKey: "pull:agent-1",
      status: "PENDING",
    };
    vi.mocked(prisma.user.findFirst).mockResolvedValueOnce({ id: "agent-1" } as never);
    vi.mocked(prisma.pullRequest.findFirst).mockResolvedValueOnce(null as never);
    vi.mocked(prisma.pullRequest.create).mockResolvedValueOnce(createdPull as never);
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([
      { id: "reviewer-1" },
      { id: "reviewer-2" },
    ] as never);

    const result = await createPullRequest(
      companyId,
      { id: "agent-1", name: "Agent" },
      "Ready for another customer",
    );

    expect(result).toEqual(createdPull);
    expect(prisma.user.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        AND: [
          { id: "agent-1" },
          { OR: [{ companyId }, { managedCompany: { is: { id: companyId } } }] },
          { availability: "ONLINE" },
          { role: { permissions: { has: "RECEIVE_REQUESTS" } } },
        ],
      },
    }));
    expect(prisma.pullRequest.findFirst).toHaveBeenCalledWith({
      where: { requesterId: "agent-1", status: "PENDING" },
    });
    expect(prisma.pullRequest.create).toHaveBeenCalledWith({
      data: {
        companyId,
        requesterId: "agent-1",
        isOutOfHours: false,
        pendingKey: "pull:agent-1",
        reason: "Ready for another customer",
      },
    });
    expect(prisma.user.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        role: { permissions: { has: "ASSIGN_REQUESTS" } },
      }),
    }));
    expect(socketMock.to).toHaveBeenCalledWith(`company:${companyId}`);
    expect(socketMock.emit).toHaveBeenCalledWith("pullRequestCreated", { pull: createdPull, isOutOfHours: false });
    expect(sendNotification).toHaveBeenCalledTimes(2);
    expect(sendNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: "reviewer-1" }));
    expect(sendNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: "reviewer-2" }));
  });

  it.each(["offline", "without RECEIVE_REQUESTS"])(
    "rejects pull creation when the requester is %s",
    async () => {
      vi.mocked(prisma.user.findFirst).mockResolvedValueOnce(null as never);

      await expect(createPullRequest(companyId, { id: "agent-1" })).rejects.toMatchObject({
        statusCode: 403,
      });

      expect(prisma.pullRequest.create).not.toHaveBeenCalled();
    },
  );

  it("rejects a second pending pull by the same user", async () => {
    vi.mocked(prisma.user.findFirst).mockResolvedValueOnce({ id: "agent-1" } as never);
    vi.mocked(prisma.pullRequest.findFirst).mockResolvedValueOnce({ id: "pull-existing" } as never);

    await expect(createPullRequest(companyId, { id: "agent-1" })).rejects.toMatchObject({
      statusCode: 409,
    });

    expect(prisma.pullRequest.create).not.toHaveBeenCalled();
  });

  it("approves a pull by assigning the oldest queued request to the requester", async () => {
    const queuedRequest = {
      id: "request-oldest",
      companyId,
      dealId: "deal-1",
      chatId: "chat-1",
      status: "NEW",
      createdAt: new Date(0),
    };
    const assignedRequest = {
      ...queuedRequest,
      status: "ASSIGNED",
      assignedToId: "agent-1",
      customer: { name: "عميل", phone: "+201012345678" },
      deal: { id: "deal-1", assignedToId: "agent-1" },
    };
    vi.mocked(prisma.pullRequest.findFirst).mockResolvedValueOnce({
      id: "pull-1",
      companyId,
      requesterId: "agent-1",
      requestId: null,
      status: "PENDING",
    } as never);
    vi.mocked(prisma.user.findFirst).mockResolvedValueOnce({ id: "agent-1" } as never);
    vi.mocked(prisma.request.findFirst).mockResolvedValueOnce(queuedRequest as never);
    vi.mocked(prisma.requestDistributionSettings.findUnique).mockResolvedValueOnce({
      maxOpenPerAgent: 3,
    } as never);
    vi.mocked(prisma.request.count).mockResolvedValueOnce(1 as never);
    vi.mocked(prisma.request.update).mockResolvedValueOnce(assignedRequest as never);
    vi.mocked(prisma.pullRequest.update).mockResolvedValueOnce({
      id: "pull-1",
      requesterId: "agent-1",
      status: "APPROVED",
    } as never);

    const result = await resolvePullRequest("pull-1", companyId, { id: "reviewer" }, "APPROVED");

    expect(prisma.request.findFirst).toHaveBeenCalledWith({
      where: { companyId, status: "NEW", assignedToId: null },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    expect(prisma.request.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "request-oldest" },
      data: expect.objectContaining({
        status: "ASSIGNED",
        assignedToId: "agent-1",
        assignedAt: expect.any(Date),
      }),
    }));
    expect(prisma.deal.update).toHaveBeenCalledWith({
      where: { id: "deal-1" },
      data: { assignedToId: "agent-1", status: "IN_PROGRESS" },
    });
    expect(prisma.chat.updateMany).toHaveBeenCalledWith({
      where: { id: "chat-1" },
      data: { userId: "agent-1", assignedTo: "agent-1", assignedAt: expect.any(Date), isArchived: false },
    });
    expect(prisma.requestAssignment.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        requestId: "request-oldest",
        userId: "agent-1",
        action: "PULL_APPROVED",
      }),
    }));
    expect(prisma.pullRequest.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "APPROVED", pendingKey: null }),
    }));
    expect(sendNotification).toHaveBeenCalledWith(expect.objectContaining({
      userId: "agent-1",
      type: "PULLREQUESTAPPROVED",
    }));
    expect(result.status).toBe("APPROVED");
  });

  it("rejects approval if the requester is no longer online and eligible", async () => {
    vi.mocked(prisma.pullRequest.findFirst).mockResolvedValueOnce({
      id: "pull-1",
      companyId,
      requesterId: "agent-1",
      status: "PENDING",
    } as never);
    vi.mocked(prisma.user.findFirst).mockResolvedValueOnce(null as never);

    await expect(resolvePullRequest(
      "pull-1",
      companyId,
      { id: "reviewer", role: { permissions: ["ASSIGN_REQUESTS"] } },
      "APPROVED",
      true,
    )).rejects.toMatchObject({ statusCode: 409 });

    expect(prisma.user.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        AND: expect.arrayContaining([
          { availability: "ONLINE" },
          { role: { permissions: { has: "RECEIVE_REQUESTS" } } },
        ]),
      }),
    }));
    expect(prisma.request.findFirst).not.toHaveBeenCalled();
    expect(prisma.pullRequest.update).not.toHaveBeenCalled();
  });

  it("returns 409 when an approved pull has no queued request", async () => {
    vi.mocked(prisma.pullRequest.findFirst).mockResolvedValueOnce({
      id: "pull-1",
      companyId,
      requesterId: "agent-1",
      status: "PENDING",
    } as never);
    vi.mocked(prisma.user.findFirst).mockResolvedValueOnce({ id: "agent-1" } as never);
    vi.mocked(prisma.request.findFirst).mockResolvedValueOnce(null as never);

    await expect(resolvePullRequest(
      "pull-1",
      companyId,
      { id: "reviewer" },
      "APPROVED",
    )).rejects.toMatchObject({
      statusCode: 409,
      message: "لا توجد طلبات في الانتظار",
    });

    expect(prisma.pullRequest.update).not.toHaveBeenCalled();
  });

  it("does not approve a pull when the requester is at capacity", async () => {
    vi.mocked(prisma.pullRequest.findFirst).mockResolvedValueOnce({
      id: "pull-1",
      companyId,
      requesterId: "agent-1",
      status: "PENDING",
    } as never);
    vi.mocked(prisma.user.findFirst).mockResolvedValueOnce({ id: "agent-1" } as never);
    vi.mocked(prisma.request.findFirst).mockResolvedValueOnce({
      id: "request-1",
      companyId,
      dealId: "deal-1",
      chatId: null,
    } as never);
    vi.mocked(prisma.requestDistributionSettings.findUnique).mockResolvedValueOnce({
      maxOpenPerAgent: 1,
    } as never);
    vi.mocked(prisma.request.count).mockResolvedValueOnce(1 as never);

    await expect(resolvePullRequest(
      "pull-1",
      companyId,
      { id: "reviewer" },
      "APPROVED",
    )).rejects.toMatchObject({ statusCode: 409 });

    expect(prisma.request.update).not.toHaveBeenCalled();
    expect(prisma.pullRequest.update).not.toHaveBeenCalled();
  });

  it("allows an authorized approver to exceed capacity and records the override", async () => {
    const assignedRequest = {
      id: "request-1",
      companyId,
      dealId: "deal-1",
      status: "ASSIGNED",
      assignedToId: "agent-1",
      customer: { name: "عميل", phone: "+201012345678" },
      deal: { id: "deal-1", assignedToId: "agent-1" },
    };
    vi.mocked(prisma.pullRequest.findFirst).mockResolvedValueOnce({
      id: "pull-1",
      companyId,
      requesterId: "agent-1",
      status: "PENDING",
    } as never);
    vi.mocked(prisma.user.findFirst).mockResolvedValueOnce({ id: "agent-1" } as never);
    vi.mocked(prisma.request.findFirst).mockResolvedValueOnce({
      id: "request-1",
      companyId,
      dealId: "deal-1",
      chatId: null,
    } as never);
    vi.mocked(prisma.requestDistributionSettings.findUnique).mockResolvedValueOnce({
      maxOpenPerAgent: 1,
    } as never);
    vi.mocked(prisma.request.count).mockResolvedValueOnce(1 as never);
    vi.mocked(prisma.request.update).mockResolvedValueOnce(assignedRequest as never);
    vi.mocked(prisma.pullRequest.update).mockResolvedValueOnce({
      id: "pull-1",
      requesterId: "agent-1",
      status: "APPROVED",
    } as never);

    await resolvePullRequest(
      "pull-1",
      companyId,
      { id: "reviewer", role: { permissions: ["ASSIGN_REQUESTS"] } },
      "APPROVED",
      true,
    );

    expect(prisma.requestAssignment.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        requestId: "request-1",
        userId: "agent-1",
        action: "PULL_APPROVED",
        details: { overrideLimit: true },
      }),
    }));
    expect(prisma.request.update).toHaveBeenCalled();
  });

  it("does not allow a reviewer without ASSIGN_REQUESTS to override capacity", async () => {
    await expect(resolvePullRequest(
      "pull-1",
      companyId,
      { id: "reviewer" },
      "APPROVED",
      true,
    )).rejects.toMatchObject({ statusCode: 403 });

    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("rejects a pull without assigning a request and notifies its requester", async () => {
    vi.mocked(prisma.pullRequest.findFirst).mockResolvedValueOnce({
      id: "pull-1",
      companyId,
      requesterId: "agent-1",
      requestId: null,
      status: "PENDING",
    } as never);
    vi.mocked(prisma.pullRequest.update).mockResolvedValueOnce({
      id: "pull-1",
      requesterId: "agent-1",
      status: "REJECTED",
    } as never);

    const result = await resolvePullRequest("pull-1", companyId, { id: "reviewer" }, "REJECTED");

    expect(result.status).toBe("REJECTED");
    expect(prisma.request.update).not.toHaveBeenCalled();
    expect(prisma.deal.update).not.toHaveBeenCalled();
    expect(sendNotification).toHaveBeenCalledTimes(1);
    expect(sendNotification).toHaveBeenCalledWith(expect.objectContaining({
      userId: "agent-1",
      type: "PULLREQUESTREJECTED",
    }));
  });

  it("paces auto-distribution to 1 request per hour during the first 2 hours and distributes fairly round-robin", async () => {
    const workingHours = [
      { dayOfWeek: 4, isWorkingDay: true, startTime: "09:00", endTime: "17:00" },
    ];
    vi.mocked(prisma.company.findUnique).mockResolvedValueOnce({
      timezone: "UTC",
      workingHours,
    } as never);
    vi.mocked(prisma.requestDistributionSettings.findUnique).mockResolvedValueOnce({
      maxOpenPerAgent: 10,
    } as never);
    vi.mocked(prisma.request.findMany)
      .mockResolvedValueOnce([
        { id: "req-1", dealId: "d1", chatId: null, customerId: "c1" },
        { id: "req-2", dealId: "d2", chatId: null, customerId: "c2" },
        { id: "req-3", dealId: "d3", chatId: null, customerId: "c3" },
      ] as never)
      .mockResolvedValueOnce([
        { id: "req-1", companyId, customer: { name: "A" } },
        { id: "req-2", companyId, customer: { name: "B" } },
      ] as never);
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([
      { id: "agent-1", onlineSince: new Date("2026-11-26T08:55:00Z"), teamId: "t1", maxOpenRequests: null },
      { id: "agent-2", onlineSince: new Date("2026-11-26T08:56:00Z"), teamId: "t1", maxOpenRequests: null },
    ] as never);
    vi.mocked(prisma.request.groupBy).mockResolvedValueOnce([] as never);
    vi.mocked(prisma.request.updateMany).mockResolvedValue({ count: 1 } as never);

    // Hour 1 (09:20 UTC on Thursday): max 1 request per agent -> only 2 of 3 assigned (1 each)
    const assigned = await drainRequestQueue(companyId, {
      now: new Date("2026-11-26T09:20:00Z"),
    });

    expect(assigned).toEqual([
      { requestId: "req-1", userId: "agent-1" },
      { requestId: "req-2", userId: "agent-2" },
    ]);
  });

  it("does not auto-distribute outside company working hours", async () => {
    vi.mocked(prisma.company.findUnique).mockResolvedValueOnce({
      timezone: "UTC",
      workingHours: [
        { dayOfWeek: 4, isWorkingDay: true, startTime: "09:00", endTime: "17:00" },
      ],
    } as never);

    const assigned = await drainRequestQueue(companyId, {
      now: new Date("2026-11-26T18:30:00Z"),
    });

    expect(assigned).toEqual([]);
    expect(prisma.request.findMany).not.toHaveBeenCalled();
  });

  it("respects per-agent maxOpenRequests override and distributes fairly via autoDistributeRequests", async () => {
    vi.mocked(prisma.company.findUnique).mockResolvedValueOnce({
      timezone: "UTC",
      workingHours: [
        { dayOfWeek: 4, isWorkingDay: true, startTime: "09:00", endTime: "17:00" },
      ],
    } as never);
    vi.mocked(prisma.requestDistributionSettings.findUnique).mockResolvedValueOnce({
      maxOpenPerAgent: 10,
    } as never);
    vi.mocked(prisma.request.findMany)
      .mockResolvedValueOnce([
        { id: "req-1", dealId: "d1", chatId: null, customerId: "c1" },
        { id: "req-2", dealId: "d2", chatId: null, customerId: "c2" },
        { id: "req-3", dealId: "d3", chatId: null, customerId: "c3" },
      ] as never)
      .mockResolvedValueOnce([
        { id: "req-1", companyId, customer: { name: "A" } },
        { id: "req-2", companyId, customer: { name: "B" } },
        { id: "req-3", companyId, customer: { name: "C" } },
      ] as never);
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([
      { id: "agent-1", onlineSince: new Date("2026-11-26T08:55:00Z"), teamId: "t1", maxOpenRequests: 1 },
      { id: "agent-2", onlineSince: new Date("2026-11-26T08:56:00Z"), teamId: "t1", maxOpenRequests: 3 },
    ] as never);
    vi.mocked(prisma.request.groupBy).mockResolvedValueOnce([] as never);
    vi.mocked(prisma.request.updateMany).mockResolvedValue({ count: 1 } as never);

    const result = await autoDistributeRequests(companyId, {
      id: "manager-1",
      role: { name: "MANAGER", permissions: ["ASSIGN_REQUESTS"] },
    });

    expect(result.assignedCount).toBe(3);
    expect(result.assignments).toEqual([
      { requestId: "req-1", userId: "agent-1" },
      { requestId: "req-2", userId: "agent-2" },
      { requestId: "req-3", userId: "agent-2" },
    ]);
  });

  it("allows manager to route an overflow request to a team and notifies the team leader", async () => {
    vi.mocked(prisma.request.findFirst).mockResolvedValueOnce({
      id: "req-overflow",
      companyId,
      status: "NEW",
      assignedToId: null,
    } as never);
    vi.mocked(prisma.team.findFirst).mockResolvedValueOnce({
      id: "team-1",
      name: "Sales A",
      leaderId: "tl-1",
    } as never);
    vi.mocked(prisma.request.update).mockResolvedValueOnce({
      id: "req-overflow",
      companyId,
      status: "NEW",
      teamId: "team-1",
      isManualPool: true,
      customer: { name: "عميل" },
      team: { id: "team-1", name: "Sales A" },
    } as never);

    const updated = await assignRequestManually(
      "req-overflow",
      companyId,
      { id: "manager-1", role: { name: "MANAGER", permissions: ["ASSIGN_REQUESTS"] } },
      { teamId: "team-1" },
    );

    expect(updated.teamId).toBe("team-1");
    expect(prisma.requestAssignment.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        action: "ASSIGNED_TO_TEAM",
        details: { teamId: "team-1", teamName: "Sales A" },
      }),
    }));
    expect(sendNotification).toHaveBeenCalledWith(expect.objectContaining({
      userId: "tl-1",
      type: "REQUEST_ASSIGNED_TO_TEAM",
    }));
  });

  it("unassigns an assigned request, keeps teamId by default, sets deal status to NEW, syncs chat, and notifies previous agent", async () => {
    vi.mocked(prisma.request.findFirst).mockResolvedValueOnce({
      id: "req-1",
      companyId,
      customerId: "cust-1",
      dealId: "deal-1",
      chatId: "chat-1",
      teamId: "team-1",
      assignedToId: "agent-1",
      status: "ASSIGNED",
    } as never);
    vi.mocked(prisma.request.update).mockResolvedValueOnce({
      id: "req-1",
      companyId,
      status: "NEW",
      assignedToId: null,
      assignedAt: null,
      teamId: "team-1",
      isManualPool: true,
      customer: { name: "عميل" },
    } as never);

    const result = await unassignRequest(
      "req-1",
      companyId,
      { id: "manager-1", role: { name: "MANAGER", permissions: ["ASSIGN_REQUESTS"] } },
    );

    expect(result.status).toBe("NEW");
    expect(result.assignedToId).toBeNull();
    expect(result.teamId).toBe("team-1");
    expect(prisma.deal.update).toHaveBeenCalledWith({
      where: { id: "deal-1" },
      data: { assignedToId: null, teamId: "team-1", status: "NEW" },
    });
    expect(prisma.chat.updateMany).toHaveBeenCalledWith({
      where: { id: "chat-1" },
      data: { assignedTo: null, assignedAt: null },
    });
    expect(prisma.requestAssignment.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        action: "UNASSIGNED",
        userId: "agent-1",
        assignedById: "manager-1",
      }),
    }));
    expect(sendNotification).toHaveBeenCalledWith(expect.objectContaining({
      userId: "agent-1",
      type: "REQUEST_UNASSIGNED",
    }));
  });

  it("allows HEAD_OF_DEPARTMENT with canManageAllRequests to view unassigned company NEW pool and distribute only to own department teams/users", async () => {
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([
      { id: "sales-user-1" },
    ] as never);
    vi.mocked(prisma.team.findMany).mockResolvedValueOnce([
      { id: "sales-team-1" },
    ] as never);
    vi.mocked(prisma.request.findMany).mockResolvedValue([] as never);
    vi.mocked(prisma.request.count).mockResolvedValue(0 as never);

    const salesHead = {
      id: "sales-hod-1",
      companyId,
      departmentId: "sales-dept",
      headedDepartment: { id: "sales-dept", canManageAllRequests: true },
      role: { name: "HEAD_OF_DEPARTMENT", permissions: ["READ_ALL_REQUESTS", "ASSIGN_REQUESTS"] },
    };

    // 1. Listing includes company-wide unassigned NEW pool + own department requests
    await listRequests(companyId, salesHead, 1, 20);
    expect(prisma.request.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        companyId,
        OR: [
          { assignedToId: { in: ["sales-hod-1", "sales-user-1"] } },
          { status: "NEW", assignedToId: null, teamId: { in: ["sales-team-1"] } },
          { status: "NEW", assignedToId: null, teamId: null },
        ],
      },
    }));

    // 2. Can route an unassigned company NEW request to a team in own department
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([{ id: "sales-user-1" }] as never);
    vi.mocked(prisma.request.findFirst).mockResolvedValueOnce({
      id: "req-company-1",
      companyId,
      customerId: "cust-1",
      status: "NEW",
      assignedToId: null,
      teamId: null,
    } as never);
    vi.mocked(prisma.team.findMany).mockResolvedValueOnce([{ id: "sales-team-1" }] as never);
    vi.mocked(prisma.team.findFirst).mockResolvedValueOnce({
      id: "sales-team-1",
      name: "Sales Team A",
      leaderId: "leader-1",
    } as never);
    vi.mocked(prisma.request.update).mockResolvedValueOnce({
      id: "req-company-1",
      companyId,
      teamId: "sales-team-1",
      isManualPool: true,
      customer: { name: "عميل" },
      team: { id: "sales-team-1", name: "Sales Team A" },
    } as never);

    const routed = await assignRequestManually("req-company-1", companyId, salesHead, {
      teamId: "sales-team-1",
    });
    expect(routed.teamId).toBe("sales-team-1");

    // 3. Blocked from routing to a team outside own department
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([{ id: "sales-user-1" }] as never);
    vi.mocked(prisma.request.findFirst).mockResolvedValueOnce({
      id: "req-company-2",
      companyId,
      customerId: "cust-2",
      status: "NEW",
      assignedToId: null,
      teamId: null,
    } as never);
    vi.mocked(prisma.team.findMany).mockResolvedValueOnce([{ id: "sales-team-1" }] as never);

    await expect(
      assignRequestManually("req-company-2", companyId, salesHead, { teamId: "other-dept-team" }),
    ).rejects.toMatchObject({ statusCode: 403 });

    // 4. Blocked from assigning directly to a user outside own department
    vi.mocked(prisma.request.findFirst).mockResolvedValueOnce({
      id: "req-company-3",
      companyId,
      customerId: "cust-3",
      status: "NEW",
      assignedToId: null,
      teamId: null,
    } as never);
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([{ id: "sales-user-1" }] as never);
    vi.mocked(prisma.team.findMany).mockResolvedValueOnce([{ id: "sales-team-1" }] as never);

    await expect(
      assignRequestManually("req-company-3", companyId, salesHead, { userId: "other-dept-user" }),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it("updates a specific agent's daily request limit override", async () => {
    vi.mocked(prisma.user.findFirst).mockResolvedValueOnce({ id: "agent-1" } as never);
    vi.mocked(prisma.user.update).mockResolvedValueOnce({
      id: "agent-1",
      name: "Agent 1",
      email: "a@test.com",
      maxOpenRequests: 15,
    } as never);
    vi.mocked(prisma.company.findUnique).mockResolvedValueOnce(null as never);
    vi.mocked(prisma.request.findMany).mockResolvedValueOnce([] as never);

    const updated = await updateAgentRequestLimit(companyId, "agent-1", 15);
    expect(updated.maxOpenRequests).toBe(15);
  });

  it("filters requests by single employee, multiple employees, or unassigned while preserving actor scope", async () => {
    vi.mocked(prisma.request.findMany).mockResolvedValue([] as never);
    vi.mocked(prisma.request.count).mockResolvedValue(0 as never);

    const manager = { id: "manager-1", role: { name: "MANAGER", permissions: ["READ_ALL_REQUESTS"] } };

    // Single employee
    await listRequests(companyId, manager, 1, 20, undefined, undefined, { assignedToIds: ["emp-1"] });
    expect(prisma.request.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { companyId, assignedToId: "emp-1" } }),
    );

    // Multiple employees
    await listRequests(companyId, manager, 1, 20, undefined, undefined, { assignedToIds: ["emp-1", "emp-2"] });
    expect(prisma.request.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { companyId, assignedToId: { in: ["emp-1", "emp-2"] } } }),
    );

    // Unassigned
    await listRequests(companyId, manager, 1, 20, undefined, undefined, { unassigned: true });
    expect(prisma.request.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { companyId, assignedToId: null } }),
    );

    // Scoped sales user cannot bypass own scope when passing another employeeId
    await listRequests(companyId, { id: "sales-1", role: { permissions: [] } }, 1, 20, undefined, undefined, {
      assignedToIds: ["other-emp"],
    });
    expect(prisma.request.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          companyId,
          AND: [{ assignedToId: "sales-1" }, { assignedToId: "other-emp" }],
        },
      }),
    );
  });

  it("prioritizes late joiner with 0 requests until catching up to peers (9, 9, 0 -> 10, 10, 10)", () => {
    const agents = [
      { id: "early-1", assignedToday: 9, cap: 10, onlineSinceMs: 1000 },
      { id: "early-2", assignedToday: 9, cap: 10, onlineSinceMs: 2000 },
      { id: "late-3", assignedToday: 0, cap: 10, onlineSinceMs: 9000 },
    ];

    const order: string[] = [];
    while (true) {
      const picked = selectNextAgent(agents);
      if (!picked) break;
      order.push(picked.id);
      picked.assignedToday += 1;
    }

    // Late joiner receives 9 consecutive requests to catch up to 9/10, then early-1, early-2, late-3 finish to 10
    expect(order).toEqual([
      "late-3", "late-3", "late-3", "late-3", "late-3",
      "late-3", "late-3", "late-3", "late-3",
      "early-1", "early-2", "late-3",
    ]);
  });

  it("distributes proportionally across different daily caps and prioritizes agents below 50%", () => {
    // 1. Both start at 0 with different caps (20 vs 10) -> reach 50% together (10/20 and 5/10) and 100% together
    const pair = [
      { id: "high-cap", assignedToday: 0, cap: 20, onlineSinceMs: 1000 },
      { id: "low-cap", assignedToday: 0, cap: 10, onlineSinceMs: 2000 },
    ];
    for (let i = 0; i < 15; i++) {
      const picked = selectNextAgent(pair);
      expect(picked).not.toBeNull();
      picked!.assignedToday += 1;
    }
    expect(pair[0]?.assignedToday).toBe(10); // 50% of 20
    expect(pair[1]?.assignedToday).toBe(5);  // 50% of 10

    // 2. Agent below 50% (6/20 = 30%) beats agent at 50% (5/10 = 50%) even though 6 > 5
    const belowHalfVsAtHalf = [
      { id: "at-half", assignedToday: 5, cap: 10, onlineSinceMs: 1000 },
      { id: "below-half", assignedToday: 6, cap: 20, onlineSinceMs: 2000 },
    ];
    expect(selectNextAgent(belowHalfVsAtHalf)?.id).toBe("below-half");

    // 3. Late joiner with smaller cap (0/10) catches up to higher-cap peer (12/20 = 60%) until 6/10 (60%)
    const lateSmallCap = [
      { id: "high-cap", assignedToday: 12, cap: 20, onlineSinceMs: 1000 },
      { id: "late-low-cap", assignedToday: 0, cap: 10, onlineSinceMs: 5000 },
    ];
    const firstSix: string[] = [];
    for (let i = 0; i < 6; i++) {
      const picked = selectNextAgent(lateSmallCap)!;
      firstSix.push(picked.id);
      picked.assignedToday += 1;
    }
    expect(firstSix).toEqual([
      "late-low-cap", "late-low-cap", "late-low-cap",
      "late-low-cap", "late-low-cap", "late-low-cap",
    ]);
    expect(lateSmallCap[1]?.assignedToday).toBe(6); // Caught up to 60%
  });
});

describe("autoLoseInactiveDeal", () => {
  const since = new Date("2026-12-07T12:00:00.001Z");
  const old = new Date("2026-12-01T00:00:00.000Z");
  const openRequest = {
    id: "req-1", companyId, customerId: "cust-1", dealId: "deal-1", chatId: "chat-1",
    assignedToId: "sales-1", status: "ASSIGNED", assignedAt: old, lastMessageAt: old,
  };

  beforeEach(() => {
    vi.mocked(prisma.deal.findUnique).mockResolvedValue({
      status: "IN_PROGRESS", updatedAt: old, customerId: "cust-1",
    } as never);
    vi.mocked(prisma.request.findFirst).mockResolvedValue(openRequest as never);
    vi.mocked(prisma.message.findFirst).mockResolvedValue({ createdAt: old } as never);
    vi.mocked(prisma.request.update).mockResolvedValue({ ...openRequest, status: "CLOSED", activeKey: null } as never);
    vi.mocked(prisma.deal.count).mockResolvedValue(0 as never);
    vi.mocked(prisma.chat.updateMany).mockResolvedValue({ count: 1 } as never);
    vi.mocked(prisma.company.findUnique).mockResolvedValue(null as never);
  });

  it("marks the deal LOST, closes the request (freeing activeKey) under the company lock and archives the chat", async () => {
    const now = new Date("2026-12-22T12:00:00.000Z");
    await expect(autoLoseInactiveDeal({
      companyId, dealId: "deal-1", requestId: "req-1", inactiveSince: since, lossReason: "auto", now,
    })).resolves.toBe(true);

    expect(prisma.$executeRaw).toHaveBeenCalled(); // pg_advisory_xact_lock
    expect(prisma.deal.update).toHaveBeenCalledWith({
      where: { id: "deal-1" },
      data: { status: "LOST", lossReason: "auto", reviewedAt: now },
    });
    expect(prisma.request.update).toHaveBeenCalledWith({
      where: { id: "req-1" },
      data: { status: "CLOSED", activeKey: null, closedAt: now },
    });
    expect(prisma.chat.updateMany).toHaveBeenCalledWith({
      where: { id: "chat-1" }, data: { isArchived: true },
    });
    expect(prisma.requestAssignment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ requestId: "req-1", userId: "sales-1", action: "CLOSED" }),
    });
    expect(socketMock.to).toHaveBeenCalledWith(`company:${companyId}`);
    expect(socketMock.emit).toHaveBeenCalledWith("requestClosed", expect.objectContaining({ id: "req-1" }));
  });

  it("skips when a message arrived after the measured activity (race with the scheduler)", async () => {
    vi.mocked(prisma.message.findFirst).mockResolvedValue({ createdAt: new Date("2026-12-20T00:00:00Z") } as never);

    await expect(autoLoseInactiveDeal({
      companyId, dealId: "deal-1", requestId: "req-1", inactiveSince: since, lossReason: "auto",
    })).resolves.toBe(false);
    expect(prisma.deal.update).not.toHaveBeenCalled();
    expect(prisma.request.update).not.toHaveBeenCalled();
  });

  it("skips when the deal is no longer IN_PROGRESS", async () => {
    vi.mocked(prisma.deal.findUnique).mockResolvedValue({
      status: "PENDING_APPROVAL", updatedAt: old, customerId: "cust-1",
    } as never);

    await expect(autoLoseInactiveDeal({
      companyId, dealId: "deal-1", requestId: "req-1", inactiveSince: since, lossReason: "auto",
    })).resolves.toBe(false);
    expect(prisma.deal.update).not.toHaveBeenCalled();
  });

  it("keeps the chat unarchived when the customer has another open deal", async () => {
    vi.mocked(prisma.deal.count).mockResolvedValue(1 as never);

    await autoLoseInactiveDeal({
      companyId, dealId: "deal-1", requestId: "req-1", inactiveSince: since, lossReason: "auto",
    });
    expect(prisma.chat.updateMany).not.toHaveBeenCalled();
  });
});

describe("updateDistributionSettings auto-loss validation", () => {
  it("rejects a warning period that is not shorter than the auto-loss period", async () => {
    vi.mocked(prisma.requestDistributionSettings.findUnique).mockResolvedValue({
      companyId, maxOpenPerAgent: 10, autoLoseAfterDays: 15, autoLoseWarningDays: 2,
    } as never);

    await expect(updateDistributionSettings(companyId, { autoLoseAfterDays: 2 }))
      .rejects.toMatchObject({ statusCode: 400 });
    expect(prisma.requestDistributionSettings.upsert).not.toHaveBeenCalled();
  });

  it("allows disabling auto-loss with 0 and only writes the provided fields", async () => {
    vi.mocked(prisma.requestDistributionSettings.findUnique).mockResolvedValue(null as never);
    vi.mocked(prisma.requestDistributionSettings.upsert).mockResolvedValue({} as never);
    vi.mocked(prisma.company.findUnique).mockResolvedValue(null as never);

    await updateDistributionSettings(companyId, { autoLoseAfterDays: 0, maxOpenPerAgent: undefined });
    expect(prisma.requestDistributionSettings.upsert).toHaveBeenCalledWith({
      where: { companyId },
      create: { companyId, maxOpenPerAgent: 10, autoLoseAfterDays: 0, autoLoseWarningDays: 2, autoApprovePendingAfterDays: 30 },
      update: { autoLoseAfterDays: 0 },
    });
  });
});

describe("updateDistributionSettings auto-approval validation", () => {
  it("rejects an auto-approval period not longer than the warning period", async () => {
    vi.mocked(prisma.requestDistributionSettings.findUnique).mockResolvedValue(null as never);

    await expect(updateDistributionSettings(companyId, { autoApprovePendingAfterDays: 2 }))
      .rejects.toMatchObject({ statusCode: 400 });
    expect(prisma.requestDistributionSettings.upsert).not.toHaveBeenCalled();
  });
});
