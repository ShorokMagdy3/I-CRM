import { beforeEach, describe, expect, it, vi } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  message: {
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    count: vi.fn(),
  },
  company: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
  },
  customer: {
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
  },
  chat: {
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
  },
  user: {
    findFirst: vi.fn(),
  },
}));

const mockIo = vi.hoisted(() => {
  const emit = vi.fn();
  return {
    to: vi.fn(() => ({ emit })),
    emit,
  };
});

const mockAttachIncomingMessageToRequest = vi.hoisted(() => vi.fn());
const mockSendWelcomeMessageIfEnabled = vi.hoisted(() => vi.fn());

vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));
vi.mock("../../../socket.js", () => ({ io: mockIo }));
vi.mock("../../requests/request.services.js", () => ({
  attachIncomingMessageToRequest: mockAttachIncomingMessageToRequest,
}));
vi.mock("../../../services/welcome-message.service.js", () => ({
  sendWelcomeMessageIfEnabled: mockSendWelcomeMessageIfEnabled,
}));

import { handleIncomingMsg } from "../webhook.services.js";

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.company.findFirst.mockResolvedValue({
    id: "company-1",
    managerId: "agent-1",
    phoneNumberId: "pn-1",
    whatsappToken: "wa-token",
  });
  mockPrisma.customer.findUnique.mockResolvedValue({
    id: "customer-1",
    companyId: "company-1",
    phone: "201012345678",
    name: "Ahmed",
  });
  mockPrisma.chat.findFirst.mockResolvedValue({
    id: "chat-1",
    customerId: "customer-1",
    userId: "agent-1",
    assignedTo: "agent-1",
    isArchived: false,
    user: { id: "agent-1", email: "agent@test.com" },
  });
  mockPrisma.chat.update.mockResolvedValue({
    id: "chat-1",
    customerId: "customer-1",
    userId: "agent-1",
    assignedTo: "agent-1",
    isArchived: false,
    lastCustomerMessageAt: new Date(),
    user: { id: "agent-1", email: "agent@test.com" },
  });
  mockAttachIncomingMessageToRequest.mockResolvedValue({
    id: "request-1",
    assignedToId: "agent-1",
    isNewRequest: false,
  });
  mockPrisma.message.count.mockResolvedValue(1);
});

describe("WhatsApp incoming customer reply handling", () => {
  it.each([
    {
      label: "button response",
      input: { type: "button", button: { text: "Confirm order", payload: "confirm_order" } },
      text: "Confirm order",
    },
    {
      label: "interactive button reply",
      input: { type: "interactive", interactive: { type: "button_reply", button_reply: { id: "yes", title: "Yes, please" } } },
      text: "Yes, please",
    },
    {
      label: "interactive list reply",
      input: { type: "interactive", interactive: { type: "list_reply", list_reply: { id: "shipping", title: "Shipping options" } } },
      text: "Shipping options",
    },
  ])("stores the selected label as a text message for $label", async ({ input, text }) => {
    const incoming = { id: `wamid-${input.type}-${text}`, from: "201012345678", ...input };
    mockPrisma.message.findUnique.mockResolvedValueOnce(null);
    mockPrisma.message.create.mockResolvedValueOnce({ id: "choice-msg-1", chatId: "chat-1", content: text });
    mockPrisma.message.update.mockResolvedValueOnce({ id: "choice-msg-1", chatId: "chat-1", content: text, requestId: "request-1" });

    await handleIncomingMsg(incoming, "Ahmed", { phone_number_id: "pn-1" });

    expect(mockPrisma.message.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ content: text, type: "text", waMessageId: incoming.id }),
    });
  });

  it("resolves context.id, saves replyToId, and emits replyTo in newMessage", async () => {
    mockPrisma.message.findUnique
      .mockResolvedValueOnce(null) // dedupe check for incoming waMessageId
      .mockResolvedValueOnce({ id: "parent-msg-1" }); // context.id parent lookup

    mockPrisma.message.create.mockResolvedValueOnce({
      id: "reply-msg-1",
      chatId: "chat-1",
      content: "تمام موافق",
      replyToId: "parent-msg-1",
    });

    mockPrisma.message.update.mockResolvedValueOnce({
      id: "reply-msg-1",
      chatId: "chat-1",
      content: "تمام موافق",
      replyToId: "parent-msg-1",
      requestId: "request-1",
      replyTo: {
        id: "parent-msg-1",
        content: "السعر 500 جنيه",
        caption: null,
        type: "text",
        senderType: "USER",
        senderName: null,
        direction: "OUTGOING",
        filesURL: null,
        createdAt: new Date("2026-11-23T12:00:00Z"),
        reactions: null,
        sender: { id: "agent-1", name: "سارة" },
      },
    });

    await handleIncomingMsg(
      {
        id: "wamid.incoming-reply-1",
        from: "201012345678",
        type: "text",
        text: { body: "تمام موافق" },
        context: { id: "wamid.parent-1", from: "201000000000" },
      },
      "Ahmed",
      { phone_number_id: "pn-1" },
    );

    expect(mockPrisma.message.findUnique).toHaveBeenNthCalledWith(2, {
      where: { waMessageId: "wamid.parent-1" },
      select: { id: true },
    });
    expect(mockPrisma.message.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        chatId: "chat-1",
        content: "تمام موافق",
        waMessageId: "wamid.incoming-reply-1",
        replyToId: "parent-msg-1",
      }),
    });
    expect(mockIo.emit).toHaveBeenCalledWith(
      "newMessage",
      expect.objectContaining({
        id: "reply-msg-1",
        replyToId: "parent-msg-1",
        replyTo: expect.objectContaining({
          id: "parent-msg-1",
          content: "السعر 500 جنيه",
          senderName: "سارة",
        }),
      }),
    );
  });

  it("saves the message gracefully when context.id does not match any stored message", async () => {
    mockPrisma.message.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);

    mockPrisma.message.create.mockResolvedValueOnce({
      id: "reply-msg-2",
      chatId: "chat-1",
      content: "رد على رسالة قديمة",
    });

    mockPrisma.message.update.mockResolvedValueOnce({
      id: "reply-msg-2",
      chatId: "chat-1",
      content: "رد على رسالة قديمة",
      replyToId: null,
      replyTo: null,
    });

    await handleIncomingMsg(
      {
        id: "wamid.incoming-reply-2",
        from: "201012345678",
        type: "text",
        text: { body: "رد على رسالة قديمة" },
        context: { id: "wamid.unknown" },
      },
      "Ahmed",
      { phone_number_id: "pn-1" },
    );

    expect(mockPrisma.message.create).toHaveBeenCalledWith({
      data: expect.not.objectContaining({ replyToId: expect.anything() }),
    });
  });
});
