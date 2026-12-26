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

const mockPrisma = vi.hoisted(() => ({
  team: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(),
  },
  department: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
  },
  user: {
    findUnique: vi.fn(),
    update: vi.fn(),
  },
  role: {
    findUnique: vi.fn(),
  },
}));

vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));
vi.mock("../../pipelines/pipeline.services.js", () => ({
  getOrCreateTeamPipeline: vi.fn().mockResolvedValue({ id: "pipeline-1", stages: [] }),
}));

import router from "../team.routes.js";

function createApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/teams", router);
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

describe("GET /api/teams — List Teams", () => {
  it("should return all teams", async () => {
    const mockTeams = [
      { id: "team-1", name: "Team A", departmentId: "dept-1" },
      { id: "team-2", name: "Team B", departmentId: "dept-1" },
    ];
    mockPrisma.team.findMany.mockResolvedValue(mockTeams);

    const res = await request(app).get("/api/teams");

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual(mockTeams);
    expect(mockPrisma.team.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { createdAt: "asc" } }),
    );
  });
});

describe("POST /api/teams — Create Team", () => {
  it("should create a team with leaderId and call syncUserOrgFromTeam", async () => {
    const mockDept = { id: "dept-1", name: "Engineering", companyId: "comp-1" };
    const mockLeader = { id: "leader-1", name: "Leader", email: "leader@test.com", role: { name: "USER" } };
    const mockTeam = {
      id: "team-1",
      name: "New Team",
      departmentId: "dept-1",
      leaderId: "leader-1",
      department: { id: "dept-1", name: "Engineering" },
      leader: { id: "leader-1", name: "Leader" },
      _count: { users: 0 },
    };
    const mockLeaderRole = { id: "role-leader", name: "TEAM_LEADER" };

    mockPrisma.department.findUnique.mockResolvedValue(mockDept);
    mockPrisma.team.findUnique.mockResolvedValue(null);
    mockPrisma.user.findUnique.mockResolvedValue(mockLeader);
    mockPrisma.team.create.mockResolvedValue(mockTeam);
    mockPrisma.role.findUnique.mockResolvedValue(mockLeaderRole);
    mockPrisma.user.update.mockResolvedValue({ ...mockLeader, roleId: "role-leader" });

    const res = await request(app)
      .post("/api/teams")
      .send({ name: "New Team", departmentId: "dept-1", leaderId: "leader-1" });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual(mockTeam);
    expect(mockPrisma.team.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ name: "New Team", departmentId: "dept-1", leaderId: "leader-1" }),
      }),
    );
    expect(mockPrisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "leader-1" },
        data: expect.objectContaining({ roleId: "role-leader", teamId: "team-1" }),
      }),
    );
  });

  it("should return 404 if department not found", async () => {
    mockPrisma.department.findUnique.mockResolvedValue(null);

    const res = await request(app)
      .post("/api/teams")
      .send({ name: "New Team", departmentId: "nonexistent" });

    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
    expect(res.body.message).toBe("القسم غير موجود");
    expect(mockPrisma.team.create).not.toHaveBeenCalled();
  });

  it("should return 400 if duplicate team name in department", async () => {
    const mockDept = { id: "dept-1", name: "Engineering" };
    const mockExisting = { id: "team-exist", name: "New Team", departmentId: "dept-1" };

    mockPrisma.department.findUnique.mockResolvedValue(mockDept);
    mockPrisma.team.findUnique.mockResolvedValue(mockExisting);

    const res = await request(app)
      .post("/api/teams")
      .send({ name: "New Team", departmentId: "dept-1" });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.message).toBe("فريق بنفس الاسم موجود بالفعل في هذا القسم");
    expect(mockPrisma.team.create).not.toHaveBeenCalled();
  });
});

describe("GET /api/teams/:id — Get Team Details", () => {
  it("should return team details", async () => {
    const mockTeam = {
      id: "team-1",
      name: "Team A",
      department: { id: "dept-1", name: "Engineering" },
      leader: { id: "leader-1", name: "Leader", email: "leader@test.com" },
      _count: { users: 3 },
      users: [
        { id: "user-1", name: "User One", email: "user1@test.com", role: { id: "role-u", name: "USER" } },
      ],
    };
    mockPrisma.team.findFirst.mockResolvedValue(mockTeam);

    const res = await request(app).get("/api/teams/team-1");

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual(mockTeam);
    expect(mockPrisma.team.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "team-1" } }),
    );
  });
});

