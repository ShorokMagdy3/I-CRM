import { describe, it, expect, vi, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  message: { findFirst: vi.fn() },
  user: { findUnique: vi.fn() },
  messageDeleteRequest: { findFirst: vi.fn(), findUnique: vi.fn(), create: vi.fn(), update: vi.fn(), findMany: vi.fn() },
}));
const mockBridge = vi.hoisted(() => ({ dispatchSupplierWaCommand: vi.fn() }));
const mockNotify = vi.hoisted(() => ({ sendNotification: vi.fn(), getCompanyManagerIds: vi.fn() }));
const mockSocket = vi.hoisted(() => ({ emitToChatRooms: vi.fn() }));
const mockNumbers = vi.hoisted(() => ({ getScopedChat: vi.fn() }));

vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));
vi.mock("../../../services/supplierWhatsapp/redisBridge.js", () => mockBridge);
vi.mock("../../../services/notification.service.js", () => mockNotify);
vi.mock("../../../utils/chatSocket.js", () => mockSocket);
vi.mock("../company-numbers.service.js", () => mockNumbers);
const mockInternal = vi.hoisted(() => ({
  isInternalMessage: vi.fn(async (): Promise<boolean> => false),
  editInternalMessage: vi.fn(),
  deleteInternalMessage: vi.fn(),
}));
vi.mock("../../whatsapp/whats.servises.js", () => mockInternal);
vi.mock("../../../workers/processors/sendMessage.js", () => ({
  formatOutgoingText: (content: string, name?: string | null) => (name ? `*${name}:*\n${content}` : content),
}));

import {
  approveDeleteRequest,
  deleteChatMessage,
  editChatMessage,
  listDeleteRequests,
  rejectDeleteRequest,
} from "../message-actions.service.js";

const sales = { id: "sales-1", name: "Sara", teamId: "team-1", companyId: "comp-1", role: { name: "USER" } };
const otherSales = { id: "sales-2", name: "Omar", teamId: "team-1", companyId: "comp-1", role: { name: "USER" } };
const leader = { id: "leader-1", name: "Lina", companyId: "comp-1", ledTeam: { id: "team-1" }, role: { name: "TEAM_LEADER" } };
const otherLeader = { id: "leader-2", companyId: "comp-1", ledTeam: { id: "team-9" }, role: { name: "TEAM_LEADER" } };
const manager = { id: "manager-1", companyId: "comp-1", role: { name: "MANAGER" } };

const chat = {
  id: "chat-1",
  assignedTo: "sales-1",
  user: { teamId: "team-1", departmentId: "dept-1" },
  customer: { companyId: "comp-1", name: "Ali" },
};

function sentMessage(overrides: Record<string, unknown> = {}) {
  return {
    id: "m-1",
    type: "text",
    content: "hello",
    senderId: "sales-1",
    senderName: "Sara",
    direction: "OUTGOING",
    waMessageId: "WA-1",
    waNumberId: "num-1",
    isDeleted: false,
    createdAt: new Date(),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockNumbers.getScopedChat.mockResolvedValue(chat);
  mockPrisma.message.findFirst.mockResolvedValue(sentMessage());
  mockBridge.dispatchSupplierWaCommand.mockResolvedValue({ message: { id: "m-1" } });
  mockNotify.getCompanyManagerIds.mockResolvedValue(["manager-1"]);
});

