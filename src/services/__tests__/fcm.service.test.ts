import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  apps: [] as unknown[],
  initializeApp: vi.fn(),
  cert: vi.fn((sa) => ({ sa })),
  send: vi.fn(),
  sendEachForMulticast: vi.fn(),
  findMany: vi.fn(),
  deleteMany: vi.fn(),
  userFindMany: vi.fn(),
  supplierChatFindUnique: vi.fn(),
  sendVoipPush: vi.fn(),
}));

vi.mock("../apns.service.js", () => ({
  APNS_INVALID_TOKEN_REASONS: new Set(["BadDeviceToken", "Unregistered", "DeviceTokenNotForTopic", "ExpiredToken"]),
  sendVoipPush: mocks.sendVoipPush,
}));

vi.mock("firebase-admin/app", () => ({
  getApps: () => mocks.apps,
  initializeApp: (...args: unknown[]) => {
    mocks.apps.push({});
    return mocks.initializeApp(...args);
  },
  cert: (sa: unknown) => mocks.cert(sa),
}));

vi.mock("firebase-admin/messaging", () => ({
  getMessaging: () => ({
    send: mocks.send,
    sendEachForMulticast: mocks.sendEachForMulticast,
  }),
}));

vi.mock("../../lib/prisma.js", () => ({
  prisma: {
    deviceToken: {
      findMany: mocks.findMany,
      deleteMany: mocks.deleteMany,
    },
    user: {
      findMany: mocks.userFindMany,
    },
    supplierChat: {
      findUnique: mocks.supplierChatFindUnique,
    },
  },
}));

import {
  notifyCustomerMessagePush,
  notifyGroupMessagePush,
  resetFcmForTests,
  sendCallPushToUser,
  sendPushToUser,
  sendPushToUsers,
} from "../fcm.service.js";

function configureFirebase() {
  process.env.FIREBASE_PROJECT_ID = "proj-1";
  process.env.FIREBASE_CLIENT_EMAIL = "fcm@proj-1.iam.gserviceaccount.com";
  process.env.FIREBASE_PRIVATE_KEY = "-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----";
}

