import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";

// Override global fs mock to include mkdirSync (needed by webhook routes)
vi.mock("fs", () => ({
  default: { existsSync: vi.fn(), readFileSync: vi.fn(), mkdirSync: vi.fn() },
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
  mkdirSync: vi.fn(),
}));

const protectMock = vi.hoisted(() => ({
  handler: vi.fn((req: any, _res: any, next: any) => {
    req.user = {
      id: "a0000000-0000-4000-8000-000000000001",
      name: "Admin User",
      email: "admin@test.com",
      jobTitle: "Admin",
      profileImageUrl: null,
      managerId: null,
      companyId: null,
      departmentId: null,
      teamId: null,
      createdAt: new Date(),
      role: {
        id: "d0000000-0000-4000-8000-000000000001",
        name: "ADMIN",
        permissions: ["READ_USERS", "CREATE_USER", "UPDATE_USER", "DELETE_USER"],
      },
      headedDepartment: null,
    };
    next();
  }),
}));

// ─── Mock auth middleware BEFORE importing routes ─────────────────────────────
vi.mock("../../../middlewares/protectRoutes.js", () => ({
  protect: protectMock.handler,
  authorize: () => (_req: any, _res: any, next: any) => next(),
  restrictTo: () => (_req: any, _res: any, next: any) => next(),
}));

// ─── Hoisted mock objects ────────────────────────────────────────────────────
const mockPrisma = vi.hoisted(() => ({
  user: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    updateMany: vi.fn(),
    count: vi.fn(),
  },
  role: {
    findUnique: vi.fn(),
    update: vi.fn(),
  },
  company: {
    findUnique: vi.fn(),
  },
  department: {
    findUnique: vi.fn(),
  },
  team: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
  },
  userReviewTarget: {
    deleteMany: vi.fn(),
    createMany: vi.fn(),
  },
  teamReviewTarget: {
    deleteMany: vi.fn(),
    createMany: vi.fn(),
  },
  refreshToken: {
    create: vi.fn(),
    updateMany: vi.fn(),
  },
  chat: {
    count: vi.fn(),
  },
  request: { count: vi.fn(async () => 1), findMany: vi.fn(async () => [{ customerId: "c1" }]) },
  deal: {
    count: vi.fn(async (args: any) => {
      const s = args?.where?.status;
      if (s === "IN_PROGRESS") return 2;
      if (s === "WON") return 2;
      if (s === "LOST") return 0;
      if (s === "PENDING_APPROVAL") return 0;
      return 2;
    }),
    groupBy: vi.fn(async () => [
      { status: "IN_PROGRESS", _count: { _all: 2 } },
      { status: "WON", _count: { _all: 2 } },
    ]),
    findMany: vi.fn(async () => [{ customerId: "c1" }]),
  },
  requestAssignment: { findMany: vi.fn(async () => [{ request: { customerId: "c2" } }]) },
  dealWarning: {
    count: vi.fn(async () => 1),
    groupBy: vi.fn(async () => [
      { type: "NOTE", _count: { _all: 1 } },
      { type: "WARNING", _count: { _all: 1 } },
      { type: "PENALTY", _count: { _all: 1 } },
    ]),
  },
  $transaction: vi.fn(async (cb: any) => (typeof cb === "function" ? cb(mockPrisma) : cb)),
}));

const mockHashPassword = vi.hoisted(
  () => vi.fn((p: string) => `hashed-${p}`),
);
const mockComparePassword = vi.hoisted(() => vi.fn(async () => true));
const mockJwt = vi.hoisted(() => ({
  generateSignToken: vi.fn(() => "mocked-access-token"),
  generateRefreshToken: vi.fn(() => "mocked-refresh-token"),
  hashToken: vi.fn((token: string) => `hashed-${token}`),
}));
const mockAuthService = vi.hoisted(() => ({
  createRefreshTokenInDb: vi.fn(),
}));

const mockDepartmentScope = vi.hoisted(() => vi.fn(() => ({})));

vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));
vi.mock("../../../utils/password.js", () => ({
  hashPassword: mockHashPassword,
  comparePassword: mockComparePassword,
}));
vi.mock("../../../utils/jwt.js", () => mockJwt);
vi.mock("../../auth/auth.service.js", () => mockAuthService);
vi.mock("../../../utils/scope.js", () => ({
  departmentScope: mockDepartmentScope,
  userScope: mockDepartmentScope,
  getDepartmentUserIds: vi.fn(),
  invalidateReviewScopeCache: vi.fn(),
}));
vi.mock("../../../utils/email.js", () => ({
  Email: vi.fn(() => ({
    sendChangeRole: vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock("../../../socket.js", () => ({
  io: { to: vi.fn().mockReturnThis(), emit: vi.fn() },
}));
vi.mock("../../groups/group.service.js", () => ({
  syncUserTeamGroup: vi.fn().mockResolvedValue(undefined),
}));

// ─── Now import the router ────────────────────────────────────────────────────
import router from "../user.routes.js";

// ─── Helper: build minimal test app ──────────────────────────────────────────
function createApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/users", router);
  app.use((err: any, _req: any, res: any, _next: any) => {
    const statusCode = err.statusCode || 500;
    res.status(statusCode).json({
      status: statusCode >= 400 && statusCode < 500 ? "fail" : "error",
      message: err.message || "Internal server error",
      success: false,
    });
  });
  return app;
}

const app = createApp();

beforeEach(() => {
  vi.clearAllMocks();
});

// ═══════════════════════════════════════════════════════════════════════════════
// TESTS
// ═══════════════════════════════════════════════════════════════════════════════

const ADMIN_ID = "a0000000-0000-4000-8000-000000000001";
const USER_ID = "b0000000-0000-4000-8000-000000000001";
const ROLE_USER = "c0000000-0000-4000-8000-000000000001";
const ROLE_ADMIN = "d0000000-0000-4000-8000-000000000001";
const ROLE_MGR = "e0000000-0000-4000-8000-000000000001";
const COMPANY_ID = "f0000000-0000-4000-8000-000000000001";
const DEPT_ID = "a0000000-0000-4000-8000-000000000002";
const TEAM_ID = "b0000000-0000-4000-8000-000000000002";

const mockUser = {
  id: USER_ID,
  name: "John Doe",
  email: "john@test.com",
  jobTitle: "Developer",
  profileImageUrl: null,
  managerId: null,
  companyId: COMPANY_ID,
  departmentId: DEPT_ID,
  teamId: TEAM_ID,
  createdAt: new Date(),
  role: { id: ROLE_USER, name: "USER" },
  manager: null,
  company: { id: COMPANY_ID, name: "Acme" },
  department: { id: DEPT_ID, name: "Engineering" },
  team: { id: TEAM_ID, name: "Alpha" },
};

const mockAdminUser = {
  id: ADMIN_ID,
  name: "Admin User",
  email: "admin@test.com",
  jobTitle: "Admin",
  profileImageUrl: null,
  managerId: null,
  companyId: null,
  departmentId: null,
  teamId: null,
  createdAt: new Date(),
  role: { id: ROLE_ADMIN, name: "ADMIN" },
  manager: null,
  company: null,
  department: null,
  team: null,
};

describe("POST /api/users/login — Public password login", () => {
  it("logs in without running the authentication middleware and returns company slug, id, team, and department", async () => {
    mockPrisma.user.findFirst.mockResolvedValue({
      ...mockUser,
      password: "hashed-password123",
      company: { id: COMPANY_ID, name: "Test Corp", slug: "test-corp" },
      managedCompany: null,
      department: { id: DEPT_ID, name: "Sales" },
      team: { id: TEAM_ID, name: "Alpha" },
    });

    const res = await request(app)
      .post("/api/users/login")
      .send({ email: "john@test.com", password: "password123" });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("success");
    expect(res.body.user.password).toBeUndefined();
    expect(res.body.user.managedCompany).toBeUndefined();
    expect(res.body.user.company).toEqual({ id: COMPANY_ID, name: "Test Corp", slug: "test-corp" });
    expect(res.body.user.department).toEqual({ id: DEPT_ID, name: "Sales" });
    expect(res.body.user.team).toEqual({ id: TEAM_ID, name: "Alpha" });
    expect(res.body.token).toBe("mocked-access-token");
    expect(res.body.refreshToken).toBe("mocked-refresh-token");
    expect(protectMock.handler).not.toHaveBeenCalled();
  });

  it("falls back to managedCompany when user.company is null", async () => {
    mockPrisma.user.findFirst.mockResolvedValue({
      ...mockUser,
      password: "hashed-password123",
      company: null,
      managedCompany: { id: COMPANY_ID, name: "Managed Corp", slug: "managed-corp" },
      department: null,
      team: null,
    });

    const res = await request(app)
      .post("/api/users/login")
      .send({ email: "john@test.com", password: "password123" });

    expect(res.status).toBe(200);
    expect(res.body.user.managedCompany).toBeUndefined();
    expect(res.body.user.company).toEqual({ id: COMPANY_ID, name: "Managed Corp", slug: "managed-corp" });
  });

  it("rejects invalid credentials without exposing whether the email exists", async () => {
    mockPrisma.user.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .post("/api/users/login")
      .send({ email: "unknown@test.com", password: "password123" });

    expect(res.status).toBe(401);
    expect(res.body.message).toBe("البريد الإلكتروني أو كلمة المرور غير صحيحة");
    expect(protectMock.handler).not.toHaveBeenCalled();
  });
});

describe("GET /api/users — List users", () => {
  it("should return all users", async () => {
    mockPrisma.user.findMany.mockResolvedValue([mockUser]);

    const res = await request(app).get("/api/users");

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].id).toBe(USER_ID);
    expect(mockPrisma.user.findMany).toHaveBeenCalled();
    expect(mockDepartmentScope).toHaveBeenCalled();
  });

  it("should return empty array when no users", async () => {
    mockPrisma.user.findMany.mockResolvedValue([]);

    const res = await request(app).get("/api/users");

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
  });

  it("should filter users by companyId when provided in query", async () => {
    mockPrisma.user.findMany.mockResolvedValue([mockUser]);

    const res = await request(app).get("/api/users").query({ companyId: COMPANY_ID });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockPrisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ companyId: COMPANY_ID }),
      }),
    );
  });

  it("should filter users by company_id when provided in query", async () => {
    mockPrisma.user.findMany.mockResolvedValue([mockUser]);

    const res = await request(app).get("/api/users").query({ company_id: COMPANY_ID });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockPrisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ companyId: COMPANY_ID }),
      }),
    );
  });

  it("should return 400 when companyId is not a valid uuid", async () => {
    const res = await request(app).get("/api/users").query({ companyId: "invalid-uuid" });

    expect(res.status).toBe(400);
  });

  it("should return 403 when a non-admin user requests another company's users", async () => {
    protectMock.handler.mockImplementationOnce((req: any, _res: any, next: any) => {
      req.user = {
        ...mockUser,
        companyId: COMPANY_ID,
        role: { id: ROLE_USER, name: "USER", permissions: ["READ_USERS"] },
      };
      next();
    });

    const otherCompanyId = "a0000000-0000-4000-8000-000000000099";
    const res = await request(app).get("/api/users").query({ companyId: otherCompanyId });

    expect(res.status).toBe(403);
    expect(res.body.message).toContain("غير مسموح");
  });

  it("should filter users by name or email when search is provided", async () => {
    mockPrisma.user.findMany.mockResolvedValue([mockUser]);

    const res = await request(app).get("/api/users").query({ search: "  john@test.com  " });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockPrisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          isActive: true,
          AND: [
            {
              OR: [
                { name: { contains: "john@test.com", mode: "insensitive" } },
                { email: { contains: "john@test.com", mode: "insensitive" } },
              ],
            },
          ],
        }),
      }),
    );
  });

  it("should ignore empty or whitespace-only search query", async () => {
    mockPrisma.user.findMany.mockResolvedValue([mockUser]);

    const res = await request(app).get("/api/users").query({ search: "   " });

    expect(res.status).toBe(200);
    const callArg = mockPrisma.user.findMany.mock.calls[0]?.[0];
    expect(callArg.where.AND).toBeUndefined();
  });

  it("should preserve team OR scope when a regular USER searches", async () => {
    const LEADER_ID = "a0000000-0000-4000-8000-000000000055";
    protectMock.handler.mockImplementationOnce((req: any, _res: any, next: any) => {
      req.user = {
        ...mockUser,
        role: { id: ROLE_USER, name: "USER", permissions: [] },
      };
      next();
    });
    mockPrisma.team.findUnique.mockResolvedValue({ leaderId: LEADER_ID });
    mockPrisma.user.findMany.mockResolvedValue([]);

    const res = await request(app).get("/api/users").query({ search: "John" });

    expect(res.status).toBe(200);
    expect(mockPrisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          companyId: COMPANY_ID,
          id: { not: USER_ID },
          OR: [{ teamId: TEAM_ID }, { id: LEADER_ID }],
          isActive: true,
          AND: [
            {
              OR: [
                { name: { contains: "John", mode: "insensitive" } },
                { email: { contains: "John", mode: "insensitive" } },
              ],
            },
          ],
        }),
      }),
    );
  });
});

