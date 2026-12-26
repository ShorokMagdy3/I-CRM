import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import express from "express";

vi.mock("../../../middlewares/validate.js", () => ({
  validate: () => (_req: any, _res: any, next: any) => next(),
}));

const mockEnv = vi.hoisted(() => ({
  VERIFY_TOKEN_WEBHOOK: "test-verify-token",
}));

vi.mock("../../../env.js", () => ({ default: mockEnv }));

const mockPrisma = vi.hoisted(() => ({
  company: { findMany: vi.fn() },
}));

vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));

const mockInstagramMessaging = vi.hoisted(() => ({
  handleInstagramWebhook: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../../services/instagram/instagram.messaging.js", () => mockInstagramMessaging);

vi.mock("../../../utils/appError.js", () => ({
  AppError: class AppError extends Error {
    statusCode: number;
    constructor(message: string, statusCode: number) {
      super(message);
      this.statusCode = statusCode;
    }
  },
}));

import router from "../instagram.routes.js";

const app = express();
app.use(express.json({
  verify: (req, _res, buffer) => {
    (req as typeof req & { rawBody?: Buffer }).rawBody = Buffer.from(buffer);
  },
}));
app.use("/webhook/instagram", router);
app.use((err: any, _req: any, res: any, _next: any) => {
  res.status(err.statusCode || 500).json({ message: err.message });
});

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.company.findMany.mockResolvedValue([
    {
      instagramAccountId: "ig-account-1",
      metaAppSecret: "company-app-secret",
    },
  ]);
});

describe("Instagram webhook", () => {
  it("verifies the Meta webhook challenge", async () => {
    const response = await request(app)
      .get("/webhook/instagram")
      .query({
        "hub.mode": "subscribe",
        "hub.verify_token": "test-verify-token",
        "hub.challenge": "instagram-challenge",
      });

    expect(response.status).toBe(200);
    expect(response.text).toBe("instagram-challenge");
  });

  it("processes signed webhook payloads", async () => {
    const payload = {
      object: "instagram",
      entry: [{ id: "ig-account-1", messaging: [] }],
    };
    const body = JSON.stringify(payload);
    const signature = createHmac("sha256", "company-app-secret")
      .update(body)
      .digest("hex");

    const response = await request(app)
      .post("/webhook/instagram")
      .set("content-type", "application/json")
      .set("x-hub-signature-256", `sha256=${signature}`)
      .send(body);

    expect(response.status).toBe(200);
    expect(mockInstagramMessaging.handleInstagramWebhook).toHaveBeenCalledWith(payload);
  });

  it("rejects a signature that does not match the company's Meta app secret", async () => {
    const body = JSON.stringify({
      object: "instagram",
      entry: [{ id: "ig-account-1", messaging: [] }],
    });

    const response = await request(app)
      .post("/webhook/instagram")
      .set("content-type", "application/json")
      .set("x-hub-signature-256", "sha256=invalid")
      .send(body);

    expect(response.status).toBe(401);
    expect(mockInstagramMessaging.handleInstagramWebhook).not.toHaveBeenCalled();
  });

  it("rejects accounts without a configured company secret", async () => {
    mockPrisma.company.findMany.mockResolvedValue([]);
    const body = JSON.stringify({
      object: "instagram",
      entry: [{ id: "unconfigured-account", messaging: [] }],
    });
    const signature = createHmac("sha256", "company-app-secret")
      .update(body)
      .digest("hex");

    const response = await request(app)
      .post("/webhook/instagram")
      .set("content-type", "application/json")
      .set("x-hub-signature-256", `sha256=${signature}`)
      .send(body);

    expect(response.status).toBe(401);
    expect(mockInstagramMessaging.handleInstagramWebhook).not.toHaveBeenCalled();
  });

  it("rejects unsigned or invalid webhook payloads", async () => {
    const response = await request(app)
      .post("/webhook/instagram")
      .send({ object: "instagram", entry: [] });

    expect(response.status).toBe(401);
    expect(mockInstagramMessaging.handleInstagramWebhook).not.toHaveBeenCalled();
  });
});
