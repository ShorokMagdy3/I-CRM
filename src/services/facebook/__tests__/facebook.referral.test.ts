import { describe, it, expect } from "vitest";
import { parseFacebookReferral } from "../facebook.referral.js";

describe("parseFacebookReferral", () => {
  it("detects Click-to-WhatsApp referral", () => {
    const r = parseFacebookReferral({
      type: "text",
      text: { body: "Hi" },
      referral: { source_type: "ad", source_id: "120001", ctwa_clid: "CLID1", headline: "Sale", source_url: "https://fb.me/x" },
    });
    expect(r).toMatchObject({ method: "CTWA_REFERRAL", adId: "120001", ctwaClid: "CLID1", headline: "Sale" });
  });

  it("detects prefilled token", () => {
    const r = parseFacebookReferral({ type: "text", text: { body: "Hello [REF-FB-111-222]" } });
    expect(r).toMatchObject({ method: "REF_TOKEN", campaignId: "111", adId: "222", ctwaClid: null });
  });

  it("detects Instagram ads (by source_url or REF-IG token)", () => {
    const a = parseFacebookReferral({ type: "text", text: { body: "Hi" }, referral: { source_type: "ad", source_id: "1", source_url: "https://www.instagram.com/p/abc" } });
    expect(a).toMatchObject({ channel: "INSTAGRAM" });
    const b = parseFacebookReferral({ type: "text", text: { body: "[REF-IG-5-6]" } });
    expect(b).toMatchObject({ channel: "INSTAGRAM", campaignId: "5", adId: "6" });
    const c = parseFacebookReferral({ type: "text", text: { body: "Hi" }, referral: { source_type: "ad", source_id: "1", source_url: "https://fb.me/x" } });
    expect(c).toMatchObject({ channel: "FACEBOOK" });
  });

  it("returns null for organic messages and TikTok tokens", () => {
    expect(parseFacebookReferral({ type: "text", text: { body: "hello" } })).toBeNull();
    expect(parseFacebookReferral({ type: "text", text: { body: "[REF-TK-1-2]" } })).toBeNull();
    expect(parseFacebookReferral(null)).toBeNull();
  });
});