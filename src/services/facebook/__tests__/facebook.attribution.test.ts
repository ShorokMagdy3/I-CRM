import { describe, it, expect, vi, beforeEach } from "vitest";

const mockUpsert = vi.hoisted(() => vi.fn());
const mockFindUnique = vi.hoisted(() => vi.fn());
const mockSendCapi = vi.hoisted(() => vi.fn().mockResolvedValue(null));

vi.mock("../../../lib/prisma.js", () => ({
  prisma: {
    customer: { findUnique: mockFindUnique },
    customerAttribution: { upsert: mockUpsert },
  },
}));
vi.mock("../../../env.js", () => ({ default: {} }));
vi.mock("../../../utils/normalizePhone.js", () => ({ normalizePhoneNumber: (p: string) => p }));
vi.mock("../../../utils/s3.js", () => ({ metaUrlToS3: vi.fn(), uploadToS3: vi.fn() }));
vi.mock("../facebook.events.js", () => ({
  META_GRAPH_BASE_URL: "https://graph.facebook.com/v27.0",
  sendFacebookConversionEvent: mockSendCapi,
}));
vi.mock("../../../api/webhooks/webhook.services.js", () => ({
  extractWhatsAppSenderIdentity: vi.fn(() => ({
    phone: "201000000000",
    whatsappUserId: null,
    senderIdentifier: "201000000000",
  })),
  resolveCompanyFromMetadata: vi.fn(),
}));
vi.mock("../../../socket.js", () => ({ io: { to: vi.fn(() => ({ emit: vi.fn() })) } }));
vi.mock("../../../api/requests/request.services.js", () => ({
  pickAgentAtomicallyForNewCustomer: vi.fn(),
}));
vi.mock("../../../api/whatsapp/whats.servises.js", () => ({
  computeChatWindowStatus: vi.fn(),
}));
vi.mock("../../welcome-message.service.js", () => ({
  sendWelcomeMessageIfEnabled: vi.fn(),
}));

import { handleFacebookAttribution } from "../facebook.attribution.js";
import { canMicroBatchMessage } from "../../../workers/processors/batchReceiveMessage.js";

describe("handleFacebookAttribution with pre-resolved context", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUpsert.mockResolvedValue({});
  });

  it("attributes REF-FB prefilled token using provided customer/company without extra DB lookup", async () => {
    const result = await handleFacebookAttribution(
      {
        id: "wamid.1",
        type: "text",
        text: { body: "مرحباً [REF-FB-12345-67890]" },
      },
      {
        customer: { id: "cust-1" },
        company: { id: "comp-1" },
      },
    );

    expect(mockFindUnique).not.toHaveBeenCalled();
    expect(mockUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { customerId: "cust-1" },
        create: expect.objectContaining({
          customerId: "cust-1",
          channel: "FACEBOOK",
          campaignId: "12345",
          adId: "67890",
        }),
      }),
    );
    expect(result).toMatchObject({
      channel: "FACEBOOK",
      method: "REF_TOKEN",
      campaignId: "12345",
      adId: "67890",
    });
  });

  it("attributes REF-IG prefilled token as INSTAGRAM", async () => {
    const result = await handleFacebookAttribution(
      {
        id: "wamid.2",
        type: "text",
        text: { body: "Hello IG_999-888" },
      },
      {
        customer: { id: "cust-2" },
        company: { id: "comp-1" },
      },
    );

    expect(result).toMatchObject({
      channel: "INSTAGRAM",
      method: "REF_TOKEN",
      campaignId: "999",
      adId: "888",
    });
  });

  it("attributes CTWA referral and fires CAPI LeadSubmitted event", async () => {
    const result = await handleFacebookAttribution(
      {
        id: "wamid.3",
        type: "text",
        text: { body: "Hi" },
        referral: {
          source_type: "ad",
          source_id: "55555",
          ctwa_clid: "CLID_ABC",
          source_url: "https://www.instagram.com/p/xyz",
          headline: "Offer",
        },
      },
      {
        customer: { id: "cust-3" },
        company: {
          id: "comp-1",
          metaDatasetId: "ds-1",
          metaConversionsAccessToken: "tok-1",
          whatsappBusinessAccountId: "waba-1",
        },
      },
    );

    expect(mockFindUnique).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      channel: "INSTAGRAM",
      method: "CTWA_REFERRAL",
      adId: "55555",
      ctwaClid: "CLID_ABC",
    });
    expect(mockSendCapi).toHaveBeenCalledWith(
      expect.objectContaining({
        waMessageId: "wamid.3",
        ctwaClid: "CLID_ABC",
        eventName: "LeadSubmitted",
      }),
    );
  });
});

describe("canMicroBatchMessage", () => {
  it("excludes Facebook, Instagram, and TikTok referral messages from micro-batching", () => {
    expect(canMicroBatchMessage({ type: "text", text: { body: "Hello [REF-FB-11-22]" } })).toBe(false);
    expect(canMicroBatchMessage({ type: "text", text: { body: "Hello [REF-IG-11-22]" } })).toBe(false);
    expect(canMicroBatchMessage({ type: "text", text: { body: "FB_11-22" } })).toBe(false);
    expect(canMicroBatchMessage({ type: "text", text: { body: "IG_11-22" } })).toBe(false);
    expect(canMicroBatchMessage({ type: "text", text: { body: "[REF-TK-11-22]" } })).toBe(false);
    expect(canMicroBatchMessage({ type: "text", text: { body: "Hi" }, referral: { source_id: "1" } })).toBe(false);
  });

  it("allows normal organic text messages to be micro-batched", () => {
    expect(canMicroBatchMessage({ type: "text", text: { body: "مرحباً، أريد الاستفسار" } })).toBe(true);
  });
});
