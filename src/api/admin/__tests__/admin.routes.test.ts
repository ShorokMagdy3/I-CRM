import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";

const mockAuthUser = vi.hoisted(() => ({
  current: {
    id: "user-123",
    name: "Test Admin",
    email: "admin@test.com",
    password: "hashed-password",
    companyId: undefined as string | undefined,
    role: {
      id: "role-123",
      name: "ADMIN",
      permissions: ["INVITE_USER", "CREATE_USER", "READ_USERS"],
    },
  },
}));

vi.mock("../../../middlewares/protectRoutes.js", () => ({
  protect: (req: any, _res: any, next: any) => {
    req.user = mockAuthUser.current;
    next();
  },
  restrictTo: () => (_req: any, _res: any, next: any) => next(),
  authorize: () => (_req: any, _res: any, next: any) => next(),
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
    findMany: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  refreshToken: {
    findUnique: vi.fn(),
    create: vi.fn(),
    updateMany: vi.fn(),
  },
  role: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
  },
  invitation: {
    findFirst: vi.fn(),
    create: vi.fn(),
    delete: vi.fn(),
    deleteMany: vi.fn(),
    updateMany: vi.fn(),
  },
  company: {
    findUnique: vi.fn(),
  },
  department: {
    findUnique: vi.fn(),
  },
  team: {
    findUnique: vi.fn(),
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

const passwordMock = vi.hoisted(() => ({
  hashPassword: vi.fn((pass: string) => `hashed-${pass}`),
  comparePassword: vi.fn(() => true),
}));

vi.mock("../../../utils/password.js", () => passwordMock);

const generateTokenMock = vi.hoisted(() => ({
  generateToken: vi.fn(() => "mocked-generate-token"),
}));

vi.mock("../../../lib/generateToken.js", () => generateTokenMock);

const randomCodeMock = vi.hoisted(() => ({
  generateRandomCode: vi.fn(() => "ABC123"),
}));

vi.mock("../../../utils/randomCode.js", () => randomCodeMock);

const emailMock = vi.hoisted(() => ({
  Email: vi.fn(function (this: any) {
    this.sendInvitation = vi.fn().mockResolvedValue(undefined);
    this.sendPasswordReset = vi.fn().mockResolvedValue(undefined);
  }),
}));

vi.mock("../../../utils/email.js", () => emailMock);

const authServiceMock = vi.hoisted(() => ({
  createRefreshTokenInDb: vi.fn(),
  getAdminUser: vi.fn(),
  captureSessionMeta: (_req: any, _res: any, next: any) => next(),
  sessionMetaFromRequest: vi.fn(() => ({})),
  deleteDeviceTokensForUser: vi.fn(),
}));

vi.mock("../../groups/group.service.js", () => ({ syncUserTeamGroup: vi.fn() }));

vi.mock("../../auth/auth.service.js", () => authServiceMock);

import router from "../admin.routes.js";

function createApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/admin", router);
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
  mockAuthUser.current = {
    id: "user-123",
    name: "Test Admin",
    email: "admin@test.com",
    password: "hashed-password",
    companyId: undefined,
    role: {
      id: "role-123",
      name: "ADMIN",
      permissions: ["INVITE_USER", "CREATE_USER", "READ_USERS"],
    },
  };
});

describe("POST /create-admin — MANAGER-only, creates admin user", () => {
  it("should create admin with matching passwords", async () => {
    prismaMock.user.findUnique.mockResolvedValue(null);
    const createdUser = {
      id: "admin-1",
      name: "New Admin",
      email: "newadmin@test.com",
      password: "hashed-password123",
      roleId: "role-admin",
    };
    prismaMock.user.create.mockResolvedValue(createdUser);

    const res = await request(app)
      .post("/api/admin/create-admin")
      .send({
        name: "New Admin",
        email: "newadmin@test.com",
        password: "password123",
        passwordConfirm: "password123",
      });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.message).toBe("تم إنشاء المدير بنجاح");
    expect(passwordMock.hashPassword).toHaveBeenCalledWith("password123");
  });

  it("should return 400 for mismatched passwords", async () => {
    const res = await request(app)
      .post("/api/admin/create-admin")
      .send({
        name: "Admin",
        email: "admin@test.com",
        password: "password123",
        passwordConfirm: "different",
      });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("كلمتا المرور غير متطابقتين");
  });

  it("should return 400 when email already exists", async () => {
    prismaMock.user.findUnique.mockResolvedValue({ id: "existing", email: "existing@test.com" });

    const res = await request(app)
      .post("/api/admin/create-admin")
      .send({
        name: "Admin",
        email: "existing@test.com",
        password: "password123",
        passwordConfirm: "password123",
      });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("يوجد مستخدم بهذا البريد الإلكتروني بالفعل");
  });
});

