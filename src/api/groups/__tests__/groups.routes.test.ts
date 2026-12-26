import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const authMock = vi.hoisted(() => {
  const state: { user: any } = {
    user: {
      id: "00000000-0000-4000-8000-000000000001",
      email: "one@example.com",
      name: "One",
      companyId: "company-1",
      role: { id: "role-1", permissions: ["READ_GROUPS", "CREATE_GROUP"] },
    },
  };
  return {
    state,
    protect: vi.fn((req: any, _res: any, next: any) => {
      req.user = state.user;
      next();
    }),
    authorize: (permission: string) => (req: any, res: any, next: any) => {
      if (req.user?.role?.permissions.includes(permission)) return next();
      return res.status(403).json({ message: "ممنوع: صلاحيات غير كافية" });
    },
  };
});

const prismaMock = vi.hoisted(() => {
  const mock: any = {
    group: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    groupMember: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      findFirst: vi.fn(),
      createMany: vi.fn(),
      upsert: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      count: vi.fn(),
    },
    groupMessage: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
      delete: vi.fn(),
    },
    groupMessageReceipt: {
      createMany: vi.fn(),
      findUnique: vi.fn(),
      findMany: vi.fn(),
      updateMany: vi.fn(),
    },
    notification: { create: vi.fn() },
    company: { findUnique: vi.fn() },
    user: { findMany: vi.fn() },
  };
  mock.$transaction = vi.fn((callback: any) => callback(mock));
  return mock;
});

const companyMock = vi.hoisted(() => ({
  getUserCompanyId: vi.fn(async (user: any) => user.companyId ?? null),
}));
const socketMock = vi.hoisted(() => ({
  emit: vi.fn(),
  io: { to: vi.fn() },
}));
socketMock.io.to.mockReturnValue({ emit: socketMock.emit });

vi.mock("../../../middlewares/protectRoutes.js", () => ({
  protect: authMock.protect,
  authorize: authMock.authorize,
}));
vi.mock("../../../lib/prisma.js", () => ({ prisma: prismaMock }));
vi.mock("../../customers/customers.routes.js", () => companyMock);
vi.mock("../../../socket.js", () => ({ io: socketMock.io }));

import router from "../groups.routes.js";

function createApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/groups", router);
  app.use((err: any, _req: any, res: any, _next: any) => {
    res.status(err.statusCode ?? 500).json({
      success: false,
      message: err.message,
    });
  });
  return app;
}

const app = createApp();
const GROUP_ID = "00000000-0000-4000-8000-000000000010";
const OTHER_GROUP_ID = "00000000-0000-4000-8000-000000000011";
const USER_ID = "00000000-0000-4000-8000-000000000001";
const OTHER_USER_ID = "00000000-0000-4000-8000-000000000002";
const CURSOR_ID = "00000000-0000-4000-8000-000000000012";
const MESSAGE_ID = "00000000-0000-4000-8000-000000000013";

beforeEach(() => {
  vi.clearAllMocks();
  authMock.state.user = {
    id: USER_ID,
    email: "one@example.com",
    name: "One",
    companyId: "company-1",
    role: { id: "role-1", permissions: ["READ_GROUPS", "CREATE_GROUP"] },
  };
  companyMock.getUserCompanyId.mockImplementation(
    async (user: any) => user.companyId ?? null,
  );
  prismaMock.$transaction.mockImplementation((callback: any) =>
    callback(prismaMock),
  );
});

