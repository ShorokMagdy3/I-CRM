import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";

const mockPrisma = vi.hoisted(() => ({
  tikTokApp: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    delete: vi.fn(),
  },
  $transaction: vi.fn(),
}));

vi.mock("../../../middlewares/protectRoutes.js", () => ({
  protect: (req: any, _res: any, next: any) => {
    req.user = { id: "admin-1", role: { name: "ADMIN", permissions: ["MANAGE_TIKTOK_APPS"] } };
    next();
  },
  authorize: () => (_req: any, _res: any, next: any) => next(),
}));

vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));

import router from "../tiktok-app.routes.js";

function createApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/tiktok-apps", router);
  app.use((err: any, _req: any, res: any, _next: any) => {
    const statusCode = err.statusCode || 500;
    res.status(statusCode).json({
      success: false,
      message: err.message || "Internal server error",
    });
  });
  return app;
}

const app = createApp();

describe("TikTok Apps CRUD routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(mockPrisma));
  });

  it("GET /api/tiktok-apps returns apps with masked appSecret and companiesCount", async () => {
    mockPrisma.tikTokApp.findMany.mockResolvedValue([
      {
        id: "11111111-1111-4111-8111-111111111111",
        name: "Default App",
        appId: "7000001",
        appSecret: "super-secret-value-9999",
        redirectUri: null,
        isActive: true,
        isDefault: true,
        createdAt: new Date(),
        updatedAt: new Date(),
        _count: { companies: 3 },
      },
    ]);

    const res = await request(app).get("/api/tiktok-apps");
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].appSecret).toBe("supe••••••9999");
    expect(res.body.data[0].companiesCount).toBe(3);
  });

  it("POST /api/tiktok-apps creates app and unsets previous default when isDefault is true", async () => {
    mockPrisma.tikTokApp.findFirst.mockResolvedValue(null);
    mockPrisma.tikTokApp.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.tikTokApp.create.mockResolvedValue({
      id: "22222222-2222-4222-8222-222222222222",
      name: "App KSA",
      appId: "7000002",
      appSecret: "ksa-secret-1234",
      redirectUri: null,
      isActive: true,
      isDefault: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      _count: { companies: 0 },
    });

    const res = await request(app).post("/api/tiktok-apps").send({
      name: "App KSA",
      appId: "7000002",
      appSecret: "ksa-secret-1234",
      isDefault: true,
    });

    expect(res.status).toBe(201);
    expect(mockPrisma.tikTokApp.updateMany).toHaveBeenCalledWith({
      where: { isDefault: true },
      data: { isDefault: false },
    });
    expect(res.body.data.appSecret).toBe("ksa-••••••1234");
  });

  it("DELETE /api/tiktok-apps/:id blocks deletion when companies are linked", async () => {
    mockPrisma.tikTokApp.findUnique.mockResolvedValue({
      id: "11111111-1111-4111-8111-111111111111",
      name: "Default App",
      _count: { companies: 2 },
    });

    const res = await request(app).delete("/api/tiktok-apps/11111111-1111-4111-8111-111111111111");
    expect(res.status).toBe(400);
    expect(mockPrisma.tikTokApp.delete).not.toHaveBeenCalled();
  });

  it("DELETE /api/tiktok-apps/:id deletes app when no companies are linked", async () => {
    mockPrisma.tikTokApp.findUnique.mockResolvedValue({
      id: "22222222-2222-4222-8222-222222222222",
      name: "Unused App",
      _count: { companies: 0 },
    });
    mockPrisma.tikTokApp.delete.mockResolvedValue({});

    const res = await request(app).delete("/api/tiktok-apps/22222222-2222-4222-8222-222222222222");
    expect(res.status).toBe(200);
    expect(mockPrisma.tikTokApp.delete).toHaveBeenCalledWith({
      where: { id: "22222222-2222-4222-8222-222222222222" },
    });
  });
});