describe("fcm.service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.apps = [];
    resetFcmForTests();
    delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    delete process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
    delete process.env.FIREBASE_PROJECT_ID;
    delete process.env.FIREBASE_CLIENT_EMAIL;
    delete process.env.FIREBASE_PRIVATE_KEY;
  });

  it("is a safe no-op when Firebase credentials are not configured", async () => {
    await sendPushToUser("user-1", { title: "Hi", body: "Test" });
    expect(mocks.findMany).not.toHaveBeenCalled();
    expect(mocks.sendEachForMulticast).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("sends push notifications to all user tokens and removes invalid tokens", async () => {
    configureFirebase();

    mocks.findMany.mockResolvedValue([
      { userId: "user-1", token: "valid-token-123456" },
      { userId: "user-1", token: "stale-token-123456" },
    ]);
    mocks.sendEachForMulticast.mockResolvedValue({
      responses: [
        { success: true },
        { success: false, error: { code: "messaging/registration-token-not-registered" } },
      ],
    });

    await sendPushToUser("user-1", {
      title: "إشعار جديد",
      body: "تم تعيين عميل لك",
      data: { type: "DEAL_ASSIGNED" },
    });

    expect(mocks.initializeApp).toHaveBeenCalledTimes(1);
    expect(mocks.sendEachForMulticast).toHaveBeenCalledWith(
      expect.objectContaining({
        tokens: ["valid-token-123456", "stale-token-123456"],
        notification: { title: "إشعار جديد", body: "تم تعيين عميل لك" },
        data: { type: "DEAL_ASSIGNED", recipientUserId: "user-1" },
        android: {
          priority: "high",
          notification: {
            channelId: "icrm_alerts_v2",
            sound: "default",
          },
        },
        apns: {
          headers: { "apns-priority": "10" },
          payload: { aps: { sound: "default" } },
        },
      }),
    );
    expect(mocks.deleteMany).toHaveBeenCalledWith({
      where: { token: { in: ["stale-token-123456"] } },
    });
  });

  it("uses send() for a single device and removes the token when FCM rejects it", async () => {
    configureFirebase();

    mocks.findMany.mockResolvedValue([{ userId: "user-1", token: "dead-token-123456" }]);
    mocks.send.mockRejectedValue({ code: "messaging/registration-token-not-registered" });

    await sendPushToUser("user-1", { title: "عنوان", body: "نص" });

    expect(mocks.send).toHaveBeenCalledWith(
      expect.objectContaining({ token: "dead-token-123456" }),
    );
    expect(mocks.sendEachForMulticast).not.toHaveBeenCalled();
    expect(mocks.deleteMany).toHaveBeenCalledWith({
      where: { token: { in: ["dead-token-123456"] } },
    });
  });

  it("removes tokens rejected by FCM with INVALID_ARGUMENT", async () => {
    configureFirebase();
    mocks.findMany.mockResolvedValue([{ userId: "user-1", token: "invalid-arg-token-123456" }]);
    mocks.send.mockRejectedValue({ code: "messaging/invalid-argument" });

    await sendPushToUser("user-1", { title: "Hi", body: "Test" });

    expect(mocks.deleteMany).toHaveBeenCalledWith({
      where: { token: { in: ["invalid-arg-token-123456"] } },
    });
  });

  it("tags multicast recipients separately so each device can reject another user's push", async () => {
    configureFirebase();
    mocks.findMany.mockResolvedValue([
      { userId: "user-a", token: "token-user-a-123456" },
      { userId: "user-b", token: "token-user-b-123456" },
    ]);
    mocks.send.mockResolvedValue("projects/proj-1/messages/recipient");

    await sendPushToUsers(["user-a", "user-b"], {
      title: "Message",
      body: "New message",
      data: { type: "CUSTOMER_MESSAGE" },
    });

    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(mocks.send).toHaveBeenNthCalledWith(1, expect.objectContaining({
      token: "token-user-a-123456",
      data: { type: "CUSTOMER_MESSAGE", recipientUserId: "user-a" },
    }));
    expect(mocks.send).toHaveBeenNthCalledWith(2, expect.objectContaining({
      token: "token-user-b-123456",
      data: { type: "CUSTOMER_MESSAGE", recipientUserId: "user-b" },
    }));
  });

  it("sends high-priority data-only push for incoming calls", async () => {
    configureFirebase();

    mocks.findMany.mockResolvedValue([{ userId: "user-1", token: "call-token-123456" }]);
    mocks.send.mockResolvedValue("projects/proj-1/messages/1");

    await sendCallPushToUser("user-1", {
      callKey: "call-row-1",
      callId: "call-row-1",
      phone: "01012345678",
      companyId: "comp-1",
      extension: "103",
      customerName: "أحمد علي",
      event: "INCOMING_CALL",
    });

    expect(mocks.send).toHaveBeenCalledWith(
      expect.objectContaining({
        token: "call-token-123456",
        android: { priority: "high", ttl: 30_000 },
        data: expect.objectContaining({
          type: "INCOMING_CALL",
          callKey: "call-row-1",
          callId: "call-row-1",
          phone: "01012345678",
          extension: "103",
          recipientUserId: "user-1",
          customerName: "أحمد علي",
        }),
      }),
    );
    const sent = mocks.send.mock.calls[0]?.[0] as Record<string, any>;
    expect(sent).not.toHaveProperty("notification");
    const apnsExpiration = Number(sent.apns.headers["apns-expiration"]);
    expect(apnsExpiration).toBeGreaterThan(Date.now() / 1000);
    expect(apnsExpiration).toBeLessThanOrEqual(Date.now() / 1000 + 30);
  });

  it("sends CALL_ENDED with the same callKey and no notification payload", async () => {
    configureFirebase();

    mocks.findMany.mockResolvedValue([{ userId: "user-1", token: "call-token-123456" }]);
    mocks.send.mockResolvedValue("projects/proj-1/messages/2");

    await sendCallPushToUser("user-1", {
      callKey: "call-row-1",
      callId: "call-row-1",
      phone: "01012345678",
      companyId: "comp-1",
      event: "CALL_ENDED",
    });

    const sent = mocks.send.mock.calls[0]?.[0] as Record<string, any>;
    expect(sent.data).toEqual({ type: "CALL_ENDED", callKey: "call-row-1", recipientUserId: "user-1" });
    expect(sent).not.toHaveProperty("notification");
    expect(sent.android).toEqual({ priority: "high", ttl: 30_000 });
    expect(mocks.sendVoipPush).not.toHaveBeenCalled();
  });

  it("sends INCOMING_CALL as an iOS VoIP push and deletes dead PushKit tokens", async () => {
    configureFirebase();
    mocks.findMany.mockImplementation(async (args: { where: { platform: unknown } }) =>
      args.where.platform === "ios_voip"
        ? [{ token: "voip-token-alive-123" }, { token: "voip-token-dead-456" }]
        : [],
    );
    mocks.sendVoipPush.mockResolvedValue(
      new Map([
        ["voip-token-alive-123", { success: true, status: 200 }],
        ["voip-token-dead-456", { success: false, status: 410, reason: "Unregistered" }],
      ]),
    );

    await sendCallPushToUser("user-1", {
      callKey: "call-row-2",
      callId: "call-2",
      phone: "01012345678",
      event: "INCOMING_CALL",
    });

    expect(mocks.findMany).toHaveBeenCalledWith({
      where: { userId: "user-1", platform: "ios_voip" },
      select: { token: true },
    });
    const [tokens, payload, ttl] = mocks.sendVoipPush.mock.calls[0]!;
    expect(tokens).toEqual(["voip-token-alive-123", "voip-token-dead-456"]);
    expect(payload).toMatchObject({
      type: "INCOMING_CALL",
      callKey: "call-row-2",
      callId: "call-2",
      phone: "01012345678",
      recipientUserId: "user-1",
    });
    expect(ttl).toBe(30_000);
    expect(mocks.deleteMany).toHaveBeenCalledWith({
      where: { token: { in: ["voip-token-dead-456"] } },
    });
  });

  it("notifies customer chat recipients with the customer name and the socket message id", async () => {
    configureFirebase();

    mocks.userFindMany.mockResolvedValue([
      { id: "admin-1", teamId: null, departmentId: null, role: { name: "ADMIN", permissions: [] }, ledTeam: null, headedDepartment: null },
      { id: "agent-1", teamId: "team-1", departmentId: null, role: { name: "USER", permissions: ["READ_WRITE_WHATSAPP"] }, ledTeam: null, headedDepartment: null },
      { id: "outsider-1", teamId: null, departmentId: null, role: { name: "USER", permissions: [] }, ledTeam: null, headedDepartment: null },
    ]);
    mocks.findMany.mockResolvedValue([{ userId: "agent-1", token: "agent-token-123456" }]);
    mocks.send.mockResolvedValue("projects/proj-1/messages/3");

    await notifyCustomerMessagePush({
      companyId: "comp-1",
      assignedTo: "agent-1",
      teamId: "team-1",
      chatId: "chat-1",
      messageId: "message-1",
      customerName: "أحمد علي",
      from: "01012345678",
      content: "السلام عليكم، عايز أسأل عن السعر",
      type: "text",
    });

    expect(mocks.findMany).toHaveBeenCalledWith({
      where: { userId: { in: ["agent-1"] }, platform: { not: "ios_voip" } },
      orderBy: { updatedAt: "desc" },
      select: { userId: true, token: true },
    });
    expect(mocks.send).toHaveBeenCalledWith(
      expect.objectContaining({
        notification: { title: "أحمد علي", body: "السلام عليكم، عايز أسأل عن السعر" },
        data: { type: "CUSTOMER_MESSAGE", id: "message-1", chatId: "chat-1", recipientUserId: "agent-1" },
      }),
    );
  });

  it("uses the Arabic media label instead of the media url", async () => {
    configureFirebase();

    mocks.userFindMany.mockResolvedValue([{ id: "agent-1" }]);
    mocks.findMany.mockResolvedValue([{ userId: "agent-1", token: "agent-token-123456" }]);
    mocks.send.mockResolvedValue("projects/proj-1/messages/4");

    await notifyCustomerMessagePush({
      companyId: "comp-1",
      assignedTo: "agent-1",
      chatId: "chat-1",
      messageId: "message-2",
      customerName: "أحمد علي",
      content: "https://cdn.example.com/media/123.ogg",
      type: "audio",
    });

    expect(mocks.send).toHaveBeenCalledWith(
      expect.objectContaining({
        notification: { title: "أحمد علي", body: "🎤 تسجيل صوتي" },
      }),
    );
  });

  it("shows a WhatsApp Business image from its link, with the caption as the text", async () => {
    configureFirebase();

    mocks.userFindMany.mockResolvedValue([{ id: "agent-1" }]);
    mocks.findMany.mockResolvedValue([{ userId: "agent-1", token: "agent-token-123456" }]);
    mocks.send.mockResolvedValue("projects/proj-1/messages/5");

    await notifyCustomerMessagePush({
      companyId: "comp-1",
      assignedTo: "agent-1",
      chatId: "chat-1",
      messageId: "message-3",
      customerName: "أحمد علي",
      content: "https://cdn.example.com/media/123.jpg",
      caption: "ده الموديل",
      type: "image",
    });

    const sent = mocks.send.mock.calls[0]![0];
    expect(sent.notification).toEqual({ title: "أحمد علي", body: "ده الموديل" });
    expect(sent.android.notification.imageUrl).toBe("https://cdn.example.com/media/123.jpg");
    expect(sent.apns.fcmOptions).toEqual({ imageUrl: "https://cdn.example.com/media/123.jpg" });
  });

  it("notifies a group with the group name and sender prefix", async () => {
    configureFirebase();

    mocks.findMany.mockResolvedValue([{ userId: "member-1", token: "member-token-123456" }]);
    mocks.send.mockResolvedValue("projects/proj-1/messages/5");

    await notifyGroupMessagePush(["member-1"], {
      groupId: "group-1",
      groupName: "فريق المبيعات",
      messageId: "group-message-1",
      senderName: "منى",
      content: "الاجتماع بكرة الساعة ١٠",
    });

    expect(mocks.send).toHaveBeenCalledWith(
      expect.objectContaining({
        notification: { title: "فريق المبيعات", body: "منى: الاجتماع بكرة الساعة ١٠" },
        data: { type: "GROUP_MESSAGE", id: "group-message-1", groupId: "group-1", recipientUserId: "member-1" },
      }),
    );
  });
});
