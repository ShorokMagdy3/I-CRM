import { describe, it, expect, vi, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  customer: { findUnique: vi.fn() },
  chat: { findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
  message: { findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn(), count: vi.fn() },
  companyWaNumber: { findUnique: vi.fn() },
}));
const mockBridge = vi.hoisted(() => ({ publishSupplierWaEvent: vi.fn() }));
const mockFcm = vi.hoisted(() => ({ notifyCustomerMessagePush: vi.fn() }));

vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));
vi.mock("../../supplierWhatsapp/redisBridge.js", () => mockBridge);
vi.mock("../../supplierWhatsapp/authState.js", () => ({ usePostgresAuthState: vi.fn() }));
vi.mock("../../../utils/s3.js", () => ({ uploadToS3: vi.fn() }));
vi.mock("../../fcm.service.js", () => mockFcm);

import { CompanyWaNumberSessionManager } from "../numberSessionManager.js";

function makeSession() {
  return {
    sessionId: "num-1",
    companyId: "comp-1",
    sock: { user: { id: "201111111111:5@s.whatsapp.net" } },
    reconnectAttempts: 0,
  } as any;
}

function textMessage(remoteJid: string, fromMe = false) {
  return {
    key: { remoteJid, id: "WAID1", fromMe },
    message: { conversation: "hello" },
    messageTimestamp: 1_766_000_000,
  } as any;
}

const customerChat = {
  id: "chat-1",
  assignedTo: "emp-1",
  user: { teamId: "team-1", departmentId: "dept-1" },
  customer: { id: "cust-1", name: "Ali", phone: "201000000000" },
};

describe("CompanyWaNumberSessionManager.handleMessage", () => {
  const manager = new CompanyWaNumberSessionManager() as any;

  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.message.findUnique.mockResolvedValue(null);
    mockPrisma.message.count.mockResolvedValue(3);
    mockPrisma.message.create.mockImplementation(async ({ data }: any) => ({ id: "m-1", ...data }));
  });

  it("ignores people who are not existing customers", async () => {
    mockPrisma.customer.findUnique.mockResolvedValue(null);

    await manager.handleMessage(makeSession(), textMessage("201000000000@s.whatsapp.net"));

    expect(mockPrisma.message.create).not.toHaveBeenCalled();
    expect(mockBridge.publishSupplierWaEvent).not.toHaveBeenCalled();
    expect(mockFcm.notifyCustomerMessagePush).not.toHaveBeenCalled();
  });

  it("ignores group messages", async () => {
    await manager.handleMessage(makeSession(), textMessage("12345@g.us"));

    expect(mockPrisma.customer.findUnique).not.toHaveBeenCalled();
    expect(mockPrisma.message.create).not.toHaveBeenCalled();
  });

  it("stores a customer's reply in their chat, notifies the assignee's rooms and sends a push", async () => {
    mockPrisma.customer.findUnique.mockResolvedValue({ id: "cust-1", name: "Ali" });
    mockPrisma.chat.findFirst.mockResolvedValue(customerChat);

    await manager.handleMessage(makeSession(), textMessage("201000000000@s.whatsapp.net"));

    expect(mockPrisma.message.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        chatId: "chat-1",
        waMessageId: "WAID1",
        direction: "INCOMING",
        senderType: "CUSTOMER",
        content: "hello",
        from: "201000000000",
        to: "201111111111",
        waNumberId: "num-1",
        waRemoteJid: "201000000000@s.whatsapp.net",
      }),
    });
    // The official number's 24h window is not touched
    const chatUpdate = mockPrisma.chat.update.mock.calls[0]![0];
    expect(chatUpdate.data).not.toHaveProperty("lastCustomerMessageAt");
    expect(mockBridge.publishSupplierWaEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "companyNumber:chatEvent",
        payload: expect.objectContaining({
          socketEvent: "companyNumber:newMessage",
          targets: expect.objectContaining({ assignedTo: "emp-1", teamId: "team-1", companyId: "comp-1" }),
        }),
      }),
    );
    expect(mockFcm.notifyCustomerMessagePush).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: "chat-1",
        assignedTo: "emp-1",
        companyId: "comp-1",
        pushType: "COMPANY_NUMBER_MESSAGE",
      }),
    );
  });

  it("records messages sent from the phone itself without a push", async () => {
    mockPrisma.customer.findUnique.mockResolvedValue({ id: "cust-1", name: "Ali" });
    mockPrisma.chat.findFirst.mockResolvedValue(customerChat);

    await manager.handleMessage(makeSession(), textMessage("201000000000@s.whatsapp.net", true));

    expect(mockPrisma.message.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ direction: "OUTGOING", from: "201111111111", to: "201000000000" }),
    });
    expect(mockFcm.notifyCustomerMessagePush).not.toHaveBeenCalled();
  });

  it("skips messages already stored (e.g. sent from the CRM)", async () => {
    mockPrisma.message.findUnique.mockResolvedValue({ id: "existing" });

    await manager.handleMessage(makeSession(), textMessage("201000000000@s.whatsapp.net", true));

    expect(mockPrisma.message.create).not.toHaveBeenCalled();
  });
});

