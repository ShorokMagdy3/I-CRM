import { describe, it, expect, vi, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  chat: { findFirst: vi.fn(), update: vi.fn() },
  message: { findFirst: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
  user: { findUnique: vi.fn() },
  companyWaNumberUser: { findMany: vi.fn() },
  companyWaNumberTeam: { findMany: vi.fn() },
  companyWaNumber: { create: vi.fn(), findMany: vi.fn() },
  companyWaHistoryChat: { findMany: vi.fn(), findUnique: vi.fn() },
  companyWaHistoryMessage: { findMany: vi.fn() },
}));
const mockBridge = vi.hoisted(() => ({ dispatchSupplierWaCommand: vi.fn() }));
const mockScope = vi.hoisted(() => ({ buildChatScopeWhere: vi.fn() }));
const mockChats = vi.hoisted(() => ({
  sendInternalMessageIfRequested: vi.fn(async (): Promise<any> => null),
  getAllChats: vi.fn(),
  getChatMessages: vi.fn(),
  searchChatMessages: vi.fn(),
  chatSearchWhere: (q: string, screen: string) => ({ search: q, screen }),
  computeChatWindowStatus: (chat: any) => ({ isOpen: Boolean(chat.lastCustomerMessageAt) }),
  WINDOW_DURATION_MS: 24 * 60 * 60 * 1000,
}));
const mockSupplier = vi.hoisted(() => ({
  resolveSupplierCompanyId: vi.fn(),
  validateCompanyAssignees: vi.fn(),
  resolveShouldIncludeSenderName: (user: any, body: any) =>
    body.includeSenderName !== undefined
      ? body.includeSenderName === true || body.includeSenderName === "true"
      : Boolean(user?.showNameInMessages),
}));

vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));
vi.mock("../../../services/supplierWhatsapp/redisBridge.js", () => mockBridge);
vi.mock("../../whatsapp/chatScope.js", () => mockScope);
vi.mock("../../whatsapp/whats.servises.js", () => mockChats);
const mockS3 = vi.hoisted(() => ({ uploadToS3: vi.fn() }));
const mockSocket = vi.hoisted(() => ({ emitToChatRooms: vi.fn() }));
vi.mock("../../../utils/s3.js", () => mockS3);
vi.mock("../../../utils/chatSocket.js", () => mockSocket);
vi.mock("../../supplier-whatsapp/supplier-whatsapp.service.js", () => mockSupplier);
vi.mock("../../../lib/authCache.js", () => ({
  expandRolePermissions: (p: string[] | undefined) => p ?? [],
}));

import {
  createNumber,
  listChatMessages,
  listChats,
  listHistoryChats,
  listHistoryMessages,
  searchMessages,
  resendChatMessage,
  sendChatMessage,
} from "../company-numbers.service.js";

const salesX = { id: "user-x", name: "X", role: { name: "USER", permissions: [] } };
const manager = { id: "manager-1", name: "M", role: { name: "MANAGER", permissions: [] } };

function linkedNumber(overrides: Record<string, unknown> = {}) {
  return {
    id: "num-x",
    companyId: "comp-1",
    label: "رقم 1",
    status: "CONNECTED",
    isActive: true,
    ...overrides,
  };
}