describe("edit", () => {
  it("the sender edits right away through the number that sent it", async () => {
    await editChatMessage(sales, "chat-1", "m-1", "new text");

    expect(mockBridge.dispatchSupplierWaCommand).toHaveBeenCalledWith(
      "company-number-edit-message",
      { numberId: "num-1", messageId: "m-1", content: "new text" },
      expect.objectContaining({ wait: true }),
    );
  });

  it("keeps the sender-name prefix the message was sent with", async () => {
    mockPrisma.message.findFirst.mockResolvedValue(sentMessage({ content: "*Sara:*\nhello" }));

    await editChatMessage(sales, "chat-1", "m-1", "fixed");

    expect(mockBridge.dispatchSupplierWaCommand).toHaveBeenCalledWith(
      "company-number-edit-message",
      expect.objectContaining({ content: "*Sara:*\nfixed" }),
      expect.anything(),
    );
  });

  it("a team leader can edit someone else's message", async () => {
    await editChatMessage(leader, "chat-1", "m-1", "new");
    expect(mockBridge.dispatchSupplierWaCommand).toHaveBeenCalled();
  });

  it("another salesperson cannot edit it", async () => {
    await expect(editChatMessage(otherSales, "chat-1", "m-1", "x")).rejects.toMatchObject({ statusCode: 403 });
  });

  it("refuses after 15 minutes", async () => {
    mockPrisma.message.findFirst.mockResolvedValue(sentMessage({ createdAt: new Date(Date.now() - 16 * 60 * 1000) }));
    await expect(editChatMessage(sales, "chat-1", "m-1", "x")).rejects.toMatchObject({ statusCode: 400 });
    expect(mockBridge.dispatchSupplierWaCommand).not.toHaveBeenCalled();
  });

  it("refuses customer messages and non-text messages", async () => {
    mockPrisma.message.findFirst.mockResolvedValue(sentMessage({ direction: "INCOMING" }));
    await expect(editChatMessage(sales, "chat-1", "m-1", "x")).rejects.toMatchObject({ statusCode: 400 });

    mockPrisma.message.findFirst.mockResolvedValue(sentMessage({ type: "image" }));
    await expect(editChatMessage(sales, "chat-1", "m-1", "x")).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe("delete", () => {
  it("a team leader deletes right away", async () => {
    const result = await deleteChatMessage(leader, "chat-1", "m-1");

    expect(result.deleted).toBe(true);
    expect(mockBridge.dispatchSupplierWaCommand).toHaveBeenCalledWith(
      "company-number-delete-message",
      { numberId: "num-1", messageId: "m-1", deletedById: "leader-1" },
      expect.anything(),
    );
    expect(mockPrisma.messageDeleteRequest.create).not.toHaveBeenCalled();
  });

  it("a salesperson only creates a request and notifies their team leader", async () => {
    mockPrisma.messageDeleteRequest.findFirst.mockResolvedValue(null);
    mockPrisma.messageDeleteRequest.create.mockResolvedValue({ id: "req-1", status: "PENDING" });
    mockPrisma.user.findUnique.mockResolvedValue({ team: { leaderId: "leader-1" } });

    const result = await deleteChatMessage(sales, "chat-1", "m-1");

    expect(result.deleted).toBe(false);
    expect(mockBridge.dispatchSupplierWaCommand).not.toHaveBeenCalled();
    expect(mockPrisma.messageDeleteRequest.create).toHaveBeenCalledWith({
      data: { messageId: "m-1", chatId: "chat-1", companyId: "comp-1", requestedById: "sales-1" },
    });
    expect(mockNotify.sendNotification).toHaveBeenCalledTimes(1);
    expect(mockNotify.sendNotification).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "leader-1", type: "MESSAGE_DELETE_REQUEST" }),
    );
    expect(mockSocket.emitToChatRooms).toHaveBeenCalledWith(
      "companyNumber:deleteRequestUpdated",
      expect.objectContaining({ messageId: "m-1", status: "PENDING" }),
      expect.anything(),
    );
  });

  it("without a team leader the company managers get the request", async () => {
    mockPrisma.messageDeleteRequest.findFirst.mockResolvedValue(null);
    mockPrisma.messageDeleteRequest.create.mockResolvedValue({ id: "req-1", status: "PENDING" });
    mockPrisma.user.findUnique.mockResolvedValue({ team: null });

    await deleteChatMessage(sales, "chat-1", "m-1");

    expect(mockNotify.sendNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: "manager-1" }));
  });

  it("refuses a second request while one is pending", async () => {
    mockPrisma.messageDeleteRequest.findFirst.mockResolvedValue({ id: "req-1" });
    await expect(deleteChatMessage(sales, "chat-1", "m-1")).rejects.toMatchObject({ statusCode: 409 });
  });

  it("refuses after the WhatsApp delete window", async () => {
    mockPrisma.message.findFirst.mockResolvedValue(sentMessage({ createdAt: new Date(Date.now() - 49 * 60 * 60 * 1000) }));
    await expect(deleteChatMessage(leader, "chat-1", "m-1")).rejects.toMatchObject({ statusCode: 400 });
    expect(mockBridge.dispatchSupplierWaCommand).not.toHaveBeenCalled();
  });
});

