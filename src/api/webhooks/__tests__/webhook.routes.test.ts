import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";

// ─── Mock all external deps BEFORE importing router ──────────────

vi.mock("../../middlewares/validate.js", () => ({
  validate: () => (_req: any, _res: any, next: any) => next(),
}));

const mockEnv = vi.hoisted(() => ({
  VERIFY_TOKEN_WEBHOOK: "test-verify-token",
}));

vi.mock("../../../env.js", () => ({ default: mockEnv }));

vi.mock("../../../utils/appError.js", () => ({
  AppError: class AppError extends Error {
    statusCode: number;
    status: string;
    isOperational: boolean;
    constructor(message: string, statusCode: number) {
      super(message);
      this.statusCode = statusCode;
      this.status = `${statusCode}`.startsWith("4") ? "fail" : "error";
      this.isOperational = true;
    }
  },
}));

const mockJobs = vi.hoisted(() => ({
  addIncomingMessageJob: vi.fn(),
  addStatusUpdateJob: vi.fn(),
}));
const mockTemplateDb = vi.hoisted(() => ({ updateMany: vi.fn() }));
const mockCompanyDb = vi.hoisted(() => ({ findFirst: vi.fn(), findMany: vi.fn() }));
vi.mock("../../../lib/prisma.js", () => ({ prisma: { whatsAppTemplate: mockTemplateDb, company: mockCompanyDb } }));

vi.mock("../../../jobs/message.jobs.js", () => mockJobs);

vi.mock("../webhook.services.js", () => ({
  handleIncomingMsg: vi.fn(),
  handleStatuses: vi.fn(),
}));

vi.mock("../../../middlewares/protectRoutes.js", () => ({
  protect: (_req: any, _res: any, next: any) => next(),
}));

// These pull in the whole app (socket -> app -> every route); the webhook only needs stubs.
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

// ─── Import router under test ───────────────────────────────────
import router from "../webhook.routes.js";

function createApp() {
  const app = express();
  app.use(express.json());
  app.use("/webhook", router);
  app.use((err: any, _req: any, res: any, _next: any) => {
    const statusCode = err.statusCode || 500;
    res.status(statusCode).json({
      status: err.status || "error",
      message: err.message || "Internal server error",
    });
  });
  return app;
}

const app = createApp();

beforeEach(() => {
  vi.clearAllMocks();
});

// ═══════════════════════════════════════════════════════════════════
// TESTS
// ═══════════════════════════════════════════════════════════════════

describe("GET /webhook — Verification Handshake", () => {
  it("should return 200 with challenge when verify_token matches", async () => {
    const res = await request(app)
      .get("/webhook")
      .query({
        "hub.mode": "subscribe",
        "hub.verify_token": "test-verify-token",
        "hub.challenge": "abc123",
      });

    expect(res.status).toBe(200);
    expect(res.text).toBe("abc123");
  });

  it("should return 403 when verify_token does not match", async () => {
    const res = await request(app)
      .get("/webhook")
      .query({
        "hub.mode": "subscribe",
        "hub.verify_token": "wrong-token",
        "hub.challenge": "abc123",
      });

    expect(res.status).toBe(403);
  });
});