describe("CompanyWaNumberSessionManager — failed sends and resend", () => {
  const manager = new CompanyWaNumberSessionManager() as any;
  const sendMessage = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    manager.sessions = new Map();
    mockPrisma.companyWaNumber.findUnique.mockResolvedValue({ companyId: "comp-1", phoneNumber: "201111111111" });
    mockPrisma.message.findFirst.mockResolvedValue(null);
    mockPrisma.message.create.mockImplementation(async ({ data }: any) => ({ id: "m-1", ...data }));
    mockPrisma.message.update.mockImplementation(async ({ data }: any) => ({ id: "m-1", ...data }));
  });

  function connect() {
    manager.sessions.set("num-1", {
      sessionId: "num-1",
      companyId: "comp-1",
      sock: { user: { id: "201111111111:5@s.whatsapp.net" }, sendMessage },
    });
  }

  it("saves the message as FAILED when WhatsApp refuses it", async () => {
    connect();
    sendMessage.mockRejectedValue(new Error("Connection Closed"));
    mockPrisma.chat.findUnique.mockResolvedValue({
      ...customerChat,
      customer: { phone: "201000000000", companyId: "comp-1" },
    });

    const result = await manager.sendMessage("num-1", {
      chatId: "chat-1",
      user: { id: "emp-1", name: "X" },
      content: "hi",
    });

    expect(result.message.status).toBe("FAILED");
    expect(mockPrisma.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "FAILED", waMessageId: null, waNumberId: "num-1", content: "hi" }),
      }),
    );
    expect(mockBridge.publishSupplierWaEvent).toHaveBeenCalledWith(
      expect.objectContaining({ payload: expect.objectContaining({ socketEvent: "companyNumber:newMessage" }) }),
    );
  });

  it("saves FAILED when the number is not connected in the worker", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue({
      ...customerChat,
      customer: { phone: "201000000000", companyId: "comp-1" },
    });

    const result = await manager.sendMessage("num-1", { chatId: "chat-1", user: { id: "emp-1" }, content: "hi" });

    expect(result.message.status).toBe("FAILED");
  });

  const failedMessage = {
    id: "m-1",
    type: "text",
    content: "hi",
    caption: null,
    direction: "OUTGOING",
    status: "FAILED",
    senderId: "emp-1",
    waMessageId: null,
    replyTo: null,
    chat: {
      id: "chat-1",
      assignedTo: "emp-1",
      user: { teamId: "team-1", departmentId: "dept-1" },
      customer: { phone: "201000000000", companyId: "comp-1" },
    },
  };

  it("resends a FAILED message: PENDING then SENT", async () => {
    connect();
    sendMessage.mockResolvedValue({ key: { id: "WA-NEW" } });
    mockPrisma.message.findUnique.mockResolvedValue(failedMessage);

    await manager.resendMessage("num-1", { messageId: "m-1" });

    expect(sendMessage).toHaveBeenCalledWith("201000000000@s.whatsapp.net", { text: "hi" }, undefined);
    expect(mockPrisma.message.update).toHaveBeenNthCalledWith(1, { where: { id: "m-1" }, data: { status: "PENDING" } });
    expect(mockPrisma.message.update).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ data: expect.objectContaining({ status: "SENT", waMessageId: "WA-NEW", waNumberId: "num-1" }) }),
    );
    const statuses = mockBridge.publishSupplierWaEvent.mock.calls.map((c: any[]) => c[0].payload.data.status);
    expect(statuses).toEqual(["PENDING", "SENT"]);
  });

  it("marks it FAILED again when the resend fails", async () => {
    connect();
    sendMessage.mockRejectedValue(new Error("Connection Closed"));
    mockPrisma.message.findUnique.mockResolvedValue(failedMessage);

    await expect(manager.resendMessage("num-1", { messageId: "m-1" })).rejects.toThrow();

    expect(mockPrisma.message.update).toHaveBeenLastCalledWith({ where: { id: "m-1" }, data: { status: "FAILED" } });
  });

  it("refuses to resend a message that was not failed", async () => {
    mockPrisma.message.findUnique.mockResolvedValue({ ...failedMessage, status: "SENT" });

    await expect(manager.resendMessage("num-1", { messageId: "m-1" })).rejects.toThrow();
    expect(mockPrisma.message.update).not.toHaveBeenCalled();
  });
});