describe("delete requests review", () => {
  function pendingRequest(overrides: Record<string, unknown> = {}) {
    return {
      id: "req-1",
      messageId: "m-1",
      chatId: "chat-1",
      companyId: "comp-1",
      requestedById: "sales-1",
      status: "PENDING",
      requestedBy: { id: "sales-1", name: "Sara", teamId: "team-1" },
      message: {
        id: "m-1",
        createdAt: new Date(),
        waNumberId: "num-1",
        isDeleted: false,
        chat: { assignedTo: "sales-1", user: { teamId: "team-1", departmentId: "dept-1" }, customer: { companyId: "comp-1", name: "Ali" } },
      },
      ...overrides,
    };
  }

  beforeEach(() => {
    mockPrisma.messageDeleteRequest.update.mockImplementation(async ({ data }: any) => ({ id: "req-1", ...data }));
  });

  it("the requester's team leader approves: deleted and requester notified", async () => {
    mockPrisma.messageDeleteRequest.findUnique.mockResolvedValue(pendingRequest());

    const result = await approveDeleteRequest(leader, "req-1");

    expect(mockBridge.dispatchSupplierWaCommand).toHaveBeenCalledWith(
      "company-number-delete-message",
      { numberId: "num-1", messageId: "m-1", deletedById: "sales-1" },
      expect.anything(),
    );
    expect(result.status).toBe("APPROVED");
    expect(mockNotify.sendNotification).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "sales-1", type: "MESSAGE_DELETE_APPROVED" }),
    );
  });

  it("a company manager can approve", async () => {
    mockPrisma.messageDeleteRequest.findUnique.mockResolvedValue(pendingRequest());
    await approveDeleteRequest(manager, "req-1");
    expect(mockBridge.dispatchSupplierWaCommand).toHaveBeenCalled();
  });

  it("another team's leader cannot approve", async () => {
    mockPrisma.messageDeleteRequest.findUnique.mockResolvedValue(pendingRequest());
    mockNotify.getCompanyManagerIds.mockResolvedValue([]);
    await expect(approveDeleteRequest(otherLeader, "req-1")).rejects.toMatchObject({ statusCode: 403 });
  });

  it("approval after the window: nothing deleted, request EXPIRED", async () => {
    const old = pendingRequest();
    old.message.createdAt = new Date(Date.now() - 49 * 60 * 60 * 1000);
    mockPrisma.messageDeleteRequest.findUnique.mockResolvedValue(old);

    await expect(approveDeleteRequest(leader, "req-1")).rejects.toMatchObject({ statusCode: 400 });
    expect(mockBridge.dispatchSupplierWaCommand).not.toHaveBeenCalled();
    expect(mockPrisma.messageDeleteRequest.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "EXPIRED" }) }),
    );
  });

  it("reject keeps the message and tells the requester the reason", async () => {
    mockPrisma.messageDeleteRequest.findUnique.mockResolvedValue(pendingRequest());

    await rejectDeleteRequest(leader, "req-1", "مش لازم");

    expect(mockBridge.dispatchSupplierWaCommand).not.toHaveBeenCalled();
    expect(mockNotify.sendNotification).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "sales-1", type: "MESSAGE_DELETE_REJECTED", message: expect.stringContaining("مش لازم") }),
    );
  });

  it("a request already reviewed cannot be reviewed again", async () => {
    mockPrisma.messageDeleteRequest.findUnique.mockResolvedValue(pendingRequest({ status: "REJECTED" }));
    await expect(approveDeleteRequest(leader, "req-1")).rejects.toMatchObject({ statusCode: 409 });
  });

  it("team leader lists their team's requests, salesperson their own", async () => {
    mockPrisma.messageDeleteRequest.findMany.mockResolvedValue([]);

    await listDeleteRequests(leader, { status: "PENDING" });
    expect(mockPrisma.messageDeleteRequest.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { status: "PENDING", companyId: "comp-1", requestedBy: { teamId: "team-1" } } }),
    );

    await listDeleteRequests(sales, {});
    expect(mockPrisma.messageDeleteRequest.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { requestedById: "sales-1" } }),
    );
  });
});

describe("internal messages on the company-numbers screen", () => {
  beforeEach(() => {
    mockNumbers.getScopedChat.mockResolvedValue(chat);
    mockInternal.isInternalMessage.mockResolvedValueOnce(true);
  });

  it("edits through the internal flow, never through WhatsApp", async () => {
    mockInternal.editInternalMessage.mockResolvedValue({ id: "note-1", isEdited: true });
    const result = await editChatMessage(sales, "chat-1", "note-1", "new text");
    expect(result).toEqual({ id: "note-1", isEdited: true });
    expect(mockInternal.editInternalMessage).toHaveBeenCalledWith(sales, "chat-1", "note-1", "new text");
    expect(mockBridge.dispatchSupplierWaCommand).not.toHaveBeenCalled();
  });

  it("deletes right away, with no delete request", async () => {
    mockInternal.deleteInternalMessage.mockResolvedValue({ id: "note-1", isDeleted: true });
    const result = await deleteChatMessage(sales, "chat-1", "note-1");
    expect(result).toEqual({ deleted: true, message: { id: "note-1", isDeleted: true }, request: null });
    expect(mockPrisma.messageDeleteRequest.create).not.toHaveBeenCalled();
    expect(mockBridge.dispatchSupplierWaCommand).not.toHaveBeenCalled();
  });
});
