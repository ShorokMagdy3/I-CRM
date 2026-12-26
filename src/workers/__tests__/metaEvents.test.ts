import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  post: vi.fn(),
  prisma: {
    metaConversionEvent: { findUnique: vi.fn(), update: vi.fn() },
    company: { findUnique: vi.fn(), update: vi.fn() },
  },
}));
vi.mock("axios", () => ({ default: { post: mocks.post } }));
vi.mock("../../lib/prisma.js", () => ({ prisma: mocks.prisma }));
vi.mock("../../env.js", () => ({ default: {} }));

import { metaEventProcessor } from "../processors/metaEvents.js";
import { META_GRAPH_BASE_URL } from "../../services/facebook/facebook.events.js";

const job = { eventRowId: "row-1", eventId: "ig-lead-comp-1-mid" };
const first = { attempt: 1, maxAttempts: 3 };
const event = {
  event_name: "LeadSubmitted",
  event_time: 1,
  event_id: "ig-lead-comp-1-mid",
  action_source: "business_messaging",
  messaging_channel: "instagram",
  user_data: { instagram_business_account_id: "ig-acc", ig_sid: "igsid-1" },
};
const rowUpdate = () => mocks.prisma.metaConversionEvent.update.mock.calls[0]![0].data;

describe("metaEventProcessor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.prisma.metaConversionEvent.findUnique.mockResolvedValue({
      id: "row-1",
      eventId: job.eventId,
      eventName: "LeadSubmitted",
      companyId: "comp-1",
      status: "PENDING",
      payload: { event, datasetId: "stale-dataset", testEventCode: "TEST123", partnerAgent: "agent" },
    });
    mocks.prisma.company.findUnique.mockResolvedValue({
      id: "comp-1",
      metaDatasetId: "dataset-123",
      metaConversionsAccessToken: "company-capi-token",
    });
  });

  it("loads datasetId + accessToken from the company row and posts to /{dataset_id}/events", async () => {
    mocks.post.mockResolvedValue({ status: 200, data: { events_received: 1 } });

    await metaEventProcessor(job, first);

    expect(mocks.prisma.company.findUnique).toHaveBeenCalledWith({
      where: { id: "comp-1" },
      select: { id: true, metaDatasetId: true, metaConversionsAccessToken: true },
    });
    const [url, body, config] = mocks.post.mock.calls[0]!;
    expect(url).toBe(`${META_GRAPH_BASE_URL}/dataset-123/events`);
    expect(config.params).toEqual({ access_token: "company-capi-token" });
    expect(body).toEqual({ data: [event], test_event_code: "TEST123", partner_agent: "agent" });
    expect(rowUpdate().status).toBe("SENT");
    expect(mocks.prisma.company.update.mock.calls[0]![0].data.metaLastError).toBeNull();
  });

  it.each([
    ["metaDatasetId", { metaDatasetId: null, metaConversionsAccessToken: "tok" }],
    ["metaConversionsAccessToken", { metaDatasetId: "ds", metaConversionsAccessToken: null }],
  ])("does not call Meta when %s is missing", async (_name, cfg) => {
    mocks.prisma.company.findUnique.mockResolvedValue({ id: "comp-1", ...cfg });

    await expect(metaEventProcessor(job, first)).rejects.toThrow(/Meta config missing/);
    expect(mocks.post).not.toHaveBeenCalled();
    expect(rowUpdate().status).toBe("PENDING");
  });

  it("marks the row FAILED on the last attempt when Meta rejects the token", async () => {
    mocks.post.mockResolvedValue({
      status: 400,
      data: { error: { message: "Invalid OAuth access token.", code: 190 } },
    });

    await expect(metaEventProcessor(job, { attempt: 3, maxAttempts: 3 })).rejects.toThrow(/HTTP 400/);
    expect(rowUpdate()).toMatchObject({ status: "FAILED", lastResponseCode: 400 });
    expect(mocks.prisma.company.update.mock.calls[0]![0].data.metaLastError).toMatch(/Invalid OAuth/);
  });
});