describe("CompanyWaNumberSessionManager — edit and delete", () => {
  const manager = new CompanyWaNumberSessionManager() as any;
  const sendMessage = vi.fn();
  const key = { remoteJid: "201000000000@s.whatsapp.net", id: "WA-1", fromMe: true };

  beforeEach(() => {
    vi.clearAllMocks();
    manager.sessions = new Map([
      ["num-1", { sessionId: "num-1", companyId: "comp-1", sock: { user: { id: "201111111111:5@s.whatsapp.net" }, sendMessage } }],
    ]);
    sendMessage.mockResolvedValue({});
    mockPrisma.message.findUnique.mockResolvedValue({
      id: "m-1",
      chatId: "chat-1",
      senderId: "emp-1",
      waMessageId: "WA-1",
      waNumberId: "num-1",
      waRemoteJid: "201000000000@s.whatsapp.net",
      chat: { assignedTo: "emp-1", user: { teamId: "team-1", departmentId: "dept-1" }, customer: { companyId: "comp-1" } },
    });
    mockPrisma.message.update.mockImplementation(async ({ data }: any) => ({ id: "m-1", ...data }));
  });

  it("edits on WhatsApp, then saves and announces the new text", async () => {
    await manager.editMessage("num-1", { messageId: "m-1", content: "new" });

    expect(sendMessage).toHaveBeenCalledWith(key.remoteJid, { text: "new", edit: key });
    expect(mockPrisma.message.update).toHaveBeenCalledWith({
      where: { id: "m-1" },
      data: expect.objectContaining({ content: "new", isEdited: true }),
    });
    expect(mockBridge.publishSupplierWaEvent).toHaveBeenCalledWith(
      expect.objectContaining({ payload: expect.objectContaining({ socketEvent: "companyNumber:messageEdited" }) }),
    );
  });

  it("deletes for the customer but keeps the text, marked deleted", async () => {
    await manager.deleteMessage("num-1", { messageId: "m-1", deletedById: "leader-1" });

    expect(sendMessage).toHaveBeenCalledWith(key.remoteJid, { delete: key });
    const update = mockPrisma.message.update.mock.calls[0]![0];
    expect(update.data).toEqual(expect.objectContaining({ isDeleted: true, deletedById: "leader-1" }));
    expect(update.data).not.toHaveProperty("content");
    expect(mockBridge.publishSupplierWaEvent).toHaveBeenCalledWith(
      expect.objectContaining({ payload: expect.objectContaining({ socketEvent: "companyNumber:messageDeleted" }) }),
    );
  });

  it("changes nothing in the CRM when WhatsApp refuses", async () => {
    sendMessage.mockRejectedValue(new Error("Connection Closed"));

    await expect(manager.deleteMessage("num-1", { messageId: "m-1", deletedById: "leader-1" })).rejects.toThrow();
    expect(mockPrisma.message.update).not.toHaveBeenCalled();
  });

  it("refuses a message that belongs to another number", async () => {
    manager.sessions.set("num-2", { sessionId: "num-2", sock: { user: { id: "x@s.whatsapp.net" }, sendMessage } });
    await expect(manager.editMessage("num-2", { messageId: "m-1", content: "x" })).rejects.toThrow();
    expect(sendMessage).not.toHaveBeenCalled();
  });
});

