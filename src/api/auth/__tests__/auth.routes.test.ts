import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";

vi.mock("../../../middlewares/protectRoutes.js", () => ({
  protect: (req: any, _res: any, next: any) => {
    req.user = {
      id: "user-123",
      name: "Test User",
      email: "test@test.com",
      role: { id: "role-123", name: "ADMIN", permissions: [] },
    };
    next();
  },
  authorize: () => (_req: any, _res: any, next: any) => next(),
  getSessionId: (req: any) => req.sessionId,
  restrictTo: () => (_req: any, _res: any, next: any) => next(),
}));

vi.mock("../../../env.js", () => ({
  default: {
    FRONTEND_URL: "http://frontend.test",
    FLUTTER_URL: "http://flutter.test",
    JWT_REFRESH_SECRET: "test-refresh-secret",
  },
}));

const prismaMock = vi.hoisted(() => ({
  user: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  invitation: {
    findFirst: vi.fn(),
    updateMany: vi.fn(),
  },
  company: {
    updateMany: vi.fn(),
  },
  team: {
    updateMany: vi.fn(),
  },
  refreshToken: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    delete: vi.fn(),
  },
  $transaction: vi.fn(),
}));

vi.mock("../../../lib/prisma.js", () => ({ prisma: prismaMock }));

const jwtMock = vi.hoisted(() => ({
  generateSignToken: vi.fn(() => "mocked-access-token"),
  generateRefreshToken: vi.fn(() => "mocked-refresh-token"),
  hashToken: vi.fn((token: string) => `hashed-${token}`),
}));

vi.mock("../../../utils/jwt.js", () => jwtMock);

const generateTokenMock = vi.hoisted(() => ({
  generateToken: vi.fn(() => "mocked-generate-token"),
}));

vi.mock("../../../lib/generateToken.js", () => generateTokenMock);

const emailMock = vi.hoisted(() => ({
  Email: vi.fn(function (this: any) {
    this.sendInvitation = vi.fn().mockResolvedValue(undefined);
    this.sendPasswordReset = vi.fn().mockResolvedValue(undefined);
  }),
}));

vi.mock("../../../utils/email.js", () => emailMock);

const authServiceMock = vi.hoisted(() => ({
  createRefreshTokenInDb: vi.fn(),
  createSessionInDb: vi.fn(),
  captureSessionMeta: (_req: any, _res: any, next: any) => next(),
  deleteDeviceTokensForSessions: vi.fn().mockResolvedValue(undefined),
  deleteDeviceTokensForInactiveSession: vi.fn().mockResolvedValue(undefined),
  deleteDeviceTokensForUser: vi.fn().mockResolvedValue(undefined),
  getUserByMagicToken: vi.fn(),
  MAX_ACTIVE_SESSIONS: 2,
  normalizePlatform: vi.fn((value: string) => value || "web"),
  sendRefreshToken: vi.fn(),
  sessionMetaFromRequest: vi.fn(() => ({})),
}));

vi.mock("../auth.service.js", () => authServiceMock);

const passwordMock = vi.hoisted(() => ({
  hashPassword: vi.fn(async (password: string) => `hashed-${password}`),
}));

vi.mock("../../../utils/password.js", () => passwordMock);

