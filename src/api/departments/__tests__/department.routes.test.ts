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
}));

vi.mock("../../../middlewares/validate.js", () => ({
  validate: () => (_req: any, _res: any, next: any) => next(),
}));

const mockPrisma = vi.hoisted(() => {
  const mock: any = {
    department: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      count: vi.fn(),
    },
    user: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    role: {
      findUnique: vi.fn(),
    },
    company: {
      findUnique: vi.fn(),
    },
  };
  mock.$transaction = vi.fn(async (cb: any) => {
    if (typeof cb === "function") {
      return cb(mock);
    }
    return Promise.all(cb);
  });
  return mock;
});

vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));

import router from "../department.routes.js";

function createApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/departments", router);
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

describe("GET /api/departments — List Departments", () => {
  it("should return all departments", async () => {
    const mockDepartments = [
      { id: "dept-1", name: "Engineering", companyId: "comp-1" },
      { id: "dept-2", name: "Marketing", companyId: "comp-1" },
    ];
    mockPrisma.department.findMany.mockResolvedValue(mockDepartments);

    const res = await request(app).get("/api/departments");

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual(mockDepartments);
    expect(mockPrisma.department.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { createdAt: "asc" } }),
    );
  });
});

describe("POST /api/departments — Create Department", () => {
  it("should create a department successfully", async () => {
    const mockDepartment = {
      id: "dept-1",
      name: "Engineering",
      companyId: "comp-1",
      headId: null,
      head: null,
      teams: [],
      _count: { users: 0, teams: 0 },
    };

    mockPrisma.department.findFirst.mockResolvedValue(null);
    mockPrisma.company.findUnique.mockResolvedValue({ id: "comp-1", name: "Acme" });
    mockPrisma.department.create.mockResolvedValue(mockDepartment);

    const res = await request(app)
      .post("/api/departments")
      .send({ name: "Engineering", companyId: "comp-1" });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual(mockDepartment);
    expect(mockPrisma.department.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ name: "Engineering", companyId: "comp-1" }),
      }),
    );
  });

  it("should return 400 if duplicate name in same company", async () => {
    const existing = { id: "dept-exist", name: "Engineering", companyId: "comp-1" };
    mockPrisma.department.findFirst.mockResolvedValue(existing);

    const res = await request(app)
      .post("/api/departments")
      .send({ name: "Engineering", companyId: "comp-1" });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.message).toBe("قسم بنفس الاسم موجود بالفعل في هذه الشركة");
    expect(mockPrisma.department.create).not.toHaveBeenCalled();
  });

  it("should create a department with headId and call assignHeadRole", async () => {
    const mockHead = { id: "head-1", name: "Head", email: "head@test.com", role: { name: "USER" } };
    const mockDepartment = {
      id: "dept-1",
      name: "Engineering",
      companyId: "comp-1",
      headId: "head-1",
      head: { id: "head-1", name: "Head", email: "head@test.com" },
      teams: [],
      _count: { users: 0, teams: 0 },
    };
    const mockHeadRole = { id: "role-head", name: "HEAD_OF_DEPARTMENT" };

    mockPrisma.department.findFirst.mockResolvedValue(null);
    mockPrisma.company.findUnique.mockResolvedValue({ id: "comp-1", name: "Acme" });
    mockPrisma.user.findUnique.mockResolvedValue(mockHead);
    mockPrisma.department.findFirst.mockResolvedValue(null);
    mockPrisma.department.create.mockResolvedValue(mockDepartment);
    mockPrisma.user.findUnique.mockResolvedValue(mockHead);
    mockPrisma.department.findUnique.mockResolvedValue({ id: "dept-1", companyId: "comp-1" });
    mockPrisma.role.findUnique.mockResolvedValue(mockHeadRole);
    mockPrisma.user.update.mockResolvedValue({ ...mockHead, roleId: "role-head" });

    const res = await request(app)
      .post("/api/departments")
      .send({ name: "Engineering", companyId: "comp-1", headId: "head-1" });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(mockPrisma.department.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ headId: "head-1" }),
      }),
    );
    expect(mockPrisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "head-1" },
        data: expect.objectContaining({ roleId: "role-head", departmentId: "dept-1", teamId: null }),
      }),
    );
    expect(res.body.data._count.users).toBe(1);
  });

  it("should return 400 if head belongs to another company", async () => {
    const mockHead = { id: "head-1", name: "Head", email: "head@test.com", companyId: "other-comp", role: { name: "USER" } };
    mockPrisma.department.findFirst.mockResolvedValue(null);
    mockPrisma.company.findUnique.mockResolvedValue({ id: "comp-1", name: "Acme" });
    mockPrisma.user.findUnique.mockResolvedValue(mockHead);

    const res = await request(app)
      .post("/api/departments")
      .send({ name: "Engineering", companyId: "comp-1", headId: "head-1" });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.message).toBe("رئيس القسم يجب أن ينتمي لنفس الشركة");
  });
});

