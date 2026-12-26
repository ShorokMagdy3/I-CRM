import { describe, it, expect, vi, beforeEach } from "vitest";
import { Roles } from "../../../constants/roles.js";
import { Permissions, type Permission } from "../../../constants/permissions.js";

const {
  mockPrisma,
  mockGetTikTokLeadStats,
  mockGetFacebookLeadStats,
  mockGetReviewableUserIds,
} = vi.hoisted(() => ({
  mockPrisma: {
    user: {
      findMany: vi.fn(),
      groupBy: vi.fn(),
    },
    company: {
      count: vi.fn(),
    },
    department: {
      count: vi.fn(),
    },
    team: {
      count: vi.fn(),
    },
    customer: {
      groupBy: vi.fn(),
    },
    chat: {
      groupBy: vi.fn(),
      findMany: vi.fn(),
    },
    deal: {
      groupBy: vi.fn(),
      findMany: vi.fn(),
    },
    task: {
      groupBy: vi.fn(),
    },
    request: {
      groupBy: vi.fn(),
    },
  },
  mockGetTikTokLeadStats: vi.fn(),
  mockGetFacebookLeadStats: vi.fn(),
  mockGetReviewableUserIds: vi.fn(),
}));

vi.mock("../../../lib/prisma.js", () => ({
  prisma: mockPrisma,
}));

vi.mock("../../../services/tiktok/tiktok.attribution.js", () => ({
  getTikTokLeadStats: (...args: any[]) => mockGetTikTokLeadStats(...args),
}));

vi.mock("../../../services/facebook/facebook.attribution.js", () => ({
  getFacebookLeadStats: (...args: any[]) => mockGetFacebookLeadStats(...args),
}));

vi.mock("../../../utils/scope.js", () => ({
  getReviewableUserIds: (...args: any[]) => mockGetReviewableUserIds(...args),
}));

vi.mock("../../quran-verses/quran-verse.service.js", () => ({
  getActiveQuranVerse: vi.fn().mockResolvedValue(null),
}));

import {
  getDashboardStats,
  resolveDashboardScope,
  resolveStatsCompanyId,
} from "../dashboard.service.js";

function makeUser(overrides: Partial<any> = {}): UserWithRole {
  return {
    id: "user-1",
    email: "user@test.com",
    name: "Test User",
    companyId: "company-A",
    departmentId: null,
    teamId: null,
    headedDepartment: null,
    ledTeam: null,
    managedCompany: null,
    role: {
      id: "role-1",
      name: Roles.USER,
      permissions: [],
    },
    ...overrides,
  } as unknown as UserWithRole;
}