describe("group access and scope", () => {
  it("lists only the caller's company groups that they belong to", async () => {
    prismaMock.group.findMany.mockResolvedValue([]);

    const res = await request(app).get("/api/groups");

    expect(res.status).toBe(200);
    expect(prismaMock.group.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          companyId: "company-1",
          members: { some: { userId: USER_ID } },
        },
      }),
    );
  });

  it("lets READ_ALL_GROUPS view company groups without membership", async () => {
    authMock.state.user.role.permissions.push("READ_ALL_GROUPS");
    prismaMock.group.findMany.mockResolvedValue([]);

    await request(app).get("/api/groups").expect(200);

    expect(prismaMock.group.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { companyId: "company-1" } }),
    );
  });

  it("lets an admin with READ_ALL_GROUPS view groups across all companies", async () => {
    authMock.state.user.role.name = "ADMIN";
    authMock.state.user.role.permissions.push("READ_ALL_GROUPS");
    prismaMock.group.findMany.mockResolvedValue([]);

    await request(app).get("/api/groups").expect(200);

    expect(prismaMock.group.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: {} }),
    );
    expect(companyMock.getUserCompanyId).not.toHaveBeenCalled();
  });

  it("rejects cross-company group lookups before checking membership", async () => {
    prismaMock.group.findFirst.mockResolvedValue(null);

    const res = await request(app).get(`/api/groups/${OTHER_GROUP_ID}`);

    expect(res.status).toBe(404);
    expect(prismaMock.group.findFirst).toHaveBeenCalledWith({
      where: { id: OTHER_GROUP_ID, companyId: "company-1" },
    });
    expect(prismaMock.groupMember.findUnique).not.toHaveBeenCalled();
  });

  it("lets group admins manage their group without UPDATE_GROUP", async () => {
    const group = {
      id: GROUP_ID,
      name: "Sales",
      description: null,
      isDefault: false,
      companyId: "company-1",
    };
    prismaMock.group.findFirst.mockResolvedValue(group);
    prismaMock.groupMember.findUnique.mockResolvedValue({ role: "ADMIN" });
    prismaMock.group.update.mockResolvedValue({ ...group, name: "New Sales" });

    const res = await request(app)
      .patch(`/api/groups/${GROUP_ID}`)
      .send({ name: "New Sales" });

    expect(res.status).toBe(200);
    expect(prismaMock.group.update).toHaveBeenCalledWith({
      where: { id: GROUP_ID },
      data: { name: "New Sales" },
    });
  });

  it("rejects adding a member from another company", async () => {
    prismaMock.group.findFirst.mockResolvedValue({
      id: GROUP_ID,
      companyId: "company-1",
    });
    prismaMock.groupMember.findUnique.mockResolvedValue({ role: "ADMIN" });
    prismaMock.user.findMany.mockResolvedValue([]);

    const res = await request(app)
      .post(`/api/groups/${GROUP_ID}/members`)
      .send({ userId: OTHER_USER_ID });

    expect(res.status).toBe(403);
    expect(prismaMock.groupMember.createMany).not.toHaveBeenCalled();
  });

  it("returns an explicit conflict when the user is already a group member", async () => {
    prismaMock.group.findFirst.mockResolvedValue({
      id: GROUP_ID,
      companyId: "company-1",
    });
    prismaMock.groupMember.findUnique
      .mockResolvedValueOnce({ role: "ADMIN" })
      .mockResolvedValueOnce({ id: "existing-membership" });
    prismaMock.user.findMany.mockResolvedValue([{ id: OTHER_USER_ID }]);

    const res = await request(app)
      .post(`/api/groups/${GROUP_ID}/members`)
      .send({ userId: OTHER_USER_ID });

    expect(res.status).toBe(409);
    expect(res.body.message).toBe("العضو موجود بالفعل في المجموعة");
    expect(prismaMock.groupMember.createMany).not.toHaveBeenCalled();
  });
});

