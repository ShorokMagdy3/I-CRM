import { describe, it, expect, vi, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  chat: { findUnique: vi.fn() },
  message: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
}));
const emitToChatRooms = vi.hoisted(() => vi.fn());
const sendNotification = vi.hoisted(() => vi.fn());

vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));
vi.mock("../../../socket.js", () => ({ io: { to: vi.fn(() => ({ emit: vi.fn() })) } }));
vi.mock("../../../utils/chatSocket.js", () => ({ emitToChatRooms }));
vi.mock("../../../utils/whatsapp.js", () => ({}));
vi.mock("../../../workers/processors/receiveMessage.js", () => ({ updateReactionsList: vi.fn() }));
vi.mock("../../../utils/convertFile.js", () => ({}));
vi.mock("../../../utils/s3.js", () => ({ uploadToS3: vi.fn(async () => "https://s3/file.png") }));
vi.mock("../../../services/tiktok/tiktok.attribution.js", () => ({ getTikTokLeadStats: vi.fn() }));
vi.mock("../../../utils/customerInfo.js", () => ({ formatCustomerInfo: vi.fn() }));
vi.mock("../../../services/notification.service.js", () => ({ sendNotification }));

import {
  createInternalMessage,
  deleteInternalMessage,
  editInternalMessage,
  isInternalReplyTarget,
  sendInternalMessageIfRequested,
} from "../whats.servises.js";

const user = { id: "admin-1", email: "a@x.com", name: "Admin" };

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.chat.findUnique.mockResolvedValue({
    id: "chat-1",
    assignedTo: "sales-1",
    user: { teamId: "team-1", departmentId: "dep-1" },
    customer: { companyId: "co-1", name: "Ali" },
  });
  mockPrisma.message.create.mockImplementation(async ({ data }: any) => ({ id: "m-1", ...data }));
});