describe("GET /api/users/name — Search by name", () => {
  it("should return users matching the name", async () => {
    mockPrisma.user.findMany.mockResolvedValue([mockUser]);

    const res = await request(app).get("/api/users/name").query({ name: "John" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toHaveLength(1);
    expect(mockPrisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ name: "John" }),
      }),
    );
  });

  it("should return 404 when no users match", async () => {
    mockPrisma.user.findMany.mockResolvedValue([]);

    const res = await request(app).get("/api/users/name").query({ name: "Nobody" });

    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
  });
});

describe("GET /api/users/me — Current user", () => {
  it("should omit stats for ADMIN role even if it has stats permissions", async () => {
    const adminWithAllPerms = {
      ...mockAdminUser,
      role: {
        ...mockAdminUser.role,
        permissions: ["VIEW_PROFILE_STATS", "RECEIVE_REQUESTS"],
      },
      profileImageUrl: "http://img/a.png",
      personalPhoneCode: "+20",
      personalPhone: "1012345678",
      workPhoneCode: "+966",
      workPhone: "501234567",
    };
    protectMock.handler.mockImplementationOnce((req: any, _res: any, next: any) => {
      req.user = adminWithAllPerms;
      next();
    });
    mockPrisma.user.findUnique.mockResolvedValue(adminWithAllPerms);

    const res = await request(app).get("/api/users/me");

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.user.id).toBe(ADMIN_ID);
    expect(res.body.data.user.email).toBe("admin@test.com");
    expect(res.body.data.user.avatarUrl).toBe("http://img/a.png");
    expect(res.body.data.user.personalPhoneCode).toBe("+20");
    expect(res.body.data.user.personalPhone).toBe("1012345678");
    expect(res.body.data.stats).toBeUndefined();
    expect(mockPrisma.request.count).not.toHaveBeenCalled();
    expect(mockPrisma.deal.groupBy).not.toHaveBeenCalled();
  });

  it("should omit stats for MANAGER role even if it has stats permissions", async () => {
    const managerUser = {
      ...mockUser,
      role: { id: ROLE_MGR, name: "MANAGER", permissions: ["VIEW_PROFILE_STATS", "RECEIVE_REQUESTS"] },
    };
    protectMock.handler.mockImplementationOnce((req: any, _res: any, next: any) => {
      req.user = managerUser;
      next();
    });
    mockPrisma.user.findUnique.mockResolvedValue(managerUser);

    const res = await request(app).get("/api/users/me");

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.user.id).toBe(USER_ID);
    expect(res.body.data.stats).toBeUndefined();
    expect(mockPrisma.request.count).not.toHaveBeenCalled();
  });

  it("should omit stats for a USER without VIEW_PROFILE_STATS or RECEIVE_REQUESTS", async () => {
    const userWithoutPerms = {
      ...mockUser,
      role: { id: ROLE_USER, name: "USER", permissions: [] },
    };
    protectMock.handler.mockImplementationOnce((req: any, _res: any, next: any) => {
      req.user = userWithoutPerms;
      next();
    });
    mockPrisma.user.findUnique.mockResolvedValue(userWithoutPerms);

    const res = await request(app).get("/api/users/me");

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.stats).toBeUndefined();
    expect(mockPrisma.request.count).not.toHaveBeenCalled();
  });

  it("should omit stats when USER has RECEIVE_REQUESTS but lacks VIEW_PROFILE_STATS", async () => {
    const userOnlyRequests = {
      ...mockUser,
      role: { id: ROLE_USER, name: "USER", permissions: ["RECEIVE_REQUESTS"] },
    };
    protectMock.handler.mockImplementationOnce((req: any, _res: any, next: any) => {
      req.user = userOnlyRequests;
      next();
    });
    mockPrisma.user.findUnique.mockResolvedValue(userOnlyRequests);

    const res = await request(app).get("/api/users/me");

    expect(res.status).toBe(200);
    expect(res.body.data.stats).toBeUndefined();
    expect(mockPrisma.request.count).not.toHaveBeenCalled();
  });

  it("should omit stats when USER has VIEW_PROFILE_STATS but lacks RECEIVE_REQUESTS", async () => {
    const userOnlyStatsPerm = {
      ...mockUser,
      role: { id: ROLE_USER, name: "USER", permissions: ["VIEW_PROFILE_STATS"] },
    };
    protectMock.handler.mockImplementationOnce((req: any, _res: any, next: any) => {
      req.user = userOnlyStatsPerm;
      next();
    });
    mockPrisma.user.findUnique.mockResolvedValue(userOnlyStatsPerm);

    const res = await request(app).get("/api/users/me");

    expect(res.status).toBe(200);
    expect(res.body.data.stats).toBeUndefined();
    expect(mockPrisma.request.count).not.toHaveBeenCalled();
  });

  it("should return profile with stats when USER has both VIEW_PROFILE_STATS and RECEIVE_REQUESTS", async () => {
    const salesUser = {
      ...mockUser,
      role: { id: ROLE_USER, name: "USER", permissions: ["VIEW_PROFILE_STATS", "RECEIVE_REQUESTS"] },
      profileImageUrl: "http://img/a.png",
      personalPhoneCode: "+20",
      personalPhone: "1012345678",
      workPhoneCode: "+966",
      workPhone: "501234567",
    };
    protectMock.handler.mockImplementationOnce((req: any, _res: any, next: any) => {
      req.user = salesUser;
      next();
    });
    mockPrisma.user.findUnique.mockResolvedValue(salesUser);

    const res = await request(app).get("/api/users/me");

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.user.id).toBe(USER_ID);
    expect(res.body.data.stats.current.activeDeals).toBe(2);
    expect(res.body.data.stats.performance.wonDeals).toBe(2);
    expect(res.body.data.stats.performance.winRate).toBe("100.0%");
    expect(res.body.data.stats.warnings.total).toBe(3);
  });
});