vi.mock("../../groups/group.service.js", () => ({
  syncUserTeamGroup: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("jsonwebtoken", () => ({
  default: {
    sign: vi.fn(() => "mocked-jwt-sign"),
    verify: vi.fn(() => ({ id: "user-123", iat: Math.floor(Date.now() / 1000) })),
  },
}));

import router from "../auth.routes.js";

function createApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/auth", router);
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

describe("GET /invitations/open/:token — Open Invitation in App", () => {
  it("should redirect to flutter app invitation signup URL", async () => {
    const res = await request(app).get("/api/auth/invitations/open/invite-token-123");

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(
      "http://flutter.test/signup?invitationToken=invite-token-123",
    );
  });

  it("should preserve custom URL scheme like mycrm:// without extra slashes", async () => {
    const { default: mockedEnv } = await import("../../../env.js");
    const originalFlutterUrl = mockedEnv.FLUTTER_URL;
    mockedEnv.FLUTTER_URL = "mycrm://";

    try {
      const res = await request(app).get("/api/auth/invitations/open/invite-token-123");

      expect(res.status).toBe(302);
      expect(res.headers.location).toBe(
        "mycrm://signup?invitationToken=invite-token-123",
      );
    } finally {
      mockedEnv.FLUTTER_URL = originalFlutterUrl;
    }
  });
});

describe("GET /login/:token — Redirect", () => {
  it("should redirect to frontend URL for desktop user-agent", async () => {
    const res = await request(app)
      .get("/api/auth/login/some-token")
      .set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64)");

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("http://frontend.test/some-token");
  });

  it("should redirect to flutter URL for mobile user-agent", async () => {
    const res = await request(app)
      .get("/api/auth/login/mobile-token")
      .set("User-Agent", "Mozilla/5.0 (iPhone; CPU iPhone OS 14_0)");

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("http://flutter.test/mobile-token");
  });
});

describe("POST /login/:token — Exchange Magic Link Token", () => {
  it("should return tokens for valid magic token", async () => {
    const mockUser = {
      id: "user-123",
      name: "Test",
      email: "test@test.com",
      role: { name: "USER", permissions: [] },
    };
    authServiceMock.getUserByMagicToken.mockResolvedValue(mockUser);
    prismaMock.user.update.mockResolvedValue({ ...mockUser, magicToken: null, magicTokenExpiry: null });

    const res = await request(app).post("/api/auth/login/valid-token");

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("success");
    expect(res.body.token).toBe("mocked-access-token");
    expect(res.body.refreshToken).toBe("mocked-refresh-token");
    expect(res.body.user).toEqual(mockUser);
    expect(authServiceMock.getUserByMagicToken).toHaveBeenCalledWith("hashed-valid-token");
    expect(prismaMock.user.update).toHaveBeenCalledWith({
      where: { id: mockUser.id },
      data: { magicToken: null, magicTokenExpiry: null },
    });
    expect(jwtMock.generateSignToken).toHaveBeenCalledWith({ id: mockUser.id });
    expect(authServiceMock.createRefreshTokenInDb).toHaveBeenCalled();
  });

  it("should return 400 for invalid magic token", async () => {
    authServiceMock.getUserByMagicToken.mockResolvedValue(null);

    const res = await request(app).post("/api/auth/login/invalid-token");

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("رمز غير صالح أو منتهي الصلاحية");
  });
});

describe("Invitation signup", () => {
  const invitation = {
    id: "invitation-1",
    email: "new@test.com",
    roleId: "role-user",
    companyId: "company-1",
    departmentId: "department-1",
    teamId: "team-1",
    acceptedAt: null,
    expiresAt: new Date(Date.now() + 60_000),
  };

  it("returns invitation details for a valid signup link", async () => {
    prismaMock.invitation.findFirst.mockResolvedValue({
      ...invitation,
      company: { id: "company-1", name: "Company" },
      department: { id: "department-1", name: "Department" },
      team: { id: "team-1", name: "Team" },
      role: { id: "role-user", name: "USER" },
    });

    const res = await request(app).get("/api/auth/invitations/invite-token");

    expect(res.status).toBe(200);
    expect(res.body.data.email).toBe("new@test.com");
    expect(res.body.data.role.name).toBe("USER");
    expect(prismaMock.invitation.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          tokenHash: "hashed-invite-token",
        }),
      }),
    );
  });

  it("returns distinct error for invalid invitation token on GET", async () => {
    prismaMock.invitation.findFirst.mockResolvedValue(null);

    const res = await request(app).get("/api/auth/invitations/unknown-token");

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("الدعوة غير صالحة");
  });

  it("returns distinct error for already accepted invitation on GET", async () => {
    prismaMock.invitation.findFirst.mockResolvedValue({
      ...invitation,
      acceptedAt: new Date(Date.now() - 10_000),
    });

    const res = await request(app).get("/api/auth/invitations/used-token");

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("تم استخدام هذه الدعوة بالفعل");
  });

  it("returns distinct error for expired invitation on GET", async () => {
    prismaMock.invitation.findFirst.mockResolvedValue({
      ...invitation,
      expiresAt: new Date(Date.now() - 10_000),
    });

    const res = await request(app).get("/api/auth/invitations/expired-token");

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("انتهت صلاحية الدعوة، يرجى طلب دعوة جديدة");
  });

  it("creates the account, consumes the invite, and returns auth tokens", async () => {
    const user = {
      id: "user-new",
      email: "new@test.com",
      name: "New User",
      role: { id: "role-user", name: "USER", permissions: [] },
      company: { id: "company-1", name: "Company" },
      department: { id: "department-1", name: "Department" },
      team: { id: "team-1", name: "Team" },
    };
    prismaMock.invitation.findFirst.mockResolvedValue(invitation);
    prismaMock.user.findFirst.mockResolvedValue(null);
    prismaMock.invitation.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.user.create.mockResolvedValue(user);
    prismaMock.refreshToken.create.mockResolvedValue({});
    prismaMock.$transaction.mockImplementationOnce((callback: any) => callback(prismaMock));

    const res = await request(app)
      .post("/api/auth/invitations/accept")
      .send({
        token: "invite-token",
        name: "New User",
        email: "NEW@test.com",
        password: "password123",
        passwordConfirm: "password123",
      });

    expect(res.status).toBe(201);
    expect(res.body.data.user).toEqual(user);
    expect(res.body.data.token).toBe("mocked-access-token");
    expect(res.body.data.refreshToken).toBe("mocked-refresh-token");
    expect(prismaMock.user.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          email: "new@test.com",
          name: "New User",
          password: "hashed-password123",
          roleId: "role-user",
          companyId: "company-1",
          departmentId: "department-1",
          teamId: "team-1",
        }),
      }),
    );
    expect(prismaMock.invitation.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: invitation.id, acceptedAt: null, expiresAt: expect.any(Object) },
        data: { acceptedAt: expect.any(Date) },
      }),
    );
  });

  it("rejects expired invitations without hashing the submitted password", async () => {
    prismaMock.invitation.findFirst.mockResolvedValue({
      ...invitation,
      expiresAt: new Date(Date.now() - 10_000),
    });

    const res = await request(app)
      .post("/api/auth/invitations/accept")
      .send({
        token: "expired-token",
        name: "New User",
        email: "new@test.com",
        password: "Password1!",
        passwordConfirm: "Password1!",
      });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("انتهت صلاحية الدعوة، يرجى طلب دعوة جديدة");
    expect(passwordMock.hashPassword).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it("rejects already used invitations with a distinct message", async () => {
    prismaMock.invitation.findFirst.mockResolvedValue({
      ...invitation,
      acceptedAt: new Date(Date.now() - 10_000),
    });

    const res = await request(app)
      .post("/api/auth/invitations/accept")
      .send({
        token: "used-token",
        name: "New User",
        email: "new@test.com",
        password: "Password1!",
        passwordConfirm: "Password1!",
      });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("تم استخدام هذه الدعوة بالفعل");
    expect(passwordMock.hashPassword).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it("rejects unknown invitations with a distinct message", async () => {
    prismaMock.invitation.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .post("/api/auth/invitations/accept")
      .send({
        token: "unknown-token",
        name: "New User",
        email: "new@test.com",
        password: "Password1!",
        passwordConfirm: "Password1!",
      });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("الدعوة غير صالحة");
    expect(passwordMock.hashPassword).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it("rejects an email that differs from the invited address", async () => {
    prismaMock.invitation.findFirst.mockResolvedValue(invitation);

    const res = await request(app)
      .post("/api/auth/invitations/accept")
      .send({
        token: "invite-token",
        name: "New User",
        email: "other@test.com",
        password: "password123",
        passwordConfirm: "password123",
      });

    expect(res.status).toBe(400);
    expect(passwordMock.hashPassword).not.toHaveBeenCalled();
  });

  it("accepts an invitation without departmentId or teamId", async () => {
    const invitationWithoutDept = {
      ...invitation,
      departmentId: null,
      teamId: null,
    };
    const user = {
      id: "user-no-dept",
      email: "new@test.com",
      name: "New User",
      role: { id: "role-user", name: "USER", permissions: [] },
      company: { id: "company-1", name: "Company" },
      department: null,
      team: null,
    };
    prismaMock.invitation.findFirst.mockResolvedValue(invitationWithoutDept);
    prismaMock.user.findFirst.mockResolvedValue(null);
    prismaMock.invitation.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.user.create.mockResolvedValue(user);
    prismaMock.refreshToken.create.mockResolvedValue({});
    prismaMock.$transaction.mockImplementationOnce((callback: any) => callback(prismaMock));

    const res = await request(app)
      .post("/api/auth/invitations/accept")
      .send({
        token: "invite-token",
        name: "New User",
        email: "new@test.com",
        password: "password123",
        passwordConfirm: "password123",
      });

    expect(res.status).toBe(201);
    expect(res.body.data.user.department).toBeNull();
    expect(res.body.data.user.team).toBeNull();
    expect(prismaMock.user.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          departmentId: null,
          teamId: null,
        }),
      }),
    );
  });

  it("assigns the user as company manager when accepting a MANAGER invitation", async () => {
    const managerInvitation = {
      ...invitation,
      roleId: "role-manager",
      departmentId: null,
      teamId: null,
      role: { name: "MANAGER" },
      company: { id: "company-1", managerId: null },
    };
    const user = {
      id: "user-manager",
      email: "new@test.com",
      name: "Company Manager",
      role: { id: "role-manager", name: "MANAGER", permissions: [] },
      company: { id: "company-1", name: "Company", slug: "company" },
      department: null,
      team: null,
    };
    prismaMock.invitation.findFirst.mockResolvedValue(managerInvitation);
    prismaMock.user.findFirst.mockResolvedValue(null);
    prismaMock.invitation.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.user.create.mockResolvedValue(user);
    prismaMock.company.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.refreshToken.create.mockResolvedValue({});
    prismaMock.$transaction.mockImplementationOnce((callback: any) => callback(prismaMock));

    const res = await request(app)
      .post("/api/auth/invitations/accept")
      .send({
        token: "invite-token",
        name: "Company Manager",
        email: "new@test.com",
        password: "password123",
        passwordConfirm: "password123",
      });

    expect(res.status).toBe(201);
    expect(prismaMock.company.updateMany).toHaveBeenCalledWith({
      where: { id: "company-1", managerId: null },
      data: { managerId: "user-manager" },
    });
  });

  it("rejects accepting a MANAGER invitation if the company already has a manager", async () => {
    const managerInvitation = {
      ...invitation,
      roleId: "role-manager",
      role: { name: "MANAGER" },
      company: { id: "company-1", managerId: "existing-manager" },
    };
    prismaMock.invitation.findFirst.mockResolvedValue(managerInvitation);

    const res = await request(app)
      .post("/api/auth/invitations/accept")
      .send({
        token: "invite-token",
        name: "Second Manager",
        email: "new@test.com",
        password: "password123",
        passwordConfirm: "password123",
      });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("هذه الشركة لديها مدير بالفعل");
    expect(passwordMock.hashPassword).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it("rejects viewing a MANAGER invitation if the company already has a manager", async () => {
    prismaMock.invitation.findFirst.mockResolvedValue({
      ...invitation,
      company: { id: "company-1", name: "Company", slug: "company", managerId: "existing-manager" },
      department: null,
      team: null,
      role: { id: "role-manager", name: "MANAGER" },
    });

    const res = await request(app).get("/api/auth/invitations/invite-token");

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("هذه الشركة لديها مدير بالفعل");
  });

  it("rejects accepting a MANAGER invitation if company manager is assigned concurrently", async () => {
    const managerInvitation = {
      ...invitation,
      roleId: "role-manager",
      departmentId: null,
      teamId: null,
      role: { name: "MANAGER" },
      company: { id: "company-1", managerId: null },
    };
    const user = {
      id: "user-manager",
      email: "new@test.com",
      name: "Company Manager",
      role: { id: "role-manager", name: "MANAGER", permissions: [] },
      company: { id: "company-1", name: "Company", slug: "company" },
      department: null,
      team: null,
    };
    prismaMock.invitation.findFirst.mockResolvedValue(managerInvitation);
    prismaMock.user.findFirst.mockResolvedValue(null);
    prismaMock.invitation.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.user.create.mockResolvedValue(user);
    prismaMock.company.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.$transaction.mockImplementationOnce((callback: any) => callback(prismaMock));

    const res = await request(app)
      .post("/api/auth/invitations/accept")
      .send({
        token: "invite-token",
        name: "Company Manager",
        email: "new@test.com",
        password: "password123",
        passwordConfirm: "password123",
      });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("هذه الشركة لديها مدير بالفعل");
    expect(prismaMock.refreshToken.create).not.toHaveBeenCalled();
  });

  it("assigns the user as team leader when accepting a TEAM_LEADER invitation", async () => {
    const teamLeaderInvitation = {
      ...invitation,
      roleId: "role-team-leader",
      role: { name: "TEAM_LEADER" },
      company: { id: "company-1", managerId: "manager-1" },
      team: { id: "team-1", leaderId: null },
    };
    const user = {
      id: "user-leader",
      email: "new@test.com",
      name: "Team Leader",
      role: { id: "role-team-leader", name: "TEAM_LEADER", permissions: [] },
      company: { id: "company-1", name: "Company", slug: "company" },
      department: { id: "department-1", name: "Department" },
      team: { id: "team-1", name: "Team" },
    };
    prismaMock.invitation.findFirst.mockResolvedValue(teamLeaderInvitation);
    prismaMock.user.findFirst.mockResolvedValue(null);
    prismaMock.invitation.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.user.create.mockResolvedValue(user);
    prismaMock.team.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.refreshToken.create.mockResolvedValue({});
    prismaMock.$transaction.mockImplementationOnce((callback: any) => callback(prismaMock));

    const res = await request(app)
      .post("/api/auth/invitations/accept")
      .send({
        token: "invite-token",
        name: "Team Leader",
        email: "new@test.com",
        password: "password123",
        passwordConfirm: "password123",
      });

    expect(res.status).toBe(201);
    expect(prismaMock.team.updateMany).toHaveBeenCalledWith({
      where: { id: "team-1", leaderId: null },
      data: { leaderId: "user-leader" },
    });
  });

  it("rejects accepting a TEAM_LEADER invitation if the team already has a leader", async () => {
    const teamLeaderInvitation = {
      ...invitation,
      roleId: "role-team-leader",
      role: { name: "TEAM_LEADER" },
      company: { id: "company-1", managerId: "manager-1" },
      team: { id: "team-1", leaderId: "existing-leader" },
    };
    prismaMock.invitation.findFirst.mockResolvedValue(teamLeaderInvitation);

    const res = await request(app)
      .post("/api/auth/invitations/accept")
      .send({
        token: "invite-token",
        name: "Second Leader",
        email: "new@test.com",
        password: "password123",
        passwordConfirm: "password123",
      });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("هذا الفريق لديه قائد بالفعل");
    expect(passwordMock.hashPassword).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it("rejects viewing a TEAM_LEADER invitation if the team already has a leader", async () => {
    prismaMock.invitation.findFirst.mockResolvedValue({
      ...invitation,
      company: { id: "company-1", name: "Company", slug: "company", managerId: "manager-1" },
      department: { id: "department-1", name: "Department" },
      team: { id: "team-1", name: "Team", leaderId: "existing-leader" },
      role: { id: "role-team-leader", name: "TEAM_LEADER" },
    });

    const res = await request(app).get("/api/auth/invitations/invite-token");

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("هذا الفريق لديه قائد بالفعل");
  });
});

describe("POST /login — Send Magic Link Email", () => {
  it("should send magic link email for existing user", async () => {
    const mockUser = { id: "user-123", email: "test@test.com", name: "Test User" };
    prismaMock.user.findUnique.mockResolvedValue(mockUser);
    prismaMock.user.update.mockResolvedValue(mockUser);

    const res = await request(app)
      .post("/api/auth/login")
      .send({ email: "test@test.com" });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("success");
    expect(res.body.message).toBe("تم إرسال رسالة التحقق إلى بريدك الإلكتروني");
    expect(emailMock.Email).toHaveBeenCalledWith(mockUser, expect.objectContaining({ url: expect.any(String) }));
    expect(prismaMock.user.update).toHaveBeenCalledWith({
      where: { email: "test@test.com" },
      data: expect.objectContaining({ magicToken: expect.any(String), magicTokenExpiry: expect.any(Date) }),
    });
  });

  it("should return 404 for unknown email", async () => {
    prismaMock.user.findUnique.mockResolvedValue(null);

    const res = await request(app)
      .post("/api/auth/login")
      .send({ email: "unknown@test.com" });

    expect(res.status).toBe(404);
    expect(res.body.status).toBe("failed");
    expect(res.body.message).toBe("يجب على المدير دعوتك أولاً");
  });
});

describe("POST /refresh — Refresh JWT Token", () => {
  it("should return new tokens for valid refresh token", async () => {
    const mockDbToken = {
      token: "hashed-valid-refresh",
      userId: "user-123",
      revoked: false,
      expiresAt: new Date(Date.now() + 86400000),
      updatedAt: new Date(),
    };
    const mockUser = { id: "user-123", name: "Test", email: "test@test.com" };

    prismaMock.refreshToken.findUnique.mockResolvedValue(mockDbToken);
    prismaMock.user.findUnique.mockResolvedValue(mockUser);
    prismaMock.$transaction.mockResolvedValue([{}, {}]);

    const res = await request(app)
      .post("/api/auth/refresh")
      .send({ refreshToken: "valid-refresh" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.message).toBe("تم تحديث الرمز بنجاح");
    expect(res.body.data.accessToken).toBe("mocked-access-token");
    expect(res.body.data.refreshToken).toBe("mocked-refresh-token");
    expect(prismaMock.$transaction).toHaveBeenCalled();
  });

  it("should return 401 when refresh token is not found in DB", async () => {
    prismaMock.refreshToken.findUnique.mockResolvedValue(null);

    const res = await request(app)
      .post("/api/auth/refresh")
      .send({ refreshToken: "nonexistent" });

    expect(res.status).toBe(401);
    expect(res.body.message).toBe("الرمز غير موجود أو لا يخصك");
  });

  it("should return 403 when revoked token is beyond grace period", async () => {
    const mockDbToken = {
      token: "hashed-revoked",
      userId: "user-123",
      revoked: true,
      expiresAt: new Date(Date.now() + 86400000),
      updatedAt: new Date(Date.now() - 10000),
    };

    prismaMock.refreshToken.findUnique.mockResolvedValue(mockDbToken);
    prismaMock.refreshToken.updateMany.mockResolvedValue({ count: 1 });

    const res = await request(app)
      .post("/api/auth/refresh")
      .send({ refreshToken: "revoked-token" });

    expect(res.status).toBe(403);
    expect(res.body.message).toBe("تم اكتشاف استخدام مشبوه لرمز التحديث. تم تسجيل الخروج من جميع الجلسات.");
    expect(prismaMock.refreshToken.updateMany).toHaveBeenCalledWith({
      where: { userId: "user-123" },
      data: expect.objectContaining({ revoked: true }),
    });
  });

  it("should return 401 when refresh token is expired in DB", async () => {
    const mockDbToken = {
      token: "hashed-expired",
      userId: "user-123",
      revoked: false,
      expiresAt: new Date(Date.now() - 86400000),
      updatedAt: new Date(),
    };

    prismaMock.refreshToken.findUnique.mockResolvedValue(mockDbToken);
    prismaMock.refreshToken.delete.mockResolvedValue({});

    const res = await request(app)
      .post("/api/auth/refresh")
      .send({ refreshToken: "expired-token" });

    expect(res.status).toBe(401);
    expect(res.body.message).toBe("انتهت صلاحية رمز التحديث. يرجى تسجيل الدخول مرة أخرى.");
    expect(prismaMock.refreshToken.delete).toHaveBeenCalledWith({
      where: { token: "hashed-expired-token" },
    });
  });

  it("should return 401 when jwt.verify throws", async () => {
    const jwt = await import("jsonwebtoken");
    (jwt.default.verify as any).mockImplementationOnce(() => { throw new Error("jwt expired"); });

    const res = await request(app)
      .post("/api/auth/refresh")
      .send({ refreshToken: "bad-token" });

    expect(res.status).toBe(401);
    expect(res.body.message).toBe("رمز تحديث غير صالح أو منتهي الصلاحية");
  });
});

describe("POST /logout — Revoke Refresh Token", () => {
  it("should revoke refresh token and update lastLogout", async () => {
    prismaMock.refreshToken.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.user.update.mockResolvedValue({});

    const res = await request(app)
      .post("/api/auth/logout")
      .send({ refreshToken: "some-token" });

    expect(res.status).toBe(200);
    expect(res.body.message).toBe("تم تسجيل الخروج بنجاح");
    expect(prismaMock.refreshToken.updateMany).toHaveBeenCalledWith({
      where: { token: "hashed-some-token", userId: "user-123", revoked: false },
      data: { revoked: true, revokedAt: expect.any(Date), updatedAt: expect.any(Date) },
    });
    expect(prismaMock.user.update).toHaveBeenCalledWith({
      where: { id: "user-123" },
      data: { lastLogout: expect.any(Date) },
    });
  });
});

describe("POST /logout-all — Revoke All Refresh Tokens", () => {
  it("should revoke all refresh tokens for user", async () => {
    prismaMock.refreshToken.updateMany.mockResolvedValue({ count: 3 });
    prismaMock.user.update.mockResolvedValue({});

    const res = await request(app).post("/api/auth/logout-all");

    expect(res.status).toBe(200);
    expect(res.body.message).toBe("تم تسجيل الخروج من جميع الأجهزة");
    expect(prismaMock.refreshToken.updateMany).toHaveBeenCalledWith({
      where: { userId: "user-123", revoked: false },
      data: { revoked: true, revokedAt: expect.any(Date), updatedAt: expect.any(Date) },
    });
    expect(prismaMock.user.update).toHaveBeenCalledWith({
      where: { id: "user-123" },
      data: { lastLogout: expect.any(Date) },
    });
  });
});
