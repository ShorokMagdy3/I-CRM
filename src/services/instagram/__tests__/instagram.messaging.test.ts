import { beforeEach, describe, expect, it, vi } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  company: { findUnique: vi.fn() },
  message: { findUnique: vi.fn(), create: vi.fn(), count: vi.fn() },
  customer: { upsert: vi.fn() },
  customerAttribution: { upsert: vi.fn() },
  chat: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
  user: { findFirst: vi.fn() },
  deal: { findFirst: vi.fn(), create: vi.fn() },
}));
const mockIo = vi.hoisted(() => ({
  to: vi.fn(() => ({ emit: vi.fn() })),
}));
const mockNotifications = vi.hoisted(() => ({
  notifyAllAdmins: vi.fn().mockResolvedValue(undefined),
  notifyCompanyManager: vi.fn().mockResolvedValue(undefined),
}));
const mockAxios = vi.hoisted(() => ({ post: vi.fn() }));
const mockAttachIncomingMessageToRequest = vi.hoisted(() => vi.fn());
const mockResolveChatRequestId = vi.hoisted(() => vi.fn().mockResolvedValue(null));
const mockSendWelcomeMessageIfEnabled = vi.hoisted(() => vi.fn());

vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));
vi.mock("../../../socket.js", () => ({ io: mockIo }));
vi.mock("../../../services/notification.service.js", () => mockNotifications);
vi.mock("../../../api/requests/request.services.js", () => ({
  attachIncomingMessageToRequest: mockAttachIncomingMessageToRequest,
  resolveChatRequestId: mockResolveChatRequestId,
}));
vi.mock("../../welcome-message.service.js", () => ({
  sendWelcomeMessageIfEnabled: mockSendWelcomeMessageIfEnabled,
}));
vi.mock("axios", () => ({ default: mockAxios }));

import {
  handleInstagramWebhook,
  sendInstagramTextMessage,
} from "../instagram.messaging.js";

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.message.findUnique.mockResolvedValue(null);
  mockPrisma.company.findUnique.mockResolvedValue({
    id: "company-1",
    managerId: "manager-1",
  });
  mockPrisma.customer.upsert.mockResolvedValue({
    id: "customer-1",
    name: "عميل Instagram",
  });
  mockPrisma.chat.findFirst.mockResolvedValue(null);
  mockPrisma.user.findFirst.mockResolvedValue(null);
  mockPrisma.chat.create.mockResolvedValue({
    id: "chat-1",
    assignedTo: "manager-1",
    isArchived: false,
  });
  mockPrisma.deal.findFirst.mockResolvedValue({ id: "deal-existing" });
  mockPrisma.message.count.mockResolvedValue(1);
  mockPrisma.message.create.mockResolvedValue({
    id: "message-1",
    chatId: "chat-1",
    content: "Hello",
    senderName: "Agent",
    sender: { name: "Agent" },
  });
  mockAxios.post.mockResolvedValue({ data: { message_id: "ig-message-1" } });
  mockAttachIncomingMessageToRequest.mockResolvedValue({
    id: "request-1",
    assignedToId: "manager-1",
    isNewRequest: false,
  });
  mockSendWelcomeMessageIfEnabled.mockResolvedValue(null);
});