describe("PATCH /api/users/me — Update own profile", () => {
  it("should update name and phones and omit stats for ADMIN", async () => {
    const updatedUser = { ...mockAdminUser, name: "Updated Admin", personalPhoneCode: "+20", personalPhone: "1012345678", workPhoneCode: "+966", workPhone: "501234567", profileImageUrl: null };
    mockPrisma.user.update.mockResolvedValue(updatedUser);

    const res = await request(app)
      .patch("/api/users/me")
      .send({ name: "Updated Admin", personalPhoneCode: "+20", personalPhone: "1012345678", workPhoneCode: "+966", workPhone: "501234567" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.user.name).toBe("Updated Admin");
    expect(res.body.data.user.workPhone).toBe("501234567");
    expect(res.body.data.stats).toBeUndefined();
    expect(mockPrisma.request.count).not.toHaveBeenCalled();
    expect(mockPrisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: ADMIN_ID },
        data: { name: "Updated Admin", personalPhoneCode: "+20", personalPhone: "1012345678", workPhoneCode: "+966", workPhone: "501234567" },
      }),
    );
  });

  it("should include stats when a USER with VIEW_PROFILE_STATS and RECEIVE_REQUESTS updates their profile", async () => {
    const salesUser = {
      ...mockUser,
      role: { id: ROLE_USER, name: "USER", permissions: ["VIEW_PROFILE_STATS", "RECEIVE_REQUESTS"] },
    };
    protectMock.handler.mockImplementationOnce((req: any, _res: any, next: any) => {
      req.user = salesUser;
      next();
    });
    mockPrisma.user.update.mockResolvedValue({ ...salesUser, name: "Updated User" });

    const res = await request(app)
      .patch("/api/users/me")
      .send({ name: "Updated User" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.user.name).toBe("Updated User");
    expect(res.body.data.stats.current.activeDeals).toBe(2);
  });

  it("should omit stats when a USER without VIEW_PROFILE_STATS/RECEIVE_REQUESTS updates their profile", async () => {
    const nonSalesUser = {
      ...mockUser,
      role: { id: ROLE_USER, name: "USER", permissions: [] },
    };
    protectMock.handler.mockImplementationOnce((req: any, _res: any, next: any) => {
      req.user = nonSalesUser;
      next();
    });
    mockPrisma.user.update.mockResolvedValue({ ...nonSalesUser, name: "Updated Non-Sales" });

    const res = await request(app)
      .patch("/api/users/me")
      .send({ name: "Updated Non-Sales" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.user.name).toBe("Updated Non-Sales");
    expect(res.body.data.stats).toBeUndefined();
    expect(mockPrisma.request.count).not.toHaveBeenCalled();
  });
});

