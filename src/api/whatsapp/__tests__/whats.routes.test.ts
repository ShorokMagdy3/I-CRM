import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";

// ─── Mock auth middleware BEFORE importing routes ─────────────────────────────
const defaultAdminUser = {
  id: "user-123",
  name: "Test User",
  email: "test@test.com",
  companyId: "company-123",
  role: {
    id: "role-123",
    name: "ADMIN",
    permissions: [
      "READ_WHATSAPP",
      "READ_WRITE_WHATSAPP",
      "READ_ALL_CHATS",
      "DELETE_CHAT",
      "ASSIGN_CHAT",
      "ARCHIVE_CHAT",
      "UNARCHIVE_CHAT",
    ],
  },
};

const mockAuthState = vi.hoisted(() => ({
  user: null as any,
}));

vi.mock("../../../middlewares/protectRoutes.js", () => ({
  protect: (req: any, _res: any, next: any) => {
    req.user = mockAuthState.user;
    next();
  },
  authorize: () => (_req: any, _res: any, next: any) => next(),
}));

vi.mock("../../../utils/normalizePhone.js", () => ({
  normalizePhoneNumber: (phone: string) => phone,
}));

vi.mock("../../../utils/company.js", () => ({
  getUserCompanyId: vi.fn().mockResolvedValue("company-1"),
}));

// ─── Hoisted mock prisma (used by routes that call prisma directly) ──────────
const mockPrisma = vi.hoisted(() => ({
  chat: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
  },
  user: {
    findUnique: vi.fn(),
  },
  whatsAppTemplate: { findFirst: vi.fn() },
}));

vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));

// ─── Hoisted mock service functions (accessible in vi.mock factories) ────────
const mockServices = vi.hoisted(() => ({
  sendInternalMessageIfRequested: vi.fn(async (): Promise<any> => null),
  editInternalMessage: vi.fn(),
  deleteInternalMessage: vi.fn(),
  getCustomerByPhone: vi.fn(),
  updateCustomerName: vi.fn(),
  createCustomer: vi.fn(),
  getChatByCustomer: vi.fn(),
  createChat: vi.fn(),
  getAllChats: vi.fn(),
  getChatMessages: vi.fn(),
  searchChatMessages: vi.fn(),
  chatSearchWhere: (q: string) => ({ search: q }),
  deleteChat: vi.fn(),
  getChatById: vi.fn(),
  assignChat: vi.fn(),
  addChatName: vi.fn(),
  getChatCustomerDetails: vi.fn(),
  updateCustomerProfile: vi.fn(),
  resendChatMessage: vi.fn(),
  reactToChatMessage: vi.fn(),
  setChatArchiveStatus: vi.fn(),
  WINDOW_DURATION_MS: 24 * 60 * 60 * 1000,
  computeFreeEntryPointWindow: (chat: any) => {
    const expiresAt = chat?.freeEntryPointExpiresAt ? new Date(chat.freeEntryPointExpiresAt) : null;
    const remainingMs = expiresAt ? expiresAt.getTime() - Date.now() : 0;
    const isActive = remainingMs > 0;
    return {
      isActive,
      expiresAt,
      remainingMinutes: isActive ? Math.floor(remainingMs / 60000) : 0,
      freeTemplatesAvailable: isActive,
    };
  },
  computeCustomerActivity: (lastActiveAt: any) => {
    if (!lastActiveAt) return { lastActiveAt: null, isOnline: false };
    const dateObj = new Date(lastActiveAt);
    const diffMs = Date.now() - dateObj.getTime();
    return {
      lastActiveAt: dateObj,
      isOnline: diffMs >= 0 && diffMs <= 10 * 60 * 1000,
    };
  },
  computeChatWindowStatus: (chat: any) => {
    if (!chat?.lastCustomerMessageAt) {
      return {
        isOpen: false,
        expiresAt: null,
        remainingMinutes: 0,
        canSendFreeform: false,
      };
    }
    const lastCustomerMsgTime = new Date(chat.lastCustomerMessageAt).getTime();
    const expiresAtTime = lastCustomerMsgTime + 24 * 60 * 60 * 1000;
    const now = Date.now();
    const remainingMs = expiresAtTime - now;
    const isOpen = remainingMs > 0;
    return {
      isOpen,
      expiresAt: new Date(expiresAtTime),
      remainingMinutes: isOpen ? Math.floor(remainingMs / (60 * 1000)) : 0,
      canSendFreeform: isOpen,
    };
  },
}));

vi.mock("../whats.servises.js", () => mockServices);

const mockQueueFns = vi.hoisted(() => ({
  broadcastQueueAdd: vi.fn(),
  broadcastQueueAddBulk: vi.fn(),
  messageQueueAdd: vi.fn(),
  addSendMessageJob: vi.fn(),
}));

vi.mock("../../../queues/message.queue.js", () => ({
  broadcastQueue: {
    add: mockQueueFns.broadcastQueueAdd,
    addBulk: mockQueueFns.broadcastQueueAddBulk,
  },
  messageQueue: { add: mockQueueFns.messageQueueAdd },
}));

