import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: {
    chat: { findMany: vi.fn() },
    user: { findMany: vi.fn() },
    company: { findUnique: vi.fn() },
    chatResponseReminder: { create: vi.fn() },
  },
  sendNotification: vi.fn(),
  getCompanyManagerIds: vi.fn(),
}));

vi.mock("../../lib/prisma.js", () => ({ prisma: mocks.prisma }));
vi.mock("../notification.service.js", () => ({
  sendNotification: mocks.sendNotification,
  getCompanyManagerIds: mocks.getCompanyManagerIds,
}));

import {
  processUnansweredChats,
  UNANSWERED_CHAT_NOTIFICATION_CONFIG,
} from "../chat-response-reminder.service.js";

const baseTime = new Date("2026-11-19T12:00:00.000Z");
const companyId = "company-1";

function makeChat(overrides: Record<string, unknown> = {}) {
  return {
    id: "chat-1",
    assignedTo: "agent-1",
    requests: [{ assignedAt: null }],
    lastCustomerMessageAt: new Date(baseTime.getTime() - 10 * 60_000),
    customer: { companyId, name: "Nora" },
    messages: [{ id: "customer-message-1", direction: "INCOMING" }],
    ...overrides,
  };
}

function makeAgent(overrides: Record<string, unknown> = {}) {
  return {
    id: "agent-1",
    name: "Mona",
    companyId,
    managedCompany: null,
    team: {
      name: "Team A",
      department: { companyId },
      leader: {
        id: "leader-1",
        name: "Salma",
        companyId,
        managedCompany: null,
      },
    },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  const createdReminderKeys = new Set<string>();
  mocks.prisma.chat.findMany.mockResolvedValue([makeChat()]);
  mocks.prisma.user.findMany.mockResolvedValue([makeAgent()]);
  mocks.prisma.company.findUnique.mockResolvedValue({ managerId: "manager-1" });
  mocks.prisma.chatResponseReminder.create.mockImplementation((async ({ data }: { data: { chatId: string; customerMessageAt: Date; stage: string } }) => {
    const key = `${data.chatId}:${data.customerMessageAt.toISOString()}:${data.stage}`;
    if (createdReminderKeys.has(key)) throw { code: "P2002" };
    createdReminderKeys.add(key);
    return {};
  }) as never);
  mocks.sendNotification.mockResolvedValue(null);
  mocks.getCompanyManagerIds.mockImplementation(async (cid: string) => {
    const company = await mocks.prisma.company.findUnique({ where: { id: cid }, select: { managerId: true } });
    return company?.managerId ? [company.managerId] : [];
  });
});