describe("GET /api/departments/:id — Get Department Details", () => {
  it("should return department details", async () => {
    const mockDepartment = {
      id: "dept-1",
      name: "Engineering",
      companyId: "comp-1",
      head: { id: "head-1", name: "Head", email: "head@test.com" },
      teams: [{ id: "team-1", name: "Alpha", leader: null, _count: { users: 2 } }],
      _count: { users: 5, teams: 1 },
      users: [{ id: "user-1", name: "User", email: "user@test.com", role: { id: "role-u", name: "USER" } }],
    };
    mockPrisma.department.findFirst.mockResolvedValue(mockDepartment);

    const res = await request(app).get("/api/departments/dept-1");

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual(mockDepartment);
    expect(mockPrisma.department.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "dept-1" } }),
    );
  });
});

describe("PATCH /api/departments/:id — Update Department", () => {
  it("should update department name and companyId", async () => {
    const existingDept = { id: "dept-1", name: "Old Name", companyId: "comp-1", headId: null };
    const updatedDept = { ...existingDept, name: "New Name", companyId: "comp-2" };

    mockPrisma.department.findFirst
      .mockResolvedValueOnce(existingDept)
      .mockResolvedValueOnce(null);
    mockPrisma.company.findUnique.mockResolvedValue({ id: "comp-2", name: "Beta" });
    mockPrisma.department.update.mockResolvedValue(updatedDept);

    const res = await request(app)
      .patch("/api/departments/dept-1")
      .send({ name: "New Name", companyId: "comp-2" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.message).toBe("تم تحديث القسم بنجاح");
    expect(mockPrisma.department.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "dept-1" },
        data: expect.objectContaining({ name: "New Name", companyId: "comp-2" }),
      }),
    );
  });

  it("should change head — call assignHeadRole on new head", async () => {
    const existingDept = { id: "dept-1", name: "Engineering", companyId: "comp-1", headId: null };
    const updatedDept = { ...existingDept, headId: "new-head" };
    const newHead = { id: "new-head", name: "New Head", role: { name: "USER" } };
    const mockHeadRole = { id: "role-head", name: "HEAD_OF_DEPARTMENT" };

    mockPrisma.department.findFirst
      .mockResolvedValueOnce(existingDept)
      .mockResolvedValueOnce(null);
    mockPrisma.user.findUnique.mockResolvedValue(newHead);
    mockPrisma.department.update.mockResolvedValue(updatedDept);
    mockPrisma.department.findUnique.mockResolvedValue({ id: "dept-1", companyId: "comp-1" });
    mockPrisma.role.findUnique.mockResolvedValue(mockHeadRole);
    mockPrisma.user.update.mockResolvedValue({ ...newHead, roleId: "role-head" });

    const res = await request(app)
      .patch("/api/departments/dept-1")
      .send({ headId: "new-head" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockPrisma.department.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "dept-1" },
        data: expect.objectContaining({ headId: "new-head" }),
      }),
    );
    expect(mockPrisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "new-head" },
        data: expect.objectContaining({ roleId: "role-head", departmentId: "dept-1" }),
      }),
    );
  });
});

describe("DELETE /api/departments/:id — Delete Department", () => {
  it("should delete a department and revert head role", async () => {
    const mockDept = { id: "dept-1", name: "Engineering", headId: "head-1" };
    const mockHead = { id: "head-1", role: { name: "HEAD_OF_DEPARTMENT" } };
    const mockUserRole = { id: "role-user", name: "USER" };

    mockPrisma.department.findFirst.mockResolvedValue(mockDept);
    mockPrisma.department.delete.mockResolvedValue(mockDept);
    mockPrisma.user.findUnique.mockResolvedValue(mockHead);
    mockPrisma.department.count.mockResolvedValue(0);
    mockPrisma.role.findUnique.mockResolvedValue(mockUserRole);

    const res = await request(app).delete("/api/departments/dept-1");

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.message).toBe("تم حذف القسم والفرق التابعة له بنجاح");
    expect(mockPrisma.department.delete).toHaveBeenCalledWith({ where: { id: "dept-1" } });
    expect(mockPrisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "head-1" },
        data: { roleId: "role-user" },
      }),
    );
  });

  it("should return 404 if department not found", async () => {
    mockPrisma.department.findFirst.mockResolvedValue(null);

    const res = await request(app).delete("/api/departments/nonexistent");

    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
    expect(res.body.message).toBe("القسم غير موجود");
    expect(mockPrisma.department.delete).not.toHaveBeenCalled();
  });
});

describe("Response format consistency", () => {
  it("success responses should have {success, message, data} shape", async () => {
    mockPrisma.department.findMany.mockResolvedValue([]);
    const res = await request(app).get("/api/departments");
    expect(res.body).toHaveProperty("success", true);
    expect(res.body).toHaveProperty("data");
  });

  it("error responses should have {status, message, success: false} shape", async () => {
    mockPrisma.department.findFirst.mockResolvedValue(null);
    const res = await request(app).get("/api/departments/nonexistent");
    expect(res.body.success).toBe(false);
    expect(res.body).toHaveProperty("message");
    expect(res.body).toHaveProperty("status", "fail");
  });
});