vi.mock("../../../lib/redis.js", () => ({
  connection: {},
  queuePrefix: "bull-test",
}));

vi.mock("bullmq", () => {
  class MockQueueEvents {
    on(event: string, cb: any) {
      if (event === "completed") {
        setTimeout(() => cb({ jobId: "job-1", returnvalue: undefined }), 0);
      }
      return this;
    }
    close() { return Promise.resolve(); }
  }
  return { QueueEvents: MockQueueEvents };
});

vi.mock("../../../jobs/message.jobs.js", () => ({
  addSendMessageJob: mockQueueFns.addSendMessageJob,
}));

// ─── Now import the router ────────────────────────────────────────────────────
import router from "../whats.routes.js";

const chatUUID = "123e4567-e89b-12d3-a456-426614174000";
const customerUUID = "223e4567-e89b-12d3-a456-426614174001";
const userUUID = "323e4567-e89b-12d3-a456-426614174002";
const msgUUID = "423e4567-e89b-12d3-a456-426614174003";
const nonexistentUUID = "00000000-0000-0000-0000-000000000000";

// ─── Helper: build minimal test app ──────────────────────────────────────────
function createApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/chats", router);
  app.use("/api", router);
  // Simple test error handler (avoids env.js dependency)
  app.use((err: any, _req: any, res: any, _next: any) => {
    const statusCode = err.statusCode || 500;
    res.status(statusCode).json({
      status: statusCode >= 400 && statusCode < 500 ? "fail" : "error",
      message: err.message || "Internal server error",
      success: false,
    });
  });
  return app;
}

const app = createApp();

// ─── Reset all mocks before each test ────────────────────────────────────────
beforeEach(() => {
  vi.clearAllMocks();
  mockAuthState.user = defaultAdminUser;
  mockPrisma.chat.findUnique.mockReset();
  mockPrisma.user.findUnique.mockReset();
  mockPrisma.whatsAppTemplate.findFirst.mockReset();
  mockPrisma.whatsAppTemplate.findFirst.mockResolvedValue({ id: "approved-template" });
});

// ═══════════════════════════════════════════════════════════════════════════════
// TESTS
// ═══════════════════════════════════════════════════════════════════════════════

describe("POST /api/chats — Find or Create Chat", () => {
  it("should create a new customer and chat when none exists", async () => {
    const mockCustomer = { id: customerUUID, phone: "+1234567890", name: "Test" };
    const mockChat = { id: chatUUID, customer: mockCustomer };

    mockServices.getCustomerByPhone.mockResolvedValue(null);
    mockServices.createCustomer.mockResolvedValue(mockCustomer);
    mockServices.getChatByCustomer.mockResolvedValue(null);
    mockServices.createChat.mockResolvedValue(mockChat);

    const res = await request(app)
      .post("/api/chats")
      .send({ phone: "+1234567890", name: "Test" });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual(mockChat);
    expect(mockServices.createCustomer).toHaveBeenCalled();
    expect(mockServices.createChat).toHaveBeenCalledWith("user-123", customerUUID);
  });

  it("should return existing chat when customer already has one", async () => {
    const mockCustomer = { id: customerUUID, phone: "+1234567890", name: "Test" };
    const mockChat = { id: chatUUID, customer: mockCustomer };

    mockServices.getCustomerByPhone.mockResolvedValue(mockCustomer);
    mockServices.updateCustomerName.mockResolvedValue(mockCustomer);
    mockServices.getChatByCustomer.mockResolvedValue(mockChat);

    const res = await request(app)
      .post("/api/chats")
      .send({ phone: "+1234567890", name: "Test" });

    expect(res.status).toBe(201);
    expect(res.body.data).toEqual(mockChat);
    expect(mockServices.createChat).not.toHaveBeenCalled();
  });

  it("should return 400 when phone is missing", async () => {
    const res = await request(app)
      .post("/api/chats")
      .send({});

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });
});