describe("group messaging", () => {
  it("paginates messages with a validated group-local cursor", async () => {
    const group = { id: GROUP_ID, companyId: "company-1" };
    prismaMock.group.findFirst.mockResolvedValue(group);
    prismaMock.groupMember.findUnique.mockResolvedValue({ role: "MEMBER" });
    prismaMock.groupMessage.findFirst.mockResolvedValue({ id: CURSOR_ID });
    prismaMock.groupMessage.findMany.mockResolvedValue([
      {
        id: "newest",
        createdAt: new Date("2026-01-02"),
        content: "Newest",
        deletedAt: null,
        deletedById: null,
        deletedBy: null,
      },
      {
        id: "oldest",
        createdAt: new Date("2026-01-01"),
        content: "Oldest",
        deletedAt: null,
        deletedById: null,
        deletedBy: null,
      },
    ]);

    const res = await request(app)
      .get(`/api/groups/${GROUP_ID}/messages`)
      .query({ cursor: CURSOR_ID, limit: "1" });

    expect(res.status).toBe(200);
    expect(res.body.data.messages).toHaveLength(1);
    expect(res.body.data.messages[0].id).toBe("newest");
    expect(res.body.data.hasNextPage).toBe(true);
    expect(res.body.data.nextCursor).toBe("newest");
    expect(prismaMock.groupMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { groupId: GROUP_ID },
        take: 2,
        skip: 1,
      }),
    );
  });

  it("hides deleted content from members but sends it to group admins in real time", async () => {
    const deletedAt = new Date();
    const deletedMessage = {
      id: MESSAGE_ID,
      groupId: GROUP_ID,
      senderId: USER_ID,
      content: "Secret message",
      mentionedUserIds: [],
      createdAt: new Date(Date.now() - 60_000),
      deletedAt,
      deletedById: USER_ID,
      sender: { id: USER_ID, name: "One", email: "one@example.com" },
      deletedBy: { id: USER_ID, name: "One", email: "one@example.com" },
    };
    prismaMock.group.findFirst.mockResolvedValue({
      id: GROUP_ID,
      companyId: "company-1",
    });
    prismaMock.groupMember.findUnique.mockResolvedValue({ role: "MEMBER" });
    prismaMock.groupMessage.findMany.mockResolvedValue([deletedMessage]);

    const res = await request(app).get(`/api/groups/${GROUP_ID}/messages`);

    expect(res.status).toBe(200);
    expect(res.body.data.messages[0]).toMatchObject({
      isDeleted: true,
      content: null,
      deletedById: null,
      deletedBy: null,
    });

    authMock.state.user.role.permissions.push("DELETE_GROUP");
    prismaMock.groupMember.findUnique.mockResolvedValue({ role: "ADMIN" });

    const adminRes = await request(app).get(
      `/api/groups/${GROUP_ID}/messages`,
    );

    expect(adminRes.body.data.messages[0]).toMatchObject({
      isDeleted: true,
      content: "Secret message",
      deletedBy: { id: USER_ID, name: "One" },
    });
  });

  it("lets READ_ALL_GROUPS read group messages without membership", async () => {
    authMock.state.user.role.permissions.push("READ_ALL_GROUPS");
    prismaMock.group.findFirst.mockResolvedValue({
      id: GROUP_ID,
      companyId: "company-1",
    });
    prismaMock.groupMember.findUnique.mockResolvedValue(null);
    prismaMock.groupMessage.findMany.mockResolvedValue([]);

    const res = await request(app).get(`/api/groups/${GROUP_ID}/messages`);

    expect(res.status).toBe(200);
    expect(prismaMock.groupMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { groupId: GROUP_ID } }),
    );
  });

  it("lets a company manager send messages without group membership", async () => {
    authMock.state.user.role = {
      id: "manager-role",
      name: "MANAGER",
      permissions: ["READ_GROUPS", "READ_ALL_GROUPS"],
    };
    const group = {
      id: GROUP_ID,
      name: "Sales",
      companyId: "company-1",
    };
    const message = {
      id: MESSAGE_ID,
      groupId: GROUP_ID,
      senderId: USER_ID,
      content: "Hello",
      mentionedUserIds: [],
      createdAt: new Date(),
      deletedAt: null,
      deletedById: null,
      replyToId: null,
      sender: { id: USER_ID, name: "One", email: "one@example.com" },
      deletedBy: null,
      replyTo: null,
      receipts: [],
    };
    prismaMock.group.findFirst.mockResolvedValue(group);
    prismaMock.groupMember.findUnique.mockResolvedValue(null);
    prismaMock.groupMember.findMany
      .mockResolvedValueOnce([
        {
          userId: OTHER_USER_ID,
          role: "MEMBER",
          user: { role: { permissions: [] } },
        },
      ]);
    prismaMock.groupMessage.create.mockResolvedValue(message);
    prismaMock.groupMessage.findUniqueOrThrow.mockResolvedValue(message);
    prismaMock.groupMessageReceipt.createMany.mockResolvedValue({ count: 1 });

    const res = await request(app)
      .post(`/api/groups/${GROUP_ID}/messages`)
      .send({ content: "Hello" });

    expect(res.status).toBe(201);
    expect(prismaMock.group.findFirst).toHaveBeenCalledWith({
      where: { id: GROUP_ID, companyId: "company-1" },
    });
    expect(prismaMock.groupMessage.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ groupId: GROUP_ID, senderId: USER_ID }),
      }),
    );
  });

  it("does not let a company manager send in another company's group", async () => {
    authMock.state.user.role = {
      id: "manager-role",
      name: "MANAGER",
      permissions: ["READ_GROUPS", "READ_ALL_GROUPS"],
    };
    prismaMock.group.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .post(`/api/groups/${OTHER_GROUP_ID}/messages`)
      .send({ content: "Hello" });

    expect(res.status).toBe(404);
    expect(prismaMock.group.findFirst).toHaveBeenCalledWith({
      where: { id: OTHER_GROUP_ID, companyId: "company-1" },
    });
    expect(prismaMock.groupMessage.create).not.toHaveBeenCalled();
  });

  it("validates mention membership, stores mentions, notifies users, and emits sockets", async () => {
    const group = {
      id: GROUP_ID,
      name: "Sales",
      companyId: "company-1",
    };
    const message = {
      id: "message-1",
      groupId: group.id,
      senderId: USER_ID,
      content: "Hello @two",
      mentionedUserIds: [OTHER_USER_ID],
      createdAt: new Date(),
      deletedAt: null,
      deletedById: null,
      replyToId: null,
      sender: { id: USER_ID, name: "One", email: "one@example.com" },
      deletedBy: null,
      replyTo: null,
      receipts: [
        {
          recipientId: OTHER_USER_ID,
          status: "SENT",
          sentAt: new Date(),
          deliveredAt: null,
          readAt: null,
          recipient: { id: OTHER_USER_ID, name: "Two", email: "two@example.com" },
        },
      ],
    };
    prismaMock.group.findFirst.mockResolvedValue(group);
    prismaMock.groupMember.findUnique.mockResolvedValue({ role: "MEMBER" });
    prismaMock.groupMember.findMany
      .mockResolvedValueOnce([{ userId: OTHER_USER_ID }])
      .mockResolvedValueOnce([
        {
          userId: USER_ID,
          role: "ADMIN",
          user: { role: { permissions: [] } },
        },
        {
          userId: OTHER_USER_ID,
          role: "MEMBER",
          user: { role: { permissions: [] } },
        },
      ]);
    prismaMock.groupMessage.create.mockResolvedValue(message);
    prismaMock.groupMessage.findUniqueOrThrow.mockResolvedValue(message);
    prismaMock.groupMessageReceipt.createMany.mockResolvedValue({ count: 1 });
    prismaMock.notification.create.mockResolvedValue({
      id: "notification-1",
      userId: OTHER_USER_ID,
    });

    const res = await request(app)
      .post(`/api/groups/${GROUP_ID}/messages`)
      .send({
        content: "Hello @two",
        mentionedUserIds: [OTHER_USER_ID],
      });

    expect(res.status).toBe(201);
    expect(prismaMock.groupMessage.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          groupId: GROUP_ID,
          senderId: USER_ID,
          mentionedUserIds: [OTHER_USER_ID],
        }),
      }),
    );
    expect(prismaMock.notification.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: OTHER_USER_ID,
          type: "GROUP_MENTION",
        }),
      }),
    );
    expect(socketMock.io.to).toHaveBeenCalledWith(`user:${USER_ID}`);
    expect(socketMock.io.to).toHaveBeenCalledWith(`user:${OTHER_USER_ID}`);
    expect(prismaMock.groupMessageReceipt.createMany).toHaveBeenCalledWith({
      data: [
        {
          messageId: message.id,
          recipientId: OTHER_USER_ID,
          status: "SENT",
        },
      ],
      skipDuplicates: true,
    });
    expect(socketMock.emit).toHaveBeenCalledWith(
      "groupMessage",
      expect.objectContaining({
        message: expect.objectContaining({
          status: "SENT",
          replyTo: null,
        }),
      }),
    );
  });

  it("creates a reply only to a message in the same group", async () => {
    const replyToId = "00000000-0000-4000-8000-000000000014";
    prismaMock.group.findFirst.mockResolvedValue({
      id: GROUP_ID,
      name: "Sales",
      companyId: "company-1",
    });
    prismaMock.groupMember.findUnique.mockResolvedValue({ role: "MEMBER" });
    prismaMock.groupMember.findMany
      .mockResolvedValueOnce([
        {
          userId: USER_ID,
          role: "MEMBER",
          user: { role: { permissions: [] } },
        },
      ]);
    prismaMock.groupMessage.findFirst.mockResolvedValue({ id: replyToId });
    prismaMock.groupMessage.create.mockResolvedValue({
      id: MESSAGE_ID,
      senderId: USER_ID,
    });
    prismaMock.groupMessage.findUniqueOrThrow.mockResolvedValue({
      id: MESSAGE_ID,
      groupId: GROUP_ID,
      senderId: USER_ID,
      content: "Reply",
      mentionedUserIds: [],
      createdAt: new Date(),
      deletedAt: null,
      deletedById: null,
      replyToId,
      sender: { id: USER_ID, name: "One", email: "one@example.com" },
      deletedBy: null,
      replyTo: {
        id: replyToId,
        senderId: OTHER_USER_ID,
        content: "Original",
        deletedAt: null,
        sender: { id: OTHER_USER_ID, name: "Two", email: "two@example.com" },
      },
      receipts: [],
    });

    const res = await request(app)
      .post(`/api/groups/${GROUP_ID}/messages`)
      .send({ content: "Reply", replyToId });

    expect(res.status).toBe(201);
    expect(prismaMock.groupMessage.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ replyToId }),
      }),
    );
    expect(res.body.data.replyTo).toMatchObject({
      id: replyToId,
      content: "Original",
    });
  });

  it("rejects replies to messages outside the group", async () => {
    const replyToId = "00000000-0000-4000-8000-000000000014";
    prismaMock.group.findFirst.mockResolvedValue({
      id: GROUP_ID,
      companyId: "company-1",
    });
    prismaMock.groupMember.findUnique.mockResolvedValue({ role: "MEMBER" });
    prismaMock.groupMember.findMany.mockResolvedValueOnce([]);
    prismaMock.groupMessage.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .post(`/api/groups/${GROUP_ID}/messages`)
      .send({ content: "Reply", replyToId });

    expect(res.status).toBe(404);
    expect(prismaMock.groupMessage.create).not.toHaveBeenCalled();
  });

  it("updates per-member delivery receipts and emits aggregate status to the sender", async () => {
    prismaMock.group.findFirst.mockResolvedValue({
      id: GROUP_ID,
      companyId: "company-1",
    });
    prismaMock.groupMember.findUnique.mockResolvedValue({ role: "MEMBER" });
    prismaMock.groupMessage.findFirst.mockResolvedValue({
      id: MESSAGE_ID,
      senderId: OTHER_USER_ID,
    });
    prismaMock.groupMessageReceipt.findUnique
      .mockResolvedValueOnce({ id: "receipt-1", status: "SENT", deliveredAt: null })
      .mockResolvedValueOnce({
        id: "receipt-1",
        messageId: MESSAGE_ID,
        recipientId: USER_ID,
        status: "DELIVERED",
        deliveredAt: new Date(),
        readAt: null,
      });
    prismaMock.groupMessageReceipt.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.groupMessageReceipt.findMany.mockResolvedValue([
      { status: "DELIVERED" },
      { status: "SENT" },
    ]);

    const res = await request(app)
      .patch(`/api/groups/${GROUP_ID}/messages/${MESSAGE_ID}/receipt`)
      .send({ status: "DELIVERED" });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      status: "DELIVERED",
      aggregateStatus: "SENT",
    });
    expect(prismaMock.groupMessageReceipt.updateMany).toHaveBeenCalledWith({
      where: { id: "receipt-1", status: "SENT" },
      data: { status: "DELIVERED", deliveredAt: expect.any(Date) },
    });
    expect(socketMock.io.to).toHaveBeenCalledWith(`user:${OTHER_USER_ID}`);
    expect(socketMock.emit).toHaveBeenCalledWith(
      "groupMessageStatusUpdated",
      expect.objectContaining({
        messageId: MESSAGE_ID,
        recipientId: USER_ID,
        status: "DELIVERED",
        aggregateStatus: "SENT",
      }),
    );
  });

  it("marks a receipt as read and reports blue-check status only after all recipients read", async () => {
    const readAt = new Date();
    prismaMock.group.findFirst.mockResolvedValue({
      id: GROUP_ID,
      companyId: "company-1",
    });
    prismaMock.groupMember.findUnique.mockResolvedValue({ role: "MEMBER" });
    prismaMock.groupMessage.findFirst.mockResolvedValue({
      id: MESSAGE_ID,
      senderId: OTHER_USER_ID,
    });
    prismaMock.groupMessageReceipt.findUnique
      .mockResolvedValueOnce({
        id: "receipt-1",
        status: "SENT",
        deliveredAt: null,
      })
      .mockResolvedValueOnce({
        id: "receipt-1",
        messageId: MESSAGE_ID,
        recipientId: USER_ID,
        status: "READ",
        deliveredAt: readAt,
        readAt,
      });
    prismaMock.groupMessageReceipt.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.groupMessageReceipt.findMany.mockResolvedValue([
      { status: "READ" },
      { status: "READ" },
    ]);

    const res = await request(app)
      .patch(`/api/groups/${GROUP_ID}/messages/${MESSAGE_ID}/receipt`)
      .send({ status: "READ" });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      status: "READ",
      aggregateStatus: "READ",
    });
    expect(prismaMock.groupMessageReceipt.updateMany).toHaveBeenCalledWith({
      where: {
        id: "receipt-1",
        status: { in: ["SENT", "DELIVERED"] },
      },
      data: {
        status: "READ",
        deliveredAt: expect.any(Date),
        readAt: expect.any(Date),
      },
    });
  });

  it("rejects mentions of users outside the group", async () => {
    prismaMock.group.findFirst.mockResolvedValue({
      id: GROUP_ID,
      name: "Sales",
      companyId: "company-1",
    });
    prismaMock.groupMember.findUnique.mockResolvedValue({ role: "MEMBER" });
    prismaMock.groupMember.findMany.mockResolvedValue([]);

    const res = await request(app)
      .post(`/api/groups/${GROUP_ID}/messages`)
      .send({
        content: "Hello",
        mentionedUserIds: [OTHER_USER_ID],
      });

    expect(res.status).toBe(400);
    expect(prismaMock.groupMessage.create).not.toHaveBeenCalled();
  });

  it("lets a member soft-delete their own recent message and emits role-specific events", async () => {
    const deletedAt = new Date();
    const deletedMessage = {
      id: MESSAGE_ID,
      groupId: GROUP_ID,
      senderId: USER_ID,
      content: "Keep for admins",
      mentionedUserIds: [],
      createdAt: new Date(Date.now() - 60_000),
      deletedAt,
      deletedById: USER_ID,
      sender: { id: USER_ID, name: "One", email: "one@example.com" },
      deletedBy: { id: USER_ID, name: "One", email: "one@example.com" },
    };
    prismaMock.group.findFirst.mockResolvedValue({
      id: GROUP_ID,
      companyId: "company-1",
    });
    prismaMock.groupMember.findUnique.mockResolvedValue({ role: "MEMBER" });
    prismaMock.groupMessage.findFirst.mockResolvedValue({
      id: MESSAGE_ID,
      senderId: USER_ID,
      createdAt: new Date(Date.now() - 60_000),
      deletedAt: null,
    });
    prismaMock.groupMessage.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.groupMessage.findUnique.mockResolvedValue(deletedMessage);
    prismaMock.groupMember.findMany.mockResolvedValue([
      { userId: USER_ID, role: "MEMBER" },
      { userId: OTHER_USER_ID, role: "ADMIN" },
    ]);

    const res = await request(app).delete(
      `/api/groups/${GROUP_ID}/messages/${MESSAGE_ID}`,
    );

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      isDeleted: true,
      content: null,
      deletedBy: null,
    });
    expect(prismaMock.groupMessage.updateMany).toHaveBeenCalledWith({
      where: { id: MESSAGE_ID, groupId: GROUP_ID, deletedAt: null },
      data: { deletedAt: expect.any(Date), deletedById: USER_ID },
    });
    const deletionEvents = socketMock.emit.mock.calls
      .filter(([event]) => event === "groupMessageDeleted")
      .map(([, payload]) => payload);
    expect(deletionEvents).toHaveLength(2);
    expect(
      deletionEvents.find((event) => event.message.content === null),
    ).toBeDefined();
    expect(
      deletionEvents.find(
        (event) => event.message.content === "Keep for admins",
      ),
    ).toMatchObject({
      message: { deletedBy: { id: USER_ID, name: "One" } },
    });
  });

  it("rejects self-deletion after the 30-minute window", async () => {
    prismaMock.group.findFirst.mockResolvedValue({
      id: GROUP_ID,
      companyId: "company-1",
    });
    prismaMock.groupMember.findUnique.mockResolvedValue({ role: "MEMBER" });
    prismaMock.groupMessage.findFirst.mockResolvedValue({
      id: MESSAGE_ID,
      senderId: USER_ID,
      createdAt: new Date(Date.now() - 31 * 60 * 1000),
      deletedAt: null,
    });

    const res = await request(app).delete(
      `/api/groups/${GROUP_ID}/messages/${MESSAGE_ID}`,
    );

    expect(res.status).toBe(403);
    expect(prismaMock.groupMessage.updateMany).not.toHaveBeenCalled();
  });

  it("allows a group admin to moderate another member's older message", async () => {
    prismaMock.group.findFirst.mockResolvedValue({
      id: GROUP_ID,
      companyId: "company-1",
    });
    prismaMock.groupMember.findUnique.mockResolvedValue({ role: "ADMIN" });
    prismaMock.groupMessage.findFirst.mockResolvedValue({
      id: MESSAGE_ID,
      senderId: OTHER_USER_ID,
      createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
      deletedAt: null,
    });
    prismaMock.groupMessage.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.groupMessage.findUnique.mockResolvedValue({
      id: MESSAGE_ID,
      groupId: GROUP_ID,
      senderId: OTHER_USER_ID,
      content: "Older message",
      mentionedUserIds: [],
      createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
      deletedAt: new Date(),
      deletedById: USER_ID,
      sender: { id: OTHER_USER_ID, name: "Two", email: "two@example.com" },
      deletedBy: { id: USER_ID, name: "One", email: "one@example.com" },
    });
    prismaMock.groupMember.findMany.mockResolvedValue([]);

    const res = await request(app).delete(
      `/api/groups/${GROUP_ID}/messages/${MESSAGE_ID}`,
    );

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      isDeleted: true,
      content: "Older message",
      deletedBy: { id: USER_ID, name: "One" },
    });
    expect(prismaMock.groupMessage.updateMany).toHaveBeenCalled();
  });

  it("does not let a regular member delete another member's message", async () => {
    prismaMock.group.findFirst.mockResolvedValue({
      id: GROUP_ID,
      companyId: "company-1",
    });
    prismaMock.groupMember.findUnique.mockResolvedValue({ role: "MEMBER" });
    prismaMock.groupMessage.findFirst.mockResolvedValue({
      id: MESSAGE_ID,
      senderId: OTHER_USER_ID,
      createdAt: new Date(),
      deletedAt: null,
    });

    const res = await request(app).delete(
      `/api/groups/${GROUP_ID}/messages/${MESSAGE_ID}`,
    );

    expect(res.status).toBe(403);
    expect(prismaMock.groupMessage.updateMany).not.toHaveBeenCalled();
  });
});