describe("CompanyWaNumberSessionManager — welcome messages", () => {
  const manager = new CompanyWaNumberSessionManager() as any;
  const pending = (id: string, chatId: string) => ({ id, chatId, numberId: "num-1", assigneeId: "emp-1", status: "PENDING" });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    manager.sessions = new Map([["num-1", { sessionId: "num-1", sock: { user: { id: "201111111111:5@s.whatsapp.net" } } }]]);
    manager.welcomeLastSentAt = new Map();
    (mockPrisma as any).companyWaWelcome = { findFirst: vi.fn(), update: vi.fn().mockResolvedValue({}) };
    (mockPrisma as any).user = {
      findUnique: vi.fn(async ({ select }: any) =>
        select.companyWaNumberLink ? { companyWaNumberLink: { number: { id: "num-1" } } } : { id: "emp-1", name: "سارة" },
      ),
    };
    mockPrisma.companyWaNumber.findUnique.mockResolvedValue({ company: { name: "الأفق" } });
    mockPrisma.chat.findUnique.mockResolvedValue({ assignedTo: "emp-1", customer: { name: "علي" } });
    mockPrisma.message.findFirst.mockResolvedValue(null);
  });

  it("sends pending welcomes one by one, 5 seconds apart, from the assignee", async () => {
    vi.useFakeTimers();
    const queue = [pending("w-1", "chat-1"), pending("w-2", "chat-2")];
    (mockPrisma as any).companyWaWelcome.findFirst.mockImplementation(async () => queue.shift() ?? null);
    const send = vi.spyOn(manager, "sendMessage").mockResolvedValue({ message: { id: "m-1", status: "SENT" } });

    const run = manager.runWelcomes("num-1");
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![1]).toEqual(
      expect.objectContaining({ chatId: "chat-1", user: { id: "emp-1", name: "سارة" }, content: expect.stringContaining("يا هلا ومرحبا علي") }),
    );

    await vi.advanceTimersByTimeAsync(4_900);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    await run;
    expect(send).toHaveBeenCalledTimes(2);
    expect((mockPrisma as any).companyWaWelcome.update).toHaveBeenCalledWith({
      where: { id: "w-1" },
      data: expect.objectContaining({ status: "SENT", messageId: "m-1" }),
    });
  });

  it("keeps welcomes pending while the number is offline", async () => {
    manager.sessions = new Map();
    const send = vi.spyOn(manager, "sendMessage");

    await manager.runWelcomes("num-1");

    expect((mockPrisma as any).companyWaWelcome.findFirst).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("skips a welcome when the customer was reassigned before it went out", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue({ assignedTo: "emp-2", customer: { name: "علي" } });
    const send = vi.spyOn(manager, "sendMessage");

    const sent = await manager.sendWelcome(pending("w-1", "chat-1"));

    expect(sent).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect((mockPrisma as any).companyWaWelcome.update).toHaveBeenCalledWith({
      where: { id: "w-1" },
      data: expect.objectContaining({ status: "SKIPPED" }),
    });
  });

  it("marks it FAILED when WhatsApp refuses (the message stays resendable)", async () => {
    vi.spyOn(manager, "sendMessage").mockResolvedValue({ message: { id: "m-9", status: "FAILED" } });

    await manager.sendWelcome(pending("w-1", "chat-1"));

    expect((mockPrisma as any).companyWaWelcome.update).toHaveBeenCalledWith({
      where: { id: "w-1" },
      data: expect.objectContaining({ status: "FAILED", messageId: "m-9" }),
    });
  });
});