describe("company numbers — sending", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockScope.buildChatScopeWhere.mockResolvedValue({ whereClause: { assignedTo: "user-x" }, isGlobalAdmin: false });
    mockPrisma.chat.findFirst.mockResolvedValue({
      id: "chat-1",
      assignedTo: "user-x",
      user: { teamId: "team-1", departmentId: "dept-1" },
      customer: { companyId: "comp-1", phone: "201000000000" },
    });
    mockPrisma.user.findUnique.mockResolvedValue({
      companyWaNumberLink: { number: linkedNumber({ phoneNumber: "201111111111" }) },
      team: null,
      ledTeam: null,
    });
    let n = 0;
    mockPrisma.message.create.mockImplementation(async ({ data }: any) => ({ id: `m-${++n}`, ...data }));
    mockS3.uploadToS3.mockImplementation(async (_b: Buffer, name: string) => `https://s3/${name}`);
    mockBridge.dispatchSupplierWaCommand.mockResolvedValue({ jobId: "job-1" });
  });

  it("an internal message is saved for the team only and never goes to the number", async () => {
    mockChats.sendInternalMessageIfRequested.mockResolvedValueOnce({ id: "note-1", isInternal: true });

    const result: any = await sendChatMessage(salesX, "chat-1", { content: "hi", isInternal: true });

    expect(result).toEqual({ id: "note-1", isInternal: true });
    expect(mockChats.sendInternalMessageIfRequested).toHaveBeenCalledWith(
      salesX,
      "chat-1",
      expect.objectContaining({ content: "hi", isInternal: true }),
    );
    expect(mockPrisma.message.create).not.toHaveBeenCalled();
    expect(mockBridge.dispatchSupplierWaCommand).not.toHaveBeenCalled();
  });

  it("saves the message as PENDING with a real id, returns at once and lets the worker send it", async () => {
    const result: any = await sendChatMessage(salesX, "chat-1", { content: "hi", type: "text" });

    expect(mockPrisma.chat.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { AND: [{ assignedTo: "user-x" }, { id: "chat-1", channel: "WHATSAPP" }] },
      }),
    );
    expect(mockPrisma.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          chatId: "chat-1",
          status: "PENDING",
          direction: "OUTGOING",
          type: "text",
          content: "hi",
          from: "201111111111",
          to: "201000000000",
          senderId: "user-x",
          waNumberId: "num-x",
        }),
      }),
    );
    expect(result).toEqual(expect.objectContaining({ id: "m-1", status: "PENDING", messages: [expect.objectContaining({ id: "m-1" })] }));
    // No waiting for WhatsApp
    expect(mockBridge.dispatchSupplierWaCommand).toHaveBeenCalledWith("company-number-send-pending", {
      numberId: "num-x",
      messageIds: ["m-1"],
    });
    expect(mockSocket.emitToChatRooms).toHaveBeenCalledWith(
      "companyNumber:newMessage",
      expect.objectContaining({ id: "m-1" }),
      expect.objectContaining({ assignedTo: "user-x", senderId: "user-x", teamId: "team-1", companyId: "comp-1" }),
    );
  });

  it("puts the sender name before the text when requested", async () => {
    await sendChatMessage(salesX, "chat-1", { content: "hi", includeSenderName: "true" });

    expect(mockPrisma.message.create.mock.calls[0]![0].data.content).toBe("*X:*\nhi");
  });

  it("uploads files first and saves one PENDING message per file, sender name in the caption", async () => {
    const files = [
      { originalname: "a.png", mimetype: "image/png", buffer: Buffer.from("x") },
      { originalname: "b.pdf", mimetype: "application/pdf", buffer: Buffer.from("y") },
    ] as any;

    const result: any = await sendChatMessage({ ...salesX, showNameInMessages: true }, "chat-1", { files });

    const saved = mockPrisma.message.create.mock.calls.map((c: any) => c[0].data);
    expect(saved.map((d: any) => [d.type, d.content, d.caption])).toEqual([
      ["image", "https://s3/a.png", "*X*"],
      ["document", "https://s3/b.pdf", "*X*"],
    ]);
    expect(result.messages).toHaveLength(2);
    expect(mockBridge.dispatchSupplierWaCommand).toHaveBeenCalledWith("company-number-send-pending", {
      numberId: "num-x",
      messageIds: ["m-1", "m-2"],
    });
  });

  it("lets a manager send, still from the assignee's number", async () => {
    await sendChatMessage(manager, "chat-1", { content: "hi" });

    expect(mockPrisma.user.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "user-x" } }));
    expect(mockPrisma.message.create.mock.calls[0]![0].data).toEqual(
      expect.objectContaining({ senderId: "manager-1", waNumberId: "num-x" }),
    );
  });

  it("uses the team's number when the assignee has no direct link", async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      companyWaNumberLink: null,
      team: { companyWaNumberLink: { number: linkedNumber({ id: "num-team" }) } },
      ledTeam: null,
    });

    await sendChatMessage(salesX, "chat-1", { content: "hi" });

    expect(mockBridge.dispatchSupplierWaCommand).toHaveBeenCalledWith(
      "company-number-send-pending",
      expect.objectContaining({ numberId: "num-team" }),
    );
  });

  it("keeps the reply link to a message of the chat (e.g. an old WhatsApp Business one)", async () => {
    mockPrisma.message.findFirst.mockResolvedValue({ id: "official-1" });

    await sendChatMessage(salesX, "chat-1", { content: "hi", replyToMessageId: "official-1" });

    expect(mockPrisma.message.create.mock.calls[0]![0].data.replyToId).toBe("official-1");
  });

  it("when the worker cannot be reached, the message stays saved as FAILED (resendable)", async () => {
    mockBridge.dispatchSupplierWaCommand.mockRejectedValue(new Error("redis down"));

    const result: any = await sendChatMessage(salesX, "chat-1", { content: "hi" });

    expect(result.status).toBe("FAILED");
    expect(mockPrisma.message.updateMany).toHaveBeenCalledWith({ where: { id: { in: ["m-1"] } }, data: { status: "FAILED" } });
    expect(mockSocket.emitToChatRooms).toHaveBeenCalledWith(
      "companyNumber:messageStatusUpdate",
      expect.objectContaining({ messageId: "m-1", status: "FAILED" }),
      expect.anything(),
    );
  });

  it("rejects a user who cannot see the chat (another salesperson's customer)", async () => {
    mockPrisma.chat.findFirst.mockResolvedValue(null);

    await expect(sendChatMessage(salesX, "chat-1", { content: "hi" })).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(mockBridge.dispatchSupplierWaCommand).not.toHaveBeenCalled();
  });

  it("rejects when the assignee is not linked to any number", async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ companyWaNumberLink: null, team: null, ledTeam: null });

    await expect(sendChatMessage(salesX, "chat-1", { content: "hi" })).rejects.toMatchObject({
      statusCode: 400,
    });
  });

  it("an offline number still saves the message: the worker marks it FAILED, resendable later", async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      companyWaNumberLink: { number: linkedNumber({ status: "DISCONNECTED" }) },
    });

    const result: any = await sendChatMessage(salesX, "chat-1", { content: "hi" });

    expect(result.status).toBe("PENDING");
    expect(mockBridge.dispatchSupplierWaCommand).toHaveBeenCalledWith("company-number-send-pending", expect.anything());
  });

  it("rejects when the customer has no phone", async () => {
    mockPrisma.chat.findFirst.mockResolvedValue({ id: "chat-1", assignedTo: "user-x", customer: { companyId: "comp-1", phone: null } });

    await expect(sendChatMessage(salesX, "chat-1", { content: "hi" })).rejects.toMatchObject({ statusCode: 400 });
    expect(mockPrisma.message.create).not.toHaveBeenCalled();
  });

  it("rejects unassigned chats", async () => {
    mockPrisma.chat.findFirst.mockResolvedValue({ id: "chat-1", assignedTo: null, customer: { companyId: "comp-1" } });

    await expect(sendChatMessage(manager, "chat-1", { content: "hi" })).rejects.toMatchObject({
      statusCode: 400,
    });
  });
});