describe("Instagram messaging", () => {
  it("creates an Instagram customer and channel-specific chat for incoming DMs", async () => {
    await handleInstagramWebhook({
      object: "instagram",
      entry: [{
        id: "ig-account-1",
        messaging: [{
          sender: { id: "ig-user-1" },
          recipient: { id: "ig-account-1" },
          timestamp: 1770000000000,
          message: { mid: "ig-incoming-1", text: "Hello" },
        }],
      }],
    });

    expect(mockPrisma.customer.upsert).toHaveBeenCalledWith({
      where: {
        companyId_instagramScopedUserId: {
          companyId: "company-1",
          instagramScopedUserId: "ig-user-1",
        },
      },
      create: {
        companyId: "company-1",
        instagramScopedUserId: "ig-user-1",
        name: "عميل Instagram",
      },
      update: {},
    });
    expect(mockPrisma.chat.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        customerId: "customer-1",
        userId: "manager-1",
        assignedTo: "manager-1",
        channel: "INSTAGRAM",
      }),
    });
    expect(mockPrisma.message.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        chatId: "chat-1",
        externalMessageId: "ig-incoming-1",
        direction: "INCOMING",
        type: "text",
        content: "Hello",
      }),
    });
  });

  it("sends a text reply through the connected Instagram account and stores it", async () => {
    const result = await sendInstagramTextMessage({
      chat: {
        id: "chat-1",
        channel: "INSTAGRAM",
        assignedTo: "user-1",
        customer: {
          instagramScopedUserId: "ig-user-1",
          company: {
            instagramAccountId: "ig-account-1",
            instagramAccessToken: "secret-token",
          },
        },
      },
      user: { id: "user-1", email: "agent@example.com", name: "Agent" },
      content: "Thanks!",
    });

    expect(mockAxios.post).toHaveBeenCalledWith(
      "https://graph.facebook.com/v27.0/me/messages",
      {
        recipient: { id: "ig-user-1" },
        message: { text: "Thanks!" },
      },
      expect.objectContaining({
        params: { access_token: "secret-token" },
      }),
    );
    expect(mockPrisma.message.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        externalMessageId: "ig-message-1",
        direction: "OUTGOING",
        content: "Thanks!",
      }),
      include: expect.any(Object),
    });
    expect(result.payload.message).toMatchObject({
      id: "message-1",
      senderName: "Agent",
    });
  });

  it("records the Instagram ad referral on the customer", async () => {
    await handleInstagramWebhook({
      object: "instagram",
      entry: [{
        id: "ig-account-1",
        messaging: [{
          sender: { id: "ig-user-1" },
          message: {
            mid: "ig-ad-message",
            text: "I'm interested",
            referral: {
              ad_id: "ad-123",
              ads_context_data: { ad_title: "Summer offer" },
            },
          },
        }],
      }],
    });

    expect(mockPrisma.customerAttribution.upsert).toHaveBeenCalledWith({
      where: { customerId: "customer-1" },
      create: expect.objectContaining({
        channel: "INSTAGRAM",
        attributionType: "DETERMINISTIC",
        adId: "ad-123",
        adHeadline: "Summer offer",
      }),
      update: expect.objectContaining({
        channel: "INSTAGRAM",
        attributionType: "DETERMINISTIC",
        adId: "ad-123",
      }),
    });
  });

  it("sends the automatic welcome message when a new request is opened on Instagram", async () => {
    mockAttachIncomingMessageToRequest.mockResolvedValueOnce({
      id: "request-new",
      assignedToId: "manager-1",
      isNewRequest: true,
    });

    await handleInstagramWebhook({
      object: "instagram",
      entry: [{
        id: "ig-account-1",
        messaging: [{
          sender: { id: "ig-user-1" },
          recipient: { id: "ig-account-1" },
          timestamp: 1770000000000,
          message: { mid: "ig-new-req-1", text: "Hi" },
        }],
      }],
    });

    expect(mockSendWelcomeMessageIfEnabled).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: "request-new",
      }),
    );
  });

  it("does not send the automatic welcome message when reusing an existing open request", async () => {
    mockAttachIncomingMessageToRequest.mockResolvedValueOnce({
      id: "request-existing",
      assignedToId: "manager-1",
      isNewRequest: false,
    });

    await handleInstagramWebhook({
      object: "instagram",
      entry: [{
        id: "ig-account-1",
        messaging: [{
          sender: { id: "ig-user-1" },
          recipient: { id: "ig-account-1" },
          timestamp: 1770000000000,
          message: { mid: "ig-existing-req-1", text: "Follow up" },
        }],
      }],
    });

    expect(mockSendWelcomeMessageIfEnabled).not.toHaveBeenCalled();
  });
});
