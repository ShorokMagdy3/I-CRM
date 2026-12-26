import { describe, it, expect, vi, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  trackingClick: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    update: vi.fn(),
  },
  trackingLink: {
    update: vi.fn(),
  },
  attributionRule: {
    findMany: vi.fn(),
  },
  customerAttribution: {
    upsert: vi.fn(),
    findUnique: vi.fn(),
  },
}));

vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));
vi.mock("../../../socket.js", () => ({ io: { to: vi.fn(() => ({ emit: vi.fn() })) } }));

import {
  encodeInvisibleToken,
  extractInvisibleToken,
  stripInvisibleToken,
  hasInvisibleToken,
  hasTikTokTrackingToken,
  parseTikTokMessage,
  extractTikTokUsername,
  looksLikeAttributedMessage,
  resolveIncomingMessageAttribution,
  invalidateCompanyAttributionRulesCache,
} from "../attribution.service.js";
import { canMicroBatchMessage } from "../../../workers/processors/batchReceiveMessage.js";

describe("attribution.service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateCompanyAttributionRulesCache("comp-1");
    mockPrisma.attributionRule.findMany.mockResolvedValue([]);
    mockPrisma.trackingClick.findUnique.mockResolvedValue(null);
    mockPrisma.trackingClick.findFirst.mockResolvedValue(null);
    mockPrisma.customerAttribution.upsert.mockResolvedValue({});
    mockPrisma.customerAttribution.findUnique.mockResolvedValue(null);
  });

  describe("invisible Zero-Width tracking token", () => {
    it("encodes, detects, extracts, and strips a token cleanly without visible characters", () => {
      const visible = "مرحباً، أود الاستفسار عن العرض";
      const hidden = encodeInvisibleToken("tk9a2b");
      const combined = `${visible}${hidden}`;

      expect(hasInvisibleToken(combined)).toBe(true);
      expect(extractInvisibleToken(combined)).toBe("tk9a2b");
      expect(stripInvisibleToken(combined)).toBe(visible);
      expect(hasInvisibleToken(visible)).toBe(false);
    });
  });

  describe("parseTikTokMessage & extractTikTokUsername", () => {
    it("detects TikTok default Arabic Click-to-WhatsApp message and extracts username", () => {
      const msg =
        "معرّف TikTok: @_user4455304459038_ \n   \n   مرحبًا! صادفتُ إعلانك على TikTok وأود معرفة المزيد.";

      const parsed = parseTikTokMessage(msg);
      expect(parsed).toEqual({
        channel: "TIKTOK",
        campaignId: null,
        adId: null,
        tiktokUsername: "@_user4455304459038_",
        method: "TIKTOK_CTW_DEFAULT",
      });
      expect(looksLikeAttributedMessage(msg)).toBe(true);
      expect(canMicroBatchMessage({ type: "text", text: { body: msg } })).toBe(false);
    });

    it("detects TikTok default English Click-to-WhatsApp message", () => {
      const msg =
        "TikTok ID: @cool_buyer\nHi! I came across your ad on TikTok and would like to know more.";
      const parsed = parseTikTokMessage(msg);
      expect(parsed?.channel).toBe("TIKTOK");
      expect(parsed?.tiktokUsername).toBe("@cool_buyer");
      expect(parsed?.method).toBe("TIKTOK_CTW_DEFAULT");
    });

    it("detects explicit REF-TK-campaign-ad codes", () => {
      const parsed = parseTikTokMessage("مرحبا [REF-TK-9988-7766]");
      expect(parsed).toEqual({
        channel: "TIKTOK",
        campaignId: "9988",
        adId: "7766",
        tiktokUsername: null,
        method: "TIKTOK_REF_CODE",
      });
    });

    it("returns null for regular organic WhatsApp messages", () => {
      expect(parseTikTokMessage("السلام عليكم ممكن تفاصيل الأسعار؟")).toBeNull();
      expect(extractTikTokUsername("السلام عليكم")).toBeNull();
    });
  });

  describe("TikTok hidden tracking ID", () => {
    const token = "\u200B\u200C\u200D\uFEFF".repeat(88);

    it("detects the ad message and reads the username around the token", () => {
      const msg = `م${token}عرّف TikTok\u200F: @buyer.1 \n\nمرحبًا! صادفتُ إعلانك على TikTok`;
      expect(hasTikTokTrackingToken(msg)).toBe(true);
      expect(parseTikTokMessage(msg)?.tiktokUsername).toBe("@buyer.1");
      expect(canMicroBatchMessage({ type: "text", text: { body: msg } })).toBe(false);
    });

    it("detects it when the greeting was customized, and keeps the text intact", async () => {
      const msg = `م${token}رحبا، أريد عرض إسطنبول`;
      const result = await resolveIncomingMessageAttribution({
        companyId: "comp-1",
        customerId: "cust-1",
        isNewCustomer: false,
        rawText: msg,
      });
      expect(result).toMatchObject({ channel: "TIKTOK", isFreshAttribution: true, cleanedText: msg });
    });

    it("ignores joined emoji and our own tracking link token", () => {
      expect(hasTikTokTrackingToken("👨‍👩‍👧‍👦".repeat(40))).toBe(false);
      expect(hasTikTokTrackingToken(`مرحبا${encodeInvisibleToken("abc123")}`)).toBe(false);
    });
  });

  describe("resolveIncomingMessageAttribution", () => {
    it("matches the visible tracking link code and keeps its ttclid", async () => {
      mockPrisma.trackingClick.findUnique.mockResolvedValue({
        id: "click-v",
        companyId: "comp-1",
        ttclid: "ttclid-visible",
        convertedAt: new Date(),
        trackingLink: { id: "link-1", name: "Bio", channel: "TIKTOK" },
      });
      const rawText = "مرحبا [REF-TIKTOK-ab12cd]";
      const result = await resolveIncomingMessageAttribution({
        companyId: "comp-1",
        customerId: "cust-1",
        isNewCustomer: false,
        rawText,
      });
      expect(mockPrisma.trackingClick.findUnique.mock.calls[0]![0].where).toEqual({ clickToken: "ab12cd" });
      expect(result?.ttclid).toBe("ttclid-visible");
      expect(looksLikeAttributedMessage(rawText)).toBe(true);
    });

    it("matches invisible tracking link token deterministically and strips it from cleanedText", async () => {
      const visible = "مرحباً، أريد الاستفسار عن العرض";
      const rawText = `${visible}${encodeInvisibleToken("abc123")}`;

      mockPrisma.trackingClick.findUnique.mockResolvedValue({
        id: "click-1",
        companyId: "comp-1",
        clickToken: "abc123",
        ttclid: "ttclid-xyz",
        utmSource: "tiktok",
        utmCampaign: "camp-utm",
        utmContent: "ad-utm",
        convertedAt: null,
        trackingLink: {
          id: "link-1",
          name: "حملة تيك توك الصيف",
          channel: "TIKTOK",
          campaignId: "camp-1",
          campaignName: "Summer TikTok",
          adId: "ad-1",
        },
      });
      mockPrisma.trackingClick.update.mockResolvedValue({});
      mockPrisma.trackingLink.update.mockResolvedValue({});

      const result = await resolveIncomingMessageAttribution({
        companyId: "comp-1",
        customerId: "cust-1",
        isNewCustomer: true,
        rawText,
      });

      expect(result).toEqual({
        channel: "TIKTOK",
        attributionType: "DETERMINISTIC",
        campaignId: "camp-1",
        campaignName: "Summer TikTok",
        adId: "ad-1",
        ttclid: "ttclid-xyz",
        tiktokUsername: null,
        isFreshAttribution: true,
        cleanedText: visible,
      });
      expect(mockPrisma.trackingClick.update).toHaveBeenCalledTimes(1);
      expect(mockPrisma.trackingLink.update).toHaveBeenCalledTimes(1);
      expect(mockPrisma.customerAttribution.upsert).toHaveBeenCalledTimes(1);
    });

    it("matches company custom AttributionRule with Arabic normalization", async () => {
      mockPrisma.attributionRule.findMany.mockResolvedValue([
        {
          id: "rule-1",
          name: "حملة رمضان تيك توك",
          channel: "TIKTOK",
          matchType: "CONTAINS",
          matchPattern: "أريد الاستفسار عن عرض رمضان",
          campaignId: "ramadan-2026",
          campaignName: "رمضان 2026",
          adId: "ad-9",
          priority: 10,
        },
      ]);

      const result = await resolveIncomingMessageAttribution({
        companyId: "comp-1",
        customerId: "cust-2",
        isNewCustomer: true,
        rawText: "اهلا، اريد الاستفسار عن عرض رمضان لو سمحت",
      });

      expect(result?.channel).toBe("TIKTOK");
      expect(result?.campaignId).toBe("ramadan-2026");
      expect(result?.campaignName).toBe("رمضان 2026");
      expect(result?.attributionType).toBe("DETERMINISTIC");
    });

    it("falls back to probabilistic click matching when new customer deleted pre-filled text", async () => {
      mockPrisma.trackingClick.findFirst.mockResolvedValue({
        id: "click-2",
        companyId: "comp-1",
        clickToken: "xyz999",
        ttclid: "tt-prob",
        utmSource: "tiktok",
        utmCampaign: null,
        utmContent: null,
        convertedAt: null,
        trackingLink: {
          id: "link-2",
          name: "TikTok Bio",
          channel: "TIKTOK",
          campaignId: "bio-1",
          campaignName: "Bio Link",
          adId: null,
        },
      });
      mockPrisma.trackingClick.update.mockResolvedValue({});
      mockPrisma.trackingLink.update.mockResolvedValue({});

      const result = await resolveIncomingMessageAttribution({
        companyId: "comp-1",
        customerId: "cust-3",
        isNewCustomer: true,
        rawText: "سلام عليكم",
      });

      expect(result?.channel).toBe("TIKTOK");
      expect(result?.attributionType).toBe("PROBABILISTIC");
      expect(result?.campaignName).toBe("Bio Link");
    });
  });
});
