import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import { z } from "zod";

// ─── Hoisted mock values (accessible inside vi.mock factories) ──

const mockEnv = vi.hoisted(() => ({ NODE_ENV: "production" }));

const mockJwt = vi.hoisted(() => ({
  verifySignToken: vi.fn(),
}));

const mockPrisma = vi.hoisted(() => ({
  prisma: {
    user: { findUnique: vi.fn() },
    role: { update: vi.fn() },
  },
}));

// ─── Mock deps BEFORE importing modules under test ──────────────

vi.mock("../../env.js", () => ({ default: mockEnv }));

vi.mock("../../utils/appError.js", () => ({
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

vi.mock("../../utils/responseHandler.js", () => ({
  errorResponse: vi.fn((res: any, statusCode: number, message: string) => {
    res.status(statusCode).json({ success: false, message });
  }),
}));

vi.mock("../../utils/jwt.js", () => mockJwt);

vi.mock("../../lib/prisma.js", () => mockPrisma);

// ─── Import modules under test ──────────────────────────────────

import errorHandler from "../errorHandler.js";
import { validate } from "../validate.js";
import { protect, authorize } from "../protectRoutes.js";

beforeEach(() => {
  vi.clearAllMocks();
});

// ═══════════════════════════════════════════════════════════════════
// errorHandler
// ═══════════════════════════════════════════════════════════════════

describe("errorHandler", () => {
  function buildRes() {
    const json = vi.fn();
    const res = { status: vi.fn(() => res), json } as any;
    return { res, json };
  }

  it("should send 500 with generic message for unknown errors in production", () => {
    mockEnv.NODE_ENV = "production";
    const { res, json } = buildRes();
    const err = new Error("Something broke");

    errorHandler(err as any, {} as any, res, {} as any);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledWith({
      status: "error",
      message: "حدث خطأ غير متوقع",
    });
  });

  it("should send 401 with Arabic message for JsonWebTokenError", () => {
    mockEnv.NODE_ENV = "production";
    const { res, json } = buildRes();
    const err = new Error("jwt malformed");
    err.name = "JsonWebTokenError";

    errorHandler(err as any, {} as any, res, {} as any);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(json).toHaveBeenCalledWith({
      status: "fail",
      message: "رمز غير صالح، يرجى تسجيل الدخول مرة أخرى",
    });
  });

  it("should send full error with stack in development mode", () => {
    mockEnv.NODE_ENV = "development";
    const { res, json } = buildRes();
    const err = new Error("Debug error") as any;
    err.statusCode = 400;
    err.status = "fail";

    errorHandler(err, {} as any, res, {} as any);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "fail",
        message: "Debug error",
        stack: expect.any(String),
      }),
    );
  });

  it("should send 503 with Arabic no-internet message for ENOTFOUND network errors", () => {
    mockEnv.NODE_ENV = "production";
    const { res, json } = buildRes();
    const err = new Error("getaddrinfo ENOTFOUND api.example.com") as any;
    err.code = "ENOTFOUND";

    errorHandler(err, {} as any, res, {} as any);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      status: "error",
      message: "لا يوجد اتصال بالإنترنت، يرجى التحقق من الاتصال والمحاولة مرة أخرى",
    });
  });

  it("should send 503 with Arabic no-internet message for Prisma P1001 connectivity errors", () => {
    mockEnv.NODE_ENV = "production";
    const { res, json } = buildRes();
    const err = new Error("Can't reach database server") as any;
    err.code = "P1001";

    errorHandler(err, {} as any, res, {} as any);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      status: "error",
      message: "لا يوجد اتصال بالإنترنت، يرجى التحقق من الاتصال والمحاولة مرة أخرى",
    });
  });

  it("should send 503 with Arabic no-internet message for fetch failed with nested cause", () => {
    mockEnv.NODE_ENV = "production";
    const { res, json } = buildRes();
    const cause = Object.assign(new Error("connect ENETUNREACH"), {
      code: "ENETUNREACH",
    });
    const err = Object.assign(new TypeError("fetch failed"), { cause });

    errorHandler(err as any, {} as any, res, {} as any);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(json).toHaveBeenCalledWith({
      status: "error",
      message: "لا يوجد اتصال بالإنترنت، يرجى التحقق من الاتصال والمحاولة مرة أخرى",
    });
  });
});

