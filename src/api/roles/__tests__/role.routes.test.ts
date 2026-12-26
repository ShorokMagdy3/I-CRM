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

const mockAuthUser = vi.hoisted(() => ({
  current: {
    id: "a0000000-0000-4000-8000-000000000001",
    name: "Admin User",
    email: "admin@test.com",
    companyId: null as string | null,
    managedCompany: null as { id: string } | null,
    role: {
      id: "d0000000-0000-4000-8000-000000000001",
      name: "ADMIN",
      permissions: [
        "READ_ROLES",
        "CREATE_ROLE",
        "UPDATE_ROLE",
        "DELETE_ROLE",
      ],
    },
    headedDepartment: null,
  },
}));

// ─── Mock auth middleware BEFORE importing routes ─────────────────────────────
vi.mock("../../../middlewares/protectRoutes.js", () => ({
  protect: (req: any, _res: any, next: any) => {
    req.user = mockAuthUser.current;
    next();
  },
  authorize: () => (_req: any, _res: any, next: any) => next(),
  restrictTo: () => (_req: any, _res: any, next: any) => next(),
}));

// ─── Hoisted mock prisma ─────────────────────────────────────────────────────
const mockPrisma = vi.hoisted(() => ({
  role: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
  company: {
    findUnique: vi.fn(),
  },
}));

vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));

vi.mock("../../../socket.js", () => ({
  io: { to: vi.fn().mockReturnThis(), emit: vi.fn() },
}));

// ─── Now import the router ────────────────────────────────────────────────────
import router from "../role.routes.js";

// ─── Helper: build minimal test app ──────────────────────────────────────────
function createApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/roles", router);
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
    id: "a0000000-0000-4000-8000-000000000001",
    name: "Admin User",
    email: "admin@test.com",
    companyId: null,
    managedCompany: null,
    role: {
      id: "d0000000-0000-4000-8000-000000000001",
      name: "ADMIN",
      permissions: [
        "READ_ROLES",
        "CREATE_ROLE",
        "UPDATE_ROLE",
        "DELETE_ROLE",
      ],
    },
    headedDepartment: null,
  };
});

// ═══════════════════════════════════════════════════════════════════════════════
// TESTS
// ═══════════════════════════════════════════════════════════════════════════════

const ROLE_UUID = "f47ac10b-58cc-4372-a567-0e02b2c3d479";
const MANAGER_UUID = "a47ac10b-58cc-4372-a567-0e02b2c3d479";
const ADMIN_UUID = "b47ac10b-58cc-4372-a567-0e02b2c3d479";

const mockRole = {
  id: ROLE_UUID,
  name: "EDITOR",
  permissions: ["READ_USERS", "READ_ROLES"],
};

const mockManagerRole = {
  id: MANAGER_UUID,
  name: "MANAGER",
  permissions: [],
};

const mockAdminRole = {
  id: ADMIN_UUID,
  name: "ADMIN",
  permissions: [],
};

describe("GET /api/roles — List roles", () => {
  it("should return all roles", async () => {
    const roles = [mockRole, { id: "20000000-0000-0000-0000-000000000001", name: "VIEWER", permissions: [] }];
    mockPrisma.role.findMany.mockResolvedValue(roles);

    const res = await request(app).get("/api/roles");

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toHaveLength(2);
    expect(mockPrisma.role.findMany).toHaveBeenCalled();
  });

  it("should return empty array when no roles exist", async () => {
    mockPrisma.role.findMany.mockResolvedValue([]);

    const res = await request(app).get("/api/roles");

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
  });
});

describe("POST /api/roles — Create role", () => {
  it("should create a new role", async () => {
    const newRole = { id: "30000000-0000-0000-0000-000000000001", name: "MODERATOR", permissions: ["READ_USERS"] };
    mockPrisma.role.create.mockResolvedValue(newRole);

    const res = await request(app)
      .post("/api/roles")
      .send({ name: "MODERATOR", permissions: ["READ_USERS"] });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data.name).toBe("MODERATOR");
    expect(mockPrisma.role.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { name: "MODERATOR", permissions: ["READ_USERS"] },
      }),
    );
  });

  it("should return validation error when name is missing", async () => {
    const res = await request(app)
      .post("/api/roles")
      .send({ permissions: [] });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });
});