describe("POST /webhook — Incoming Messages & Status Updates", () => {
  it("should queue addIncomingMessageJob and return 200 for valid incoming message", async () => {
    const payload = {
      entry: [
        {
          changes: [
            {
              value: {
                contacts: [{ profile: { name: "John" } }],
                messages: [{ id: "msg-1", text: "Hello", from: "123" }],
              },
            },
          ],
        },
      ],
    };

    const res = await request(app).post("/webhook").send(payload);

    expect(res.status).toBe(200);
    expect(mockJobs.addIncomingMessageJob).toHaveBeenCalledWith(
      expect.objectContaining({ id: "msg-1", name: "John" }),
    );
    expect(mockJobs.addStatusUpdateJob).not.toHaveBeenCalled();
  });

  it("should attach whatsappUserId and whatsappUsername for BSUID/username senders without phone", async () => {
    const payload = {
      entry: [
        {
          changes: [
            {
              value: {
                contacts: [
                  {
                    profile: { name: "Sheena", username: "sheena_n" },
                    wa_id: "",
                    user_id: "EG.13491208655302741918",
                  },
                ],
                messages: [
                  {
                    id: "msg-bsuid-1",
                    from: "",
                    from_user_id: "EG.13491208655302741918",
                    type: "text",
                    text: { body: "Hi from username!" },
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    const res = await request(app).post("/webhook").send(payload);

    expect(res.status).toBe(200);
    expect(mockJobs.addIncomingMessageJob).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "msg-bsuid-1",
        name: "Sheena",
        whatsappUserId: "EG.13491208655302741918",
        whatsappUsername: "sheena_n",
      }),
    );
  });

  it("should queue addStatusUpdateJob and return 200 for status update", async () => {
    const payload = {
      entry: [
        {
          changes: [
            {
              value: {
                statuses: [{ id: "status-1", status: "sent" }],
              },
            },
          ],
        },
      ],
    };

    const res = await request(app).post("/webhook").send(payload);

    expect(res.status).toBe(200);
    expect(mockJobs.addStatusUpdateJob).toHaveBeenCalledWith(
      expect.objectContaining({ id: "status-1" }),
    );
    expect(mockJobs.addIncomingMessageJob).not.toHaveBeenCalled();
  });

  it("updates a template status and rejection reason from Meta webhook", async () => {
    const res = await request(app).post("/webhook").send({
      entry: [{ changes: [{ field: "message_template_status_update", value: { message_template_id: "meta-template-1", event: "REJECTED", reason: "Policy violation" } }] }],
    });
    expect(res.status).toBe(200);
    expect(mockTemplateDb.updateMany).toHaveBeenCalledWith({
      where: { metaTemplateId: "meta-template-1" },
      data: { status: "REJECTED", rejectedReason: "Policy violation" },
    });
  });

  it.each([["REINSTATED", "APPROVED"], ["DELETED", "DISABLED"]])("handles the %s template event", async (event, status) => {
    await request(app).post("/webhook").send({
      entry: [{ changes: [{ field: "message_template_status_update", value: { message_template_id: "meta-1", event } }] }],
    });
    expect(mockTemplateDb.updateMany).toHaveBeenCalledWith({ where: { metaTemplateId: "meta-1" }, data: { status, rejectedReason: null } });
  });

  it("does not change the status for a FLAGGED warning", async () => {
    await request(app).post("/webhook").send({
      entry: [{ changes: [{ field: "message_template_status_update", value: { message_template_id: "meta-1", event: "FLAGGED" } }] }],
    });
    expect(mockTemplateDb.updateMany).not.toHaveBeenCalled();
  });

  describe("template status fallback by name", () => {
    const send = (wabaId: string | undefined, language: string | undefined = "ar") =>
      request(app).post("/webhook").send({
        entry: [{
          ...(wabaId ? { id: wabaId } : {}),
          changes: [{ field: "message_template_status_update", value: {
            message_template_id: "meta-1", message_template_name: "welcome", event: "APPROVED",
            ...(language ? { message_template_language: language } : {}),
          } }],
        }],
      });
    beforeEach(() => {
      mockTemplateDb.updateMany.mockResolvedValue({ count: 0 });
      mockCompanyDb.findMany.mockResolvedValue([]);
    });

    it("updates only the company that owns the WhatsApp account", async () => {
      mockCompanyDb.findMany.mockResolvedValue([{ id: "company-1" }]);
      expect((await send("waba-1")).status).toBe(200);
      expect(mockTemplateDb.updateMany).toHaveBeenCalledTimes(2);
      expect(mockTemplateDb.updateMany).toHaveBeenLastCalledWith({
        where: { name: "welcome", language: "ar", companyId: { in: ["company-1"] } },
        data: { status: "APPROVED", rejectedReason: null, metaTemplateId: "meta-1" },
      });
    });

    it.each([
      ["the account is unknown", "waba-unknown", "ar"],
      ["the account is missing", undefined, "ar"],
      ["the language is missing", "waba-1", ""],
    ])("updates nothing by name when %s", async (_label, wabaId, language) => {
      if (wabaId === "waba-1") mockCompanyDb.findMany.mockResolvedValue([{ id: "company-1" }]);
      expect((await send(wabaId, language)).status).toBe(200);
      // Only the lookup by Meta ID, which matched nothing.
      expect(mockTemplateDb.updateMany).toHaveBeenCalledTimes(1);
      expect(mockTemplateDb.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { metaTemplateId: "meta-1" } }));
    });
  });

  it("should return 400 when entry is empty", async () => {
    const res = await request(app)
      .post("/webhook")
      .send({ entry: [] });

    expect(res.status).toBe(400);
  });

  it("should return 400 when value is missing", async () => {
    const res = await request(app)
      .post("/webhook")
      .send({ entry: [{ changes: [{}] }] });

    expect(res.status).toBe(400);
  });
});