describe("group lifecycle", () => {
  it("creates a custom group with its creator as ADMIN and same-company members as MEMBER", async () => {
    const group = { id: GROUP_ID, name: "Campaign", companyId: "company-1" };
    prismaMock.company.findUnique.mockResolvedValue({ id: "company-1" });
    prismaMock.user.findMany.mockResolvedValue([{ id: OTHER_USER_ID }]);
    prismaMock.group.create.mockResolvedValue(group);
    prismaMock.group.findUniqueOrThrow.mockResolvedValue(group);

    const res = await request(app)
      .post("/api/groups")
      .send({
        name: "Campaign",
        memberIds: [OTHER_USER_ID],
      });

    expect(res.status).toBe(201);
    expect(prismaMock.groupMember.createMany).toHaveBeenCalledWith({
      data: [
        { groupId: GROUP_ID, userId: USER_ID, role: "ADMIN" },
        { groupId: GROUP_ID, userId: OTHER_USER_ID, role: "MEMBER" },
      ],
      skipDuplicates: true,
    });
  });

  it("prevents deletion of default groups", async () => {
    authMock.state.user.role.permissions.push("DELETE_GROUP");
    prismaMock.group.findFirst.mockResolvedValue({
      id: GROUP_ID,
      isDefault: true,
      companyId: "company-1",
    });

    const res = await request(app).delete(`/api/groups/${GROUP_ID}`);

    expect(res.status).toBe(400);
    expect(prismaMock.group.delete).not.toHaveBeenCalled();
  });
});
