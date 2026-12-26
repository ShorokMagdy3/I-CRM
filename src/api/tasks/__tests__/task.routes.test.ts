import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";

const mockReqUser = vi.hoisted(() => ({ value: null as any }));

vi.mock("../../../middlewares/protectRoutes.js", () => ({
  protect: (req: any, _res: any, next: any) => {
    req.user = mockReqUser.value;
    next();
  },
  authorize: () => (_req: any, _res: any, next: any) => next(),
}));

vi.mock("../../../constants/permissions.js", () => ({
  Permissions: {
    READ_ALL_TASKS: "READ_ALL_TASKS",
    CREATE_TASK: "CREATE_TASK",
    UPDATE_TASK: "UPDATE_TASK",
    DELETE_TASK: "DELETE_TASK",
  },
}));

vi.mock("../../../utils/taskHelper.js", () => ({
  updateOverdueTasks: vi.fn().mockResolvedValue(undefined),
}));

const mockScope = vi.hoisted(() => ({
  getActorCompanyId: vi.fn((u: any) => u?.companyId || u?.managedCompany?.id || null),
  getDepartmentUserIds: vi.fn(),
  getReviewableUserIds: vi.fn().mockResolvedValue([]),
}));
vi.mock("../../../utils/scope.js", () => mockScope);

const mockTaskServices = vi.hoisted(() => ({
  getAllTasks: vi.fn(),
  getOneTask: vi.fn(),
  getTaskById: vi.fn(),
  getUserTasks: vi.fn(),
}));
vi.mock("../task.services.js", () => mockTaskServices);

const mockPrisma = vi.hoisted(() => ({
  task: {
    create: vi.fn(),
    update: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    delete: vi.fn(),
  },
}));
vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));

vi.mock("../../../utils/responseHandler.js", () => ({
  successResponse: (res: any, statusCode: number, message: string, data: any) => {
    res.status(statusCode).json({ success: true, message, data });
  },
  errorResponse: (res: any, statusCode: number, error: any) => {
    res.status(statusCode).json({
      success: false,
      error: typeof error === "string" ? error : error.message,
    });
  },
}));

