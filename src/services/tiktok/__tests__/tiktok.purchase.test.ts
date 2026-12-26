import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({ findUnique: vi.fn(), send: vi.fn() }));
vi.mock("../../../lib/prisma.js", () => ({ prisma: { deal: { findUnique: mocks.findUnique } } }));
vi.mock("../tiktok.events.js", async (original) => ({
  ...(await original<typeof import("../tiktok.events.js")>()),
  sendTikTokConversionEvent: mocks.send,
}));

import { sendTikTokPurchaseEvent } from "../tiktok.purchase.js";

const ad = `م${"\u200B\u200C".repeat(170)}عرّف TikTok: @buyer`;
const deal = (over: any = {}, attribution: any = {}) => ({
  id: "deal-1",
  value: "1500.50",
  currency: "SAR",
  reviewedAt: new Date("2026-12-19T10:00:00Z"),
  ...over,
  customer: {
    id: "cust-1",
    companyId: "comp-1",
    phone: "966501234567",
    attribution: { channel: "TIKTOK", ttclid: null, rawPrefilledMsg: ad, ...attribution },
    company: { phoneNumber: "966920035823", tiktokEventSetId: "ctm", tiktokAccessToken: "t" },
  },
});

describe("sendTikTokPurchaseEvent", () => {
  beforeEach(() => vi.clearAllMocks());

  it("reports the deal value with the original ad message", async () => {
    mocks.findUnique.mockResolvedValue(deal());
    await sendTikTokPurchaseEvent("deal-1");
    expect(mocks.send).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: "CompletePayment",
        eventId: "tk_purchase_deal-1",
        messageText: ad,
        properties: { content_name: "Deal Won", value: 1500.5, currency: "SAR" },
      }),
    );
  });

  it("does not share a message that is not a TikTok ad message", async () => {
    mocks.findUnique.mockResolvedValue(deal({}, { rawPrefilledMsg: "رقم جوازي A123" }));
    await sendTikTokPurchaseEvent("deal-1");
    expect(mocks.send.mock.calls[0]![0].messageText).toBeUndefined();
  });

  it("skips other channels and deals without a value", async () => {
    mocks.findUnique.mockResolvedValueOnce(deal({}, { channel: "FACEBOOK" }));
    mocks.findUnique.mockResolvedValueOnce(deal({ value: null }));
    await sendTikTokPurchaseEvent("deal-1");
    await sendTikTokPurchaseEvent("deal-1");
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("never throws, so closing a deal is not affected", async () => {
    mocks.findUnique.mockRejectedValue(new Error("db down"));
    await expect(sendTikTokPurchaseEvent("deal-1")).resolves.toBeNull();
  });
});