describe("dashboard.service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.user.findMany.mockResolvedValue([]);
    mockPrisma.user.groupBy.mockResolvedValue([]);
    mockPrisma.company.count.mockResolvedValue(0);
    mockPrisma.department.count.mockResolvedValue(0);
    mockPrisma.team.count.mockResolvedValue(0);
    mockPrisma.customer.groupBy.mockResolvedValue([]);
    mockPrisma.chat.groupBy.mockResolvedValue([]);
    mockPrisma.chat.findMany.mockResolvedValue([]);
    mockPrisma.deal.groupBy.mockResolvedValue([]);
    mockPrisma.deal.findMany.mockResolvedValue([]);
    mockPrisma.task.groupBy.mockResolvedValue([]);
    mockPrisma.request.groupBy.mockResolvedValue([]);
    mockGetTikTokLeadStats.mockResolvedValue({
      totalTikTokLeads: 0,
      campaignBreakdown: [],
      recentLeads: [],
    });
    mockGetFacebookLeadStats.mockResolvedValue({
      totalFacebookLeads: 0,
      adBreakdown: [],
      recentLeads: [],
    });
    mockGetReviewableUserIds.mockResolvedValue([]);
  });

  describe("resolveStatsCompanyId", () => {
    it("returns null for ADMIN when no companyId is requested, and honors requested companyId", () => {
      const admin = makeUser({
        companyId: "company-A",
        role: { id: "r-admin", name: Roles.ADMIN, permissions: [] },
      });
      expect(resolveStatsCompanyId(admin)).toBeNull();
      expect(resolveStatsCompanyId(admin, "company-B")).toBe("company-B");
    });

    it("always enforces own companyId for non-admin users and ignores requested companyId", () => {
      const manager = makeUser({
        companyId: "company-A",
        role: { id: "r-mgr", name: Roles.MANAGER, permissions: [] },
      });
      expect(resolveStatsCompanyId(manager, "company-B")).toBe("company-A");
    });

    it("returns __NO_COMPANY__ sentinel for non-admin without a company", () => {
      const orphan = makeUser({
        companyId: null,
        managedCompany: null,
        role: { id: "r-user", name: Roles.USER, permissions: [] },
      });
      expect(resolveStatsCompanyId(orphan)).toBe("__NO_COMPANY__");
    });
  });

  describe("resolveDashboardScope", () => {
    it("always resolves ADMIN as GLOBAL even if linked to a company", () => {
      const admin = makeUser({
        companyId: "company-A",
        role: { id: "r-admin", name: Roles.ADMIN, permissions: [] },
      });
      expect(resolveDashboardScope(admin, new Set())).toEqual({
        level: "GLOBAL",
        companyId: null,
        departmentId: null,
        teamId: null,
      });
      expect(resolveDashboardScope(admin, new Set(), "company-B")).toEqual({
        level: "GLOBAL",
        companyId: "company-B",
        departmentId: null,
        teamId: null,
      });
    });

    it("scopes HEAD_OF_DEPARTMENT strictly to their department and company even with READ_ALL_CHATS", () => {
      const hod = makeUser({
        companyId: "company-A",
        headedDepartment: { id: "dept-1" },
        role: {
          id: "r-hod",
          name: Roles.HEAD_OF_DEPARTMENT,
          permissions: [Permissions.READ_ALL_CHATS],
        },
      });
      const scope = resolveDashboardScope(
        hod,
        new Set<Permission>([Permissions.READ_ALL_CHATS]),
        "company-B",
      );
      expect(scope).toEqual({
        level: "DEPARTMENT",
        companyId: "company-A",
        departmentId: "dept-1",
        teamId: null,
      });
    });

    it("scopes TEAM_LEADER strictly to their team and company even with READ_ALL_CHATS", () => {
      const tl = makeUser({
        companyId: "company-A",
        ledTeam: { id: "team-1" },
        role: {
          id: "r-tl",
          name: Roles.TEAM_LEADER,
          permissions: [Permissions.READ_ALL_CHATS],
        },
      });
      const scope = resolveDashboardScope(
        tl,
        new Set<Permission>([Permissions.READ_ALL_CHATS]),
        "company-B",
      );
      expect(scope).toEqual({
        level: "TEAM",
        companyId: "company-A",
        departmentId: null,
        teamId: "team-1",
      });
    });

    it("scopes MANAGER strictly to their company", () => {
      const manager = makeUser({
        companyId: null,
        managedCompany: { id: "company-A" },
        role: { id: "r-mgr", name: Roles.MANAGER, permissions: [] },
      });
      expect(resolveDashboardScope(manager, new Set(), "company-B")).toEqual({
        level: "COMPANY",
        companyId: "company-A",
        departmentId: null,
        teamId: null,
      });
    });
  });

  describe("getDashboardStats", () => {
    it("omits sections without permissions and only queries permitted personal data", async () => {
      const user = makeUser({
        id: "sales-1",
        companyId: "company-A",
        role: {
          id: "r-user",
          name: Roles.USER,
          permissions: [Permissions.READ_WHATSAPP],
        },
      });

      mockPrisma.chat.groupBy.mockResolvedValue([
        { channel: "WHATSAPP", isArchived: false, _count: { _all: 3 } },
      ]);
      mockPrisma.task.groupBy.mockResolvedValue([
        { status: "IN_PROGRESS", _count: { _all: 2 } },
      ]);

      const data = await getDashboardStats(user);

      expect(data.scope).toEqual({
        level: "PERSONAL",
        companyId: "company-A",
        departmentId: null,
        teamId: null,
      });
      expect(data.counts).toEqual({ chats: 3, tasks: 2 });
      expect(data.chatsStats).toEqual({
        total: 3,
        active: 3,
        archived: 0,
        byChannel: { WHATSAPP: 3, INSTAGRAM: 0 },
      });
      expect(data.tasksStats).toEqual({
        total: 2,
        inProgress: 2,
        completed: 0,
        overdue: 0,
      });

      // Unpermitted sections must be omitted AND not queried
      expect(data.usersStats).toBeUndefined();
      expect(data.customersStats).toBeUndefined();
      expect(data.dealsStats).toBeUndefined();
      expect(data.requestsStats).toBeUndefined();
      expect(data.tiktokStats).toBeUndefined();
      expect(data.facebookStats).toBeUndefined();
      expect(data.chatsPerUser).toBeUndefined();
      expect(mockPrisma.user.groupBy).not.toHaveBeenCalled();
      expect(mockPrisma.customer.groupBy).not.toHaveBeenCalled();
      expect(mockPrisma.deal.groupBy).not.toHaveBeenCalled();
      expect(mockGetTikTokLeadStats).not.toHaveBeenCalled();
      expect(mockGetFacebookLeadStats).not.toHaveBeenCalled();

      // Personal chat query is bounded by company-A and sales-1
      expect(mockPrisma.chat.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            customer: { companyId: "company-A" },
            OR: [
              { userId: { in: ["sales-1"] } },
              { assignedTo: { in: ["sales-1"] } },
            ],
          },
        }),
      );
    });

    it("enforces strict company isolation for MANAGER with all permissions", async () => {
      const manager = makeUser({
        id: "mgr-1",
        companyId: "company-A",
        role: {
          id: "r-mgr",
          name: Roles.MANAGER,
          permissions: [
            Permissions.READ_USERS,
            Permissions.READ_COMPANIES,
            Permissions.READ_DEPARTMENTS,
            Permissions.READ_TEAMS,
            Permissions.READ_CUSTOMERS,
            Permissions.READ_ALL_CHATS,
            Permissions.READ_DEALS,
            Permissions.READ_ALL_TASKS,
            Permissions.READ_ALL_REQUESTS,
            Permissions.READ_TIKTOK,
          ],
        },
      });

      mockPrisma.user.groupBy.mockResolvedValue([
        { availability: "ONLINE", _count: { _all: 4 } },
        { availability: "OFFLINE", _count: { _all: 6 } },
      ]);
      mockPrisma.department.count.mockResolvedValue(2);
      mockPrisma.team.count.mockResolvedValue(5);
      mockPrisma.customer.groupBy.mockResolvedValue([
        { status: "NEW", _count: { _all: 10 } },
        { status: "INTERESTED", _count: { _all: 5 } },
      ]);
      mockPrisma.deal.groupBy.mockResolvedValue([
        { status: "WON", _count: { _all: 2 }, _sum: { value: 5000 } },
        { status: "IN_PROGRESS", _count: { _all: 3 }, _sum: { value: 3000 } },
      ]);
      mockGetTikTokLeadStats.mockResolvedValue({
        totalTikTokLeads: 7,
        campaignBreakdown: [],
        recentLeads: [],
      });
      mockGetFacebookLeadStats.mockResolvedValue({
        totalFacebookLeads: 9,
        adBreakdown: [],
        recentLeads: [],
      });

      const data = await getDashboardStats(manager, "company-B");

      expect(data.scope.level).toBe("COMPANY");
      expect(data.scope.companyId).toBe("company-A");
      expect(data.counts.companies).toBeUndefined();
      expect(mockPrisma.company.count).not.toHaveBeenCalled();

      expect(data.counts.users).toBe(10);
      expect(data.usersStats).toEqual({ total: 10, online: 4, busy: 0, offline: 6 });
      expect(data.counts.departments).toBe(2);
      expect(data.counts.teams).toBe(5);
      expect(data.counts.customers).toBe(15);
      expect(data.counts.deals).toBe(5);
      expect(data.dealsStats?.totalValue).toBe(8000);
      expect(data.dealsStats?.wonValue).toBe(5000);
      expect(data.counts.tiktokLeads).toBe(7);
      expect(data.counts.facebookLeads).toBe(9);

      expect(mockGetTikTokLeadStats).toHaveBeenCalledWith("company-A");
      expect(mockGetFacebookLeadStats).toHaveBeenCalledWith("company-A");
      expect(mockPrisma.customer.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({ where: { companyId: "company-A" } }),
      );
      expect(mockPrisma.deal.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({ where: { companyId: "company-A" } }),
      );
      expect(mockPrisma.task.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({ where: { companyId: "company-A" } }),
      );
      expect(mockPrisma.request.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({ where: { companyId: "company-A" } }),
      );
    });

    it("scopes TEAM_LEADER strictly to their team members and team deals", async () => {
      const leader = makeUser({
        id: "tl-1",
        companyId: "company-A",
        teamId: "team-1",
        ledTeam: { id: "team-1" },
        role: {
          id: "r-tl",
          name: Roles.TEAM_LEADER,
          permissions: [
            Permissions.READ_USERS,
            Permissions.READ_TEAM_CHATS,
            Permissions.READ_DEALS,
          ],
        },
      });

      mockPrisma.user.findMany
        .mockResolvedValueOnce([{ id: "tl-1" }, { id: "rep-1" }, { id: "rep-2" }]) // team members
        .mockResolvedValueOnce([
          { id: "rep-1", name: "Rep 1", _count: { chats: 5 } },
        ]); // chatsPerUser

      mockPrisma.user.groupBy.mockResolvedValue([
        { availability: "ONLINE", _count: { _all: 3 } },
      ]);

      const data = await getDashboardStats(leader);

      expect(data.scope).toEqual({
        level: "TEAM",
        companyId: "company-A",
        departmentId: null,
        teamId: "team-1",
      });
      expect(mockPrisma.user.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            teamId: "team-1",
            companyId: "company-A",
            role: { name: { not: Roles.ADMIN } },
          },
        }),
      );
      expect(mockPrisma.deal.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            companyId: "company-A",
            OR: [
              { teamId: "team-1" },
              { assignedToId: { in: ["tl-1", "rep-1", "rep-2"] } },
            ],
          },
        }),
      );
      expect(data.chatsPerUser).toEqual([
        { userId: "rep-1", name: "Rep 1", chatsCount: 5 },
      ]);
    });

    it("allows ADMIN global visibility including companies count and optional companyId filter", async () => {
      const admin = makeUser({
        id: "admin-1",
        companyId: null,
        role: {
          id: "r-admin",
          name: Roles.ADMIN,
          permissions: [
            Permissions.READ_COMPANIES,
            Permissions.READ_USERS,
            Permissions.READ_TIKTOK,
          ],
        },
      });

      mockPrisma.company.count.mockResolvedValue(4);
      const globalData = await getDashboardStats(admin);
      expect(globalData.scope.level).toBe("GLOBAL");
      expect(globalData.scope.companyId).toBeNull();
      expect(globalData.counts.companies).toBe(4);
      expect(mockGetTikTokLeadStats).toHaveBeenCalledWith(null);

      const filteredData = await getDashboardStats(admin, "company-B");
      expect(filteredData.scope.level).toBe("GLOBAL");
      expect(filteredData.scope.companyId).toBe("company-B");
      expect(mockGetTikTokLeadStats).toHaveBeenCalledWith("company-B");
    });

    it("supports multi-company filter and date range filter for ADMIN", async () => {
      const admin = makeUser({
        id: "admin-2",
        companyId: null,
        role: {
          id: "r-admin",
          name: Roles.ADMIN,
          permissions: [
            Permissions.READ_COMPANIES,
            Permissions.READ_USERS,
            Permissions.READ_CUSTOMERS,
            Permissions.READ_ALL_CHATS,
            Permissions.READ_DEALS,
            Permissions.READ_ALL_REQUESTS,
            Permissions.READ_TIKTOK,
          ],
        },
      });

      mockPrisma.company.count.mockResolvedValue(2);

      const data = await getDashboardStats(admin, ["company-A", "company-B"], {
        from: "2026-12-01",
        to: "2026-12-13",
      });

      expect(data.scope.companyIds).toEqual(["company-A", "company-B"]);
      expect(data.dateRange).toEqual({
        from: "2026-12-01T00:00:00.000Z",
        to: "2026-12-13T23:59:59.999Z",
      });

      expect(mockPrisma.company.count).toHaveBeenCalledWith({
        where: { id: { in: ["company-A", "company-B"] } },
      });
      expect(mockPrisma.deal.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            companyId: { in: ["company-A", "company-B"] },
            createdAt: {
              gte: new Date("2026-12-01T00:00:00.000Z"),
              lte: new Date("2026-12-13T23:59:59.999Z"),
            },
          },
        }),
      );
      expect(mockPrisma.request.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            companyId: { in: ["company-A", "company-B"] },
            createdAt: {
              gte: new Date("2026-12-01T00:00:00.000Z"),
              lte: new Date("2026-12-13T23:59:59.999Z"),
            },
          },
        }),
      );
      expect(mockGetTikTokLeadStats).toHaveBeenCalledWith(
        ["company-A", "company-B"],
        {
          gte: new Date("2026-12-01T00:00:00.000Z"),
          lte: new Date("2026-12-13T23:59:59.999Z"),
        },
      );
    });
  });
});
