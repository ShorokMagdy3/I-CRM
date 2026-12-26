import crypto from "crypto";
import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  axios: { post: vi.fn() },
  prisma: {
    tikTokConversionEvent: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
  },
  env: {
    NODE_ENV: "test",
    TIKTOK_ACCESS_TOKEN: "global-env-token",
    TIKTOK_EVENTS_ACCESS_TOKEN: "global-events-token",
    TIKTOK_PIXEL_ID: "env-pixel-id",
    TIKTOK_TEST_EVENT_CODE: undefined as string | undefined,
  },
  addTikTokEventJob: vi.fn(),
  tiktokEventProcessor: vi.fn(),
}));

vi.mock("axios", () => ({ default: mocks.axios }));
vi.mock("../../../lib/prisma.js", () => ({ prisma: mocks.prisma }));
vi.mock("../../../env.js", () => ({ default: mocks.env }));
vi.mock("../../../queues/tiktok.queue.js", () => ({ addTikTokEventJob: mocks.addTikTokEventJob }));
vi.mock("../../../workers/processors/tiktokEvents.js", () => ({
  tiktokEventProcessor: mocks.tiktokEventProcessor,
}));

import {
  hashPhoneSha256,
  normalizeE164PhoneForTikTok,
  postTikTokEvent,
  reportTikTokConversation,
  resolveTikTokEventTarget,
  sendTikTokConversionEvent,
} from "../tiktok.events.js";

const events = mocks.prisma.tikTokConversionEvent;
const adText = (seed: string) => `م${seed.repeat(120)}عرّف TikTok: @buyer مرحبا`;
const adMessage = {
  phone: "966501234567",
  eventId: "tk_wamid_1",
  messageId: "wamid_1",
  imAccountId: "+966920035823",
  messageText: adText("\u200B\u200C\uFEFF"),
  eventTime: new Date("2026-12-19T10:00:00Z"),
  eventSourceId: "ctm-set",
  accessToken: "secret-oauth-token",
  customerId: "cust-1",
};