describe("company numbers — chats screen", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockScope.buildChatScopeWhere.mockResolvedValue({ whereClause: { assignedTo: "user-x" }, isGlobalAdmin: false });
  });

  it("lists the user's scoped chats using company-number messages", async () => {
    mockChats.getAllChats.mockResolvedValue([]);

    await listChats(salesX, { search: "Ali" });

    expect(mockChats.getAllChats).toHaveBeenCalledWith(
      {
        AND: [
          { assignedTo: "user-x" },
          { channel: "WHATSAPP" },
          { isArchived: false },
          { search: "Ali", screen: "companyNumber" },
        ],
      },
      { screen: "companyNumber" },
    );
  });

  it("returns company-number messages only for chats the user may see", async () => {
    mockPrisma.chat.findFirst.mockResolvedValue({ id: "chat-1", assignedTo: "user-x", customer: { companyId: "comp-1" } });
    mockChats.getChatMessages.mockResolvedValue({ orderedMessages: [] });

    await listChatMessages(salesX, "chat-1", "cursor-1");

    expect(mockChats.getChatMessages).toHaveBeenCalledWith("chat-1", "cursor-1", "companyNumber", {});
  });

  it("jumps to a search hit inside a visible chat", async () => {
    mockPrisma.chat.findFirst.mockResolvedValue({ id: "chat-1", assignedTo: "user-x", customer: { companyId: "comp-1" } });
    mockChats.getChatMessages.mockResolvedValue({ orderedMessages: [] });

    await listChatMessages(salesX, "chat-1", undefined, { aroundMessageId: "m-9" });

    expect(mockChats.getChatMessages).toHaveBeenCalledWith("chat-1", undefined, "companyNumber", { aroundMessageId: "m-9" });
  });

  it("searches only inside a chat the user may see", async () => {
    mockPrisma.chat.findFirst.mockResolvedValue({ id: "chat-1", assignedTo: "user-x", customer: { companyId: "comp-1" } });
    mockChats.searchChatMessages.mockResolvedValue({ results: [], total: 0 });

    await searchMessages(salesX, "chat-1", "سعر", { limit: 10 });
    expect(mockChats.searchChatMessages).toHaveBeenCalledWith("chat-1", "سعر", "companyNumber", { limit: 10 });

    mockPrisma.chat.findFirst.mockResolvedValue(null);
    await expect(searchMessages(salesX, "chat-2", "سعر")).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe("company numbers — linking", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSupplier.resolveSupplierCompanyId.mockReturnValue("comp-1");
    mockSupplier.validateCompanyAssignees.mockResolvedValue({ uniqueUserIds: ["user-x"], uniqueTeamIds: [] });
  });

  it("refuses a user already linked to another number", async () => {
    mockPrisma.companyWaNumberUser.findMany.mockResolvedValue([
      { user: { name: "X" }, number: { label: "رقم 1" } },
    ]);

    await expect(
      createNumber(manager, { label: "رقم 2", userIds: ["user-x"] }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(mockPrisma.companyWaNumber.create).not.toHaveBeenCalled();
  });
});

describe("company numbers — resend", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockScope.buildChatScopeWhere.mockResolvedValue({ whereClause: { assignedTo: "user-x" }, isGlobalAdmin: false });
    mockPrisma.chat.findFirst.mockResolvedValue({ id: "chat-1", assignedTo: "user-x", customer: { companyId: "comp-1" } });
    mockPrisma.user.findUnique.mockResolvedValue({ companyWaNumberLink: { number: linkedNumber() } });
    mockBridge.dispatchSupplierWaCommand.mockResolvedValue({ message: { id: "m-1", status: "SENT" } });
  });

  it("does not resend a message the worker is still sending (PENDING < 2 min)", async () => {
    mockPrisma.message.findFirst.mockResolvedValue({ id: "m-1", direction: "OUTGOING", status: "PENDING", createdAt: new Date() });

    await expect(resendChatMessage(salesX, "chat-1", "m-1")).rejects.toMatchObject({ statusCode: 409 });
    expect(mockBridge.dispatchSupplierWaCommand).not.toHaveBeenCalled();
  });

  it("resends a stuck PENDING message", async () => {
    mockPrisma.message.findFirst.mockResolvedValue({
      id: "m-1",
      direction: "OUTGOING",
      status: "PENDING",
      createdAt: new Date(Date.now() - 5 * 60 * 1000),
    });

    await resendChatMessage(salesX, "chat-1", "m-1");
    expect(mockBridge.dispatchSupplierWaCommand).toHaveBeenCalledWith(
      "company-number-resend-message",
      { numberId: "num-x", messageId: "m-1" },
      expect.anything(),
    );
  });

  it("resends a FAILED message from the assignee's number", async () => {
    mockPrisma.message.findFirst.mockResolvedValue({ id: "m-1", direction: "OUTGOING", status: "FAILED" });

    const result = await resendChatMessage(salesX, "chat-1", "m-1");

    expect(result).toEqual({ id: "m-1", status: "SENT" });
    expect(mockPrisma.message.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "m-1", chatId: "chat-1", waNumberId: { not: null } } }),
    );
    expect(mockBridge.dispatchSupplierWaCommand).toHaveBeenCalledWith(
      "company-number-resend-message",
      { numberId: "num-x", messageId: "m-1" },
      expect.objectContaining({ wait: true }),
    );
  });

  it("refuses messages that did not fail", async () => {
    mockPrisma.message.findFirst.mockResolvedValue({ id: "m-1", direction: "OUTGOING", status: "SENT" });

    await expect(resendChatMessage(salesX, "chat-1", "m-1")).rejects.toMatchObject({ statusCode: 400 });
    expect(mockBridge.dispatchSupplierWaCommand).not.toHaveBeenCalled();
  });

  it("returns 404 for a message outside the company-numbers screen", async () => {
    mockPrisma.message.findFirst.mockResolvedValue(null);

    await expect(resendChatMessage(salesX, "chat-1", "m-1")).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe("company numbers — WhatsApp Business window filter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockScope.buildChatScopeWhere.mockResolvedValue({ whereClause: { assignedTo: "user-x" }, isGlobalAdmin: false });
  });

  it("isOpen=false lists customers whose 24h window is closed, each with its window status", async () => {
    mockChats.getAllChats.mockResolvedValue([{ id: "chat-1", lastCustomerMessageAt: null }]);

    const chats: any[] = await listChats(salesX, { isOpen: false });

    const where = mockChats.getAllChats.mock.calls[0]![0];
    expect(where.AND[3]).toEqual({
      OR: [{ lastCustomerMessageAt: null }, { lastCustomerMessageAt: { lte: expect.any(Date) } }],
    });
    expect(chats[0].windowStatus).toEqual({ isOpen: false });
  });

  it("isOpen=true lists customers whose window is still open", async () => {
    mockChats.getAllChats.mockResolvedValue([]);
    await listChats(salesX, { isOpen: true });
    expect(mockChats.getAllChats.mock.calls[0]![0].AND[3]).toEqual({ lastCustomerMessageAt: { gt: expect.any(Date) } });
  });
});