describe("CompanyWaNumberSessionManager — old chats from the phone", () => {
  const manager = new CompanyWaNumberSessionManager() as any;
  const session = () => ({ sessionId: "num-1", companyId: "comp-1", sock: { user: { id: "201111111111:5@s.whatsapp.net" } } });
  const old = (jid: string, id: string, text: string, fromMe = false) =>
    ({ key: { remoteJid: jid, id, fromMe }, message: { conversation: text }, messageTimestamp: 1_700_000_000, pushName: "Mona" }) as any;

  beforeEach(() => {
    vi.clearAllMocks();
    (mockPrisma.message as any).createMany = vi.fn().mockImplementation(async ({ data }: any) => ({ count: data.length }));
    (mockPrisma as any).companyWaHistoryChat = {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ id: "h-1" }),
      update: vi.fn(),
    };
    (mockPrisma as any).companyWaHistoryMessage = {
      createMany: vi.fn().mockImplementation(async ({ data }: any) => ({ count: data.length })),
    };
  });

  it("puts a customer's old messages in their chat, already read, without notifications", async () => {
    mockPrisma.customer.findUnique.mockResolvedValue({ id: "cust-1", name: "Ali" });
    mockPrisma.chat.findFirst.mockResolvedValue(customerChat);

    const result = await manager.importHistory(session(), [
      old("201000000000@s.whatsapp.net", "H1", "hi"),
      old("201000000000@s.whatsapp.net", "H2", "welcome", true),
    ]);

    expect(result).toEqual({ customerMessages: 2, historyMessages: 0 });
    const { data, skipDuplicates } = (mockPrisma.message as any).createMany.mock.calls[0]![0];
    expect(skipDuplicates).toBe(true);
    expect(data[0]).toEqual(
      expect.objectContaining({ chatId: "chat-1", waMessageId: "H1", direction: "INCOMING", isRead: true, waNumberId: "num-1" }),
    );
    expect(data[1]).toEqual(expect.objectContaining({ waMessageId: "H2", direction: "OUTGOING" }));
    expect(mockBridge.publishSupplierWaEvent).not.toHaveBeenCalled();
    expect(mockFcm.notifyCustomerMessagePush).not.toHaveBeenCalled();
  });

  it("keeps old chats with people outside the CRM as read-only history chats", async () => {
    mockPrisma.customer.findUnique.mockResolvedValue(null);

    const result = await manager.importHistory(
      session(),
      [old("201555555555@s.whatsapp.net", "H3", "مرحبا")],
      [{ id: "201555555555@s.whatsapp.net", name: "Mona K" }],
    );

    expect(result).toEqual({ customerMessages: 0, historyMessages: 1 });
    expect((mockPrisma.message as any).createMany).not.toHaveBeenCalled();
    expect((mockPrisma as any).companyWaHistoryChat.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ numberId: "num-1", jid: "201555555555@s.whatsapp.net", phone: "201555555555", name: "Mona K" }),
      select: { id: true },
    });
    expect((mockPrisma as any).companyWaHistoryMessage.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ chatId: "h-1", waMessageId: "H3", fromMe: false, content: "مرحبا" })],
      skipDuplicates: true,
    });
  });

  it("skips groups", async () => {
    const result = await manager.importHistory(session(), [old("123@g.us", "G1", "x")]);
    expect(result).toEqual({ customerMessages: 0, historyMessages: 0 });
    expect(mockPrisma.customer.findUnique).not.toHaveBeenCalled();
  });
});