describe("TikTok Events API Service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.env.NODE_ENV = "test";
    mocks.env.TIKTOK_TEST_EVENT_CODE = undefined;
    events.findFirst.mockResolvedValue(null);
    events.findUnique.mockResolvedValue(null);
    events.create.mockResolvedValue({ id: "row-1" });
    events.update.mockResolvedValue({ id: "row-1" });
    mocks.addTikTokEventJob.mockResolvedValue(undefined);
  });

  it("hashes phones as E.164 with a leading '+'", () => {
    expect(normalizeE164PhoneForTikTok("+966 50 123-4567")).toBe("+966501234567");
    expect(normalizeE164PhoneForTikTok("   ")).toBeNull();
    const expected = crypto.createHash("sha256").update("+966501234567").digest("hex");
    expect(hashPhoneSha256("966501234567")).toBe(expected);
  });

  it("stores the ad message untouched as PENDING and queues it without the token", async () => {
    await sendTikTokConversionEvent(adMessage);

    const data = events.create.mock.calls[0]![0].data;
    expect(data).toMatchObject({ status: "PENDING", eventId: "tk_wamid_1", customerId: "cust-1" });
    expect(data.payload).toMatchObject({
      event_source: "business_messaging",
      event_source_id: "ctm-set",
      messaging_channel: "WhatsApp",
    });
    const event = data.payload.data[0];
    expect(event.event_time).toBe(Date.parse("2026-12-19T10:00:00Z") / 1000);
    expect(event.message_id).toBe("wamid_1");
    expect(event.user.wa_id).toBe("966501234567");
    expect(event.properties.im_account_id).toBe("966920035823");
    expect(event.properties.message_text).toBe(adMessage.messageText);

    expect(mocks.addTikTokEventJob).toHaveBeenCalledWith({ eventRowId: "row-1", eventId: "tk_wamid_1" });
    expect(JSON.stringify([data, mocks.addTikTokEventJob.mock.calls])).not.toContain("secret-oauth-token");
    expect(mocks.axios.post).not.toHaveBeenCalled();
  });

  it("treats only the same ad text as a duplicate, whatever its age", async () => {
    await sendTikTokConversionEvent(adMessage);
    const where = events.findFirst.mock.calls[0]![0].where;
    expect(where.payload).toEqual({
      path: ["data", "0", "properties", "message_text"],
      equals: adMessage.messageText,
    });
    expect(where.createdAt).toBeUndefined();
  });

  it("sends a second ad click on the same day but skips a repeated one", async () => {
    events.findFirst.mockImplementation(async ({ where }: any) =>
      where.payload?.equals === adMessage.messageText ? { id: "sent" } : null,
    );
    expect(await sendTikTokConversionEvent(adMessage)).toBeNull();
    const second = await sendTikTokConversionEvent({
      ...adMessage,
      eventId: "tk_wamid_2",
      messageText: adText("\u200C\u200B\uFEFF"),
    });
    expect(second).toEqual({ eventRowId: "row-1", eventId: "tk_wamid_2" });
    expect(events.create).toHaveBeenCalledTimes(1);
  });

  it("limits greetings without a tracking ID to one per 24 hours", async () => {
    await sendTikTokConversionEvent({ ...adMessage, messageText: "صادفت إعلانك على TikTok" });
    const where = events.findFirst.mock.calls[0]![0].where;
    expect(where.payload).toBeUndefined();
    expect(where.createdAt.gte).toBeInstanceOf(Date);
  });

  it("does not resend an event ID that is already sent, but requeues a failed one", async () => {
    events.findUnique.mockResolvedValueOnce({ id: "row-9", status: "SENT" });
    expect(await sendTikTokConversionEvent(adMessage)).toBeNull();
    expect(mocks.addTikTokEventJob).not.toHaveBeenCalled();

    events.findUnique.mockResolvedValueOnce({ id: "row-9", status: "FAILED" });
    await sendTikTokConversionEvent(adMessage);
    expect(events.update).toHaveBeenCalledTimes(1);
    expect(mocks.addTikTokEventJob).toHaveBeenCalledTimes(1);
  });

  it("ignores TIKTOK_TEST_EVENT_CODE in production only", async () => {
    mocks.env.TIKTOK_TEST_EVENT_CODE = "TEST123";
    await sendTikTokConversionEvent(adMessage);
    expect(events.create.mock.calls[0]![0].data.payload.test_event_code).toBe("TEST123");

    mocks.env.NODE_ENV = "production";
    await sendTikTokConversionEvent(adMessage);
    expect(events.create.mock.calls[1]![0].data.payload).not.toHaveProperty("test_event_code");
  });

  it("sends directly once when the queue rejects", async () => {
    mocks.addTikTokEventJob.mockRejectedValueOnce(new Error("redis down"));
    await sendTikTokConversionEvent(adMessage);
    expect(mocks.tiktokEventProcessor).toHaveBeenCalledWith(
      { eventRowId: "row-1", eventId: "tk_wamid_1" },
      { attempt: 1, maxAttempts: 1 },
    );
  });

  it("sends directly when the queue hangs", async () => {
    vi.useFakeTimers();
    try {
      mocks.addTikTokEventJob.mockReturnValueOnce(new Promise(() => {}));
      const pending = sendTikTokConversionEvent(adMessage);
      await vi.advanceTimersByTimeAsync(5000);
      await pending;
      expect(mocks.tiktokEventProcessor).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("reportTikTokConversation", () => {
    const trial = { ...adMessage, eventSourceId: "7718356201024634887" };
    const created = () => events.create.mock.calls.map((c) => c[0].data);

    it("reports only Contact outside the trial event set", async () => {
      await reportTikTokConversation(adMessage);
      expect(created().map((d) => [d.eventName, d.eventId])).toEqual([["Contact", "tk_wamid_1"]]);
      expect(created()[0].payload.data[0].properties).not.toHaveProperty("message_direction");
    });

    it("reports every trial name once, with the same ad text and its own event ID", async () => {
      await reportTikTokConversation(trial);
      expect(created().map((d) => d.eventName).sort()).toEqual([
        "Contact", "Conversation", "ConversationStarted", "InstantMessage",
        "Message", "MessageReceived", "StartConversation",
      ]);
      expect(new Set(created().map((d) => d.eventId)).size).toBe(7);
      for (const d of created()) {
        expect(d.payload.data[0].event).toBe(d.eventName);
        expect(d.payload.data[0].properties.message_text).toBe(adMessage.messageText);
        expect(d.payload.data[0].properties.message_direction).toBe("incoming");
      }
      expect(mocks.addTikTokEventJob).toHaveBeenCalledTimes(7);
    });

    it("deduplicates each name separately", async () => {
      events.findFirst.mockImplementation(async ({ where }: any) =>
        where.eventName === "Contact" ? { id: "sent" } : null,
      );
      await reportTikTokConversation(trial);
      expect(created().map((d) => d.eventName)).not.toContain("Contact");
      expect(created()).toHaveLength(6);
    });

    it("keeps reporting the other names when one fails, and never rejects", async () => {
      events.create.mockRejectedValueOnce(new Error("db down"));
      await expect(reportTikTokConversation(trial)).resolves.toBeUndefined();
      expect(mocks.addTikTokEventJob).toHaveBeenCalledTimes(6);
    });
  });

  describe("postTikTokEvent", () => {
    it("uses v2.0 for messaging events and v1.3 for the rest", async () => {
      mocks.axios.post.mockResolvedValue({ data: { code: 0 } });
      await postTikTokEvent({ event_source: "business_messaging" }, "t");
      await postTikTokEvent({ event_source: "offline" }, "t");
      expect(mocks.axios.post.mock.calls[0]![0]).toContain("/v2.0/event/track/");
      expect(mocks.axios.post.mock.calls[1]![0]).toContain("/v1.3/event/track/");
      expect(mocks.axios.post.mock.calls[0]![2].headers["Access-Token"]).toBe("t");
    });

    it.each([
      [40001, false],
      [40002, false],
      [40100, true],
      [50000, true],
    ])("HTTP 200 with code %i has retryable=%s", async (code, retryable) => {
      mocks.axios.post.mockResolvedValueOnce({ data: { code, message: "x" } });
      await expect(postTikTokEvent({}, "t")).rejects.toMatchObject({ retryable });
    });

    it.each([
      [undefined, true],
      [429, true],
      [503, true],
      [400, false],
    ])("HTTP status %s has retryable=%s", async (status, retryable) => {
      mocks.axios.post.mockRejectedValueOnce(
        Object.assign(new Error("fail"), status ? { response: { status, data: {} } } : {}),
      );
      await expect(postTikTokEvent({}, "t")).rejects.toMatchObject({ retryable });
    });
  });

  it("resolves the message event set first, then offline, and nothing when disconnected", () => {
    const company = { tiktokEventSetId: "ctm", tiktokOfflineEventSetId: "off", tiktokAccessToken: "t" };
    expect(resolveTikTokEventTarget(company)).toMatchObject({
      eventSourceId: "ctm",
      eventSource: "business_messaging",
    });
    expect(resolveTikTokEventTarget({ ...company, tiktokEventSetId: null })).toMatchObject({
      eventSourceId: "off",
      eventSource: "offline",
    });
    expect(resolveTikTokEventTarget({ ...company, tiktokSyncStatus: "DISCONNECTED" })).toBeNull();
  });
});
