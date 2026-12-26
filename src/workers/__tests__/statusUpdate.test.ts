import { describe, it, expect, vi, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  message: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    updateMany: vi.fn(),
  },
  chat: {
    update: vi.fn(),
  },
}));

const mockIo = vi.hoisted(() => {
  const emit = vi.fn();
  const to = vi.fn().mockReturnThis();
  return { to, emit };
});

vi.mock("../../lib/prisma.js", () => ({ prisma: mockPrisma }));
vi.mock("../../socket.js", () => ({ io: mockIo }));
vi.mock("bullmq", () => ({
  Worker: vi.fn(),
}));
vi.mock("../../lib/redis.js", () => ({ connection: {}, queuePrefix: "bull-test" }));

import {
  statusUpdateProcessor,
  extractFreeEntryPointExpiry,
} from "../processors/statusUpdate.js";
import { emitStatusUpdates } from "../status.worker.js";
import { getChatRooms } from "../../utils/chatSocket.js";

describe("statusUpdateProcessor & emitStatusUpdates", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIo.to.mockReturnValue(mockIo);
    mockPrisma.chat.update.mockResolvedValue({});
  });

  const baseMessage = {
    id: "msg-3",
    chatId: "chat-1",
    waMessageId: "wamid.3",
    direction: "OUTGOING",
    status: "SENT",
    senderId: "sender-1",
    createdAt: new Date("2026-12-14T10:05:00.000Z"),
    chat: {
      id: "chat-1",
      assignedTo: "agent-1",
      user: { teamId: "team-1", departmentId: "dept-1" },
      customer: { companyId: "comp-1" },
    },
  };

  it("throws when message is not yet in DB so BullMQ retries", async () => {
    mockPrisma.message.findUnique.mockResolvedValue(null);

    await expect(
      statusUpdateProcessor({ id: "wamid.missing", status: "delivered" }),
    ).rejects.toThrow(/not found yet/i);
  });

  it("ignores unsupported Meta statuses without throwing", async () => {
    const res = await statusUpdateProcessor({ id: "wamid.1", status: "warning" });
    expect(res).toBeUndefined();
    expect(mockPrisma.message.findUnique).not.toHaveBeenCalled();
  });

  it("prevents status regression (DELIVERED arriving after READ)", async () => {
    mockPrisma.message.findUnique.mockResolvedValue({
      ...baseMessage,
      status: "READ",
    });
    mockPrisma.message.findMany.mockResolvedValue([]);

    const res = await statusUpdateProcessor({ id: "wamid.3", status: "delivered" });
    expect(res).toBeUndefined();
    expect(mockPrisma.message.updateMany).not.toHaveBeenCalled();
  });

  it("cascades READ to earlier outgoing messages in the same chat and returns all updates", async () => {
    mockPrisma.message.findUnique.mockResolvedValue(baseMessage);
    mockPrisma.message.updateMany
      .mockResolvedValueOnce({ count: 1 }) // target message
      .mockResolvedValueOnce({ count: 2 }); // cascaded messages
    mockPrisma.message.findMany.mockResolvedValue([
      { id: "msg-1", waMessageId: "wamid.1" },
      { id: "msg-2", waMessageId: "wamid.2" },
    ]);

    const res = await statusUpdateProcessor({ id: "wamid.3", status: "read" });

    expect(res).toBeDefined();
    expect(res?.payload.chatId).toBe("chat-1");
    expect(res?.payload.updates).toEqual([
      { chatId: "chat-1", messageId: "msg-3", waMessageId: "wamid.3", status: "READ" },
      { chatId: "chat-1", messageId: "msg-1", waMessageId: "wamid.1", status: "READ" },
      { chatId: "chat-1", messageId: "msg-2", waMessageId: "wamid.2", status: "READ" },
    ]);
    expect(mockPrisma.chat.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "chat-1" } }),
    );

    emitStatusUpdates(res);

    expect(mockIo.emit).toHaveBeenCalledTimes(3);
    expect(mockIo.emit).toHaveBeenCalledWith("messageStatusUpdate", {
      chatId: "chat-1",
      messageId: "msg-3",
      waMessageId: "wamid.3",
      status: "READ",
    });
    expect(mockIo.emit).toHaveBeenCalledWith("messageStatusUpdate", {
      chatId: "chat-1",
      messageId: "msg-1",
      waMessageId: "wamid.1",
      status: "READ",
    });
    expect(mockIo.emit).toHaveBeenCalledWith("messageStatusUpdate", {
      chatId: "chat-1",
      messageId: "msg-2",
      waMessageId: "wamid.2",
      status: "READ",
    });

    const targetedRooms = mockIo.to.mock.calls.map((c) => c[0]);
    expect(targetedRooms).toContain("user:agent-1");
    expect(targetedRooms).toContain("reviewers:user:agent-1");
    expect(targetedRooms).toContain("user:sender-1");
    expect(targetedRooms).toContain("team-leaders:team-1");
    expect(targetedRooms).toContain("department-heads:dept-1");
    expect(targetedRooms).toContain("company-admins:comp-1");
    expect(targetedRooms).toContain("admins");
    expect(targetedRooms).toContain("readonly");
  });

  it("deduplicates rooms when senderId equals assignedTo", () => {
    const rooms = getChatRooms({
      assignedTo: "user-1",
      senderId: "user-1",
      companyId: "comp-1",
    });
    expect(rooms.filter((r) => r === "user:user-1")).toHaveLength(1);
    expect(rooms).toContain("company-admins:comp-1");
    expect(rooms).toContain("admins");
  });

  it("extracts and persists 72h Free Entry Point expiry from Meta free_entry_point webhook and emits chatWindowStatusUpdated", async () => {
    const expSec = Math.floor(Date.now() / 1000) + 72 * 3600;
    const expectedDate = new Date(expSec * 1000);

    expect(
      extractFreeEntryPointExpiry({
        pricing: { type: "free_entry_point" },
        conversation: { expiration_timestamp: String(expSec) },
      })?.getTime(),
    ).toBe(expectedDate.getTime());

    expect(
      extractFreeEntryPointExpiry({
        pricing: { type: "regular" },
      }),
    ).toBeNull();

    mockPrisma.message.findUnique.mockResolvedValue({
      ...baseMessage,
      status: "SENT",
      chat: {
        ...baseMessage.chat,
        lastCustomerMessageAt: new Date(),
        freeEntryPointExpiresAt: null,
      },
    });
    mockPrisma.message.updateMany.mockResolvedValue({ count: 0 });

    const res = await statusUpdateProcessor({
      id: "wamid.3",
      status: "sent",
      pricing: { type: "free_entry_point" },
      conversation: {
        origin: { type: "referral_conversion" },
        expiration_timestamp: String(expSec),
      },
    });

    expect(res?.payload.freeEntryPointUpdated).toBe(true);
    expect(res?.payload.freeEntryPointExpiresAt?.getTime()).toBe(expectedDate.getTime());
    expect(mockPrisma.chat.update).toHaveBeenCalledWith({
      where: { id: "chat-1" },
      data: { freeEntryPointExpiresAt: expectedDate },
    });

    emitStatusUpdates(res);
    expect(mockIo.emit).toHaveBeenCalledWith(
      "chatWindowStatusUpdated",
      expect.objectContaining({
        chatId: "chat-1",
        freeEntryPointWindow: expect.objectContaining({
          isActive: true,
          freeTemplatesAvailable: true,
        }),
      }),
    );
  });
});