describe("POST /api/users — Create user", () => {
  it("should create a user with role defaulting to USER", async () => {
    const userRole = { id: ROLE_USER, name: "USER" };
    mockPrisma.user.findUnique.mockResolvedValue(null);
    mockPrisma.role.findUnique.mockResolvedValue(userRole);
    mockPrisma.user.create.mockResolvedValue(mockUser);

    const res = await request(app)
      .post("/api/users")
      .send({
        name: "John Doe",
        email: "john@test.com",
        password: "12345",
        passwordConfirm: "12345",
      });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data.id).toBe(USER_ID);
    expect(mockPrisma.role.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { name: "USER" } }),
    );
    expect(mockPrisma.user.create).toHaveBeenCalled();
  });

  it("should return 400 when passwords do not match", async () => {
    mockPrisma.user.findUnique.mockResolvedValue(null);

    const res = await request(app)
      .post("/api/users")
      .send({
        name: "John Doe",
        email: "john@test.com",
        password: "12345",
        passwordConfirm: "different",
      });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it("should return 400 when email already exists", async () => {
    mockPrisma.user.findUnique.mockResolvedValue(mockUser);

    const res = await request(app)
      .post("/api/users")
      .send({
        name: "John Doe",
        email: "john@test.com",
        password: "12345",
        passwordConfirm: "12345",
      });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });
});

