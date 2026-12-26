import { describe, it, expect, vi } from "vitest";

vi.mock("bullmq", () => ({
  Worker: vi.fn(),
  UnrecoverableError: class UnrecoverableError extends Error {},
}));
vi.mock("../../lib/redis.js", () => ({ connection: {}, queuePrefix: "bull-test" }));
vi.mock("../../socket.js", () => ({ io: { to: vi.fn().mockReturnThis(), emit: vi.fn() } }));
vi.mock("../processors/sendMessage.js", () => ({ sendMessageProcessor: vi.fn() }));
vi.mock("../processors/receiveMessage.js", () => ({ receiveMessageProcessor: vi.fn() }));

import { UnrecoverableError } from "bullmq";
import { AppError } from "../../utils/appError.js";
import {
  incomingSerialKey,
  runSerializedByChat,
  shouldSerializeSendJob,
  toSendJobError,
} from "../message.worker.js";

describe("runSerializedByChat — FIFO outgoing message ordering", () => {
  it("executes messages for the same chat strictly in FIFO order even when the first is slower", async () => {
    const order: string[] = [];

    const p1 = runSerializedByChat("chat-1", async () => {
      order.push("start-1");
      await new Promise((r) => setTimeout(r, 40));
      order.push("end-1");
      return 1;
    });

    const p2 = runSerializedByChat("chat-1", async () => {
      order.push("start-2");
      await new Promise((r) => setTimeout(r, 5));
      order.push("end-2");
      return 2;
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect([r1, r2]).toEqual([1, 2]);
    expect(order).toEqual(["start-1", "end-1", "start-2", "end-2"]);
  });

  it("does not stall the queue if an earlier message throws", async () => {
    const p1 = runSerializedByChat("chat-err", async () => {
      throw new Error("network error");
    });
    const p2 = runSerializedByChat("chat-err", async () => "ok");

    await expect(p1).rejects.toThrow("network error");
    await expect(p2).resolves.toBe("ok");
  });

  it("allows different chats to run in parallel without blocking each other", async () => {
    const order: string[] = [];

    const pA = runSerializedByChat("chat-A", async () => {
      order.push("start-A");
      await new Promise((r) => setTimeout(r, 40));
      order.push("end-A");
    });

    const pB = runSerializedByChat("chat-B", async () => {
      order.push("start-B");
      await new Promise((r) => setTimeout(r, 5));
      order.push("end-B");
    });

    await Promise.all([pA, pB]);
    expect(order.indexOf("end-B")).toBeLessThan(order.indexOf("end-A"));
  });

  it("serializes text/template/location messages but does NOT block on heavy media uploads", () => {
    expect(shouldSerializeSendJob({ chatId: "c1", type: "text" })).toBe(true);
    expect(shouldSerializeSendJob({ chatId: "c1", type: "template" })).toBe(true);
    expect(shouldSerializeSendJob({ chatId: "c1", type: "image", files: [{}] })).toBe(false);
    expect(shouldSerializeSendJob({ chatId: "c1", type: "video" })).toBe(false);
    expect(shouldSerializeSendJob({ chatId: "c1", type: "audio" })).toBe(false);
    expect(shouldSerializeSendJob({ chatId: "c1", type: "document" })).toBe(false);
  });
});

describe("incomingSerialKey — per-customer ordering of incoming messages", () => {
  it("groups by business number + sender", () => {
    const a = incomingSerialKey({ from: "201000000000", metadata: { phone_number_id: "P1" } });
    const b = incomingSerialKey({ from: "201000000000", metadata: { phone_number_id: "P1" } });
    const otherNumber = incomingSerialKey({ from: "201000000000", metadata: { phone_number_id: "P2" } });
    expect(a).toBe(b);
    expect(a).not.toBe(otherNumber);
  });

  it("falls back to the BSUID when there is no phone", () => {
    expect(incomingSerialKey({ whatsappUserId: "EG.123", metadata: {} })).toBe("in::EG.123");
  });

  it("returns undefined (no serialization) when the sender is unknown", () => {
    expect(incomingSerialKey({})).toBeUndefined();
  });
});

describe("toSendJobError — no pointless or duplicating retries", () => {
  it("makes client errors (4xx) unrecoverable", () => {
    const err = toSendJobError(new AppError("window closed", 400));
    expect(err).toBeInstanceOf(UnrecoverableError);
    expect(err.message).toBe("window closed");
  });

  it("never retries a message that Meta already accepted", () => {
    const sentErr = Object.assign(new AppError("sent but not saved", 500), { sentButNotSaved: true });
    expect(toSendJobError(sentErr)).toBeInstanceOf(UnrecoverableError);
  });

  it("keeps transient errors retryable", () => {
    const err = new Error("ECONNRESET");
    expect(toSendJobError(err)).toBe(err);
  });
});