describe("POST /login — Admin Password Login", () => {
  it("should return tokens for valid credentials", async () => {
    const mockUser = {
      id: "admin-1",
      password: "hashed-password123",
      name: "Admin User",
      role: { name: "ADMIN", permissions: [] },
    };
    authServiceMock.getAdminUser.mockResolvedValue(mockUser);
    passwordMock.comparePassword.mockResolvedValue(true);

    const res = await request(app)
      .post("/api/admin/login")
      .send({ email: "admin@test.com", password: "password123" });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("success");
    expect(res.body.token).toBe("mocked-access-token");
    expect(res.body.refreshToken).toBe("mocked-refresh-token");
    expect(authServiceMock.getAdminUser).toHaveBeenCalledWith("admin@test.com");
  });

  it("should return 401 for invalid password", async () => {
    const mockUser = {
      id: "admin-1",
      password: "hashed-password123",
      name: "Admin User",
      role: { name: "ADMIN", permissions: [] },
    };
    authServiceMock.getAdminUser.mockResolvedValue(mockUser);
    passwordMock.comparePassword.mockResolvedValue(false);

    const res = await request(app)
      .post("/api/admin/login")
      .send({ email: "admin@test.com", password: "wrong-password" });

    expect(res.status).toBe(401);
    expect(res.body.error).toBe("بريد إلكتروني أو كلمة مرور غير صالحة");
  });

  it("should return 401 for user without password", async () => {
    authServiceMock.getAdminUser.mockResolvedValue({
      id: "user-1",
      password: null,
      name: "No Pass",
      role: { name: "USER", permissions: [] },
    });

    const res = await request(app)
      .post("/api/admin/login")
      .send({ email: "nopass@test.com", password: "password123" });

    expect(res.status).toBe(401);
    // Same answer as a wrong password, so emails cannot be enumerated
    expect(res.body.error).toBe("بريد إلكتروني أو كلمة مرور غير صالحة");
  });
});

describe("POST /forgetPassword — Send Reset Code", () => {
  it("should send reset code for any registered user regardless of role", async () => {
    const mockUser = { id: "user-1", email: "user@test.com", name: "Regular User", isActive: true };
    prismaMock.user.findFirst.mockResolvedValue(mockUser);
    prismaMock.user.update.mockResolvedValue(mockUser);

    const res = await request(app)
      .post("/api/admin/forgetPassword")
      .send({ email: "User@Test.com" });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("success");
    expect(res.body.resendCodeToken).toBe("mocked-generate-token");
    expect(prismaMock.user.findFirst).toHaveBeenCalledWith({
      where: {
        email: { equals: "User@Test.com", mode: "insensitive" },
      },
    });
    expect(emailMock.Email).toHaveBeenCalledWith(mockUser, { code: "ABC123" });
  });

  it("should return generic 200 without sending email for deactivated user", async () => {
    const mockUser = { id: "user-2", email: "inactive@test.com", name: "Inactive", isActive: false };
    prismaMock.user.findFirst.mockResolvedValue(mockUser);

    const res = await request(app)
      .post("/api/admin/forgetPassword")
      .send({ email: "inactive@test.com" });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("success");
    expect(res.body.resendCodeToken).toBeUndefined();
    expect(prismaMock.user.update).not.toHaveBeenCalled();
  });

  it("should return generic 200 without leaking unregistered email", async () => {
    prismaMock.user.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .post("/api/admin/forgetPassword")
      .send({ email: "unknown@test.com" });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("success");
    expect(res.body.message).toBe("إذا كان البريد الإلكتروني مسجلاً لدينا، فسيتم إرسال رمز التحقق إليه");
    expect(res.body.resendCodeToken).toBeUndefined();
  });

  it("should return 429 when forgetPassword is requested within 60 seconds", async () => {
    const mockUser = {
      id: "user-1",
      email: "user@test.com",
      name: "User",
      isActive: true,
      lastResetCodeSentAt: new Date(Date.now() - 10_000),
    };
    prismaMock.user.findFirst.mockResolvedValue(mockUser);

    const res = await request(app)
      .post("/api/admin/forgetPassword")
      .send({ email: "user@test.com" });

    expect(res.status).toBe(429);
    expect(res.body.message).toBe("يرجى الانتظار قليلاً قبل الطلب مرة أخرى");
    expect(prismaMock.user.update).not.toHaveBeenCalled();
  });
});

