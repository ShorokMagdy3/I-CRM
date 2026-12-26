import { describe, it, expect, vi, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  chat: {
    findUnique: vi.fn(),
  },
  message: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    updateMany: vi.fn(),
  },
}));

const mockRedisBridge = vi.hoisted(() => ({
  dispatchSupplierWaCommand: vi.fn(),
}));

const mockWhatsApp = vi.hoisted(() => ({
  markWhatsAppMessageAsRead: vi.fn(),
}));

vi.mock("../../lib/prisma.js", () => ({ prisma: mockPrisma }));
vi.mock("../../utils/whatsapp.js", () => mockWhatsApp);
vi.mock("../supplierWhatsapp/redisBridge.js", () => mockRedisBridge);
const mockInternalStatus = vi.hoisted(() => ({ markInternalMessagesRead: vi.fn(async () => {}) }));
vi.mock("../internalMessageStatus.service.js", () => mockInternalStatus);

import { handleChatOpened } from "../chatRead.service.js";

describe("handleChatOpened — assigned-only CRM read & WhatsApp seen", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.message.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.message.findMany.mockResolvedValue([]);
    mockRedisBridge.dispatchSupplierWaCommand.mockResolvedValue({ jobId: "job-1" });
    mockWhatsApp.markWhatsAppMessageAsRead.mockResolvedValue({
      data: { success: true },
    });
  });

  const baseChat = {
    id: "chat-1",
    channel: "WHATSAPP",
    assignedTo: "emp-1",
    user: {
      teamId: "team-1",
      departmentId: "dept-1",
    },
    customer: {
      companyId: "comp-1",
      company: {
        phoneNumberId: "phone-id-1",
        whatsappToken: "token-1",
      },
    },
  };

  it("does NOT mark chat read or send WhatsApp seen when manager opens employee's chat", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue(baseChat);

    const res = await handleChatOpened("chat-1", {
      id: "manager-1",
      companyId: "comp-1",
      role: { name: "MANAGER" },
    });

    expect(res).toEqual({
      handled: false,
      sentWhatsAppReadReceipt: false,
      readWaMessageId: null,
      rooms: null,
    });
    expect(mockPrisma.message.updateMany).not.toHaveBeenCalled();
    expect(mockWhatsApp.markWhatsAppMessageAsRead).not.toHaveBeenCalled();
  });

  it("does NOT mark chat read or send WhatsApp seen when chat is unassigned (assignedTo === null)", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue({
      ...baseChat,
      assignedTo: null,
    });

    const res = await handleChatOpened("chat-1", {
      id: "admin-1",
      companyId: null,
      role: { name: "ADMIN" },
    });

    expect(res.handled).toBe(false);
    expect(res.sentWhatsAppReadReceipt).toBe(false);
    expect(mockPrisma.message.updateMany).not.toHaveBeenCalled();
    expect(mockWhatsApp.markWhatsAppMessageAsRead).not.toHaveBeenCalled();
  });

  it("marks incoming messages read and sends WhatsApp seen when the assigned employee opens the chat", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue(baseChat);
    const msgTime = new Date("2026-12-14T12:00:00.000Z");
    mockPrisma.message.findFirst.mockResolvedValue({
      id: "msg-in-2",
      waMessageId: "wamid.in.2",
      createdAt: msgTime,
    });

    const res = await handleChatOpened("chat-1", {
      id: "emp-1",
      companyId: "comp-1",
      role: { name: "USER" },
    });

    expect(res).toEqual({
      handled: true,
      sentWhatsAppReadReceipt: true,
      readWaMessageId: "wamid.in.2",
      rooms: {
        assignedTo: "emp-1",
        teamId: "team-1",
        departmentId: "dept-1",
        companyId: "comp-1",
      },
    });
    expect(mockPrisma.message.updateMany).toHaveBeenCalledWith({
      where: {
        chatId: "chat-1",
        direction: "INCOMING",
        isRead: false,
        waNumberId: null,
      },
      data: { isRead: true },
    });
    expect(mockWhatsApp.markWhatsAppMessageAsRead).toHaveBeenCalledWith(
      "wamid.in.2",
      {
        phoneNumberId: "phone-id-1",
        whatsappToken: "token-1",
      },
    );
    expect(mockPrisma.message.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          chatId: "chat-1",
          direction: "INCOMING",
          createdAt: { lte: msgTime },
        }),
        data: { status: "READ" },
      }),
    );
  });

  it("still marks isRead=true in CRM but skips Meta API call when all incoming messages are already READ", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue(baseChat);
    mockPrisma.message.findFirst.mockResolvedValue(null);

    const res = await handleChatOpened("chat-1", {
      id: "emp-1",
      companyId: "comp-1",
      role: { name: "USER" },
    });

    expect(res.handled).toBe(true);
    expect(res.sentWhatsAppReadReceipt).toBe(false);
    expect(mockPrisma.message.updateMany).toHaveBeenCalledTimes(1);
    expect(mockWhatsApp.markWhatsAppMessageAsRead).not.toHaveBeenCalled();
  });

  it("marks the chat's internal notes read when the assignee opens it", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue(baseChat);
    mockPrisma.message.findFirst.mockResolvedValue(null);

    await handleChatOpened("chat-1", { id: "emp-1", companyId: "comp-1", role: { name: "USER" } });

    expect(mockInternalStatus.markInternalMessagesRead).toHaveBeenCalledWith(
      "chat-1",
      "emp-1",
      expect.objectContaining({ assignedTo: "emp-1" }),
    );
  });

  it("official screen does not touch company-number messages", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue(baseChat);
    mockPrisma.message.findFirst.mockResolvedValue(null);

    await handleChatOpened("chat-1", { id: "emp-1", companyId: "comp-1", role: { name: "USER" } });

    expect(mockPrisma.message.findMany).not.toHaveBeenCalled();
    expect(mockRedisBridge.dispatchSupplierWaCommand).not.toHaveBeenCalled();
    // Official Meta receipt lookup ignores company-number messages
    expect(mockPrisma.message.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ waNumberId: null }) }),
    );
  });

  it("company-numbers screen reads its messages (receipts through each number) and the WhatsApp Business ones it shows", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue(baseChat);
    mockPrisma.message.findMany.mockResolvedValue([
      { id: "s-1", waNumberId: "num-1", waMessageId: "WA1", waRemoteJid: "201000000000@s.whatsapp.net" },
      { id: "s-2", waNumberId: "num-1", waMessageId: "WA2", waRemoteJid: "201000000000@s.whatsapp.net" },
    ]);

    const res = await handleChatOpened(
      "chat-1",
      { id: "emp-1", companyId: "comp-1", role: { name: "USER" } },
      "companyNumber",
    );

    expect(res.handled).toBe(true);
    expect(mockPrisma.message.updateMany).toHaveBeenCalledWith({
      where: { chatId: "chat-1", direction: "INCOMING", isRead: false, waNumberId: { not: null } },
      data: { isRead: true },
    });
    expect(mockRedisBridge.dispatchSupplierWaCommand).toHaveBeenCalledWith("company-number-mark-read", {
      numberId: "num-1",
      keys: [
        { remoteJid: "201000000000@s.whatsapp.net", id: "WA1" },
        { remoteJid: "201000000000@s.whatsapp.net", id: "WA2" },
      ],
    });
    expect(mockPrisma.message.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["s-1", "s-2"] } },
      data: { status: "READ" },
    });
    // The WhatsApp Business messages shown on that screen are read too
    expect(mockPrisma.message.updateMany).toHaveBeenCalledWith({
      where: { chatId: "chat-1", direction: "INCOMING", isRead: false, waNumberId: null },
      data: { isRead: true },
    });
  });

  it("company-numbers screen sends the WhatsApp Business read receipt when the assignee opens it", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue(baseChat);
    mockPrisma.message.findFirst.mockResolvedValue({ id: "m-1", waMessageId: "wamid.1", createdAt: new Date() });

    const res = await handleChatOpened(
      "chat-1",
      { id: "emp-1", companyId: "comp-1", role: { name: "USER" } },
      "companyNumber",
    );

    expect(res.sentWhatsAppReadReceipt).toBe(true);
    expect(mockWhatsApp.markWhatsAppMessageAsRead).toHaveBeenCalledWith("wamid.1", expect.anything());
  });

  it("does NOT send company-number read receipts when a manager opens the chat", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue(baseChat);

    await handleChatOpened(
      "chat-1",
      { id: "manager-1", companyId: "comp-1", role: { name: "MANAGER" } },
      "companyNumber",
    );

    expect(mockPrisma.message.updateMany).not.toHaveBeenCalled();
    expect(mockRedisBridge.dispatchSupplierWaCommand).not.toHaveBeenCalled();
  });

  it("rejects non-admin user from another company", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue(baseChat);

    const res = await handleChatOpened("chat-1", {
      id: "emp-1",
      companyId: "comp-2",
      role: { name: "USER" },
    });

    expect(res.handled).toBe(false);
    expect(mockPrisma.message.updateMany).not.toHaveBeenCalled();
    expect(mockWhatsApp.markWhatsAppMessageAsRead).not.toHaveBeenCalled();
  });
});