describe("company numbers — old phone chats outside the CRM", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.companyWaHistoryChat.findMany.mockResolvedValue([
      { id: "h-1", numberId: "num-x", name: "Mona", messages: [{ id: "hm-1", content: "hi" }] },
    ]);
  });

  it("a salesperson sees the old chats of their own number only, read-only", async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ companyWaNumberLink: { number: linkedNumber() }, team: null, ledTeam: null });

    const chats: any[] = await listHistoryChats(salesX, {});

    expect(mockPrisma.companyWaHistoryChat.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { numberId: { in: ["num-x"] } } }),
    );
    expect(chats[0]).toEqual(expect.objectContaining({ id: "h-1", readOnly: true, lastMessage: { id: "hm-1", content: "hi" } }));
  });

  it("a salesperson without a number sees none", async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ companyWaNumberLink: null, team: null, ledTeam: null });
    expect(await listHistoryChats(salesX, {})).toEqual([]);
    expect(mockPrisma.companyWaHistoryChat.findMany).not.toHaveBeenCalled();
  });

  it("a manager sees every number of the company", async () => {
    mockSupplier.resolveSupplierCompanyId.mockReturnValue("comp-1");
    mockPrisma.companyWaNumber.findMany.mockResolvedValue([{ id: "num-x" }, { id: "num-y" }]);

    await listHistoryChats(manager, { search: "Mona" });

    const where = mockPrisma.companyWaHistoryChat.findMany.mock.calls[0]![0].where;
    expect(where.numberId).toEqual({ in: ["num-x", "num-y"] });
    expect(where.OR).toHaveLength(3);
  });

  it("messages of another number's old chat are not visible", async () => {
    mockPrisma.companyWaHistoryChat.findUnique.mockResolvedValue({ id: "h-9", numberId: "num-other" });
    mockPrisma.user.findUnique.mockResolvedValue({ companyWaNumberLink: { number: linkedNumber() }, team: null, ledTeam: null });

    await expect(listHistoryMessages(salesX, "h-9")).rejects.toMatchObject({ statusCode: 404 });
  });

  it("returns the old messages oldest first with their direction", async () => {
    mockPrisma.companyWaHistoryChat.findUnique.mockResolvedValue({ id: "h-1", numberId: "num-x" });
    mockPrisma.user.findUnique.mockResolvedValue({ companyWaNumberLink: { number: linkedNumber() }, team: null, ledTeam: null });
    mockPrisma.companyWaHistoryMessage.findMany.mockResolvedValue([
      { id: "hm-2", fromMe: true, content: "b" },
      { id: "hm-1", fromMe: false, content: "a" },
    ]);

    const r = await listHistoryMessages(salesX, "h-1");

    expect(r.orderedMessages.map((m: any) => [m.id, m.direction])).toEqual([
      ["hm-1", "INCOMING"],
      ["hm-2", "OUTGOING"],
    ]);
    expect(r.hasNextPage).toBe(false);
  });
});

describe("company numbers — same filters as the WhatsApp Business list", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockScope.buildChatScopeWhere.mockResolvedValue({ whereClause: { assignedTo: "user-x" }, isGlobalAdmin: false });
    mockChats.getAllChats.mockResolvedValue([]);
  });

  it("applies deal, assignee and archive filters inside the user's scope", async () => {
    await listChats(manager, {
      dealStatus: ["WON"],
      dealStageId: "stage-1",
      assignedToIds: ["u-1", "u-2"],
      isArchived: true,
    });

    expect(mockChats.getAllChats.mock.calls[0]![0]).toEqual({
      AND: [
        { assignedTo: "user-x" },
        { channel: "WHATSAPP" },
        { isArchived: true },
        { customer: { is: { deals: { some: { status: { in: ["WON"] }, stageId: "stage-1" } } } } },
        { assignedTo: { in: ["u-1", "u-2"] } },
      ],
    });
  });

  it("unassigned chats", async () => {
    await listChats(manager, { assignedTo: "unassigned" });
    expect(mockChats.getAllChats.mock.calls[0]![0].AND[3]).toEqual({ assignedTo: null });
  });
});