describe("POST /resendCode — Resend Reset Code", () => {
  it("should resend code successfully", async () => {
    const mockUser = {
      id: "admin-1",
      email: "admin@test.com",
      lastResetCodeSentAt: new Date(Date.now() - 120000),
    };
    prismaMock.user.findFirst.mockResolvedValue(mockUser);
    prismaMock.user.update.mockResolvedValue(mockUser);

    const res = await request(app)
      .post("/api/admin/resendCode")
      .send({ resendCodeToken: "some-token" });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("success");
    expect(res.body.message).toBe("تم إرسال رسالة التحقق إلى بريدك الإلكتروني");
  });

  it("should return 404 for invalid resendCodeToken", async () => {
    prismaMock.user.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .post("/api/admin/resendCode")
      .send({ resendCodeToken: "invalid-token" });

    expect(res.status).toBe(404);
    expect(res.body.status).toBe("failed");
    expect(res.body.message).toBe("البريد الإلكتروني غير مسجل بهذا الرمز");
  });

  it("should return 429 when requested too soon", async () => {
    const mockUser = {
      id: "admin-1",
      email: "admin@test.com",
      lastResetCodeSentAt: new Date(Date.now() - 10000),
    };
    prismaMock.user.findFirst.mockResolvedValue(mockUser);

    const res = await request(app)
      .post("/api/admin/resendCode")
      .send({ resendCodeToken: "recent-token" });

    expect(res.status).toBe(429);
    expect(res.body.message).toBe("يرجى الانتظار قليلاً قبل الطلب مرة أخرى");
  });
});

describe("POST /verifyCode — Verify Reset Code", () => {
  it("should return verificationToken for valid code", async () => {
    const mockUser = { id: "admin-1", email: "admin@test.com" };
    prismaMock.user.findUnique.mockResolvedValue(mockUser);
    prismaMock.user.update.mockResolvedValue(mockUser);

    const res = await request(app)
      .post("/api/admin/verifyCode")
      .send({ code: "valid-code" });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("success");
    expect(res.body.verificationToken).toBe("mocked-generate-token");
    expect(prismaMock.user.findUnique).toHaveBeenCalledWith({
      where: { resetCode: "hashed-valid-code", codeExpiry: { gt: expect.any(Date) } },
    });
  });

  it("should return 400 for invalid code", async () => {
    prismaMock.user.findUnique.mockResolvedValue(null);

    const res = await request(app)
      .post("/api/admin/verifyCode")
      .send({ code: "bad-code" });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("رمز غير صالح");
  });
});

describe("POST /resetPassword/:token — Reset Password", () => {
  it("should reset password with matching passwords", async () => {
    const mockUser = { id: "admin-1" };
    prismaMock.user.findFirst.mockResolvedValue(mockUser);
    prismaMock.user.update.mockResolvedValue(mockUser);
    prismaMock.refreshToken.updateMany.mockResolvedValue({ count: 1 });

    const res = await request(app)
      .post("/api/admin/resetPassword/valid-token")
      .send({ password: "new-password", passwordConfirm: "new-password" });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("success");
    expect(res.body.message).toBe("تم تحديث كلمة المرور بنجاح، يرجى تسجيل الدخول مرة أخرى");
    expect(passwordMock.hashPassword).toHaveBeenCalledWith("new-password");
    expect(prismaMock.refreshToken.updateMany).toHaveBeenCalledWith({
      where: { userId: "admin-1" },
      data: { revoked: true },
    });
  });

  it("should return 400 for mismatched passwords", async () => {
    const res = await request(app)
      .post("/api/admin/resetPassword/token")
      .send({ password: "new-pass", passwordConfirm: "different" });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("كلمتا المرور غير متطابقتين");
  });

  it("should return 400 for invalid verification token", async () => {
    prismaMock.user.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .post("/api/admin/resetPassword/bad-token")
      .send({ password: "new-password", passwordConfirm: "new-password" });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("رمز غير صالح");
  });
});

