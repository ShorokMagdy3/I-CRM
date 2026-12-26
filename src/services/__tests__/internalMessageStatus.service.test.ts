import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma, mockIo, mockChatSocket } = vi.hoisted(() => {
  const fetchSockets = vi.fn(async (): Promise<unknown[]> => []);
  return {
    mockPrisma: { message: { findMany: vi.fn(), updateMany: vi.fn() } },
    mockIo: { io: { in: vi.fn(() => ({ fetchSockets })) }, fetchSockets },
    mockChatSocket: { emitToChatRooms: vi.fn() },
  };
});

vi.mock("../../lib/prisma.js", () => ({ prisma: mockPrisma }));
vi.mock("../../socket.js", () => ({ io: mockIo.io }));
vi.mock("../../utils/chatSocket.js", () => mockChatSocket);

import {
  markInternalMessageDeliveredIfConnected,
  markInternalMessagesRead,
  markPendingInternalMessagesDelivered,
} from "../internalMessageStatus.service.js";

const rooms = { assignedTo: "emp-1", teamId: null, departmentId: null, companyId: "comp-1" };
const note = { id: "note-1", chatId: "chat-1", senderId: "admin-1" };

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.message.updateMany.mockResolvedValue({ count: 1 });
});

describe("internal message ticks", () => {
  it("stays SENT when the assignee is not connected", async () => {
    mockIo.fetchSockets.mockResolvedValueOnce([]);
    expect(await markInternalMessageDeliveredIfConnected(note, "emp-1", rooms)).toBe(false);
    expect(mockPrisma.message.updateMany).not.toHaveBeenCalled();
  });

  it("becomes DELIVERED at once when the assignee is connected", async () => {
    mockIo.fetchSockets.mockResolvedValueOnce([{}]);
    expect(await markInternalMessageDeliveredIfConnected(note, "emp-1", rooms)).toBe(true);
    expect(mockPrisma.message.updateMany).toHaveBeenCalledWith({
      where: { id: "note-1", isInternal: true, status: "SENT" },
      data: { status: "DELIVERED" },
    });
    expect(mockChatSocket.emitToChatRooms).toHaveBeenCalledWith(
      "companyNumber:messageStatusUpdate",
      { chatId: "chat-1", messageId: "note-1", waMessageId: null, status: "DELIVERED" },
      { ...rooms, senderId: "admin-1" },
    );
  });

  it("never ticks a note the assignee wrote", async () => {
    expect(await markInternalMessageDeliveredIfConnected({ ...note, senderId: "emp-1" }, "emp-1", rooms)).toBe(false);
    expect(mockIo.io.in).not.toHaveBeenCalled();
  });

  it("delivers waiting notes when the assignee connects", async () => {
    mockPrisma.message.findMany.mockResolvedValueOnce([
      { ...note, chat: { assignedTo: "emp-1", user: null, customer: { companyId: "comp-1" } } },
    ]);
    await markPendingInternalMessagesDelivered("emp-1");
    expect(mockPrisma.message.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["note-1"] }, status: "SENT" },
      data: { status: "DELIVERED" },
    });
  });

  it("marks notes READ when the assignee opens the chat", async () => {
    mockPrisma.message.findMany.mockResolvedValueOnce([note]);
    await markInternalMessagesRead("chat-1", "emp-1", rooms);
    expect(mockPrisma.message.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["note-1"] } },
      data: { status: "READ" },
    });
    expect(mockChatSocket.emitToChatRooms).toHaveBeenCalledWith(
      "messageStatusUpdate",
      expect.objectContaining({ messageId: "note-1", status: "READ" }),
      { ...rooms, senderId: "admin-1" },
    );
  });
});
