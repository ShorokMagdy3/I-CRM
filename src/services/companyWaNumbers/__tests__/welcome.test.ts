import { describe, it, expect, vi, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  chat: { findUnique: vi.fn() },
  message: { findFirst: vi.fn() },
  companyWaWelcome: { upsert: vi.fn() },
}));
const mockBridge = vi.hoisted(() => ({ dispatchSupplierWaCommand: vi.fn() }));

vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));
vi.mock("../../supplierWhatsapp/redisBridge.js", () => mockBridge);

import { buildWelcomeText, queueCompanyNumberWelcome } from "../welcome.js";

const number = { id: "num-1", companyId: "comp-1", isActive: true };

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.user.findUnique.mockResolvedValue({ companyWaNumberLink: null, team: { companyWaNumberLink: { number } }, ledTeam: null });
  mockPrisma.chat.findUnique.mockResolvedValue({ channel: "WHATSAPP", customer: { companyId: "comp-1", phone: "201000000000" } });
  mockPrisma.message.findFirst.mockResolvedValue(null);
});

describe("buildWelcomeText", () => {
  it("greets the customer by name with the company name, without the salesperson's name", () => {
    const text = buildWelcomeText({ customerName: "علي", companyName: "الأفق" });
    expect(text).toMatch(/^يا هلا ومرحبا علي/);
    expect(text).toContain("معك الأفق");
    expect(text).not.toMatch(/https?:/);
  });

  it("still reads well without the customer name", () => {
    expect(buildWelcomeText({ companyName: "الأفق" })).toMatch(/^يا هلا ومرحبا 👋/);
  });
});

describe("queueCompanyNumberWelcome", () => {
  it("queues a welcome on the assignee's number (through their team) and wakes the worker", async () => {
    const result = await queueCompanyNumberWelcome("chat-1", "sales-1");

    expect(result).toBe("num-1");
    expect(mockPrisma.companyWaWelcome.upsert).toHaveBeenCalledWith({
      where: { chatId_numberId: { chatId: "chat-1", numberId: "num-1" } },
      create: { chatId: "chat-1", numberId: "num-1", assigneeId: "sales-1" },
      update: { assigneeId: "sales-1", status: "PENDING", error: null },
    });
    expect(mockBridge.dispatchSupplierWaCommand).toHaveBeenCalledWith("company-number-send-welcomes", { numberId: "num-1" });
  });

  it("does nothing when the assignee has no company number", async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ companyWaNumberLink: null, team: null, ledTeam: null });
    expect(await queueCompanyNumberWelcome("chat-1", "sales-1")).toBeNull();
    expect(mockPrisma.companyWaWelcome.upsert).not.toHaveBeenCalled();
  });

  it("does nothing when the chat already exists on that number (e.g. reassigned within the same number)", async () => {
    mockPrisma.message.findFirst.mockResolvedValue({ id: "m-1" });
    expect(await queueCompanyNumberWelcome("chat-1", "sales-2")).toBeNull();
    expect(mockBridge.dispatchSupplierWaCommand).not.toHaveBeenCalled();
  });

  it("never throws, so assignment is not affected", async () => {
    mockPrisma.user.findUnique.mockRejectedValue(new Error("db down"));
    await expect(queueCompanyNumberWelcome("chat-1", "sales-1")).resolves.toBeNull();
  });
});