vi.mock("../../../utils/appError.js", () => ({
  AppError: class extends Error {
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

import router from "../tasks.routes.js";

function createApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/tasks", router);
  app.use((err: any, _req: any, res: any, _next: any) => {
    const statusCode = err.statusCode || 500;
    res.status(statusCode).json({
      status: err.status || (statusCode >= 400 && statusCode < 500 ? "fail" : "error"),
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

describe("GET /api/tasks", () => {
  it("should return all tasks for admin with READ_ALL_TASKS permission", async () => {
    mockReqUser.value = {
      id: "admin-1",
      role: { name: "ADMIN", permissions: ["READ_ALL_TASKS"] },
    };
    const tasks = [
      { id: "t1", title: "Task 1", status: "IN_PROGRESS" },
      { id: "t2", title: "Task 2", status: "IN_PROGRESS" },
    ];
    mockScope.getDepartmentUserIds.mockResolvedValue(null);
    mockTaskServices.getAllTasks.mockResolvedValue(tasks);

    const res = await request(app).get("/api/tasks");

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual(tasks);
    expect(mockTaskServices.getAllTasks).toHaveBeenCalledWith(null, null);
  });

  it("should return user's assigned tasks when user lacks READ_ALL_TASKS", async () => {
    mockReqUser.value = {
      id: "user-1",
      companyId: "company-1",
      role: { name: "USER", permissions: [] },
    };
    const tasks = [{ id: "t1", title: "My Task", status: "IN_PROGRESS" }];
    mockTaskServices.getUserTasks.mockResolvedValue(tasks);

    const res = await request(app).get("/api/tasks");

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual(tasks);
    expect(mockTaskServices.getUserTasks).toHaveBeenCalledWith("user-1", "company-1");
  });

  it("should filter tasks by companyId for admin when provided", async () => {
    const companyId = "00000000-0000-4000-8000-000000000099";
    mockReqUser.value = {
      id: "admin-1",
      role: { name: "ADMIN", permissions: ["READ_ALL_TASKS"] },
    };
    mockScope.getDepartmentUserIds.mockResolvedValue(null);
    mockTaskServices.getAllTasks.mockResolvedValue([]);

    const res = await request(app).get(`/api/tasks?companyId=${companyId}`);

    expect(res.status).toBe(200);
    expect(mockTaskServices.getAllTasks).toHaveBeenCalledWith(null, companyId);
  });

  it("should reject invalid companyId query param with 400", async () => {
    mockReqUser.value = {
      id: "admin-1",
      role: { name: "ADMIN", permissions: ["READ_ALL_TASKS"] },
    };

    const res = await request(app).get("/api/tasks?companyId=invalid");

    expect(res.status).toBe(400);
  });

  it("should ignore companyId query param for non-admin manager", async () => {
    const otherCompanyId = "00000000-0000-4000-8000-000000000099";
    mockReqUser.value = {
      id: "mgr-1",
      companyId: "company-A",
      role: { name: "MANAGER", permissions: ["READ_ALL_TASKS"] },
    };
    mockTaskServices.getAllTasks.mockResolvedValue([]);

    const res = await request(app).get(`/api/tasks?companyId=${otherCompanyId}`);

    expect(res.status).toBe(200);
    expect(mockTaskServices.getAllTasks).toHaveBeenCalledWith(null, "company-A");
  });
});

describe("GET /api/tasks/:id", () => {
  it("should return a task by id", async () => {
    const taskId = "00000000-0000-4000-8000-000000000001";
    mockReqUser.value = {
      id: "admin-1",
      role: { name: "ADMIN", permissions: ["READ_ALL_TASKS"] },
    };
    const task = { id: taskId, title: "Task A" };
    mockScope.getDepartmentUserIds.mockResolvedValue(null);
    mockTaskServices.getOneTask.mockResolvedValue(task);

    const res = await request(app).get(`/api/tasks/${taskId}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual(task);
    expect(mockTaskServices.getOneTask).toHaveBeenCalledWith(
      true,
      "admin-1",
      taskId,
      null,
      null,
    );
  });

  it("should return 403 when user is not assigned and lacks READ_ALL_TASKS", async () => {
    const taskId = "00000000-0000-4000-8000-000000000001";
    mockReqUser.value = {
      id: "user-1",
      role: { name: "USER", permissions: [] },
    };
    mockScope.getDepartmentUserIds.mockResolvedValue([]);
    mockTaskServices.getOneTask.mockResolvedValue(null);

    const res = await request(app).get(`/api/tasks/${taskId}`);

    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
  });
});

describe("POST /api/tasks", () => {
  it("should create a task", async () => {
    mockReqUser.value = {
      id: "admin-1",
      role: { name: "ADMIN", permissions: ["CREATE_TASK"] },
    };
    const taskId = "00000000-0000-4000-8000-000000000001";
    const futureDate = new Date(Date.now() + 86400000).toISOString();
    const task = {
      id: taskId,
      title: "New Task",
      description: "Description",
      endDate: futureDate,
    };

    mockScope.getDepartmentUserIds.mockResolvedValue(null);
    mockPrisma.task.create.mockResolvedValue(task);

    const res = await request(app)
      .post("/api/tasks")
      .send({ title: "New Task", description: "Description", endDate: futureDate });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual(task);
    expect(mockPrisma.task.create).toHaveBeenCalledWith({
      data: {
        title: "New Task",
        description: "Description",
        endDate: expect.any(Date),
        assignedTo: { connect: [] },
      },
    });
  });

  it("should default assignedTo to creator for non-admin when omitted and stamp companyId", async () => {
    mockReqUser.value = {
      id: "mgr-1",
      companyId: "company-A",
      role: { name: "MANAGER", permissions: ["CREATE_TASK"] },
    };
    const futureDate = new Date(Date.now() + 86400000).toISOString();
    mockScope.getDepartmentUserIds.mockResolvedValue(["mgr-1", "emp-1"]);
    mockPrisma.task.create.mockResolvedValue({ id: "t-new", title: "Scoped Task", companyId: "company-A" });

    const res = await request(app)
      .post("/api/tasks")
      .send({ title: "Scoped Task", description: "Description", endDate: futureDate });

    expect(res.status).toBe(201);
    expect(mockPrisma.task.create).toHaveBeenCalledWith({
      data: {
        title: "Scoped Task",
        description: "Description",
        endDate: expect.any(Date),
        companyId: "company-A",
        assignedTo: { connect: [{ id: "mgr-1" }] },
      },
    });
  });

  it("should reject task creation for a manager without a company", async () => {
    mockReqUser.value = {
      id: "mgr-orphan",
      companyId: null,
      role: { name: "MANAGER", permissions: ["CREATE_TASK"] },
    };
    const futureDate = new Date(Date.now() + 86400000).toISOString();

    const res = await request(app)
      .post("/api/tasks")
      .send({ title: "Orphan Task", description: "Description", endDate: futureDate });

    expect(res.status).toBe(403);
    expect(mockPrisma.task.create).not.toHaveBeenCalled();
  });
});

describe("PATCH /api/tasks/:id", () => {
  it("should return 404 when task does not exist", async () => {
    const taskId = "00000000-0000-4000-8000-000000000001";
    mockReqUser.value = {
      id: "admin-1",
      role: { name: "ADMIN", permissions: ["UPDATE_TASK"] },
    };
    mockScope.getDepartmentUserIds.mockResolvedValue(null);
    mockTaskServices.getTaskById.mockResolvedValue(null);

    const res = await request(app)
      .patch(`/api/tasks/${taskId}`)
      .send({ title: "Updated" });

    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
  });
  it("should update a task", async () => {
    const taskId = "00000000-0000-4000-8000-000000000001";
    mockReqUser.value = {
      id: "admin-1",
      role: { name: "ADMIN", permissions: ["UPDATE_TASK"] },
    };
    const existingTask = { id: taskId, title: "Old", description: "Old desc" };
    const updatedTask = {
      id: taskId,
      title: "Updated",
      description: "Updated desc",
      status: "IN_PROGRESS",
      endDate: null,
      assignedTo: [],
    };

    mockScope.getDepartmentUserIds.mockResolvedValue(null);
    mockTaskServices.getTaskById.mockResolvedValue(existingTask);
    mockPrisma.task.update.mockResolvedValue(updatedTask);

    const res = await request(app)
      .patch(`/api/tasks/${taskId}`)
      .send({ title: "Updated", description: "Updated desc" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual(updatedTask);
  });
});

describe("PATCH /api/tasks/status/:id", () => {
  it("should update task status when user is assigned", async () => {
    const taskId = "00000000-0000-4000-8000-000000000001";
    mockReqUser.value = {
      id: "user-1",
      role: { name: "USER", permissions: [] },
    };
    const existingTask = { id: taskId, title: "Task" };
    const updatedTask = {
      id: taskId,
      title: "Task",
      status: "COMPLETED",
      startDate: null,
      endDate: null,
    };

    mockPrisma.task.findFirst.mockResolvedValue(existingTask);
    mockPrisma.task.update.mockResolvedValue(updatedTask);

    const res = await request(app)
      .patch(`/api/tasks/status/${taskId}`)
      .send({ status: "COMPLETED" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.status).toBe("COMPLETED");
  });

  it("should return 403 when user is not assigned and lacks UPDATE_TASK", async () => {
    const taskId = "00000000-0000-4000-8000-000000000001";
    mockReqUser.value = {
      id: "user-1",
      role: { name: "USER", permissions: [] },
    };

    mockPrisma.task.findFirst.mockResolvedValue(null);

    const res = await request(app)
      .patch(`/api/tasks/status/${taskId}`)
      .send({ status: "COMPLETED" });

    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
  });
});

describe("DELETE /api/tasks/:id", () => {
  it("should delete a task", async () => {
    const taskId = "00000000-0000-4000-8000-000000000001";
    mockReqUser.value = {
      id: "admin-1",
      role: { name: "ADMIN", permissions: ["DELETE_TASK"] },
    };
    mockScope.getDepartmentUserIds.mockResolvedValue(null);
    mockPrisma.task.findFirst.mockResolvedValue({ id: taskId });
    mockPrisma.task.delete.mockResolvedValue({ id: taskId });

    const res = await request(app).delete(`/api/tasks/${taskId}`);

    expect(res.status).toBe(204);
    expect(mockPrisma.task.delete).toHaveBeenCalledWith({ where: { id: taskId } });
  });
});