describe("GET /api/roles/:id — Get role by id", () => {
  it("should return a role", async () => {
    mockPrisma.role.findUnique.mockResolvedValue(mockRole);

    const res = await request(app).get(`/api/roles/${ROLE_UUID}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.id).toBe(ROLE_UUID);
    expect(res.body.data.name).toBe("EDITOR");
  });

  it("should return 404 when role is not found", async () => {
    mockPrisma.role.findUnique.mockResolvedValue(null);

    const res = await request(app).get("/api/roles/f0000000-0000-4000-8000-000000009999");

    expect(res.status).toBe(404);
    expect(res.body.status).toBe("fail");
    expect(res.body.message).toBe("الدور غير موجود");
  });
});

describe("PATCH /api/roles/:id — Update role", () => {
  it("should update a role successfully", async () => {
    const updatedRole = { ...mockRole, name: "SUPER_EDITOR" };
    mockPrisma.role.findUnique.mockResolvedValue(mockRole);
    mockPrisma.role.update.mockResolvedValue(updatedRole);

    const res = await request(app)
      .patch(`/api/roles/${ROLE_UUID}`)
      .send({ name: "SUPER_EDITOR" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.name).toBe("SUPER_EDITOR");
    expect(mockPrisma.role.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: ROLE_UUID },
        data: { name: "SUPER_EDITOR" },
      }),
    );
  });

  it("should allow ADMIN to update MANAGER role permissions", async () => {
    const updatedManagerRole = { ...mockManagerRole, permissions: ["READ_USERS", "READ_ROLES"] };
    mockPrisma.role.findUnique.mockResolvedValue(mockManagerRole);
    mockPrisma.role.update.mockResolvedValue(updatedManagerRole);

    const res = await request(app)
      .patch(`/api/roles/${MANAGER_UUID}`)
      .send({ permissions: ["READ_USERS", "READ_ROLES"] });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockPrisma.role.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: MANAGER_UUID },
        data: { permissions: ["READ_USERS", "READ_ROLES"] },
      }),
    );
  });

  it("should allow ADMIN to update ADMIN role permissions", async () => {
    const updatedAdminRole = { ...mockAdminRole, permissions: ["READ_ROLES", "UPDATE_ROLE"] };
    mockPrisma.role.findUnique.mockResolvedValue(mockAdminRole);
    mockPrisma.role.update.mockResolvedValue(updatedAdminRole);

    const res = await request(app)
      .patch(`/api/roles/${ADMIN_UUID}`)
      .send({ name: "ADMIN", permissions: ["READ_ROLES", "UPDATE_ROLE"] });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockPrisma.role.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: ADMIN_UUID },
        data: { name: "ADMIN", permissions: ["READ_ROLES", "UPDATE_ROLE"] },
      }),
    );
  });

  it("should block ADMIN from renaming MANAGER or ADMIN roles", async () => {
    mockPrisma.role.findUnique.mockResolvedValue(mockManagerRole);
    const managerRes = await request(app)
      .patch(`/api/roles/${MANAGER_UUID}`)
      .send({ name: "SUPER_MANAGER" });

    expect(managerRes.status).toBe(400);
    expect(managerRes.body.success).toBe(false);

    mockPrisma.role.findUnique.mockResolvedValue(mockAdminRole);
    const adminRes = await request(app)
      .patch(`/api/roles/${ADMIN_UUID}`)
      .send({ name: "SUPER_ADMIN" });

    expect(adminRes.status).toBe(400);
    expect(adminRes.body.success).toBe(false);
    expect(mockPrisma.role.update).not.toHaveBeenCalled();
  });

  it("should block non-ADMIN roles from updating MANAGER or ADMIN role permissions", async () => {
    mockAuthUser.current.role.name = "MANAGER";

    mockPrisma.role.findUnique.mockResolvedValue(mockManagerRole);
    const managerRes = await request(app)
      .patch(`/api/roles/${MANAGER_UUID}`)
      .send({ permissions: ["READ_USERS"] });

    expect(managerRes.status).toBe(403);
    expect(managerRes.body.success).toBe(false);

    mockPrisma.role.findUnique.mockResolvedValue(mockAdminRole);
    const adminRes = await request(app)
      .patch(`/api/roles/${ADMIN_UUID}`)
      .send({ permissions: ["READ_USERS"] });

    expect(adminRes.status).toBe(403);
    expect(adminRes.body.success).toBe(false);

    mockAuthUser.current.role.name = "HEAD_OF_DEPARTMENT";
    mockPrisma.role.findUnique.mockResolvedValue(mockAdminRole);
    const hodAdminRes = await request(app)
      .patch(`/api/roles/${ADMIN_UUID}`)
      .send({ permissions: ["READ_USERS"] });

    expect(hodAdminRes.status).toBe(403);
    expect(hodAdminRes.body.success).toBe(false);
    expect(mockPrisma.role.update).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/roles/:id — Delete role", () => {
  it("should delete a role successfully", async () => {
    mockPrisma.role.findUnique.mockResolvedValue(mockRole);
    mockPrisma.role.delete.mockResolvedValue(undefined);

    const res = await request(app).delete(`/api/roles/${ROLE_UUID}`);

    expect(res.status).toBe(204);
    expect(mockPrisma.role.delete).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: ROLE_UUID } }),
    );
  });

  it("should block deleting MANAGER role", async () => {
    mockPrisma.role.findUnique.mockResolvedValue(mockManagerRole);

    const res = await request(app).delete(`/api/roles/${MANAGER_UUID}`);

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it("should block deleting ADMIN role", async () => {
    mockPrisma.role.findUnique.mockResolvedValue(mockAdminRole);

    const res = await request(app).delete(`/api/roles/${ADMIN_UUID}`);

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });
});

describe("Company-scoped roles", () => {
  const COMPANY_A = "c0000000-0000-4000-8000-000000000001";
  const COMPANY_B = "c0000000-0000-4000-8000-000000000002";

  it("should automatically scope a created role to the creator's company", async () => {
    mockAuthUser.current.companyId = COMPANY_A;
    mockAuthUser.current.role.name = "MANAGER";
    mockPrisma.role.create.mockResolvedValue({
      id: ROLE_UUID,
      name: "QA_REVIEWER",
      permissions: ["READ_USERS"],
      companyId: COMPANY_A,
    });

    const res = await request(app)
      .post("/api/roles")
      .send({ name: "QA_REVIEWER", permissions: ["READ_USERS"] });

    expect(res.status).toBe(201);
    expect(mockPrisma.role.create).toHaveBeenCalledWith({
      data: {
        name: "QA_REVIEWER",
        permissions: ["READ_USERS"],
        companyId: COMPANY_A,
      },
    });
  });

  it("should only list global roles and the actor's own company roles", async () => {
    mockAuthUser.current.companyId = COMPANY_A;
    mockAuthUser.current.role.name = "MANAGER";
    mockPrisma.role.findMany.mockResolvedValue([]);

    const res = await request(app).get("/api/roles");

    expect(res.status).toBe(200);
    expect(mockPrisma.role.findMany).toHaveBeenCalledWith({
      where: {
        name: { notIn: ["ADMIN", "MANAGER"] },
        OR: [{ companyId: null }, { companyId: COMPANY_A }],
      },
    });
  });

  it("should block reading, updating, or deleting another company's role", async () => {
    mockAuthUser.current.companyId = COMPANY_A;
    mockAuthUser.current.role.name = "MANAGER";
    mockPrisma.role.findUnique.mockResolvedValue({
      id: ROLE_UUID,
      name: "OTHER_COMPANY_ROLE",
      permissions: [],
      companyId: COMPANY_B,
    });

    const getRes = await request(app).get(`/api/roles/${ROLE_UUID}`);
    expect(getRes.status).toBe(403);

    const patchRes = await request(app).patch(`/api/roles/${ROLE_UUID}`).send({ name: "HACKED" });
    expect(patchRes.status).toBe(403);

    const deleteRes = await request(app).delete(`/api/roles/${ROLE_UUID}`);
    expect(deleteRes.status).toBe(403);
  });

  it("should allow ADMIN to create a role for a specific company by passing companyId", async () => {
    mockPrisma.company.findUnique.mockResolvedValue({ id: COMPANY_B });
    mockPrisma.role.create.mockResolvedValue({
      id: ROLE_UUID,
      name: "COMPANY_B_REVIEWER",
      permissions: ["READ_USERS"],
      companyId: COMPANY_B,
    });

    const res = await request(app)
      .post("/api/roles")
      .send({ name: "COMPANY_B_REVIEWER", permissions: ["READ_USERS"], companyId: COMPANY_B });

    expect(res.status).toBe(201);
    expect(mockPrisma.company.findUnique).toHaveBeenCalledWith({
      where: { id: COMPANY_B },
      select: { id: true },
    });
    expect(mockPrisma.role.create).toHaveBeenCalledWith({
      data: {
        name: "COMPANY_B_REVIEWER",
        permissions: ["READ_USERS"],
        companyId: COMPANY_B,
      },
    });
  });

  it("should return 404 if ADMIN passes a non-existent companyId", async () => {
    mockPrisma.company.findUnique.mockResolvedValue(null);

    const res = await request(app)
      .post("/api/roles")
      .send({ name: "BAD_COMPANY_ROLE", permissions: ["READ_USERS"], companyId: COMPANY_B });

    expect(res.status).toBe(404);
    expect(mockPrisma.role.create).not.toHaveBeenCalled();
  });
});

describe("Roles — actor without a company", () => {
  const asCompanylessEditor = () => {
    mockAuthUser.current = {
      ...mockAuthUser.current,
      companyId: null,
      managedCompany: null,
      role: { ...mockAuthUser.current.role, name: "ROLE_EDITOR" },
    };
  };

  it("cannot update a global role", async () => {
    asCompanylessEditor();
    mockPrisma.role.findUnique.mockResolvedValue({ ...mockRole, companyId: null });

    const res = await request(app).patch(`/api/roles/${ROLE_UUID}`).send({ permissions: ["READ_ALL_CHATS"] });

    expect(res.status).toBe(403);
    expect(mockPrisma.role.update).not.toHaveBeenCalled();
  });

  it("cannot delete another company's role", async () => {
    asCompanylessEditor();
    mockPrisma.role.findUnique.mockResolvedValue({ ...mockRole, companyId: "company-b" });

    const res = await request(app).delete(`/api/roles/${ROLE_UUID}`);

    expect(res.status).toBe(403);
    expect(mockPrisma.role.delete).not.toHaveBeenCalled();
  });

  it("cannot create a role", async () => {
    asCompanylessEditor();

    const res = await request(app).post("/api/roles").send({ name: "QA_ROLE", permissions: ["READ_ALL_CHATS"], companyId: "22222222-2222-4222-8222-222222222222" });

    expect(res.status).toBe(403);
    expect(mockPrisma.role.create).not.toHaveBeenCalled();
  });
});

describe("Roles — platform permissions", () => {
  const asCompanyManager = () => {
    mockAuthUser.current = {
      ...mockAuthUser.current,
      companyId: "11111111-1111-4111-8111-111111111111",
      managedCompany: null,
      role: { ...mockAuthUser.current.role, name: "MANAGER" },
    };
  };

  it("a company manager cannot create a role with a platform permission", async () => {
    asCompanyManager();

    const res = await request(app).post("/api/roles").send({ name: "TIKTOK_ADMIN", permissions: ["MANAGE_TIKTOK_APPS"] });

    expect(res.status).toBe(403);
    expect(mockPrisma.role.create).not.toHaveBeenCalled();
  });

  it("a company manager cannot add a platform permission to a role", async () => {
    asCompanyManager();
    mockPrisma.role.findUnique.mockResolvedValue({
      ...mockRole,
      companyId: "11111111-1111-4111-8111-111111111111",
    });

    const res = await request(app)
      .patch(`/api/roles/${ROLE_UUID}`)
      .send({ permissions: ["READ_USERS", "CREATE_COMPANY"] });

    expect(res.status).toBe(403);
    expect(mockPrisma.role.update).not.toHaveBeenCalled();
  });
});
