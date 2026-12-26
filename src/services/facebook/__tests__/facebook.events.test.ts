import { beforeEach, describe, expect, it, vi } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  metaConversionEvent: {
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
  },
}));
const mockAddMetaEventJob = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));
vi.mock("../../../env.js", () => ({
  default: { NODE_ENV: "test", FACEBOOK_TEST_EVENT_CODE: undefined },
}));
vi.mock("../../../queues/meta.queue.js", () => ({
  addMetaEventJob: mockAddMetaEventJob,
}));

import {
  enqueueMetaConversionEvent,
  hashMetaPhone,
  META_MAX_EVENT_AGE_MS,
  sendInstagramLeadEvent,
} from "../facebook.events.js";

const eventTime = new Date("2026-12-17T09:00:00.000Z");

const company = {
  metaDatasetId: "ds-1",
  metaConversionsAccessToken: "tok-1",
  whatsappBusinessAccountId: "waba-1",
  instagramAccountId: "ig-acc-1",
  metaPageId: "page-1",
  metaTestEventCode: null,
};

describe("Meta CAPI business messaging events", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockPrisma.metaConversionEvent.findUnique.mockReset().mockResolvedValue(null);
    mockPrisma.metaConversionEvent.create
      .mockReset()
      .mockResolvedValue({ id: "row-1", status: "PENDING" });
    mockPrisma.metaConversionEvent.update
      .mockReset()
      .mockResolvedValue({ id: "row-1", status: "PENDING" });
    mockAddMetaEventJob.mockReset().mockResolvedValue(undefined);
  });

  it("sends the exact WhatsApp CTWA payload from the docs (ctwa_clid not hashed)", async () => {
    await enqueueMetaConversionEvent({
      companyId: "comp-1",
      customerId: "cust-1",
      channel: "whatsapp",
      eventName: "LeadSubmitted",
      eventId: "lead-comp-1-wamid.1",
      eventTime,
      company,
      ids: { ctwaClid: "ARAkLkA8rml" },
      customData: { value: 123, currency: "USD" },
    });

    const payload = mockPrisma.metaConversionEvent.create.mock.calls[0]![0]!.data.payload;
    expect(payload.event).toEqual({
      event_name: "LeadSubmitted",
      event_time: Math.floor(eventTime.getTime() / 1000),
      event_id: "lead-comp-1-wamid.1",
      action_source: "business_messaging",
      messaging_channel: "whatsapp",
      user_data: {
        whatsapp_business_account_id: "waba-1",
        ctwa_clid: "ARAkLkA8rml",
      },
      custom_data: { value: 123, currency: "USD" },
    });
    // ctwa_clid لازم يتبعت زي ما هو، مش SHA-256
    expect(payload.event.user_data.ctwa_clid).toHaveLength(11);
    expect(mockAddMetaEventJob).toHaveBeenCalledWith({
      eventRowId: "row-1",
      eventId: "lead-comp-1-wamid.1",
    });
  });

  it("sends the Instagram Direct payload with ig_sid + instagram_business_account_id", async () => {
    await sendInstagramLeadEvent({
      companyId: "comp-1",
      customerId: "cust-1",
      igSid: "igsid-99",
      mid: "ig-mid-1",
      eventTime,
      company,
    });

    const payload = mockPrisma.metaConversionEvent.create.mock.calls[0]![0]!.data.payload;
    expect(payload.event).toEqual({
      event_name: "LeadSubmitted",
      event_time: Math.floor(eventTime.getTime() / 1000),
      event_id: "ig-lead-comp-1-ig-mid-1",
      action_source: "business_messaging",
      messaging_channel: "instagram",
      user_data: {
        instagram_business_account_id: "ig-acc-1",
        ig_sid: "igsid-99",
      },
    });
    expect(mockAddMetaEventJob).toHaveBeenCalledTimes(1);
  });

  it("skips and names the missing field when the company config is incomplete", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await enqueueMetaConversionEvent({
      companyId: "comp-1",
      channel: "whatsapp",
      eventName: "LeadSubmitted",
      eventId: "lead-missing-config",
      eventTime,
      company: { metaDatasetId: "ds-1" },
      ids: { ctwaClid: "CLID" },
    });

    expect(result).toBeNull();
    expect(mockPrisma.metaConversionEvent.create).not.toHaveBeenCalled();
    expect(mockAddMetaEventJob).not.toHaveBeenCalled();
    const logged = warn.mock.calls.map((c) => String(c[0])).join(" | ");
    expect(logged).toContain("metaConversionsAccessToken");
    expect(logged).toContain("whatsappBusinessAccountId");
  });

  it("skips a WhatsApp event without ctwa_clid when metaPageId is missing (Meta requires page_id)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await enqueueMetaConversionEvent({
      companyId: "comp-1",
      channel: "whatsapp",
      eventName: "LeadSubmitted",
      eventId: "lead-no-page",
      eventTime,
      company: { ...company, metaPageId: null },
      ids: { customerPhone: "+20 100 123 4567" },
    });

    expect(result).toBeNull();
    expect(mockPrisma.metaConversionEvent.create).not.toHaveBeenCalled();
    expect(mockAddMetaEventJob).not.toHaveBeenCalled();
    expect(warn.mock.calls.map((c) => String(c[0])).join(" | ")).toContain("metaPageId");
  });

  it("sends page_id + WABA + hashed phone when there is no ctwa_clid", async () => {
    await enqueueMetaConversionEvent({
      companyId: "comp-1",
      channel: "whatsapp",
      eventName: "LeadSubmitted",
      eventId: "lead-with-page",
      eventTime,
      company,
      ids: { customerPhone: "+20 100 123 4567" },
    });

    const userData = mockPrisma.metaConversionEvent.create.mock.calls[0]![0].data.payload.event.user_data;
    expect(userData).toEqual({
      page_id: "page-1",
      whatsapp_business_account_id: "waba-1",
      ph: [hashMetaPhone("+20 100 123 4567")],
    });
    expect(mockAddMetaEventJob).toHaveBeenCalledTimes(1);
  });

  it("skips an event older than 7 days instead of sending it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const tooOld = new Date(Date.now() - META_MAX_EVENT_AGE_MS - 60_000);

    const result = await enqueueMetaConversionEvent({
      companyId: "comp-1",
      channel: "whatsapp",
      eventName: "LeadSubmitted",
      eventId: "lead-too-old",
      eventTime: tooOld,
      company,
      ids: { ctwaClid: "CLID" },
    });

    expect(result).toBeNull();
    expect(mockPrisma.metaConversionEvent.create).not.toHaveBeenCalled();
    expect(mockAddMetaEventJob).not.toHaveBeenCalled();
    expect(warn.mock.calls.map((c) => String(c[0])).join(" | ")).toContain("older than 7 days");
  });

  it("holds a Purchase without value/currency as PENDING instead of sending it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await enqueueMetaConversionEvent({
      companyId: "comp-1",
      channel: "whatsapp",
      eventName: "Purchase",
      eventId: "purchase-deal-1",
      eventTime,
      company,
      ids: { ctwaClid: "CLID" },
    });

    expect(result).toEqual({ id: "row-1", status: "PENDING" });
    expect(mockPrisma.metaConversionEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "PENDING",
          errorMessage: expect.stringContaining("value"),
        }),
      }),
    );
    expect(mockAddMetaEventJob).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });

  it("hashes phones with SHA-256 after stripping non-digits", () => {
    const hashed = hashMetaPhone("+20 100 603 6461");
    expect(hashed).toHaveLength(64);
    expect(hashed).toBe(hashMetaPhone("201006036461"));
  });
});