// ═══════════════════════════════════════════════════════════════════
// validate
// ═══════════════════════════════════════════════════════════════════

describe("validate", () => {
  function createValidateApp(schema: {
    body?: z.ZodSchema;
    query?: z.ZodSchema;
    params?: z.ZodSchema;
  }) {
    const app = express();
    app.use(express.json());
    app.post("/test", validate(schema), (req: any, res: any) =>
      res.json({ body: req.body }),
    );
    app.use((err: any, _req: any, res: any, _next: any) => {
      const statusCode = err.statusCode || 500;
      res.status(statusCode).json({ success: false, message: err.message });
    });
    return app;
  }

  it("should pass valid data through", async () => {
    const schema = { body: z.object({ name: z.string(), age: z.number() }) };
    const app = createValidateApp(schema);

    const res = await request(app)
      .post("/test")
      .send({ name: "John", age: 30 });

    expect(res.status).toBe(200);
    expect(res.body.body).toEqual({ name: "John", age: 30 });
  });

  it("should reject invalid data with 400", async () => {
    const schema = { body: z.object({ name: z.string(), email: z.string().email() }) };
    const app = createValidateApp(schema);

    const res = await request(app)
      .post("/test")
      .send({ name: "John", email: "not-an-email" });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════
// protect
// ═══════════════════════════════════════════════════════════════════

describe("protect", () => {
  function createProtectApp() {
    const app = express();
    app.use("/test", protect, (req: any, res: any) =>
      res.json({ user: req.user }),
    );
    app.use((err: any, _req: any, res: any, _next: any) => {
      const statusCode = err.statusCode || 500;
      res.status(statusCode).json({ message: err.message });
    });
    return app;
  }

  it("should attach user to req when token is valid", async () => {
    const mockUser = {
      id: "user-1",
      name: "Test User",
      email: "test@test.com",
      role: { id: "role-1", name: "ADMIN", permissions: ["READ_WHATSAPP"] },
      headedDepartment: null,
      lastPasswordChange: null,
      lastLogout: null,
    };

    mockJwt.verifySignToken.mockResolvedValue({
      id: "user-1",
      iat: Math.floor(Date.now() / 1000),
    });
    mockPrisma.prisma.user.findUnique.mockResolvedValue(mockUser);

    const app = createProtectApp();
    const res = await request(app)
      .get("/test")
      .set("Authorization", "Bearer valid-token");

    expect(res.status).toBe(200);
    expect(res.body.user).toEqual(mockUser);
    expect(mockJwt.verifySignToken).toHaveBeenCalledWith("valid-token");
    expect(mockPrisma.prisma.user.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "user-1" },
        select: expect.objectContaining({
          role: true,
          headedDepartment: { select: { id: true } },
        }),
      }),
    );
  });

  it("should return 401 when no token is provided", async () => {
    const app = createProtectApp();
    const res = await request(app).get("/test");

    expect(res.status).toBe(401);
    expect(res.body.message).toBe("يرجى تسجيل الدخول للوصول");
  });
});

// ═══════════════════════════════════════════════════════════════════
// authorize
// ═══════════════════════════════════════════════════════════════════

describe("authorize", () => {
  it("should allow when user has the required permission", async () => {
    mockPrisma.prisma.role.update.mockResolvedValue({});

    const req = {
      user: {
        id: "user-1",
        role: { id: "role-1", name: "ADMIN", permissions: ["READ_WHATSAPP"] },
      },
    } as any;
    const json = vi.fn();
    const res = { status: vi.fn(() => ({ json })) } as any;
    const next = vi.fn();

    const middleware = authorize("READ_WHATSAPP");
    await middleware(req, res, next);

    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });

  it("should block when user lacks the required permission", async () => {
    mockPrisma.prisma.role.update.mockResolvedValue({});

    const req = {
      user: {
        id: "user-2",
        role: { id: "role-2", name: "USER", permissions: [] },
      },
    } as any;
    const json = vi.fn();
    const res = { status: vi.fn(() => ({ json })) } as any;
    const next = vi.fn();

    const middleware = authorize("READ_WHATSAPP");
    await middleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith({
      message: "ممنوع: صلاحيات غير كافية",
    });
  });
});