describe("POST /changePassword — Change Password", () => {
  it("should allow any authenticated user regardless of role to change password", async () => {
    mockAuthUser.current = {
      id: "user-1",
      email: "user@test.com",
      name: "Regular User",
      password: "hashed-old-password",
      role: { id: "role-user", name: "USER", permissions: [] },
      companyId: undefined,
    };
    prismaMock.user.findUnique.mockResolvedValue({ password: "hashed-old-password" });
    passwordMock.comparePassword.mockResolvedValue(true);
    prismaMock.user.update.mockResolvedValue({ id: "user-1" });
    prismaMock.refreshToken.updateMany.mockResolvedValue({ count: 1 });

    const res = await request(app)
      .post("/api/admin/changePassword")
      .send({
        oldPassword: "OldPassword1!",
        newPassword: "NewPassword1!",
        newPasswordConfirm: "NewPassword1!",
      });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("success");
    expect(res.body.message).toBe("تم تحديث كلمة المرور بنجاح، يرجى تسجيل الدخول مرة أخرى");
    expect(passwordMock.hashPassword).toHaveBeenCalledWith("NewPassword1!");
    expect(prismaMock.refreshToken.updateMany).toHaveBeenCalledWith({
      where: { userId: "user-1" },
      data: { revoked: true },
    });
  });
});

