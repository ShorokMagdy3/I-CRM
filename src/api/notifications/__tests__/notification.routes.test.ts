import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const mocks = vi.hoisted(() => ({
  user: { id: "00000000-0000-4000-8000-000000000001" },
  sessionId: "session-1",
  prisma: {
    notification: {
      findMany: vi.fn(),
      count: vi.fn(),
      updateMany: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    deviceToken: {
      upsert: vi.fn(),
      deleteMany: vi.fn(),
    },
  },
}));

vi.mock("../../../lib/prisma.js", () => ({ prisma: mocks.prisma }));
vi.mock("../../../middlewares/protectRoutes.js", () => ({
  protect: (req: any, _res: any, next: any) => {
    req.user = mocks.user;
    req.sessionId = mocks.sessionId;
    next();
  },
}));

import router from "../notification.routes.js";

const app = express();
app.use(express.json());
app.use("/api/notifications", router);
app.use((err: any, _req: any, res: any, _next: any) =>
  res.status(err.statusCode ?? 500).json({ message: err.message }),
);

describe("notification device tokens", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("registers or reassigns an FCM device token", async () => {
    const token = "fcm_device_token_example_1234567890";
    mocks.prisma.deviceToken.upsert.mockResolvedValue({
      id: "dt-1",
      userId: mocks.user.id,
      token,
      platform: "android",
      sessionId: mocks.sessionId,
      updatedAt: new Date("2026-12-14T10:00:00Z"),
    });

    const res = await request(app)
      .post("/api/notifications/device-token")
      .send({ token, platform: "android" });

    expect(res.status).toBe(200);
    expect(mocks.prisma.deviceToken.upsert).toHaveBeenCalledWith({
      where: { token },
      create: { userId: mocks.user.id, token, platform: "android", sessionId: mocks.sessionId },
      update: { userId: mocks.user.id, platform: "android", sessionId: mocks.sessionId },
      select: { id: true, userId: true, token: true, platform: true, sessionId: true, updatedAt: true },
    });
  });

  it("rejects short/invalid device tokens", async () => {
    const res = await request(app)
      .post("/api/notifications/device-token")
      .send({ token: "short", platform: "ios" });

    expect(res.status).toBe(400);
    expect(mocks.prisma.deviceToken.upsert).not.toHaveBeenCalled();
  });

  it("unregisters a device token on logout", async () => {
    const token = "fcm_device_token_example_1234567890";
    mocks.prisma.deviceToken.deleteMany.mockResolvedValue({ count: 1 });

    const res = await request(app)
      .delete("/api/notifications/device-token")
      .send({ token });

    expect(res.status).toBe(200);
    expect(mocks.prisma.deviceToken.deleteMany).toHaveBeenCalledWith({
      where: { userId: mocks.user.id, token },
    });
  });
});
