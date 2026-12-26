import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const mocks = vi.hoisted(() => ({
  user: { id: "00000000-0000-4000-8000-000000000001", companyId: "company-1" },
  prisma: {
    directConversation: { findMany: vi.fn(), findFirst: vi.fn(), upsert: vi.fn(), update: vi.fn() },
    directMessage: { findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    user: { findFirst: vi.fn() },
  },
  emit: vi.fn(),
}));

vi.mock("../../../lib/prisma.js", () => ({ prisma: mocks.prisma }));
vi.mock("../../../socket.js", () => ({ io: { to: vi.fn(() => ({ emit: mocks.emit })) } }));
vi.mock("../../../middlewares/protectRoutes.js", () => ({ protect: (req: any, _res: any, next: any) => { req.user = mocks.user; next(); } }));
vi.mock("../../customers/customers.routes.js", () => ({ getUserCompanyId: async (user: any) => user.companyId }));

import router from "../direct-message.routes.js";
const app = express();
app.use(express.json());
app.use("/api/direct-messages", router);
app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ message: err.message }));

const conversationId = "00000000-0000-4000-8000-000000000010";
const senderId = "00000000-0000-4000-8000-000000000001";
const recipientId = "00000000-0000-4000-8000-000000000002";
const messageId = "00000000-0000-4000-8000-000000000020";
const conversation = { id: conversationId, companyId: "company-1", userAId: senderId, userBId: recipientId, userA: { id: senderId }, userB: { id: recipientId } };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.user.id = senderId;
  mocks.user.companyId = "company-1";
  mocks.prisma.directConversation.findFirst.mockResolvedValue(conversation);
});

describe("direct messages", () => {
  it("opens or creates a conversation for a same-company employee", async () => {
    mocks.prisma.user.findFirst.mockResolvedValue({ id: recipientId });
    mocks.prisma.directConversation.upsert.mockResolvedValue(conversation);
    const res = await request(app).post(`/api/direct-messages/${recipientId}`);
    expect(res.status).toBe(200);
    expect(mocks.prisma.directConversation.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { companyId_userAId_userBId: { companyId: "company-1", userAId: senderId, userBId: recipientId } },
    }));
  });

  it("rejects starting a conversation with an employee from another company", async () => {
    mocks.prisma.user.findFirst.mockResolvedValue(null);
    await request(app).post(`/api/direct-messages/${recipientId}`).expect(404);
    expect(mocks.prisma.directConversation.upsert).not.toHaveBeenCalled();
  });

  it("sends a reply and emits the message to the other participant", async () => {
    const created = { id: messageId, conversationId, senderId, content: "👋", kind: "EMOJI", status: "SENT" };
    mocks.prisma.directMessage.create.mockResolvedValue(created);
    mocks.prisma.directConversation.update.mockResolvedValue(conversation);
    const res = await request(app).post(`/api/direct-messages/${conversationId}/messages`).send({ kind: "EMOJI", content: "👋" });
    expect(res.status).toBe(201);
    expect(mocks.emit).toHaveBeenCalledWith("directMessage", { conversationId, message: created });
  });

  it("marks a delivered message and notifies its sender", async () => {
    mocks.prisma.directMessage.findFirst.mockResolvedValue({ id: messageId, senderId: recipientId, status: "SENT" });
    mocks.prisma.directMessage.updateMany.mockResolvedValue({ count: 1 });
    const res = await request(app).patch(`/api/direct-messages/${conversationId}/messages/${messageId}/delivered`);
    expect(res.status).toBe(200);
    expect(mocks.prisma.directMessage.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "DELIVERED" }) }));
    expect(mocks.emit).toHaveBeenCalledWith("directMessageStatus", expect.objectContaining({ messageId, status: "DELIVERED" }));
  });

  it("marks incoming messages read and emits one read update to each sender", async () => {
    mocks.prisma.directMessage.findMany.mockResolvedValue([{ id: messageId, senderId: recipientId }]);
    mocks.prisma.directMessage.updateMany.mockResolvedValue({ count: 1 });
    const res = await request(app).patch(`/api/direct-messages/${conversationId}/read`);
    expect(res.status).toBe(200);
    expect(mocks.prisma.directMessage.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "READ" }) }));
    expect(mocks.emit).toHaveBeenCalledWith("directMessagesRead", expect.objectContaining({ conversationId, messageIds: [messageId] }));
  });

  it("soft-deletes the sender's own message and notifies both participants", async () => {
    mocks.prisma.directMessage.findFirst.mockResolvedValue({ id: messageId, senderId, deletedAt: null });
    mocks.prisma.directMessage.update.mockResolvedValue({});
    const res = await request(app).delete(`/api/direct-messages/${conversationId}/messages/${messageId}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual(expect.objectContaining({ messageId, isDeleted: true }));
    expect(mocks.prisma.directMessage.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ content: "", mediaUrl: null }) }));
    expect(mocks.emit).toHaveBeenCalledTimes(2);
    expect(mocks.emit).toHaveBeenCalledWith("directMessageDeleted", expect.objectContaining({ messageId, isDeleted: true }));
  });

  it("rejects deleting another user's message", async () => {
    mocks.prisma.directMessage.findFirst.mockResolvedValue({ id: messageId, senderId: recipientId, deletedAt: null });
    await request(app).delete(`/api/direct-messages/${conversationId}/messages/${messageId}`).expect(403);
    expect(mocks.prisma.directMessage.update).not.toHaveBeenCalled();
  });

  it("returns deleted messages marked as deleted without content", async () => {
    mocks.prisma.directMessage.findMany.mockResolvedValue([{ id: messageId, senderId, content: "", mediaUrl: null, status: "READ", deletedAt: new Date() }]);
    const res = await request(app).get(`/api/direct-messages/${conversationId}/messages`);
    expect(res.status).toBe(200);
    expect(res.body.data.messages[0]).toEqual(expect.objectContaining({ isDeleted: true, content: "This message was deleted" }));
  });

  it("does not allow a nonparticipant to access a conversation", async () => {
    mocks.prisma.directConversation.findFirst.mockResolvedValue(null);
    await request(app).patch(`/api/direct-messages/${conversationId}/read`).expect(404);
    expect(mocks.prisma.directMessage.updateMany).not.toHaveBeenCalled();
  });
});