describe("createInternalMessage", () => {
  it("saves an internal message and emits it to the chat's team rooms only", async () => {
    mockPrisma.message.findFirst.mockResolvedValue({ id: "cust-msg", isInternal: false, senderId: null });

    const msg: any = await createInternalMessage({
      chatId: "chat-1",
      user,
      content: " follow up on price ",
      replyToMessageId: "cust-msg",
    });

    const data = mockPrisma.message.create.mock.calls[0]![0].data;
    expect(data).toEqual(
      expect.objectContaining({
        isInternal: true,
        content: "follow up on price",
        replyToId: "cust-msg",
        senderId: "admin-1",
        direction: "OUTGOING",
      }),
    );
    expect(data.waMessageId).toBeUndefined();
    expect(msg.isInternal).toBe(true);
    expect(emitToChatRooms).toHaveBeenCalledWith("newMessage", expect.objectContaining({ id: "m-1" }), {
      assignedTo: "sales-1",
      senderId: "admin-1",
      teamId: "team-1",
      departmentId: "dep-1",
      companyId: "co-1",
    });
  });

  it("uploads files instead of sending them", async () => {
    const file = { buffer: Buffer.from("x"), originalname: "a.png", mimetype: "image/png" } as any;
    await createInternalMessage({ chatId: "chat-1", user, files: [file] });
    const data = mockPrisma.message.create.mock.calls[0]![0].data;
    expect(data).toEqual(expect.objectContaining({ type: "image", filesURL: ["https://s3/file.png"] }));
  });

  it("refuses an empty message and an unknown reply target", async () => {
    await expect(createInternalMessage({ chatId: "chat-1", user, content: "  " })).rejects.toMatchObject({ statusCode: 400 });
    mockPrisma.message.findFirst.mockResolvedValue(null);
    await expect(
      createInternalMessage({ chatId: "chat-1", user, content: "hi", replyToMessageId: "nope" }),
    ).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe("isInternalReplyTarget", () => {
  it("is true only when replying to an internal message of the same chat", async () => {
    expect(await isInternalReplyTarget("chat-1", undefined)).toBe(false);
    mockPrisma.message.findFirst.mockResolvedValueOnce({ isInternal: true });
    expect(await isInternalReplyTarget("chat-1", "m-1")).toBe(true);
    mockPrisma.message.findFirst.mockResolvedValueOnce({ isInternal: false });
    expect(await isInternalReplyTarget("chat-1", "m-2")).toBe(false);
  });
});

describe("internal message notifications", () => {
  it("notifies the assignee, not the sender", async () => {
    await createInternalMessage({ chatId: "chat-1", user, content: "call him" });
    expect(sendNotification).toHaveBeenCalledTimes(1);
    expect(sendNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "sales-1",
        type: "INTERNAL_MESSAGE",
        message: "Ali: call him",
        link: "/chats/chat-1",
      }),
    );
  });

  it("a sales reply notifies the author of the internal message", async () => {
    mockPrisma.message.findFirst.mockResolvedValue({ id: "note-1", isInternal: true, senderId: "admin-1" });
    const sales = { id: "sales-1", email: "s@x.com", name: "Sales" };
    await createInternalMessage({ chatId: "chat-1", user: sales, content: "done", replyToMessageId: "note-1" });
    expect(sendNotification.mock.calls.map((c: any) => c[0].userId)).toEqual(["admin-1"]);
  });
});

describe("sendInternalMessageIfRequested", () => {
  const sales = { id: "sales-1", role: { permissions: ["READ_WRITE_WHATSAPP"] } };
  const admin = { id: "admin-1", role: { permissions: ["SEND_INTERNAL_MESSAGE"] } };

  it("returns null for a normal message", async () => {
    expect(await sendInternalMessageIfRequested(sales, "chat-1", { content: "hi" })).toBeNull();
    expect(mockPrisma.message.create).not.toHaveBeenCalled();
  });

  it("needs SEND_INTERNAL_MESSAGE to start an internal message", async () => {
    await expect(
      sendInternalMessageIfRequested(sales, "chat-1", { content: "hi", isInternal: "true" }),
    ).rejects.toMatchObject({ statusCode: 403 });
    const msg: any = await sendInternalMessageIfRequested(admin, "chat-1", { content: "hi", isInternal: true });
    expect(msg.isInternal).toBe(true);
  });

  it("lets anyone reply to an internal message, and keeps the reply internal", async () => {
    mockPrisma.message.findFirst.mockResolvedValue({ id: "note-1", isInternal: true, senderId: "admin-1" });
    const msg: any = await sendInternalMessageIfRequested(sales, "chat-1", { content: "ok", replyToMessageId: "note-1" });
    expect(msg.isInternal).toBe(true);
  });
});

describe("edit / delete internal messages", () => {
  const author = { id: "sales-1", role: { permissions: ["READ_WRITE_WHATSAPP"] } };
  const other = { id: "sales-2", role: { permissions: ["READ_WRITE_WHATSAPP"] } };
  const admin = { id: "admin-1", role: { permissions: ["SEND_INTERNAL_MESSAGE"] } };
  const note = (overrides: Record<string, unknown> = {}) => ({
    id: "note-1",
    type: "text",
    senderId: "sales-1",
    isDeleted: false,
    chat: { assignedTo: "sales-1", user: { teamId: "team-1", departmentId: "dep-1" }, customer: { companyId: "co-1" } },
    ...overrides,
  });

  beforeEach(() => {
    mockPrisma.message.update.mockImplementation(async ({ data }: any) => ({ id: "note-1", ...data }));
  });

  it("the author edits the text and the team gets internalMessageEdited", async () => {
    mockPrisma.message.findFirst.mockResolvedValue(note());
    const msg: any = await editInternalMessage(author, "chat-1", "note-1", "  new text ");
    expect(mockPrisma.message.findFirst.mock.calls[0]![0].where).toEqual({ id: "note-1", chatId: "chat-1", isInternal: true });
    expect(mockPrisma.message.update.mock.calls[0]![0].data).toEqual(
      expect.objectContaining({ content: "new text", isEdited: true }),
    );
    expect(msg.isEdited).toBe(true);
    expect(emitToChatRooms).toHaveBeenCalledWith(
      "internalMessageEdited",
      expect.objectContaining({ chatId: "chat-1", messageId: "note-1", content: "new text", isEdited: true }),
      expect.objectContaining({ assignedTo: "sales-1", senderId: "sales-1", companyId: "co-1" }),
    );
  });

  it("edits the caption of a file message", async () => {
    mockPrisma.message.findFirst.mockResolvedValue(note({ type: "image" }));
    await editInternalMessage(author, "chat-1", "note-1", "new caption");
    expect(mockPrisma.message.update.mock.calls[0]![0].data).toEqual(
      expect.objectContaining({ caption: "new caption" }),
    );
  });

  it("SEND_INTERNAL_MESSAGE can delete anyone's internal message", async () => {
    mockPrisma.message.findFirst.mockResolvedValue(note());
    const msg: any = await deleteInternalMessage(admin, "chat-1", "note-1");
    expect(mockPrisma.message.update.mock.calls[0]![0].data).toEqual(
      expect.objectContaining({ isDeleted: true, deletedById: "admin-1" }),
    );
    expect(msg.isDeleted).toBe(true);
    expect(emitToChatRooms).toHaveBeenCalledWith(
      "internalMessageDeleted",
      expect.objectContaining({ messageId: "note-1", isDeleted: true, deletedById: "admin-1" }),
      expect.anything(),
    );
  });

  it("refuses someone else's message, a deleted one, a missing one and empty text", async () => {
    mockPrisma.message.findFirst.mockResolvedValue(note());
    await expect(deleteInternalMessage(other, "chat-1", "note-1")).rejects.toMatchObject({ statusCode: 403 });
    mockPrisma.message.findFirst.mockResolvedValue(note({ isDeleted: true }));
    await expect(editInternalMessage(author, "chat-1", "note-1", "x")).rejects.toMatchObject({ statusCode: 400 });
    mockPrisma.message.findFirst.mockResolvedValue(null);
    await expect(deleteInternalMessage(admin, "chat-1", "m-x")).rejects.toMatchObject({ statusCode: 404 });
    mockPrisma.message.findFirst.mockResolvedValue(note());
    await expect(editInternalMessage(author, "chat-1", "note-1", "  ")).rejects.toMatchObject({ statusCode: 400 });
    expect(mockPrisma.message.update).not.toHaveBeenCalled();
  });
});