describe("GET /api/chats — List Chats", () => {
  it("should return non-archived chats by default for admin (READ_ALL_CHATS)", async () => {
    const mockChats = [
      { id: chatUUID, messages: [], createdAt: new Date() },
      { id: "chat-2", messages: [], createdAt: new Date() },
    ];
    mockServices.getAllChats.mockResolvedValue(mockChats);

    const res = await request(app).get("/api/chats");

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toHaveLength(2);
    expect(mockServices.getAllChats).toHaveBeenCalledWith({
      AND: [{}, { isArchived: false }],
    }, { page: 1, limit: 100 });
  });

  it("should return empty array when no chats exist", async () => {
    mockServices.getAllChats.mockResolvedValue([]);

    const res = await request(app).get("/api/chats");

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
  });

  it("filters chats by channel when requested", async () => {
    mockServices.getAllChats.mockResolvedValue([]);

    const res = await request(app).get("/api/chats?channel=INSTAGRAM");

    expect(res.status).toBe(200);
    expect(mockServices.getAllChats).toHaveBeenCalledWith({
      AND: [{}, { isArchived: false }, { channel: "INSTAGRAM" }],
    }, { page: 1, limit: 100 });
  });

  it("filters chats whose customer has any deal (hasDeal=true)", async () => {
    mockServices.getAllChats.mockResolvedValue([]);

    const res = await request(app).get("/api/chats?hasDeal=true");

    expect(res.status).toBe(200);
    expect(mockServices.getAllChats).toHaveBeenCalledWith({
      AND: [{}, { isArchived: false }, { customer: { is: { deals: { some: {} } } } }],
    }, { page: 1, limit: 100 });
  });

  it("filters chats whose customer has no deal (hasDeal=false)", async () => {
    mockServices.getAllChats.mockResolvedValue([]);

    const res = await request(app).get("/api/chats?hasDeal=false");

    expect(res.status).toBe(200);
    expect(mockServices.getAllChats).toHaveBeenCalledWith({
      AND: [{}, { isArchived: false }, { customer: { is: { deals: { none: {} } } } }],
    }, { page: 1, limit: 100 });
  });

  it("filters by deal status, pipeline and stage on the same deal", async () => {
    mockServices.getAllChats.mockResolvedValue([]);
    const pipelineId = "11111111-1111-4111-8111-111111111111";
    const stageId = "22222222-2222-4222-8222-222222222222";

    const res = await request(app).get(
      `/api/chats?dealStatus=new,WON&dealPipelineId=${pipelineId}&dealStageId=${stageId}`,
    );

    expect(res.status).toBe(200);
    expect(mockServices.getAllChats).toHaveBeenCalledWith({
      AND: [
        {},
        { isArchived: false },
        {
          customer: {
              is: {
                deals: {
                  some: { status: { in: ["NEW", "WON"] }, stageId, stage: { is: { pipelineId } } },
                },
              },
          },
        },
      ],
    }, { page: 1, limit: 100 });
  });

  it("filters by pipeline through the deal's stage (any stage of that pipeline)", async () => {
    mockServices.getAllChats.mockResolvedValue([]);
    const pipelineId = "11111111-1111-4111-8111-111111111111";

    const res = await request(app).get(`/api/chats?dealPipelineId=${pipelineId}`);

    expect(res.status).toBe(200);
    expect(mockServices.getAllChats).toHaveBeenCalledWith({
      AND: [
        {},
        { isArchived: false },
        { customer: { is: { deals: { some: { stage: { is: { pipelineId } } } } } } },
      ],
    }, { page: 1, limit: 100 });
  });

  it("hasDeal=false with a status means no deal in that status", async () => {
    mockServices.getAllChats.mockResolvedValue([]);

    const res = await request(app).get("/api/chats?hasDeal=false&dealStatus=WON");

    expect(res.status).toBe(200);
    expect(mockServices.getAllChats).toHaveBeenCalledWith({
      AND: [
        {},
        { isArchived: false },
        { customer: { is: { deals: { none: { status: { in: ["WON"] } } } } } },
      ],
    }, { page: 1, limit: 100 });
  });

  it("rejects an unknown deal status", async () => {
    const res = await request(app).get("/api/chats?dealStatus=SOMETHING");

    expect(res.status).toBe(400);
    expect(mockServices.getAllChats).not.toHaveBeenCalled();
  });

  it("filters archived chats when isArchived=true", async () => {
    mockServices.getAllChats.mockResolvedValue([]);

    const res = await request(app).get("/api/chats?isArchived=true");

    expect(res.status).toBe(200);
    expect(mockServices.getAllChats).toHaveBeenCalledWith({
      AND: [{}, { isArchived: true }],
    }, { page: 1, limit: 100 });
  });

  it("filters open chats when isOpen=true", async () => {
    mockServices.getAllChats.mockResolvedValue([]);

    const res = await request(app).get("/api/chats?isOpen=true");

    expect(res.status).toBe(200);
    expect(mockServices.getAllChats).toHaveBeenCalledWith({
      AND: [
        {},
        { isArchived: false },
        { lastCustomerMessageAt: { gt: expect.any(Date) } },
      ],
    }, { page: 1, limit: 100 });
  });

  it("filters closed chats when isOpen=false", async () => {
    mockServices.getAllChats.mockResolvedValue([]);

    const res = await request(app).get("/api/chats?isOpen=false");

    expect(res.status).toBe(200);
    expect(mockServices.getAllChats).toHaveBeenCalledWith({
      AND: [
        {},
        { isArchived: false },
        {
          OR: [
            { lastCustomerMessageAt: null },
            { lastCustomerMessageAt: { lte: expect.any(Date) } },
          ],
        },
      ],
    }, { page: 1, limit: 100 });
  });

  it("rejects invalid isOpen query value with 400", async () => {
    const res = await request(app).get("/api/chats?isOpen=invalid");

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it("filters chats by companyId for admin when requested", async () => {
    const companyUUID = "523e4567-e89b-12d3-a456-426614174004";
    mockServices.getAllChats.mockResolvedValue([]);

    const res = await request(app).get(`/api/chats?companyId=${companyUUID}`);

    expect(res.status).toBe(200);
    expect(mockServices.getAllChats).toHaveBeenCalledWith({
      AND: [
        {},
        { isArchived: false },
        { customer: { companyId: companyUUID } },
      ],
    }, { page: 1, limit: 100 });
  });

  it("treats empty companyId query param as no company filter for admin", async () => {
    mockServices.getAllChats.mockResolvedValue([]);

    const res = await request(app).get("/api/chats?companyId=");

    expect(res.status).toBe(200);
    expect(mockServices.getAllChats).toHaveBeenCalledWith({
      AND: [{}, { isArchived: false }],
    }, { page: 1, limit: 100 });
  });

  it("rejects invalid companyId query value with 400", async () => {
    const res = await request(app).get("/api/chats?companyId=not-a-uuid");

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it("ignores companyId query param for non-admin company manager", async () => {
    const ownCompanyId = "623e4567-e89b-12d3-a456-426614174005";
    const otherCompanyId = "723e4567-e89b-12d3-a456-426614174006";
    mockAuthState.user = {
      id: "manager-1",
      name: "Company Manager",
      email: "manager@test.com",
      companyId: ownCompanyId,
      role: {
        id: "role-manager",
        name: "MANAGER",
        permissions: ["READ_WHATSAPP", "READ_COMPANY_CHATS"],
      },
    };
    mockServices.getAllChats.mockResolvedValue([]);

    const res = await request(app).get(`/api/chats?companyId=${otherCompanyId}`);

    expect(res.status).toBe(200);
    expect(mockServices.getAllChats).toHaveBeenCalledWith({
      AND: [
        {
          OR: [
            { customer: { companyId: ownCompanyId } },
            { assignedTo: "manager-1" },
          ],
        },
        { isArchived: false },
      ],
    }, { page: 1, limit: 100 });
  });
});

describe("PATCH /api/chats/:chatId/archive & unarchive", () => {
  it("should archive a chat successfully", async () => {
    mockServices.getChatById.mockResolvedValue({ id: chatUUID, isArchived: false });
    mockServices.setChatArchiveStatus.mockResolvedValue({ id: chatUUID, isArchived: true });

    const res = await request(app).patch(`/api/chats/${chatUUID}/archive`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual({ id: chatUUID, isArchived: true });
    expect(mockServices.setChatArchiveStatus).toHaveBeenCalledWith(chatUUID, true);
  });

  it("should return 404 when archiving a non-existent chat", async () => {
    mockServices.getChatById.mockResolvedValue(null);

    const res = await request(app).patch(`/api/chats/${chatUUID}/archive`);

    expect(res.status).toBe(404);
    expect(mockServices.setChatArchiveStatus).not.toHaveBeenCalled();
  });

  it("should unarchive a chat successfully", async () => {
    mockServices.getChatById.mockResolvedValue({ id: chatUUID, isArchived: true });
    mockServices.setChatArchiveStatus.mockResolvedValue({ id: chatUUID, isArchived: false });

    const res = await request(app).patch(`/api/chats/${chatUUID}/unarchive`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual({ id: chatUUID, isArchived: false });
    expect(mockServices.setChatArchiveStatus).toHaveBeenCalledWith(chatUUID, false);
  });

  it("should return 404 when unarchiving a non-existent chat", async () => {
    mockServices.getChatById.mockResolvedValue(null);

    const res = await request(app).patch(`/api/chats/${chatUUID}/unarchive`);

    expect(res.status).toBe(404);
    expect(mockServices.setChatArchiveStatus).not.toHaveBeenCalled();
  });
});

describe("GET /api/chats/:chatId/messages — Get Messages", () => {
  it("should return paginated messages", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue({ id: chatUUID });
    const mockMessages = {
      orderedMessages: [{ id: msgUUID, content: "hello" }],
      hasNextPage: false,
      nextCursor: null,
    };
    mockServices.getChatMessages.mockResolvedValue(mockMessages);

    const res = await request(app).get(`/api/chats/${chatUUID}/messages`);

    expect(res.status).toBe(200);
    expect(res.body.data.orderedMessages).toHaveLength(1);
    expect(res.body.data.hasNextPage).toBe(false);
  });

  it("should return windowStatus and customerActivity", async () => {
    const recentDate = new Date();
    mockPrisma.chat.findUnique.mockResolvedValue({
      id: chatUUID,
      lastCustomerMessageAt: recentDate,
      lastActiveAt: recentDate,
    });
    mockServices.getChatMessages.mockResolvedValue({
      orderedMessages: [{ id: msgUUID, content: "hello" }],
      hasNextPage: false,
      nextCursor: null,
    });

    const res = await request(app).get(`/api/chats/${chatUUID}/messages`);

    expect(res.status).toBe(200);
    expect(res.body.data.windowStatus).toBeDefined();
    expect(res.body.data.windowStatus.isOpen).toBe(true);
    expect(res.body.data.windowStatus.canSendFreeform).toBe(true);
    expect(res.body.data.customerActivity).toBeDefined();
    expect(res.body.data.customerActivity.isOnline).toBe(true);
  });

  it("should pass cursor query parameter to service", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue({ id: chatUUID });
    mockServices.getChatMessages.mockResolvedValue({
      orderedMessages: [],
      hasNextPage: false,
      nextCursor: null,
    });

    await request(app).get(`/api/chats/${chatUUID}/messages?cursor=${msgUUID}`);

    expect(mockServices.getChatMessages).toHaveBeenCalledWith(chatUUID, msgUUID, "official", {
      direction: undefined,
      aroundMessageId: undefined,
    });
  });

  it("jumps to a message and returns the newer-page fields", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue({ id: chatUUID });
    mockServices.getChatMessages.mockResolvedValue({
      orderedMessages: [{ id: msgUUID }],
      targetMessageId: msgUUID,
      hasNextPage: true,
      nextCursor: "older-id",
      hasNewerPage: true,
      newerCursor: "newer-id",
    });

    const res = await request(app).get(`/api/chats/${chatUUID}/messages?aroundMessageId=${msgUUID}`);

    expect(res.status).toBe(200);
    expect(mockServices.getChatMessages).toHaveBeenCalledWith(chatUUID, undefined, "official", {
      direction: undefined,
      aroundMessageId: msgUUID,
    });
    expect(res.body.data).toEqual(
      expect.objectContaining({ targetMessageId: msgUUID, hasNewerPage: true, newerCursor: "newer-id" }),
    );
  });
});

describe("GET /api/chats/:chatId/messages/search — Search inside a chat", () => {
  it("searches the official messages of the chat", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue({ customer: { companyId: null } });
    mockServices.searchChatMessages.mockResolvedValue({ results: [], total: 0, hasNextPage: false, nextCursor: null });

    const res = await request(app).get(`/api/chats/${chatUUID}/messages/search?q=price`);

    expect(res.status).toBe(200);
    expect(mockServices.searchChatMessages).toHaveBeenCalledWith(chatUUID, "price", "official", expect.anything());
  });

  it("400 without a query", async () => {
    const res = await request(app).get(`/api/chats/${chatUUID}/messages/search`);
    expect(res.status).toBe(400);
  });
});

describe("POST /api/chats/:chatId/messages — Send Message", () => {
  it("should queue a send message job", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue({
      id: chatUUID,
      assignedTo: userUUID,
      lastCustomerMessageAt: new Date(),
    });
    mockQueueFns.messageQueueAdd.mockResolvedValue({ id: "job-1" });

    const res = await request(app)
      .post(`/api/chats/${chatUUID}/messages`)
      .send({ content: "Hello!", type: "text" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockQueueFns.messageQueueAdd).toHaveBeenCalledWith(
      "send-message",
      expect.objectContaining({
        chatId: chatUUID,
        content: "Hello!",
        type: "text",
      }),
    );
  });

  it("should default type to text when not provided", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue({
      id: chatUUID,
      assignedTo: userUUID,
      lastCustomerMessageAt: new Date(),
    });
    mockQueueFns.messageQueueAdd.mockResolvedValue({ id: "job-1" });

    await request(app)
      .post(`/api/chats/${chatUUID}/messages`)
      .send({ content: "Hello!" });

    expect(mockQueueFns.messageQueueAdd).toHaveBeenCalledWith(
      "send-message",
      expect.objectContaining({ type: "text" }),
    );
  });

  it("should queue a send message job with replyToMessageId when replying", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue({
      id: chatUUID,
      assignedTo: userUUID,
      lastCustomerMessageAt: new Date(),
    });
    mockQueueFns.messageQueueAdd.mockResolvedValue({ id: "job-1" });

    const res = await request(app)
      .post(`/api/chats/${chatUUID}/messages`)
      .send({ content: "Replying to message", type: "text", replyToMessageId: msgUUID });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockQueueFns.messageQueueAdd).toHaveBeenCalledWith(
      "send-message",
      expect.objectContaining({
        chatId: chatUUID,
        content: "Replying to message",
        type: "text",
        replyToMessageId: msgUUID,
      }),
    );
  });

  it("saves an internal message instead of sending it, even with the window closed", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue({
      id: chatUUID,
      assignedTo: userUUID,
      lastCustomerMessageAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
    });
    mockServices.sendInternalMessageIfRequested.mockResolvedValueOnce({ id: "m-1", isInternal: true });

    const res = await request(app)
      .post(`/api/chats/${chatUUID}/messages`)
      .send({ content: "ok", isInternal: true, replyToMessageId: msgUUID });

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ id: "m-1", isInternal: true });
    expect(mockServices.sendInternalMessageIfRequested).toHaveBeenCalledWith(
      expect.anything(),
      chatUUID,
      expect.objectContaining({ isInternal: true, content: "ok", replyToMessageId: msgUUID }),
    );
    expect(mockQueueFns.messageQueueAdd).not.toHaveBeenCalled();
  });

  it("returns the 403 when internal messages are not allowed", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue({ id: chatUUID, assignedTo: userUUID, lastCustomerMessageAt: new Date() });
    mockServices.sendInternalMessageIfRequested.mockRejectedValueOnce(
      Object.assign(new Error("ليس لديك صلاحية إرسال رسائل داخلية"), { statusCode: 403 }),
    );

    const res = await request(app)
      .post(`/api/chats/${chatUUID}/messages`)
      .send({ content: "note", isInternal: true });

    expect(res.status).toBe(403);
    expect(mockQueueFns.messageQueueAdd).not.toHaveBeenCalled();
  });

  it("should reject freeform message with 400 when 24h window is expired", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue({
      id: chatUUID,
      assignedTo: userUUID,
      customer: { companyId: "company-123" },
      lastCustomerMessageAt: new Date(Date.now() - 25 * 60 * 60 * 1000), // 25 hours ago
    });

    const res = await request(app)
      .post(`/api/chats/${chatUUID}/messages`)
      .send({ content: "Hello!", type: "text" });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("WINDOW_CLOSED");
    expect(res.body.data.windowStatus.isOpen).toBe(false);
    expect(mockQueueFns.messageQueueAdd).not.toHaveBeenCalled();
  });

  it("should allow template message even when 24h window is expired", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue({
      id: chatUUID,
      assignedTo: userUUID,
      customer: { companyId: "company-123" },
      lastCustomerMessageAt: new Date(Date.now() - 25 * 60 * 60 * 1000), // 25 hours ago
    });
    mockQueueFns.messageQueueAdd.mockResolvedValue({ id: "job-1" });

    const res = await request(app)
      .post(`/api/chats/${chatUUID}/messages`)
      .send({ templateName: "hello_world", type: "template" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockQueueFns.messageQueueAdd).toHaveBeenCalledWith(
      "send-message",
      expect.objectContaining({
        type: "template",
        templateName: "hello_world",
      }),
    );
  });
});

