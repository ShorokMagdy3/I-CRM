import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";

const mockAuthState = vi.hoisted(() => ({
  user: null as any,
}));

vi.mock("../../../middlewares/protectRoutes.js", () => ({
  protect: (req: any, _res: any, next: any) => {
    req.user = mockAuthState.user;
    next();
  },
  authorize: () => (_req: any, _res: any, next: any) => next(),
}));

const mockPrisma = vi.hoisted(() => ({
  company: { findMany: vi.fn() },
  user: { findMany: vi.fn() },
}));

vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));

import router from "../structure.routes.js";

function createApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/structure", router);
  return app;
}

const app = createApp();

beforeEach(() => {
  vi.clearAllMocks();
  mockAuthState.user = {
    id: "admin-1",
    name: "Super Admin",
    email: "admin@test.com",
    role: { id: "r-admin", name: "ADMIN", permissions: [] },
  };
});

describe("GET /api/structure (multi-manager support)", () => {
  it("returns all company managers, excludes them from unassignedEmployees, and separates manager/employee counts", async () => {
    const primaryMgr = {
      id: "mgr-1",
      name: "Manager One",
      email: "m1@test.com",
      jobTitle: "CEO",
      profileImageUrl: null,
      availability: "ONLINE",
      onlineSince: null,
      lastOfflineAt: null,
      role: { id: "r-mgr", name: "MANAGER" },
    };
    const secondMgr = {
      id: "mgr-2",
      name: "Manager Two",
      email: "m2@test.com",
      jobTitle: "COO",
      profileImageUrl: null,
      availability: "ONLINE",
      onlineSince: null,
      lastOfflineAt: null,
      role: { id: "r-mgr", name: "MANAGER" },
    };
    const unassignedEmp = {
      id: "emp-1",
      name: "Sales Rep",
      email: "s1@test.com",
      jobTitle: "Sales",
      profileImageUrl: null,
      availability: "ONLINE",
      onlineSince: null,
      lastOfflineAt: null,
      role: { id: "r-user", name: "USER" },
    };

    mockPrisma.company.findMany.mockResolvedValue([
      {
        id: "comp-1",
        name: "Acme",
        tradeName: null,
        logoUrl: null,
        email: null,
        phoneNumber: null,
        address: null,
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
        manager: primaryMgr,
        departments: [],
        employees: [primaryMgr, secondMgr, unassignedEmp],
        _count: {
          employees: 5, // 2 managers + 3 regular employees
          departments: 0,
        },
      },
    ]);

    mockPrisma.user.findMany.mockResolvedValue([
      { ...primaryMgr, companyId: "comp-1" },
      { ...secondMgr, companyId: "comp-1" },
    ]);

    const res = await request(app).get("/api/structure");

    expect(res.status).toBe(200);
    const comp = res.body.data.companies[0];
    expect(comp.manager.id).toBe("mgr-1");
    expect(comp.managers.map((m: any) => m.id)).toEqual(["mgr-1", "mgr-2"]);
    expect(comp.unassignedEmployees.map((e: any) => e.id)).toEqual(["emp-1"]);
    expect(comp.stats.totalManagersCount).toBe(2);
    expect(comp.stats.totalEmployeesCount).toBe(3);
  });
});