describe("unanswered WhatsApp notifications", () => {
  it("uses the configured 10, 20, and 24-hour timings", () => {
    expect(UNANSWERED_CHAT_NOTIFICATION_CONFIG).toMatchObject({
      assignedUserFirstReminderMinutes: 10,
      assignedUserSecondReminderMinutes: 20,
      teamLeaderNotificationMinutes: 20,
      companyManagerNotificationMinutes: 30,
      whatsappReplyWindowHours: 24,
    });
  });

  it("sends the first customer-name-only message to the assigned user at 10 minutes", async () => {
    await processUnansweredChats(baseTime);

    expect(mocks.sendNotification).toHaveBeenCalledTimes(1);
    expect(mocks.sendNotification).toHaveBeenCalledWith(expect.objectContaining({
      userId: "agent-1",
      message: "لم يتم الرد على Nora منذ 10 دقيقة",
    }));
    expect(mocks.prisma.chatResponseReminder.create).toHaveBeenCalledTimes(1);
  });

  it("sends one 20-minute reminder to the user and one notification to their team leader", async () => {
    mocks.prisma.chat.findMany.mockResolvedValue([
      makeChat({ lastCustomerMessageAt: new Date(baseTime.getTime() - 20 * 60_000) }),
    ] as never);

    await processUnansweredChats(baseTime);
    await processUnansweredChats(baseTime);

    expect(mocks.sendNotification).toHaveBeenCalledTimes(3);
    expect(mocks.sendNotification).toHaveBeenNthCalledWith(1, expect.objectContaining({
      userId: "agent-1",
      message: "لم يتم الرد على Nora منذ 20 دقيقة",
    }));
    expect(mocks.sendNotification).toHaveBeenNthCalledWith(2, expect.objectContaining({
      userId: "agent-1",
      message: "لم يتم الرد على Nora منذ 20 دقيقة",
    }));
    expect(mocks.sendNotification).toHaveBeenNthCalledWith(3, expect.objectContaining({
      userId: "leader-1",
      message: "لم يتم الرد على Nora منذ 20 دقيقة (الموظف Mona)",
    }));
    expect(mocks.prisma.chatResponseReminder.create).toHaveBeenCalledTimes(6);
  });

  it("formats elapsed times of 60 minutes and above in whole hours", async () => {
    mocks.prisma.chat.findMany.mockResolvedValue([
      makeChat({ lastCustomerMessageAt: new Date(baseTime.getTime() - 125 * 60_000) }),
    ] as never);

    await processUnansweredChats(baseTime);

    expect(mocks.sendNotification).toHaveBeenCalledWith(expect.objectContaining({
      message: "لم يتم الرد على Nora منذ 2 ساعة",
    }));
  });

  it("does not notify after a reply", async () => {
    mocks.prisma.chat.findMany.mockResolvedValue([
      makeChat({
        lastCustomerMessageAt: new Date(baseTime.getTime() - 20 * 60_000),
        messages: [{ id: "agent-reply-1", direction: "OUTGOING" }],
      }),
    ] as never);

    await processUnansweredChats(baseTime);

    expect(mocks.sendNotification).not.toHaveBeenCalled();
    expect(mocks.prisma.chatResponseReminder.create).not.toHaveBeenCalled();
  });

  it("filters out non-WhatsApp chats, closed requests, and messages outside the reply window", async () => {
    await processUnansweredChats(baseTime);

    const call = mocks.prisma.chat.findMany.mock.calls[0]?.[0];
    expect(call?.where).toMatchObject({
      channel: "WHATSAPP",
      OR: [
        { requests: { none: {} } },
        { requests: { some: { status: { in: ["NEW", "ASSIGNED"] } } } },
      ],
    });
    expect(call?.where?.lastCustomerMessageAt).toEqual({
      lte: new Date(baseTime.getTime() - 10 * 60_000),
      gt: new Date(baseTime.getTime() - 24 * 60 * 60_000),
    });
  });

  it("does not send reminders for a message 24 hours old or older", async () => {
    mocks.prisma.chat.findMany.mockResolvedValue([
      makeChat({ lastCustomerMessageAt: new Date(baseTime.getTime() - 24 * 60 * 60_000) }),
    ] as never);

    await processUnansweredChats(baseTime);

    expect(mocks.sendNotification).not.toHaveBeenCalled();
  });

  it("does not notify an assignee from another company", async () => {
    mocks.prisma.user.findMany.mockResolvedValue([
      makeAgent({ companyId: "company-2" }),
    ] as never);

    await processUnansweredChats(baseTime);

    const query = mocks.prisma.user.findMany.mock.calls[0]?.[0];
    expect(query?.where?.OR).toContainEqual({
      id: "agent-1",
      OR: [
        { companyId },
        { managedCompany: { is: { id: companyId } } },
      ],
    });
    expect(mocks.sendNotification).not.toHaveBeenCalled();
  });

  it("starts a new notification cycle for a new customer message, even with the same timestamp", async () => {
    await processUnansweredChats(baseTime);
    mocks.prisma.chat.findMany.mockResolvedValue([
      makeChat({ messages: [{ id: "customer-message-2", direction: "INCOMING" }] }),
    ] as never);

    await processUnansweredChats(baseTime);

    expect(mocks.sendNotification).toHaveBeenCalledTimes(2);
    expect(mocks.prisma.chatResponseReminder.create).toHaveBeenCalledTimes(2);
  });

  it("starts its clock at assignment", async () => {
    mocks.prisma.chat.findMany.mockResolvedValue([makeChat({ requests: [{ assignedAt: new Date(baseTime.getTime() - 5 * 60_000) }] })] as never);
    await processUnansweredChats(baseTime);
    expect(mocks.sendNotification).not.toHaveBeenCalled();
  });

  it("restarts the clock when reassigned", async () => {
    mocks.prisma.chat.findMany.mockResolvedValue([makeChat({ assignedTo: "agent-2", requests: [{ assignedAt: new Date(baseTime.getTime() - 2 * 60_000) }] })] as never);
    mocks.prisma.user.findMany.mockResolvedValue([makeAgent({ id: "agent-2" })] as never);
    await processUnansweredChats(baseTime);
    expect(mocks.sendNotification).not.toHaveBeenCalled();
  });

  it("skips the team leader when the assignee is the leader and notifies the manager at 20, only once", async () => {
    const agent = makeAgent({ id: "leader-1", team: { ...makeAgent().team, leader: { id: "leader-1", name: "Salma", companyId, managedCompany: null } } });
    mocks.prisma.chat.findMany.mockResolvedValue([makeChat({ assignedTo: "leader-1", lastCustomerMessageAt: new Date(baseTime.getTime() - 20 * 60_000) })] as never);
    mocks.prisma.user.findMany.mockResolvedValue([agent] as never);
    await processUnansweredChats(baseTime);
    expect(mocks.sendNotification.mock.calls.map((call) => call[0].userId)).toEqual(["leader-1", "manager-1"]);
    mocks.prisma.chat.findMany.mockResolvedValue([makeChat({ assignedTo: "leader-1", lastCustomerMessageAt: new Date(baseTime.getTime() - 30 * 60_000) })] as never);
    await processUnansweredChats(baseTime);
    expect(mocks.sendNotification.mock.calls.filter((call) => call[0].userId === "manager-1")).toHaveLength(1);
  });

  it("falls back to manager when there is no team leader", async () => {
    mocks.prisma.chat.findMany.mockResolvedValue([makeChat({ lastCustomerMessageAt: new Date(baseTime.getTime() - 20 * 60_000) })] as never);
    mocks.prisma.user.findMany.mockResolvedValue([makeAgent({ team: { name: "Team A", department: { companyId }, leader: null } })] as never);
    await processUnansweredChats(baseTime);
    expect(mocks.sendNotification.mock.calls.map((call) => call[0].userId)).toContain("manager-1");
  });

  it("notifies both team leader and department head at 20 minutes, and all company managers at 30 minutes", async () => {
    const agent = makeAgent({
      team: {
        name: "Team A",
        department: {
          companyId,
          head: { id: "dept-head-1", name: "Hossam", companyId, managedCompany: null },
        },
        leader: { id: "leader-1", name: "Salma", companyId, managedCompany: null },
      },
    });
    mocks.getCompanyManagerIds.mockResolvedValue(["manager-1", "manager-2"]);
    mocks.prisma.chat.findMany.mockResolvedValue([
      makeChat({ lastCustomerMessageAt: new Date(baseTime.getTime() - 20 * 60_000) }),
    ] as never);
    mocks.prisma.user.findMany.mockResolvedValue([agent] as never);

    await processUnansweredChats(baseTime);

    const notifiedAt20 = mocks.sendNotification.mock.calls.map((call) => call[0].userId);
    expect(notifiedAt20).toContain("leader-1");
    expect(notifiedAt20).toContain("dept-head-1");
    expect(notifiedAt20).not.toContain("manager-1");
    expect(notifiedAt20).not.toContain("manager-2");

    mocks.prisma.chat.findMany.mockResolvedValue([
      makeChat({ lastCustomerMessageAt: new Date(baseTime.getTime() - 30 * 60_000) }),
    ] as never);

    await processUnansweredChats(baseTime);

    const notifiedAt30 = mocks.sendNotification.mock.calls.map((call) => call[0].userId);
    expect(notifiedAt30).toContain("manager-1");
    expect(notifiedAt30).toContain("manager-2");
  });
});