describe("PATCH /api/users/:id — Update user", () => {
  it("should update a user and auto-sync department/company from teamId", async () => {
    const existingUser = {
      id: USER_ID,
      role: { id: ROLE_USER, name: "USER" },
    };
    const team = {
      id: "c0000000-0000-4000-8000-000000000001",
      departmentId: "d0000000-0000-4000-8000-000000000001",
      department: { id: "d0000000-0000-4000-8000-000000000001", companyId: "e0000000-0000-4000-8000-000000000001" },
    };
    const updatedUser = {
      ...mockUser,
      teamId: team.id,
      departmentId: team.department.id,
      companyId: team.department.companyId,
    };

    mockPrisma.user.findUnique.mockResolvedValueOnce(existingUser);
    mockPrisma.team.findUnique.mockResolvedValue(team);
    mockPrisma.user.update.mockResolvedValue(updatedUser);

    const res = await request(app)
      .patch(`/api/users/${USER_ID}`)
      .send({ teamId: team.id });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.teamId).toBe(team.id);
    expect(res.body.data.departmentId).toBe(team.department.id);
    expect(mockPrisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          teamId: team.id,
          departmentId: team.department.id,
          companyId: team.department.companyId,
        }),
      }),
    );
  });

  it("should block assigning MANAGER role", async () => {
    const existingUser = {
      id: USER_ID,
      role: { id: ROLE_USER, name: "USER" },
    };
    const managerRole = { id: ROLE_MGR, name: "MANAGER" };

    mockPrisma.user.findUnique.mockResolvedValueOnce(existingUser);
    mockPrisma.role.findUnique.mockResolvedValue(managerRole);

    const res = await request(app)
      .patch(`/api/users/${USER_ID}`)
      .send({ roleId: ROLE_MGR });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it("should block updating yourself", async () => {
    const selfUser = {
      id: ADMIN_ID,
      role: { id: ROLE_ADMIN, name: "ADMIN" },
    };

    mockPrisma.user.findUnique.mockResolvedValueOnce(selfUser);

    const res = await request(app)
      .patch(`/api/users/${ADMIN_ID}`)
      .send({ name: "Hacker" });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });
});

