import { beforeEach, describe, expect, it, vi } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  company: { findUnique: vi.fn() },
  message: { create: vi.fn() },
}));
const mockIo = vi.hoisted(() => {
  const emit = vi.fn();
  return {
    to: vi.fn(() => ({ emit })),
    emit,
  };
});
const mockSendTextMsg = vi.hoisted(() => vi.fn());
const mockAxios = vi.hoisted(() => ({ post: vi.fn() }));

vi.mock("../../lib/prisma.js", () => ({ prisma: mockPrisma }));
vi.mock("../../socket.js", () => ({ io: mockIo }));
vi.mock("../../utils/whatsapp.js", () => ({ sendTextMsg: mockSendTextMsg }));
vi.mock("axios", () => ({ default: mockAxios }));

import {
  AUTO_REPLY_SENDER_NAME,
  sendWelcomeMessageIfEnabled,
} from "../welcome-message.service.js";

beforeEach(() => {
  vi.clearAllMocks();
  mockSendTextMsg.mockResolvedValue({
    data: { messages: [{ id: "wamid.welcome-1" }] },
  });
  mockAxios.post.mockResolvedValue({
    data: { message_id: "ig.welcome-1" },
  });
  mockPrisma.message.create.mockImplementation(async ({ data }: any) => ({
    id: "msg-welcome-1",
    ...data,
  }));
});

describe("sendWelcomeMessageIfEnabled", () => {
  it("does nothing when welcome message is disabled", async () => {
    const result = await sendWelcomeMessageIfEnabled({
      company: {
        id: "company-1",
        welcomeMessageEnabled: false,
        welcomeMessageText: "أهلاً بك!",
      },
      chat: { id: "chat-1", channel: "WHATSAPP", assignedTo: "agent-1" },
      customer: { id: "cust-1", phone: "201012345678" },
      requestId: "req-1",
    });

    expect(result).toBeNull();
    expect(mockSendTextMsg).not.toHaveBeenCalled();
    expect(mockPrisma.message.create).not.toHaveBeenCalled();
  });

  it("does nothing when welcome message text is blank", async () => {
    const result = await sendWelcomeMessageIfEnabled({
      company: {
        id: "company-1",
        welcomeMessageEnabled: true,
        welcomeMessageText: "   ",
      },
      chat: { id: "chat-1", channel: "WHATSAPP", assignedTo: "agent-1" },
      customer: { id: "cust-1", phone: "201012345678" },
    });

    expect(result).toBeNull();
    expect(mockSendTextMsg).not.toHaveBeenCalled();
  });

  it("sends WhatsApp welcome message, persists it as SYSTEM, and emits via socket", async () => {
    const result = await sendWelcomeMessageIfEnabled({
      company: {
        id: "company-1",
        phoneNumber: "201000000000",
        phoneNumberId: "pn-1",
        whatsappToken: "wa-token",
        welcomeMessageEnabled: true,
        welcomeMessageText: "أهلاً بك، ابعتلنا اسمك ورقمك.",
      },
      chat: { id: "chat-1", channel: "WHATSAPP", assignedTo: "agent-1" },
      customer: { id: "cust-1", phone: "201012345678" },
      requestId: "req-1",
    });

    expect(mockSendTextMsg).toHaveBeenCalledWith(
      "201012345678",
      "أهلاً بك، ابعتلنا اسمك ورقمك.",
      { phoneNumberId: "pn-1", whatsappToken: "wa-token" },
    );
    expect(mockPrisma.message.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        chatId: "chat-1",
        from: "201000000000",
        to: "201012345678",
        content: "أهلاً بك، ابعتلنا اسمك ورقمك.",
        direction: "OUTGOING",
        senderType: "SYSTEM",
        status: "SENT",
        type: "text",
        waMessageId: "wamid.welcome-1",
        senderName: AUTO_REPLY_SENDER_NAME,
        requestId: "req-1",
      }),
    });
    expect(mockIo.to).toHaveBeenCalledWith("user:agent-1");
    expect(mockIo.to).toHaveBeenCalledWith("admins");
    expect(mockIo.to).toHaveBeenCalledWith("readonly");
    expect(result).toMatchObject({ id: "msg-welcome-1" });
  });

  it("sends Instagram welcome message, persists it as SYSTEM, and emits via socket", async () => {
    const result = await sendWelcomeMessageIfEnabled({
      company: {
        id: "company-1",
        instagramAccountId: "ig-acc-1",
        instagramAccessToken: "ig-token",
        welcomeMessageEnabled: true,
        welcomeMessageText: "أهلاً بك على إنستجرام!",
      },
      chat: { id: "chat-ig-1", channel: "INSTAGRAM", assignedTo: "agent-2" },
      customer: { id: "cust-ig-1", instagramScopedUserId: "ig-user-1" },
      requestId: "req-2",
    });

    expect(mockAxios.post).toHaveBeenCalledWith(
      "https://graph.facebook.com/v27.0/me/messages",
      {
        recipient: { id: "ig-user-1" },
        message: { text: "أهلاً بك على إنستجرام!" },
      },
      expect.objectContaining({
        params: { access_token: "ig-token" },
      }),
    );
    expect(mockPrisma.message.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        chatId: "chat-ig-1",
        from: "ig-acc-1",
        to: "ig-user-1",
        content: "أهلاً بك على إنستجرام!",
        direction: "OUTGOING",
        senderType: "SYSTEM",
        externalMessageId: "ig.welcome-1",
        senderName: AUTO_REPLY_SENDER_NAME,
        requestId: "req-2",
      }),
    });
    expect(result).toMatchObject({ id: "msg-welcome-1" });
  });

  it("swallows API errors so incoming message flow is never interrupted", async () => {
    mockSendTextMsg.mockRejectedValueOnce(new Error("Meta API down"));

    const result = await sendWelcomeMessageIfEnabled({
      company: {
        id: "company-1",
        welcomeMessageEnabled: true,
        welcomeMessageText: "مرحباً",
      },
      chat: { id: "chat-1", channel: "WHATSAPP", assignedTo: "agent-1" },
      customer: { id: "cust-1", phone: "201012345678" },
    });

    expect(result).toBeNull();
    expect(mockPrisma.message.create).not.toHaveBeenCalled();
  });
});