describe("POST /api/chats/:chatId/messages — template values", () => {
  beforeEach(() => {
    mockPrisma.chat.findUnique.mockResolvedValue({ id: chatUUID, assignedTo: userUUID, customer: { companyId: "company-123" }, lastCustomerMessageAt: null });
    mockPrisma.whatsAppTemplate.findFirst.mockResolvedValue({ components: [{ type: "BODY", text: "Hi {{1}}" }] });
    mockQueueFns.messageQueueAdd.mockResolvedValue({ id: "job-1" });
  });
  const send = (extra: object) => request(app).post(`/api/chats/${chatUUID}/messages`).send({ templateName: "welcome", type: "template", ...extra });

  it("passes the values on to the worker", async () => {
    expect((await send({ variables: ["Sara"] })).status).toBe(200);
    expect(mockQueueFns.messageQueueAdd).toHaveBeenCalledWith("send-message", expect.objectContaining({
      templateName: "welcome", renderedTemplateText: "Hi Sara",
      templateComponents: [{ type: "body", parameters: [{ type: "text", text: "Sara" }] }],
    }));
  });

  it("rejects a send with missing values", async () => {
    expect((await send({})).status).toBe(400);
    expect(mockQueueFns.messageQueueAdd).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/chats/:chatId — Delete Chat", () => {
  it("should delete a chat successfully", async () => {
    mockServices.getChatById.mockResolvedValue({ id: chatUUID });
    mockServices.deleteChat.mockResolvedValue(undefined);

    const res = await request(app).delete(`/api/chats/${chatUUID}`);

    expect(res.status).toBe(204);
    expect(mockServices.deleteChat).toHaveBeenCalledWith(chatUUID);
  });

  it("should return 404 when chat does not exist", async () => {
    mockServices.getChatById.mockResolvedValue(null);

    const res = await request(app).delete(`/api/chats/${nonexistentUUID}`);

    expect(res.status).toBe(404);
    expect(res.body.status).toBe("fail");
  });

  it("should pass delete errors through to error handler", async () => {
    mockServices.getChatById.mockResolvedValue({ id: chatUUID });
    mockServices.deleteChat.mockRejectedValue(new Error("DB constraint error"));

    const res = await request(app).delete(`/api/chats/${chatUUID}`);

    expect(res.status).toBe(500);
    expect(res.body.message).toBe("DB constraint error");
  });
});

describe("POST /api/chats/assign/:chatId — Assign Chat", () => {
  it("should assign chat to another user", async () => {
    mockServices.getChatById.mockResolvedValue({ id: chatUUID });
    mockPrisma.user.findUnique.mockResolvedValue({
      id: userUUID,
      role: { permissions: ["READ_WRITE_WHATSAPP"] },
    });
    mockServices.assignChat.mockResolvedValue({
      id: chatUUID,
      userId: userUUID,
      assignedTo: userUUID,
    });

    const res = await request(app)
      .post(`/api/chats/assign/${chatUUID}`)
      .send({ userId: userUUID });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockServices.assignChat).toHaveBeenCalledWith(chatUUID, userUUID);
  });

  it("should return 404 when chat does not exist", async () => {
    mockServices.getChatById.mockResolvedValue(null);

    const res = await request(app)
      .post(`/api/chats/assign/${nonexistentUUID}`)
      .send({ userId: userUUID });

    expect(res.status).toBe(404);
    expect(res.body.status).toBe("fail");
  });

  it("should return 400 when userId is missing", async () => {
    const res = await request(app)
      .post(`/api/chats/assign/${chatUUID}`)
      .send({});

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });
});

describe("POST /api/chats/name/:chatId — Rename Customer", () => {
  it("should update customer name and return updated chat", async () => {
    mockServices.getChatById.mockResolvedValue({ id: chatUUID });
    mockServices.addChatName.mockResolvedValue({
      id: chatUUID,
      customer: { name: "New Name" },
    });

    const res = await request(app)
      .post(`/api/chats/name/${chatUUID}`)
      .send({ name: "New Name" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual({
      id: chatUUID,
      customer: { name: "New Name" },
    });
  });

  it("should return 404 when chat does not exist", async () => {
    mockServices.getChatById.mockResolvedValue(null);

    const res = await request(app)
      .post(`/api/chats/name/${nonexistentUUID}`)
      .send({ name: "New Name" });

    expect(res.status).toBe(404);
    expect(res.body.status).toBe("fail");
  });

  it("should return 400 when name is missing", async () => {
    const res = await request(app)
      .post(`/api/chats/name/${chatUUID}`)
      .send({});

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });
});

describe("POST /api/chats/broadcast — Broadcast Message", () => {
  it("should return 400 when content is missing", async () => {
    const res = await request(app)
      .post("/api/chats/broadcast")
      .send({ type: "text" });

    expect(res.status).toBe(400);
    expect(res.body.status).toBe("fail");
  });

  it("should queue broadcast to all accessible chats", async () => {
    mockPrisma.chat.findMany.mockResolvedValue([
      { id: chatUUID, assignedTo: userUUID, channel: "WHATSAPP", lastCustomerMessageAt: new Date(), customer: { phone: "+1234567890" } },
    ]);
    mockQueueFns.broadcastQueueAddBulk.mockResolvedValue([]);

    const res = await request(app)
      .post("/api/chats/broadcast")
      .send({ content: "Hello everyone!", type: "text" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.message).toBe("تمت إضافة البث إلى قائمة الانتظار");
  });

  it("rejects the broadcast when a chat is outside the window and no template was chosen", async () => {
    mockPrisma.chat.findMany.mockResolvedValue([
      { id: chatUUID, assignedTo: userUUID, channel: "WHATSAPP", lastCustomerMessageAt: new Date(), customer: { phone: "+1234567890" } },
      { id: msgUUID, assignedTo: userUUID, channel: "WHATSAPP", lastCustomerMessageAt: null, customer: { phone: "+1234567891" } },
    ]);
    const rejected = await request(app).post("/api/chats/broadcast").send({ content: "Hello" });
    expect(rejected.status).toBe(400);
    expect(mockQueueFns.broadcastQueueAddBulk).not.toHaveBeenCalled();

    const accepted = await request(app).post("/api/chats/broadcast").send({ content: "Hello", templateId: customerUUID });
    expect(accepted.status).toBe(200);
    expect(mockQueueFns.broadcastQueueAddBulk).toHaveBeenCalledTimes(1);
  });
});

describe("GET /api/chats/:chatId/customer — Get Customer Details for Chat", () => {
  it("should return formatted customer profile for chat", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue({ id: chatUUID, customer: { companyId: null } });
    mockServices.getChatCustomerDetails.mockResolvedValue({
      chatId: chatUUID,
      assignedTo: null,
      customer: {
        id: customerUUID,
        phone: "+201012345678",
        name: "Ahmed Ali",
        country: "EG",
        countryFlag: "🇪🇬",
        avatar: { url: null, initials: "AA", color: "#25D366" },
        deals: [],
      },
    });

    const res = await request(app).get(`/api/chats/${chatUUID}/customer`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.customer.name).toBe("Ahmed Ali");
    expect(res.body.data.customer.countryFlag).toBe("🇪🇬");
  });

  it("should return 404 if chat not found", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue({ id: chatUUID, customer: { companyId: null } });
    mockServices.getChatCustomerDetails.mockResolvedValue(null);

    const res = await request(app).get(`/api/chats/${chatUUID}/customer`);

    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
  });
});

describe("PATCH /api/chats/:chatId/customer — Update Customer Profile for Chat", () => {
  it("should update customer profile successfully", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue({
      id: chatUUID,
      customerId: customerUUID,
    });
    mockServices.updateCustomerProfile.mockResolvedValue({
      id: customerUUID,
      name: "Ahmed New Name",
      notes: "Updated note",
      country: "EG",
      countryFlag: "🇪🇬",
      avatar: { url: null, initials: "AN", color: "#25D366" },
    });

    const res = await request(app)
      .patch(`/api/chats/${chatUUID}/customer`)
      .send({ name: "Ahmed New Name", notes: "Updated note" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.name).toBe("Ahmed New Name");
  });
});

describe("POST /api/chats/:chatId/messages/:messageId/resend — Resend Message", () => {
  it("should resend a failed message successfully", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue({ id: chatUUID, customer: { companyId: null } });
    mockServices.resendChatMessage.mockResolvedValue({
      id: msgUUID,
      status: "SENT",
      waMessageId: "wamid.RESENT_123",
    });

    const res = await request(app)
      .post(`/api/chats/${chatUUID}/messages/${msgUUID}/resend`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockServices.resendChatMessage).toHaveBeenCalledWith(
      chatUUID,
      msgUUID,
      expect.anything(),
    );
  });
});

describe("POST /api/chats/:chatId/messages/:messageId/reaction — React to Message", () => {
  it("should add a reaction to a message successfully", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue({ id: chatUUID, customer: { companyId: null } });
    mockServices.reactToChatMessage.mockResolvedValue({
      message: { id: msgUUID, waMessageId: "wamid.123" },
      reactions: [
        {
          emoji: "❤️",
          from: "user",
          senderId: userUUID,
          createdAt: new Date().toISOString(),
        },
      ],
    });

    const res = await request(app)
      .post(`/api/chats/${chatUUID}/messages/${msgUUID}/reaction`)
      .send({ emoji: "❤️" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.reactions).toHaveLength(1);
    expect(res.body.data.reactions[0].emoji).toBe("❤️");
    expect(mockServices.reactToChatMessage).toHaveBeenCalledWith(
      chatUUID,
      msgUUID,
      expect.anything(),
      "❤️",
    );
  });

  it("should remove a reaction when emoji is empty", async () => {
    mockPrisma.chat.findUnique.mockResolvedValue({ id: chatUUID, customer: { companyId: null } });
    mockServices.reactToChatMessage.mockResolvedValue({
      message: { id: msgUUID, waMessageId: "wamid.123" },
      reactions: [],
    });

    const res = await request(app)
      .post(`/api/chats/${chatUUID}/messages/${msgUUID}/reaction`)
      .send({ emoji: "" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.reactions).toHaveLength(0);
    expect(mockServices.reactToChatMessage).toHaveBeenCalledWith(
      chatUUID,
      msgUUID,
      expect.anything(),
      "",
    );
  });
});

describe("Response format consistency", () => {
  it("all success responses should have {success, message, data} shape", async () => {
    mockServices.getAllChats.mockResolvedValue([]);

    const res = await request(app).get("/api/chats");

    expect(res.body).toHaveProperty("success", true);
    expect(res.body).toHaveProperty("data");
  });

  it("all error responses should have {success: false} or {status, message}", async () => {
    mockServices.getChatById.mockResolvedValue(null);

    const res = await request(app).delete("/api/chats/nonexistent");

    expect(res.body.success).toBe(false);
  });
});

describe("Chats — non-admin user without a company", () => {
  const companylessReader = {
    ...defaultAdminUser,
    companyId: null,
    managedCompany: null,
    role: { ...defaultAdminUser.role, name: "QA_REVIEWER" },
  };

  it("cannot read another company's chat messages", async () => {
    mockAuthState.user = companylessReader;
    mockPrisma.chat.findUnique.mockResolvedValue({ id: chatUUID, customer: { companyId: "company-b" } });
    mockServices.getChatMessages.mockResolvedValue({ orderedMessages: [], hasNextPage: false, nextCursor: null });

    const res = await request(app).get(`/api/chats/${chatUUID}/messages`);

    expect(res.status).toBe(403);
  });

  it("cannot search another company's chat", async () => {
    mockAuthState.user = companylessReader;
    mockPrisma.chat.findUnique.mockResolvedValue({ customer: { companyId: "company-b" } });

    const res = await request(app).get(`/api/chats/${chatUUID}/messages/search?q=price`);

    expect(res.status).toBe(403);
    expect(mockServices.searchChatMessages).not.toHaveBeenCalled();
  });

  it("cannot send a message to another company's chat", async () => {
    mockAuthState.user = companylessReader;
    mockPrisma.chat.findUnique.mockResolvedValue({
      id: chatUUID,
      lastCustomerMessageAt: new Date(),
      customer: { companyId: "company-b" },
    });

    const res = await request(app).post(`/api/chats/${chatUUID}/messages`).send({ content: "hi" });

    expect(res.status).toBe(403);
    expect(mockQueueFns.messageQueueAdd).not.toHaveBeenCalled();
  });
});