describe("DELETE /api/users/:id — Delete user", () => {
  it("should delete a user successfully", async () => {
    const deletableUser = {
      id: USER_ID,
      role: { id: ROLE_USER, name: "USER" },
      ledTeam: null,
      headedDepartment: null,
    };

    mockPrisma.user.findUnique.mockResolvedValue(deletableUser);
    mockPrisma.chat.count.mockResolvedValue(0);
    mockPrisma.user.updateMany.mockResolvedValue({ count: 0 });
    mockPrisma.refreshToken.updateMany.mockResolvedValue({ count: 0 });
    mockPrisma.user.delete.mockResolvedValue({ id: USER_ID });

    const res = await request(app).delete(`/api/users/${USER_ID}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockPrisma.user.delete).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: USER_ID } }),
    );
  });

  it("should block deleting a MANAGER", async () => {
    const managerUser = {
      id: USER_ID,
      role: { id: ROLE_MGR, name: "MANAGER" },
      ledTeam: null,
      headedDepartment: null,
    };

    mockPrisma.user.findUnique.mockResolvedValue(managerUser);

    const res = await request(app).delete(`/api/users/${USER_ID}`);

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it("should block deleting a user who leads a team", async () => {
    const teamLeader = {
      id: USER_ID,
      role: { id: ROLE_USER, name: "USER" },
      ledTeam: { id: TEAM_ID, name: "Alpha" },
      headedDepartment: null,
    };

    mockPrisma.user.findUnique.mockResolvedValue(teamLeader);

    const res = await request(app).delete(`/api/users/${USER_ID}`);

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it("should block deleting a user who heads a department", async () => {
    const deptHead = {
      id: USER_ID,
      role: { id: ROLE_USER, name: "USER" },
      ledTeam: null,
      headedDepartment: { id: DEPT_ID, name: "Engineering" },
    };

    mockPrisma.user.findUnique.mockResolvedValue(deptHead);

    const res = await request(app).delete(`/api/users/${USER_ID}`);

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });
});

describe("Review Scope — GET & PUT /api/users/:id/review-scope", () => {
  const TARGET_USER_1 = "a0000000-0000-4000-8000-000000000021";
  const TARGET_TEAM_1 = "c0000000-0000-4000-8000-000000000021";
  const COMPANY_1 = "b0000000-0000-4000-8000-000000000001";

  it("should reject updating review scope if the user lacks REVIEW_USERS permission", async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      id: USER_ID,
      companyId: COMPANY_1,
      managedCompany: null,
      role: { id: ROLE_USER, name: "USER", permissions: ["READ_WHATSAPP"] },
    });

    const res = await request(app)
      .put(`/api/users/${USER_ID}/review-scope`)
      .send({ userIds: [TARGET_USER_1], teamIds: [] });

    expect(res.status).toBe(400);
    expect(res.body.message).toContain("REVIEW_USERS");
  });

  it("should update review scope with users from different teams and whole teams", async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce({
      id: USER_ID,
      companyId: COMPANY_1,
      managedCompany: null,
      role: { id: ROLE_USER, name: "REVIEWER", permissions: ["REVIEW_USERS"] },
    });

    mockPrisma.user.findMany.mockResolvedValue([
      {
        id: TARGET_USER_1,
        name: "Rep 1",
        email: "rep1@test.com",
        teamId: TEAM_ID,
        companyId: COMPANY_1,
        managedCompany: null,
        team: { id: TEAM_ID, name: "Team A" },
      },
    ]);
    mockPrisma.team.findMany.mockResolvedValue([
      {
        id: TARGET_TEAM_1,
        name: "Team B",
        departmentId: DEPT_ID,
        department: { id: DEPT_ID, name: "Sales", companyId: COMPANY_1 },
      },
    ]);
    mockPrisma.userReviewTarget.deleteMany.mockResolvedValue({ count: 0 });
    mockPrisma.teamReviewTarget.deleteMany.mockResolvedValue({ count: 0 });
    mockPrisma.userReviewTarget.createMany.mockResolvedValue({ count: 1 });
    mockPrisma.teamReviewTarget.createMany.mockResolvedValue({ count: 1 });

    const res = await request(app)
      .put(`/api/users/${USER_ID}/review-scope`)
      .send({ userIds: [TARGET_USER_1], teamIds: [TARGET_TEAM_1] });

    expect(res.status).toBe(200);
    expect(res.body.data.reviewerId).toBe(USER_ID);
    expect(res.body.data.users).toHaveLength(1);
    expect(res.body.data.teams).toHaveLength(1);
    expect(mockPrisma.userReviewTarget.createMany).toHaveBeenCalledWith({
      data: [{ reviewerId: USER_ID, targetUserId: TARGET_USER_1 }],
      skipDuplicates: true,
    });
    expect(mockPrisma.teamReviewTarget.createMany).toHaveBeenCalledWith({
      data: [{ reviewerId: USER_ID, teamId: TARGET_TEAM_1 }],
      skipDuplicates: true,
    });
  });

  it("should return review scope on GET /api/users/:id/review-scope", async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      id: USER_ID,
      name: "Reviewer",
      email: "reviewer@test.com",
      companyId: COMPANY_1,
      managedCompany: null,
      role: { id: ROLE_USER, name: "REVIEWER", permissions: ["REVIEW_USERS"] },
      reviewUserTargets: [
        {
          targetUser: {
            id: TARGET_USER_1,
            name: "Rep 1",
            email: "rep1@test.com",
            teamId: TEAM_ID,
            team: { id: TEAM_ID, name: "Team A" },
          },
        },
      ],
      reviewTeamTargets: [],
    });

    const res = await request(app).get(`/api/users/${USER_ID}/review-scope`);

    expect(res.status).toBe(200);
    expect(res.body.data.hasReviewPermission).toBe(true);
    expect(res.body.data.users).toHaveLength(1);
    expect(res.body.data.teams).toHaveLength(0);
  });
});