describe("POST /invite — Invite User", () => {
  const companyId = "650e8400-e29b-41d4-a716-446655440000";
  const departmentId = "550e8400-e29b-41d4-a716-446655440000";
  const roleId = "750e8400-e29b-41d4-a716-446655440000";

  it("lists assignable roles for MANAGER excluding ADMIN and MANAGER", async () => {
    mockAuthUser.current.companyId = companyId;
    mockAuthUser.current.role = {
      id: "role-manager",
      name: "MANAGER",
      permissions: ["INVITE_USER", "CREATE_USER", "READ_USERS"],
    };
    prismaMock.role.findMany.mockResolvedValue([
      { id: roleId, name: "USER", permissions: ["RECEIVE_REQUESTS"] },
      {
        id: "850e8400-e29b-41d4-a716-446655440000",
        name: "TEAM_LEADER",
        permissions: ["RECEIVE_REQUESTS", "READ_TEAM_CHATS"],
      },
      {
        id: "860e8400-e29b-41d4-a716-446655440000",
        name: "HEAD_OF_DEPARTMENT",
        permissions: ["RECEIVE_REQUESTS"],
      },
      {
        id: "950e8400-e29b-41d4-a716-446655440000",
        name: "MANAGER",
        permissions: ["INVITE_USER", "CREATE_USER", "READ_USERS"],
      },
    ]);

    const res = await request(app).get("/api/admin/invite/roles");

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([
      { id: roleId, name: "USER" },
      { id: "850e8400-e29b-41d4-a716-446655440000", name: "TEAM_LEADER" },
      { id: "860e8400-e29b-41d4-a716-446655440000", name: "HEAD_OF_DEPARTMENT" },
    ]);
  });

  it("lists assignable roles for HEAD_OF_DEPARTMENT using role hierarchy", async () => {
    mockAuthUser.current.companyId = companyId;
    mockAuthUser.current.role = {
      id: "role-hod",
      name: "HEAD_OF_DEPARTMENT",
      permissions: ["INVITE_USER", "READ_USERS"],
    };
    prismaMock.role.findMany.mockResolvedValue([
      { id: roleId, name: "USER", permissions: ["RECEIVE_REQUESTS"] },
      {
        id: "850e8400-e29b-41d4-a716-446655440000",
        name: "TEAM_LEADER",
        permissions: ["RECEIVE_REQUESTS", "READ_TEAM_CHATS"],
      },
      {
        id: "860e8400-e29b-41d4-a716-446655440000",
        name: "HEAD_OF_DEPARTMENT",
        permissions: ["INVITE_USER", "READ_USERS"],
      },
      {
        id: "950e8400-e29b-41d4-a716-446655440000",
        name: "MANAGER",
        permissions: ["INVITE_USER", "CREATE_USER", "READ_USERS"],
      },
    ]);

    const res = await request(app).get("/api/admin/invite/roles");

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([
      { id: roleId, name: "USER" },
      { id: "850e8400-e29b-41d4-a716-446655440000", name: "TEAM_LEADER" },
    ]);
  });

  it("allows ADMIN to invite any non-ADMIN role even if it has permissions ADMIN does not have", async () => {
    const invitation = { id: "invitation-admin-user" };
    prismaMock.role.findUnique.mockResolvedValue({
      id: roleId,
      name: "USER",
      permissions: ["RECEIVE_REQUESTS"],
    });
    prismaMock.company.findUnique.mockResolvedValue({ id: companyId });
    prismaMock.user.findFirst.mockResolvedValue(null);
    prismaMock.invitation.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.invitation.create.mockResolvedValue(invitation);
    prismaMock.$transaction.mockImplementationOnce((callback: any) => callback(prismaMock));

    const res = await request(app)
      .post("/api/admin/invite")
      .send({
        email: "sales@test.com",
        roleId,
        companyId,
      });

    expect(res.status).toBe(201);
    expect(prismaMock.invitation.create).toHaveBeenCalled();
  });

  it("does not allow ADMIN to invite another ADMIN", async () => {
    prismaMock.role.findUnique.mockResolvedValue({
      id: roleId,
      name: "ADMIN",
      permissions: [],
    });

    const res = await request(app)
      .post("/api/admin/invite")
      .send({
        email: "other-admin@test.com",
        roleId,
        companyId,
      });

    expect(res.status).toBe(403);
    expect(prismaMock.invitation.create).not.toHaveBeenCalled();
  });

  it("should store the invitation and send a signup link", async () => {
    const invitation = { id: "invitation-1" };
    prismaMock.role.findUnique.mockResolvedValue({
      id: roleId,
      name: "USER",
      permissions: [],
    });
    prismaMock.company.findUnique.mockResolvedValue({ id: companyId });
    prismaMock.department.findUnique.mockResolvedValue({ id: departmentId, companyId });
    prismaMock.user.findFirst.mockResolvedValue(null);
    prismaMock.invitation.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.invitation.create.mockResolvedValue(invitation);
    prismaMock.$transaction.mockImplementationOnce((callback: any) => callback(prismaMock));

    const res = await request(app)
      .post("/api/admin/invite")
      .send({
        email: "new@test.com",
        roleId,
        companyId,
        departmentId,
      });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe("success");
    expect(res.body.message).toBe("تم إرسال رسالة الدعوة إلى بريدك الإلكتروني");
    expect(prismaMock.invitation.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        email: "new@test.com",
        tokenHash: "hashed-mocked-generate-token",
        invitedBy: { connect: { id: "user-123" } },
        company: { connect: { id: companyId } },
        role: { connect: { id: roleId } },
        department: { connect: { id: departmentId } },
      }),
    });
    expect(prismaMock.user.create).not.toHaveBeenCalled();
    expect(emailMock.Email).toHaveBeenCalledWith(
      { email: "new@test.com", name: null },
      {
        url: expect.stringContaining("/signup?invitationToken="),
        openInAppUrl: expect.stringContaining("/api/auth/invitations/open/"),
      },
    );
  });

  it("should return 400 when user already exists", async () => {
    prismaMock.role.findUnique.mockResolvedValue({
      id: "role-user",
      name: "USER",
      permissions: [],
    });
    prismaMock.company.findUnique.mockResolvedValue({ id: companyId });
    prismaMock.department.findUnique.mockResolvedValue({ id: departmentId, companyId });
    prismaMock.user.findFirst.mockResolvedValue({ id: "existing", email: "existing@test.com" });

    const res = await request(app)
      .post("/api/admin/invite")
      .send({
        email: "existing@test.com",
        roleId,
        companyId,
        departmentId,
      });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("هذا المستخدم موجود بالفعل");
  });

  it("does not allow a MANAGER to invite another MANAGER", async () => {
    mockAuthUser.current.companyId = companyId;
    mockAuthUser.current.role = {
      id: "role-manager",
      name: "MANAGER",
      permissions: ["INVITE_USER", "CREATE_USER", "READ_USERS"],
    };
    prismaMock.role.findUnique.mockResolvedValue({
      id: "850e8400-e29b-41d4-a716-446655440000",
      name: "MANAGER",
      permissions: ["INVITE_USER"],
    });

    const res = await request(app)
      .post("/api/admin/invite")
      .send({
        email: "another-manager@test.com",
        roleId: "850e8400-e29b-41d4-a716-446655440000",
        companyId,
      });

    expect(res.status).toBe(403);
    expect(prismaMock.invitation.create).not.toHaveBeenCalled();
  });

  it("allows MANAGER to invite USER even when USER has RECEIVE_REQUESTS", async () => {
    const invitation = { id: "invitation-manager-user" };
    mockAuthUser.current.companyId = companyId;
    mockAuthUser.current.role = {
      id: "role-manager",
      name: "MANAGER",
      permissions: ["INVITE_USER", "CREATE_USER", "READ_USERS"],
    };
    prismaMock.role.findUnique.mockResolvedValue({
      id: roleId,
      name: "USER",
      permissions: ["RECEIVE_REQUESTS"],
    });
    prismaMock.company.findUnique.mockResolvedValue({ id: companyId });
    prismaMock.user.findFirst.mockResolvedValue(null);
    prismaMock.invitation.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.invitation.create.mockResolvedValue(invitation);
    prismaMock.$transaction.mockImplementationOnce((callback: any) => callback(prismaMock));

    const res = await request(app)
      .post("/api/admin/invite")
      .send({
        email: "sales-by-manager@test.com",
        roleId,
        companyId,
      });

    expect(res.status).toBe(201);
    expect(prismaMock.invitation.create).toHaveBeenCalled();
  });

  it("does not allow HEAD_OF_DEPARTMENT to invite a custom role with permissions outside its role", async () => {
    mockAuthUser.current.companyId = companyId;
    mockAuthUser.current.role = {
      id: "role-hod",
      name: "HEAD_OF_DEPARTMENT",
      permissions: ["INVITE_USER", "READ_USERS"],
    };
    prismaMock.role.findUnique.mockResolvedValue({
      id: "850e8400-e29b-41d4-a716-446655440000",
      name: "PRIVILEGED",
      permissions: ["DELETE_USER"],
    });

    const res = await request(app)
      .post("/api/admin/invite")
      .send({
        email: "new@test.com",
        roleId: "850e8400-e29b-41d4-a716-446655440000",
        companyId,
        departmentId,
      });

    expect(res.status).toBe(403);
    expect(prismaMock.invitation.create).not.toHaveBeenCalled();
  });

  it("should allow inviting a user without departmentId and teamId", async () => {
    const invitation = { id: "invitation-no-dept" };
    prismaMock.role.findUnique.mockResolvedValue({
      id: roleId,
      name: "USER",
      permissions: [],
    });
    prismaMock.company.findUnique.mockResolvedValue({ id: companyId });
    prismaMock.user.findFirst.mockResolvedValue(null);
    prismaMock.invitation.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.invitation.create.mockResolvedValue(invitation);
    prismaMock.$transaction.mockImplementationOnce((callback: any) => callback(prismaMock));

    const res = await request(app)
      .post("/api/admin/invite")
      .send({
        email: "nodept@test.com",
        roleId,
        companyId,
      });

    expect(res.status).toBe(201);
    expect(prismaMock.department.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.team.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.invitation.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        email: "nodept@test.com",
        company: { connect: { id: companyId } },
        role: { connect: { id: roleId } },
      }),
    });
    const createArg = prismaMock.invitation.create.mock.calls[0]?.[0]?.data;
    expect(createArg).not.toHaveProperty("department");
    expect(createArg).not.toHaveProperty("team");
  });

  it("should accept empty or null departmentId and teamId as omitted", async () => {
    const invitation = { id: "invitation-empty-dept" };
    prismaMock.role.findUnique.mockResolvedValue({
      id: roleId,
      name: "USER",
      permissions: [],
    });
    prismaMock.company.findUnique.mockResolvedValue({ id: companyId });
    prismaMock.user.findFirst.mockResolvedValue(null);
    prismaMock.invitation.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.invitation.create.mockResolvedValue(invitation);
    prismaMock.$transaction.mockImplementationOnce((callback: any) => callback(prismaMock));

    const res = await request(app)
      .post("/api/admin/invite")
      .send({
        email: "empty@test.com",
        roleId,
        companyId,
        departmentId: "",
        teamId: null,
      });

    expect(res.status).toBe(201);
    expect(prismaMock.department.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.team.findUnique).not.toHaveBeenCalled();
  });

  it("should derive departmentId from teamId when only teamId is provided", async () => {
    const teamId = "450e8400-e29b-41d4-a716-446655440000";
    const invitation = { id: "invitation-team-only" };
    prismaMock.role.findUnique.mockResolvedValue({
      id: roleId,
      name: "USER",
      permissions: [],
    });
    prismaMock.company.findUnique.mockResolvedValue({ id: companyId });
    prismaMock.team.findUnique.mockResolvedValue({
      id: teamId,
      departmentId,
      department: { id: departmentId, companyId },
    });
    prismaMock.user.findFirst.mockResolvedValue(null);
    prismaMock.invitation.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.invitation.create.mockResolvedValue(invitation);
    prismaMock.$transaction.mockImplementationOnce((callback: any) => callback(prismaMock));

    const res = await request(app)
      .post("/api/admin/invite")
      .send({
        email: "teamonly@test.com",
        roleId,
        companyId,
        teamId,
      });

    expect(res.status).toBe(201);
    expect(prismaMock.invitation.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        department: { connect: { id: departmentId } },
        team: { connect: { id: teamId } },
      }),
    });
  });

  it("should reject inviting a MANAGER when the company already has a manager", async () => {
    prismaMock.role.findUnique.mockResolvedValue({
      id: roleId,
      name: "MANAGER",
      permissions: ["INVITE_USER"],
    });
    prismaMock.company.findUnique.mockResolvedValue({
      id: companyId,
      managerId: "existing-manager-id",
    });

    const res = await request(app)
      .post("/api/admin/invite")
      .send({
        email: "second-manager@test.com",
        roleId,
        companyId,
      });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("هذه الشركة لديها مدير بالفعل");
    expect(prismaMock.invitation.create).not.toHaveBeenCalled();
  });

  it("should allow inviting a MANAGER when the company has no manager yet", async () => {
    const invitation = { id: "invitation-manager" };
    prismaMock.role.findUnique.mockResolvedValue({
      id: roleId,
      name: "MANAGER",
      permissions: ["INVITE_USER"],
    });
    prismaMock.company.findUnique.mockResolvedValue({
      id: companyId,
      managerId: null,
    });
    prismaMock.user.findFirst.mockResolvedValue(null);
    prismaMock.invitation.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.invitation.create.mockResolvedValue(invitation);
    prismaMock.$transaction.mockImplementationOnce((callback: any) => callback(prismaMock));

    const res = await request(app)
      .post("/api/admin/invite")
      .send({
        email: "manager@test.com",
        roleId,
        companyId,
      });

    expect(res.status).toBe(201);
    expect(prismaMock.invitation.create).toHaveBeenCalled();
  });

  it("should reject inviting a TEAM_LEADER without departmentId or teamId", async () => {
    prismaMock.role.findUnique.mockResolvedValue({
      id: roleId,
      name: "TEAM_LEADER",
      permissions: [],
    });
    prismaMock.company.findUnique.mockResolvedValue({ id: companyId });

    const res = await request(app)
      .post("/api/admin/invite")
      .send({
        email: "leader@test.com",
        roleId,
        companyId,
        departmentId,
      });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("القسم والفريق مطلوبان عند دعوة قائد فريق");
    expect(prismaMock.invitation.create).not.toHaveBeenCalled();
  });

  it("should reject inviting a TEAM_LEADER when the team already has a leader", async () => {
    const teamId = "450e8400-e29b-41d4-a716-446655440000";
    prismaMock.role.findUnique.mockResolvedValue({
      id: roleId,
      name: "TEAM_LEADER",
      permissions: [],
    });
    prismaMock.company.findUnique.mockResolvedValue({ id: companyId });
    prismaMock.department.findUnique.mockResolvedValue({ id: departmentId, companyId });
    prismaMock.team.findUnique.mockResolvedValue({
      id: teamId,
      departmentId,
      leaderId: "existing-leader-id",
      department: { id: departmentId, companyId },
    });

    const res = await request(app)
      .post("/api/admin/invite")
      .send({
        email: "leader@test.com",
        roleId,
        companyId,
        departmentId,
        teamId,
      });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("هذا الفريق لديه قائد بالفعل");
    expect(prismaMock.invitation.create).not.toHaveBeenCalled();
  });

  it("should allow inviting a TEAM_LEADER when departmentId and teamId are provided and team has no leader", async () => {
    const teamId = "450e8400-e29b-41d4-a716-446655440000";
    const invitation = { id: "invitation-team-leader" };
    prismaMock.role.findUnique.mockResolvedValue({
      id: roleId,
      name: "TEAM_LEADER",
      permissions: [],
    });
    prismaMock.company.findUnique.mockResolvedValue({ id: companyId });
    prismaMock.department.findUnique.mockResolvedValue({ id: departmentId, companyId });
    prismaMock.team.findUnique.mockResolvedValue({
      id: teamId,
      departmentId,
      leaderId: null,
      department: { id: departmentId, companyId },
    });
    prismaMock.user.findFirst.mockResolvedValue(null);
    prismaMock.invitation.deleteMany.mockResolvedValue({ count: 0 });
    prismaMock.invitation.create.mockResolvedValue(invitation);
    prismaMock.$transaction.mockImplementationOnce((callback: any) => callback(prismaMock));

    const res = await request(app)
      .post("/api/admin/invite")
      .send({
        email: "leader@test.com",
        roleId,
        companyId,
        departmentId,
        teamId,
      });

    expect(res.status).toBe(201);
    expect(prismaMock.invitation.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        department: { connect: { id: departmentId } },
        team: { connect: { id: teamId } },
      }),
    });
  });
});

