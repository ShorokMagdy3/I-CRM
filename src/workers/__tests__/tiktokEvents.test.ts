import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  post: vi.fn(),
  prisma: {
    tikTokConversionEvent: { findUnique: vi.fn(), update: vi.fn() },
    customer: { findUnique: vi.fn() },
    company: { update: vi.fn() },
  },
}));
vi.mock("axios", () => ({ default: { post: mocks.post } }));
vi.mock("../../lib/prisma.js", () => ({ prisma: mocks.prisma }));
vi.mock("../../env.js", () => ({ default: {} }));

import { tiktokEventProcessor } from "../processors/tiktokEvents.js";

const job = { eventRowId: "row-1", eventId: "tk_1" };
const first = { attempt: 1, maxAttempts: 3 };
const payload = { event_source: "business_messaging", data: [{ event_time: 1 }] };
const rowStatus = () => mocks.prisma.tikTokConversionEvent.update.mock.calls[0]![0].data.status;

describe("tiktokEventProcessor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.prisma.tikTokConversionEvent.findUnique.mockResolvedValue({
      id: "row-1", eventId: "tk_1", eventName: "Contact", customerId: "cust-1", status: "PENDING", payload,
    });
    mocks.prisma.customer.findUnique.mockResolvedValue({
      company: { id: "comp-1", tiktokAccessToken: "company-token", tiktokEventSetId: "ctm", tiktokSyncStatus: "ACTIVE" },
    });
  });

  it("sends the stored payload with the company's token and marks it SENT", async () => {
    mocks.post.mockResolvedValue({ data: { code: 0, request_id: "r" } });
    await tiktokEventProcessor(job, first);
    expect(mocks.post.mock.calls[0]![1]).toEqual(payload);
    expect(mocks.post.mock.calls[0]![2].headers["Access-Token"]).toBe("company-token");
    expect(rowStatus()).toBe("SENT");
  });

  it("keeps the row PENDING on a temporary error, then FAILED on the last attempt", async () => {
    mocks.post.mockResolvedValue({ data: { code: 50000, message: "busy" } });
    await expect(tiktokEventProcessor(job, first)).rejects.toThrow("50000");
    expect(rowStatus()).toBe("PENDING");
    expect(mocks.prisma.company.update).not.toHaveBeenCalled();

    mocks.prisma.tikTokConversionEvent.update.mockClear();
    await expect(tiktokEventProcessor(job, { attempt: 3, maxAttempts: 3 })).rejects.toThrow();
    expect(rowStatus()).toBe("FAILED");
  });

  it("fails immediately on a permission error and shows it on the company", async () => {
    mocks.post.mockResolvedValue({ data: { code: 40001, message: "No permission" } });
    await expect(tiktokEventProcessor(job, first)).rejects.toMatchObject({ retryable: false });
    expect(rowStatus()).toBe("FAILED");
    expect(mocks.prisma.company.update.mock.calls[0]![0].data.tiktokSyncError).toContain("No permission");
  });

  it("does not send for a disconnected company or an already sent row", async () => {
    mocks.prisma.customer.findUnique.mockResolvedValueOnce({
      company: { id: "comp-1", tiktokEventSetId: null, tiktokSyncStatus: "DISCONNECTED" },
    });
    await expect(tiktokEventProcessor(job, first)).rejects.toMatchObject({ retryable: false });
    mocks.prisma.tikTokConversionEvent.findUnique.mockResolvedValueOnce({ status: "SENT" });
    await expect(tiktokEventProcessor(job, first)).resolves.toBeNull();
    expect(mocks.post).not.toHaveBeenCalled();
  });
});
