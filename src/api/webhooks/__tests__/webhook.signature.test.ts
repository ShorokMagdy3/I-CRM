import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";
import { createHmac } from "node:crypto";

vi.mock("../../middlewares/validate.js", () => ({
  validate: () => (_req: any, _res: any, next: any) => next(),
}));

const mockEnv = vi.hoisted(() => ({
  VERIFY_TOKEN_WEBHOOK: "test-verify-token",
  META_APP_SECRET: undefined as string | undefined,
}));
vi.mock("../../../env.js", () => ({ default: mockEnv }));

vi.mock("../../../utils/appError.js", () => ({
  AppError: class AppError extends Error {
    statusCode: number;
    constructor(message: string, statusCode: number) {
      super(message);
      this.statusCode = statusCode;
    }
  },
}));

const mockJobs = vi.hoisted(() => ({
  addIncomingMessageJob: vi.fn(),
  addStatusUpdateJob: vi.fn(),
}));
vi.mock("../../../jobs/message.jobs.js", () => mockJobs);

const mockCompanyDb = vi.hoisted(() => ({ findFirst: vi.fn(), findMany: vi.fn() }));
vi.mock("../../../lib/prisma.js", () => ({
  prisma: { whatsAppTemplate: { updateMany: vi.fn() }, company: mockCompanyDb },
}));

vi.mock("../webhook.services.js", () => ({ handleIncomingMsg: vi.fn(), handleStatuses: vi.fn() }));
vi.mock("../../../middlewares/protectRoutes.js", () => ({
  protect: (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../../../socket.js", () => ({ io: { to: vi.fn(() => ({ emit: vi.fn() })) } }));
vi.mock("../../../lib/redis.js", () => ({ connection: { status: "ready" }, queuePrefix: "bull-test" }));
vi.mock("../../../workers/processors/receiveMessage.js", () => ({ receiveMessageProcessor: vi.fn() }));
vi.mock("../../../workers/processors/statusUpdate.js", () => ({ statusUpdateProcessor: vi.fn() }));
vi.mock("../../../workers/processors/batchReceiveMessage.js", () => ({
  enqueueMicroBatchMessage: vi.fn(),
  registerBatchFallback: vi.fn(),
}));
vi.mock("../../../services/fcm.service.js", () => ({ notifyCustomerMessagePush: vi.fn() }));
vi.mock("../../../utils/chatSocket.js", () => ({ emitToChatRooms: vi.fn() }));
vi.mock("../instagram.routes.js", () => ({ default: express.Router() }));

import router from "../webhook.routes.js";

const app = express();
app.use(
  express.json({
    verify: (req, _res, buffer) => {
      (req as any).rawBody = Buffer.from(buffer);
    },
  }),
);
app.use("/webhook", router);

function payload(entries: Array<{ wabaId: string; phoneNumberId: string }>) {
  return {
    object: "whatsapp_business_account",
    entry: entries.map(({ wabaId, phoneNumberId }) => ({
      id: wabaId,
      changes: [
        {
          field: "messages",
          value: {
            metadata: { phone_number_id: phoneNumberId },
            contacts: [{ wa_id: "201000000000", profile: { name: "Customer" } }],
            messages: [{ id: "wamid.1", from: "201000000000", type: "text", text: { body: "hi" } }],
          },
        },
      ],
    })),
  };
}

function sign(body: unknown, secret: string) {
  const raw = JSON.stringify(body);
  return { raw, signature: `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}` };
}

function post(raw: string, signature: string) {
  return request(app)
    .post("/webhook")
    .set("Content-Type", "application/json")
    .set("x-hub-signature-256", signature)
    .send(raw);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.META_APP_SECRET = undefined;
});

describe("WhatsApp webhook signature", () => {
  it("accepts a payload signed with its company's secret", async () => {
    mockCompanyDb.findMany.mockResolvedValue([{ metaAppSecret: "company-secret" }]);
    const { raw, signature } = sign(payload([{ wabaId: "waba-a", phoneNumberId: "phone-a" }]), "company-secret");

    expect((await post(raw, signature)).status).toBe(200);
  });

  it("rejects a payload with a wrong signature", async () => {
    mockCompanyDb.findMany.mockResolvedValue([{ metaAppSecret: "company-secret" }]);
    const { raw, signature } = sign(payload([{ wabaId: "waba-a", phoneNumberId: "phone-a" }]), "other-secret");

    expect((await post(raw, signature)).status).toBe(401);
    expect(mockJobs.addIncomingMessageJob).not.toHaveBeenCalled();
  });

  it("rejects a payload that names another company and is signed with the attacker's own secret", async () => {
    mockCompanyDb.findMany.mockResolvedValue([
      { metaAppSecret: "attacker-secret" },
      { metaAppSecret: "victim-secret" },
    ]);
    const body = payload([
      { wabaId: "waba-attacker", phoneNumberId: "phone-attacker" },
      { wabaId: "waba-victim", phoneNumberId: "phone-victim" },
    ]);
    const { raw, signature } = sign(body, "attacker-secret");

    expect((await post(raw, signature)).status).toBe(401);
    expect(mockJobs.addIncomingMessageJob).not.toHaveBeenCalled();
  });

  it("verifies a company without its own secret with META_APP_SECRET", async () => {
    mockEnv.META_APP_SECRET = "app-secret";
    mockCompanyDb.findMany.mockResolvedValue([{ metaAppSecret: null }]);
    const { raw, signature } = sign(payload([{ wabaId: "waba-a", phoneNumberId: "phone-a" }]), "app-secret");

    expect((await post(raw, signature)).status).toBe(200);
  });
});