describe("PATCH /api/teams/:id — Update Team", () => {
  it("should update team name", async () => {
    const existingTeam = { id: "team-1", name: "Old Name", departmentId: "dept-1", leaderId: null };
    const updatedTeam = { ...existingTeam, name: "New Name" };

    mockPrisma.team.findFirst.mockResolvedValue(existingTeam);
    mockPrisma.team.findUnique.mockResolvedValue(null);
    mockPrisma.team.update.mockResolvedValue(updatedTeam);

    const res = await request(app)
      .patch("/api/teams/team-1")
      .send({ name: "New Name" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.message).toBe("تم تحديث الفريق بنجاح");
    expect(mockPrisma.team.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "team-1" },
        data: expect.objectContaining({ name: "New Name" }),
      }),
    );
  });

  it("should change leader — revert old leader and upgrade new leader", async () => {
    const existingTeam = { id: "team-1", name: "Team", departmentId: "dept-1", leaderId: "old-leader" };
    const updatedTeam = { ...existingTeam, leaderId: "new-leader" };
    const mockUserRole = { id: "role-user", name: "USER" };
    const mockLeaderRole = { id: "role-leader", name: "TEAM_LEADER" };
    const oldLeader = { id: "old-leader", name: "Old", role: { name: "TEAM_LEADER" } };
    const newLeader = { id: "new-leader", name: "New", role: { name: "USER" } };
    const mockDept = { id: "dept-1", companyId: "comp-1" };

    mockPrisma.team.findFirst.mockResolvedValue(existingTeam);
    mockPrisma.user.findUnique
      .mockResolvedValueOnce(newLeader)
      .mockResolvedValueOnce(oldLeader)
      .mockResolvedValueOnce(newLeader);
    mockPrisma.team.update.mockResolvedValue(updatedTeam);
    mockPrisma.role.findUnique
      .mockResolvedValueOnce(mockUserRole)
      .mockResolvedValueOnce(mockLeaderRole);
    mockPrisma.team.count.mockResolvedValue(0);
    mockPrisma.department.findUnique.mockResolvedValue(mockDept);
    mockPrisma.user.update
      .mockResolvedValueOnce({ ...oldLeader, roleId: "role-user", teamId: null, departmentId: null, companyId: null })
      .mockResolvedValueOnce({ ...newLeader, roleId: "role-leader", departmentId: "dept-1", companyId: "comp-1", teamId: "team-1" });

    const res = await request(app)
      .patch("/api/teams/team-1")
      .send({ leaderId: "new-leader" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockPrisma.user.update).toHaveBeenCalledTimes(2);
    expect(mockPrisma.user.update).toHaveBeenNthCalledWith(1,
      expect.objectContaining({
        where: { id: "old-leader" },
      }),
    );
    expect(mockPrisma.user.update).toHaveBeenNthCalledWith(2,
      expect.objectContaining({
        where: { id: "new-leader" },
        data: expect.objectContaining({ roleId: "role-leader", teamId: "team-1" }),
      }),
    );
  });

  it("should remove leader (set null) — revert old leader", async () => {
    const existingTeam = { id: "team-1", name: "Team", departmentId: "dept-1", leaderId: "old-leader" };
    const updatedTeam = { ...existingTeam, leaderId: null };
    const mockUserRole = { id: "role-user", name: "USER" };
    const oldLeader = { id: "old-leader", name: "Old", role: { name: "TEAM_LEADER" } };

    mockPrisma.team.findFirst.mockResolvedValue(existingTeam);
    mockPrisma.team.update.mockResolvedValue(updatedTeam);
    mockPrisma.role.findUnique.mockResolvedValue(mockUserRole);
    mockPrisma.user.findUnique.mockResolvedValue(oldLeader);
    mockPrisma.team.count.mockResolvedValue(0);

    const res = await request(app)
      .patch("/api/teams/team-1")
      .send({ leaderId: null });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockPrisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "old-leader" },
        data: expect.objectContaining({ roleId: "role-user", teamId: null }),
      }),
    );
  });
});

describe("DELETE /api/teams/:id — Delete Team", () => {
  it("should delete a team when it has no members", async () => {
    const teamWithNoMembers = { id: "team-1", _count: { users: 0 } };
    mockPrisma.team.findFirst.mockResolvedValue(teamWithNoMembers);
    mockPrisma.team.delete.mockResolvedValue(teamWithNoMembers);

    const res = await request(app).delete("/api/teams/team-1");

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.message).toBe("تم حذف الفريق بنجاح");
    expect(mockPrisma.team.delete).toHaveBeenCalledWith({ where: { id: "team-1" } });
  });

  it("should block delete if team has members", async () => {
    const teamWithMembers = { id: "team-1", name: "Team", _count: { users: 3 } };
    mockPrisma.team.findFirst.mockResolvedValue(teamWithMembers);

    const res = await request(app).delete("/api/teams/team-1");

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.message).toBe("لا يمكن حذف الفريق لأن لديه أعضاء");
    expect(mockPrisma.team.delete).not.toHaveBeenCalled();
  });
});

describe("Response format consistency", () => {
  it("success responses should have {success, message, data} shape", async () => {
    mockPrisma.team.findMany.mockResolvedValue([]);
    const res = await request(app).get("/api/teams");
    expect(res.body).toHaveProperty("success", true);
    expect(res.body).toHaveProperty("data");
  });

  it("error responses should have {status, message, success: false} shape", async () => {
    mockPrisma.team.findFirst.mockResolvedValue(null);
    const res = await request(app).get("/api/teams/nonexistent");
    expect(res.body.success).toBe(false);
    expect(res.body).toHaveProperty("message");
    expect(res.body).toHaveProperty("status", "fail");
  });
});
