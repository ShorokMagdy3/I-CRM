import { beforeEach, describe, expect, it, vi } from "vitest";

const findFirst = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma.js", () => ({ prisma: { whatsAppTemplate: { findFirst } } }));
import { assertBroadcastTemplate, countChatsNeedingTemplate } from "../broadcastWindow.js";
import { templateParamsSchema } from "../whatsappTemplate.js";

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000);
const chats = [
  { channel: "WHATSAPP", lastCustomerMessageAt: hoursAgo(1) },
  { channel: "WHATSAPP", lastCustomerMessageAt: hoursAgo(25) },
  { channel: "WHATSAPP", lastCustomerMessageAt: null },
  { channel: "INSTAGRAM", lastCustomerMessageAt: null },
];
const params = (value: object = {}) => templateParamsSchema.parse(value);

beforeEach(() => findFirst.mockReset().mockResolvedValue({ name: "t", language: "ar", components: [{ type: "BODY", text: "Hi {{1}}" }] }));

describe("broadcast window", () => {
  it("counts only WhatsApp chats outside the window", () => {
    expect(countChatsNeedingTemplate(chats)).toBe(2);
  });

  it("requires a template only when a chat needs one", async () => {
    await expect(assertBroadcastTemplate(chats, undefined, params(), "c1")).rejects.toThrow("2");
    await expect(assertBroadcastTemplate(chats.slice(0, 1), undefined, params(), "c1")).resolves.toBeUndefined();
    expect(findFirst).not.toHaveBeenCalled();
  });

  it("checks the template and its values before anything is queued", async () => {
    await expect(assertBroadcastTemplate(chats, "t1", params({ variables: ["Sara"] }), "c1")).resolves.toBeUndefined();
    expect(findFirst).toHaveBeenCalledWith({ where: { id: "t1", status: "APPROVED", companyId: "c1" } });
    await expect(assertBroadcastTemplate(chats, "t1", params(), "c1")).rejects.toThrow("متغير");
    findFirst.mockResolvedValue(null);
    await expect(assertBroadcastTemplate(chats, "t1", params(), "c1")).rejects.toThrow("غير معتمد");
  });
});
