import { describe, it, expect, vi, beforeEach } from "vitest";

const mockCustomerFind = vi.hoisted(() => vi.fn());
const mockCompanyFind = vi.hoisted(() => vi.fn());
const mockDealFind = vi.hoisted(() => vi.fn());
const mockSendCapi = vi.hoisted(() => vi.fn().mockResolvedValue({ id: "row", status: "PENDING" }));
const mockEnqueue = vi.hoisted(() => vi.fn().mockResolvedValue({ id: "row", status: "PENDING" }));

vi.mock("../../../lib/prisma.js", () => ({
  prisma: {
    customer: { findUnique: mockCustomerFind },
    company: { findUnique: mockCompanyFind },
    deal: { findUnique: mockDealFind },
  },
}));
vi.mock("../../../env.js", () => ({ default: {} }));
vi.mock("../facebook.events.js", () => ({
  META_GRAPH_BASE_URL: "https://graph.facebook.com/v27.0",
  sendFacebookConversionEvent: mockSendCapi,
  enqueueMetaConversionEvent: mockEnqueue,
}));
vi.mock("../../../api/webhooks/webhook.services.js", () => ({
  extractWhatsAppSenderIdentity: vi.fn(),
  resolveCompanyFromMetadata: vi.fn(),
}));

import { sendPurchaseEvent, sendQualifiedLeadEvent } from "../facebook.attribution.js";

const company = {
  id: "co1",
  metaDatasetId: "ds",
  metaConversionsAccessToken: "tok",
  whatsappBusinessAccountId: "waba",
  metaPageId: "page",
  metaTestEventCode: null,
  instagramAccountId: "igacc",
};

describe("Meta QualifiedLead event (money-free)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCompanyFind.mockResolvedValue(company);
  });

  it("sends QualifiedLead for an Instagram-placement click-to-WhatsApp customer via ctwa_clid, without any money", async () => {
    mockCustomerFind.mockResolvedValue({
      id: "cu1",
      instagramScopedUserId: null,
      attribution: { channel: "INSTAGRAM", ctwaClid: "clid1", attributionType: "DETERMINISTIC", adId: "ad1" },
    });
    await sendQualifiedLeadEvent("cu1", "co1");
    expect(mockSendCapi).toHaveBeenCalledTimes(1);
    const args = mockSendCapi.mock.calls[0]![0];
    expect(args).toMatchObject({
      eventName: "QualifiedLead",
      eventId: "qualified-co1-cu1",
      ctwaClid: "clid1",
      whatsappBusinessAccountId: "waba",
      datasetId: "ds",
    });
    expect(args.customData).toBeUndefined();
  });

  it("uses the same event id on every call so Meta never counts a customer twice", async () => {
    mockCustomerFind.mockResolvedValue({
      id: "cu1",
      instagramScopedUserId: null,
      attribution: { channel: "FACEBOOK", ctwaClid: "clid1", attributionType: "DETERMINISTIC", adId: "ad1" },
    });
    await sendQualifiedLeadEvent("cu1", "co1");
    await sendQualifiedLeadEvent("cu1", "co1");
    expect(mockSendCapi.mock.calls[0]![0].eventId).toBe(mockSendCapi.mock.calls[1]![0].eventId);
  });

  it("skips Meta when the latest attribution is another channel (no double credit)", async () => {
    mockCustomerFind.mockResolvedValue({
      id: "cu1",
      instagramScopedUserId: null,
      attribution: { channel: "TIKTOK", ctwaClid: "stale", attributionType: "DETERMINISTIC", adId: null },
    });
    expect(await sendQualifiedLeadEvent("cu1", "co1")).toBeNull();
    expect(mockSendCapi).not.toHaveBeenCalled();
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it("skips customers with no attribution (organic)", async () => {
    mockCustomerFind.mockResolvedValue({ id: "cu1", instagramScopedUserId: null, attribution: null });
    expect(await sendQualifiedLeadEvent("cu1", "co1")).toBeNull();
    expect(mockSendCapi).not.toHaveBeenCalled();
  });

  it("sends click-to-Instagram-Direct QualifiedLead via ig_sid", async () => {
    mockCustomerFind.mockResolvedValue({
      id: "cu1",
      instagramScopedUserId: "igsid1",
      attribution: { channel: "INSTAGRAM", ctwaClid: null, attributionType: "DETERMINISTIC", adId: "ad9" },
    });
    await sendQualifiedLeadEvent("cu1", "co1");
    const args = mockEnqueue.mock.calls[0]![0];
    expect(args).toMatchObject({ channel: "instagram", eventName: "QualifiedLead", ids: { igSid: "igsid1" } });
    expect(args.customData).toBeUndefined();
  });

  it("does not send IG events for organic (unattributed) Instagram customers", async () => {
    mockCustomerFind.mockResolvedValue({
      id: "cu1",
      instagramScopedUserId: "igsid1",
      attribution: { channel: "INSTAGRAM", ctwaClid: null, attributionType: "UNATTRIBUTED", adId: null },
    });
    expect(await sendQualifiedLeadEvent("cu1", "co1")).toBeNull();
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it("sends Purchase once per won deal with the fixed value, never reading the real price", async () => {
    mockDealFind.mockResolvedValue({ id: "d1", companyId: "co1", customerId: "cu1" });
    mockCustomerFind.mockResolvedValue({
      id: "cu1",
      instagramScopedUserId: null,
      attribution: { channel: "INSTAGRAM", ctwaClid: "clid1", attributionType: "DETERMINISTIC", adId: "ad1" },
    });
    await sendPurchaseEvent("d1");
    expect(mockDealFind).toHaveBeenCalledWith(
      expect.objectContaining({ select: { id: true, companyId: true, customerId: true } }),
    );
    expect(mockSendCapi).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: "Purchase",
        eventId: "purchase-d1",
        ctwaClid: "clid1",
        customData: { value: 1, currency: "USD" },
      }),
    );
  });

  it("does not send Purchase for a won deal whose customer did not come from a Meta ad", async () => {
    mockDealFind.mockResolvedValue({ id: "d2", companyId: "co1", customerId: "cu2" });
    mockCustomerFind.mockResolvedValue({ id: "cu2", instagramScopedUserId: null, attribution: null });
    expect(await sendPurchaseEvent("d2")).toBeNull();
    expect(mockSendCapi).not.toHaveBeenCalled();
    expect(mockEnqueue).not.toHaveBeenCalled();
  });
});
