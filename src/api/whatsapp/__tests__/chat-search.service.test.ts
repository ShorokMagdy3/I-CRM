import { describe, it, expect, vi, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  message: { findMany: vi.fn(), findFirst: vi.fn(), count: vi.fn() },
}));

vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));
vi.mock("../../../socket.js", () => ({ io: { to: vi.fn(() => ({ emit: vi.fn() })) } }));
vi.mock("../../../utils/chatSocket.js", () => ({ emitToChatRooms: vi.fn() }));
vi.mock("../../../utils/whatsapp.js", () => ({}));
vi.mock("../../../workers/processors/receiveMessage.js", () => ({ updateReactionsList: vi.fn() }));
vi.mock("../../../utils/convertFile.js", () => ({}));
vi.mock("../../../utils/s3.js", () => ({ uploadToS3: vi.fn() }));
vi.mock("../../../services/tiktok/tiktok.attribution.js", () => ({ getTikTokLeadStats: vi.fn() }));
vi.mock("../../../utils/customerInfo.js", () => ({ formatCustomerInfo: vi.fn() }));
vi.mock("../../../services/notification.service.js", () => ({ sendNotification: vi.fn() }));

import { chatSearchWhere, getChatMessages, searchChatMessages } from "../whats.servises.js";

const msg = (id: string) => ({ id, content: id, direction: "INCOMING", reactions: [] });

beforeEach(() => vi.clearAllMocks());

describe("chatSearchWhere", () => {
  it("matches customer fields or message text on the same screen only", () => {
    const official = chatSearchWhere("سعر", "official") as any;
    expect(official.OR[0].customer.OR).toHaveLength(3);
    expect(official.OR[1].messages.some).toEqual(
      expect.objectContaining({
        waNumberId: null,
        OR: [
          { type: "text", content: { contains: "سعر", mode: "insensitive" } },
          { caption: { contains: "سعر", mode: "insensitive" } },
        ],
      }),
    );
    // The company-numbers screen shows WhatsApp Business messages too, so it searches all of them
    const numbers = chatSearchWhere("سعر", "companyNumber") as any;
    expect(numbers.OR[1].messages.some).not.toHaveProperty("waNumberId");
  });
});

describe("searchChatMessages", () => {
  it("returns hits newest first with the total and a cursor", async () => {
    mockPrisma.message.findMany.mockResolvedValue([msg("m3"), msg("m2"), msg("m1")]);
    mockPrisma.message.count.mockResolvedValue(7);

    const result = await searchChatMessages("chat-1", "  سعر ", "companyNumber", { limit: 2 });

    const args = mockPrisma.message.findMany.mock.calls[0]![0];
    expect(args.where).toEqual(expect.objectContaining({ chatId: "chat-1" }));
    expect(args.where).not.toHaveProperty("waNumberId");
    expect(args.where.OR[0].content.contains).toBe("سعر");
    expect(args.take).toBe(3);
    expect(result).toEqual(expect.objectContaining({ total: 7, hasNextPage: true, nextCursor: "m2" }));
    expect(result.results.map((r: any) => r.id)).toEqual(["m3", "m2"]);
  });

  it("refuses an empty query", async () => {
    await expect(searchChatMessages("chat-1", "  ")).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe("getChatMessages — company-numbers screen", () => {
  it("returns WhatsApp Business and company-number messages together, each with its source", async () => {
    mockPrisma.message.findMany.mockResolvedValue([
      { ...msg("m2"), waNumberId: "num-1" },
      { ...msg("m1"), waNumberId: null },
    ]);

    const r: any = await getChatMessages("chat-1", undefined, "companyNumber");

    expect(mockPrisma.message.findMany.mock.calls[0]![0].where).toEqual({ chatId: "chat-1" });
    expect(r.orderedMessages.map((m: any) => [m.id, m.source])).toEqual([
      ["m1", "OFFICIAL"],
      ["m2", "COMPANY_NUMBER"],
    ]);
  });

  it("the official screen still shows WhatsApp Business messages only", async () => {
    mockPrisma.message.findMany.mockResolvedValue([]);
    await getChatMessages("chat-1", undefined, "official");
    expect(mockPrisma.message.findMany.mock.calls[0]![0].where).toEqual({ chatId: "chat-1", waNumberId: null });
  });
});

describe("getChatMessages — jump to a message", () => {
  it("returns the hit with older and newer messages, oldest first, plus both cursors", async () => {
    mockPrisma.message.findFirst.mockResolvedValue({ id: "m20" });
    const older = Array.from({ length: 17 }, (_, i) => msg(`m${20 - i}`)); // m20 (hit) .. m4, one extra
    const newer = Array.from({ length: 11 }, (_, i) => msg(`m${21 + i}`)); // m21 .. m31, one extra
    mockPrisma.message.findMany.mockResolvedValueOnce(older).mockResolvedValueOnce(newer);

    const r: any = await getChatMessages("chat-1", undefined, "official", { aroundMessageId: "m20" });

    expect(r.targetMessageId).toBe("m20");
    expect(r.orderedMessages[0].id).toBe("m5");
    expect(r.orderedMessages.at(-1).id).toBe("m30");
    expect(r.orderedMessages.map((m: any) => m.id)).toContain("m20");
    expect(r).toEqual(expect.objectContaining({ hasNextPage: true, nextCursor: "m5", hasNewerPage: true, newerCursor: "m30" }));
  });

  it("404 when the message is not in this chat / screen", async () => {
    mockPrisma.message.findFirst.mockResolvedValue(null);
    await expect(getChatMessages("chat-1", undefined, "official", { aroundMessageId: "x" })).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it("loads newer messages after a cursor", async () => {
    mockPrisma.message.findMany.mockResolvedValue([msg("m31"), msg("m32")]);

    const r: any = await getChatMessages("chat-1", "m30", "official", { direction: "newer" });

    const args = mockPrisma.message.findMany.mock.calls[0]![0];
    expect(args).toEqual(expect.objectContaining({ orderBy: { createdAt: "asc" }, cursor: { id: "m30" }, skip: 1 }));
    expect(r).toEqual(expect.objectContaining({ hasNewerPage: false, newerCursor: null }));
    expect(r.orderedMessages.map((m: any) => m.id)).toEqual(["m31", "m32"]);
  });
});