describe("POST /users and PATCH /users/:id — tenant isolation", () => {
  const companyA = "11111111-1111-4111-8111-111111111111";
  const companyB = "22222222-2222-4222-8222-222222222222";
  const departmentId = "33333333-3333-4333-8333-333333333333";
  const targetUserId = "44444444-4444-4444-8444-444444444444";
  const validBody = {
    name: "New User",
    email: "new.user@test.com",
    password: "Str0ng!Pass",
    passwordConfirm: "Str0ng!Pass",
    role: "SALES",
    departmentId,
  };

  const asCompanyManager = (companyId: string | undefined) => {
    mockAuthUser.current = {
      ...mockAuthUser.current,
      companyId,
      role: { id: "role-manager", name: "MANAGER", permissions: ["CREATE_USER", "UPDATE_USER"] },
    };
  };

  it("rejects a non-admin creator without a company", async () => {
    asCompanyManager(undefined);
    prismaMock.user.findUnique.mockResolvedValue(null);
    prismaMock.role.findUnique.mockResolvedValue({ id: "role-sales", name: "SALES", companyId: null });

    const res = await request(app).post("/api/admin/users").send(validBody);

    expect(res.status).toBe(403);
    expect(prismaMock.user.create).not.toHaveBeenCalled();
  });

  it("links the new user to the creator's company", async () => {
    asCompanyManager(companyA);
    prismaMock.user.findUnique.mockResolvedValue(null);
    prismaMock.role.findUnique.mockResolvedValue({ id: "role-sales", name: "SALES", companyId: null });
    prismaMock.department.findUnique.mockResolvedValue({ id: departmentId, companyId: companyA });
    prismaMock.user.create.mockResolvedValue({ id: "new-user" });
    prismaMock.$transaction.mockImplementationOnce((callback: any) => callback(prismaMock));

    const res = await request(app).post("/api/admin/users").send(validBody);

    expect(res.status).toBe(201);
    expect(prismaMock.user.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ company: { connect: { id: companyA } } }),
      }),
    );
  });

  it("rejects a role that belongs to another company", async () => {
    asCompanyManager(companyA);
    prismaMock.user.findUnique.mockResolvedValue(null);
    prismaMock.role.findUnique.mockResolvedValue({ id: "role-b", name: "SALES", companyId: companyB });
    prismaMock.department.findUnique.mockResolvedValue({ id: departmentId, companyId: companyA });

    const res = await request(app).post("/api/admin/users").send(validBody);

    expect(res.status).toBe(403);
    expect(prismaMock.user.create).not.toHaveBeenCalled();
  });

  it("rejects assigning another company's role on update", async () => {
    asCompanyManager(companyA);
    prismaMock.user.findFirst.mockResolvedValue({
      id: targetUserId,
      companyId: companyA,
      role: { name: "USER" },
    });
    prismaMock.role.findUnique.mockResolvedValue({ id: "role-b", name: "SALES", companyId: companyB });

    const res = await request(app).patch(`/api/admin/users/${targetUserId}`).send({ role: "SALES" });

    expect(res.status).toBe(403);
    expect(prismaMock.user.update).not.toHaveBeenCalled();
  });
});