describe("CompanyWaNumberSessionManager — reply to a WhatsApp Business message", () => {
  const manager = new CompanyWaNumberSessionManager() as any;

  it("quotes the official message's text so the customer sees what is answered", () => {
    const quoted = manager.buildQuoted(
      { id: "m-1", waMessageId: "wamid.ABC", waNumberId: null, direction: "INCOMING", content: "كم السعر؟", waRemoteJid: null, type: "text" },
      "num-1",
      "201000000000@s.whatsapp.net",
    );
    expect(quoted).toEqual({
      key: { remoteJid: "201000000000@s.whatsapp.net", id: "wamid.ABC", fromMe: false },
      message: { conversation: "كم السعر؟" },
    });
  });

  it("quotes an official image by its caption", () => {
    const quoted = manager.buildQuoted(
      { id: "m-2", waMessageId: "wamid.IMG", waNumberId: null, direction: "OUTGOING", content: "https://s3/x.jpg", waRemoteJid: null, type: "image", caption: "العرض" },
      "num-1",
      "201000000000@s.whatsapp.net",
    );
    expect(quoted.message).toEqual({ conversation: "العرض" });
    expect(quoted.key.fromMe).toBe(true);
  });
});

describe("CompanyWaNumberSessionManager — sending messages saved as PENDING", () => {
  const manager = new CompanyWaNumberSessionManager() as any;

  beforeEach(() => {
    vi.clearAllMocks();
    manager.sendChains = new Map();
    (mockPrisma.message as any).findMany = vi.fn().mockResolvedValue([]);
    (mockPrisma.message as any).updateMany = vi.fn();
  });

  it("sends them in order, one after the other", async () => {
    const order: string[] = [];
    vi.spyOn(manager, "resendMessage").mockImplementation(async (...args: any[]) => {
      const messageId = args[1].messageId;
      order.push(messageId);
      return { message: { id: messageId } };
    });

    const first = manager.sendPendingMessages("num-1", { messageIds: ["m-1", "m-2"] });
    const second = manager.sendPendingMessages("num-1", { messageIds: ["m-3"] });

    expect(await first).toEqual({ sent: 2, total: 2 });
    expect(await second).toEqual({ sent: 1, total: 1 });
    expect(order).toEqual(["m-1", "m-2", "m-3"]);
  });

  it("stops at the first failure: the rest become FAILED and are announced", async () => {
    vi.spyOn(manager, "resendMessage")
      .mockResolvedValueOnce({ message: { id: "m-1" } })
      .mockRejectedValueOnce(new Error("Connection Closed"));
    (mockPrisma.message as any).findMany.mockResolvedValue([
      { id: "m-3", chatId: "chat-1", senderId: "emp-1", chat: { assignedTo: "emp-1", user: null, customer: { companyId: "comp-1" } } },
    ]);

    const result = await manager.sendPendingMessages("num-1", { messageIds: ["m-1", "m-2", "m-3"] });

    expect(result).toEqual({ sent: 1, total: 3 });
    expect((mockPrisma.message as any).findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ["m-2", "m-3"] }, status: "PENDING" } }),
    );
    expect((mockPrisma.message as any).updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["m-3"] }, status: "PENDING" },
      data: { status: "FAILED" },
    });
    expect(mockBridge.publishSupplierWaEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          socketEvent: "companyNumber:messageStatusUpdate",
          data: expect.objectContaining({ messageId: "m-3", status: "FAILED" }),
        }),
      }),
    );
  });
});
