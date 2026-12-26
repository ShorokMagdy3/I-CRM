import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";

let currentUser: any = {
  id: "admin-1",
  name: "Super Admin",
  email: "admin@test.com",
  jobTitle: "System Administrator",
  profileImageUrl: null,
  role: { id: "role-admin", name: "ADMIN", permissions: [] },
};

vi.mock("../../middlewares/protectRoutes.js", () => ({
  protect: (req: any, _res: any, next: any) => {
    req.user = currentUser;
    next();
  },
  restrictTo: () => (_req: any, _res: any, next: any) => next(),
  authorize: () => (_req: any, _res: any, next: any) => next(),
}));

vi.mock("../../constants/roles.js", () => ({
  Roles: { MANAGER: "MANAGER", ADMIN: "ADMIN" },
}));

const mockPrisma = vi.hoisted(() => ({
  company: {
    findMany: vi.fn(),
  },
}));

vi.mock("../../lib/prisma.js", () => ({
  prisma: mockPrisma,
  default: mockPrisma,
}));

import structureRouter from "../structure/structure.routes.js";

const app = express();
app.use(express.json());
app.use("/api/organizational-structure", structureRouter);

describe("GET /api/organizational-structure", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentUser = {
      id: "admin-1",
      name: "Super Admin",
      email: "admin@test.com",
      jobTitle: "System Administrator",
      profileImageUrl: null,
      role: { id: "role-admin", name: "ADMIN", permissions: [] },
    };
  });

  it("should return the hierarchical tree under the Admin for all companies", async () => {
    const mockCompanies = [
      {
        id: "comp-1",
        name: "Test Company A",
        tradeName: "Trade A",
        logoUrl: "https://example.com/logo.png",
        email: "company@test.com",
        phoneNumber: "+201000000001",
        address: "Cairo, Egypt",
        createdAt: new Date().toISOString(),
        manager: {
          id: "mgr-1",
          name: "Manager 1",
          email: "mgr1@test.com",
          jobTitle: "General Manager",
          profileImageUrl: null,
          availability: "ONLINE",
          role: { id: "role-mgr", name: "MANAGER" },
        },
        departments: [
          {
            id: "dept-1",
            name: "Sales Department",
            createdAt: new Date().toISOString(),
            head: {
              id: "head-1",
              name: "Head of Sales",
              email: "head@test.com",
              jobTitle: "Sales Director",
              profileImageUrl: null,
              availability: "ONLINE",
              role: { id: "role-head", name: "HEAD_OF_DEPARTMENT" },
            },
            teams: [
              {
                id: "team-1",
                name: "Alpha Sales",
                createdAt: new Date().toISOString(),
                leader: {
                  id: "lead-1",
                  name: "Team Lead 1",
                  email: "lead1@test.com",
                  jobTitle: "Team Leader",
                  profileImageUrl: null,
                  availability: "ONLINE",
                  role: { id: "role-lead", name: "TEAM_LEADER" },
                },
                users: [
                  {
                    id: "user-1",
                    name: "Sales Rep 1",
                    email: "rep1@test.com",
                    jobTitle: "Sales Specialist",
                    profileImageUrl: null,
                    availability: "ONLINE",
                    role: { id: "role-user", name: "USER" },
                  },
                ],
              },
            ],
            users: [
              {
                id: "user-2",
                name: "Direct Dept Member",
                email: "direct@test.com",
                jobTitle: "Coordinator",
                profileImageUrl: null,
                availability: "OFFLINE",
                role: { id: "role-user", name: "USER" },
              },
            ],
          },
        ],
        employees: [
          {
            id: "user-unassigned",
            name: "Unassigned Member",
            email: "unassigned@test.com",
            jobTitle: "Trainee",
            profileImageUrl: null,
            availability: "OFFLINE",
            role: { id: "role-user", name: "USER" },
          },
        ],
        _count: {
          employees: 3,
          departments: 1,
        },
      },
    ];

    mockPrisma.company.findMany.mockResolvedValue(mockCompanies);

    const res = await request(app).get("/api/organizational-structure");

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.user).toBeDefined();
    expect(res.body.data.user.id).toBe("admin-1");
    expect(res.body.data.user.role).toBe("ADMIN");

    expect(res.body.data.companies).toHaveLength(1);
    const company = res.body.data.companies[0];
    expect(company.name).toBe("Test Company A");
    expect(company.manager.name).toBe("Manager 1");
    expect(company.stats.totalDepartmentsCount).toBe(1);
    expect(company.stats.totalTeamsCount).toBe(1);
    expect(company.stats.totalEmployeesCount).toBe(3);

    const dept = company.departments[0];
    expect(dept.name).toBe("Sales Department");
    expect(dept.head.name).toBe("Head of Sales");
    expect(dept.stats.teamsCount).toBe(1);
    expect(dept.stats.employeesCount).toBe(2); // 1 in team + 1 direct
    expect(dept.teams[0].stats.membersCount).toBe(1);
    expect(dept.directEmployees).toHaveLength(1);
    expect(company.unassignedEmployees).toHaveLength(1);
  });

  it("should scope to manager's company when called by a Manager", async () => {
    currentUser = {
      id: "mgr-1",
      name: "Company Manager",
      email: "manager@test.com",
      jobTitle: "Operations Manager",
      profileImageUrl: null,
      companyId: "comp-1",
      role: { id: "role-mgr", name: "MANAGER", permissions: [] },
    };

    mockPrisma.company.findMany.mockResolvedValue([]);

    const res = await request(app).get("/api/organizational-structure");

    expect(res.status).toBe(200);
    expect(mockPrisma.company.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "comp-1" },
      }),
    );
    expect(res.body.data.user.id).toBe("mgr-1");
    expect(res.body.data.user.role).toBe("MANAGER");
  });
});
