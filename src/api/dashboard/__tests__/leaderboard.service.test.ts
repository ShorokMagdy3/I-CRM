import { describe, it, expect, vi, beforeEach } from "vitest";
import { Roles } from "../../../constants/roles.js";

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    deal: {
      findMany: vi.fn(),
    },
  },
}));

vi.mock("../../../lib/prisma.js", () => ({
  prisma: mockPrisma,
}));

import {
  getDashboardTopSales,
  getSalesLeaderboard,
  getUserLastTop1Month,
  resolveLeaderboardPeriod,
} from "../leaderboard.service.js";

function makeUser(overrides: Partial<any> = {}): UserWithRole {
  return {
    id: "user-1",
    email: "user@test.com",
    name: "Sales Rep",
    companyId: "company-A",
    departmentId: "dept-1",
    teamId: "team-1",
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

function makeDealRow(opts: {
  userId: string;
  name: string;
  customerId: string;
  companyId?: string;
  companyName?: string;
  roleName?: string;
  profileImageUrl?: string | null;
  reviewedAt?: Date | null;
  updatedAt?: Date;
}) {
  const companyId = opts.companyId ?? "company-A";
  return {
    customerId: opts.customerId,
    companyId,
    assignedToId: opts.userId,
    reviewedAt: opts.reviewedAt !== undefined ? opts.reviewedAt : new Date("2026-11-15T10:00:00.000Z"),
    updatedAt: opts.updatedAt ?? new Date("2026-11-15T10:00:00.000Z"),
    assignedTo: {
      id: opts.userId,
      name: opts.name,
      profileImageUrl: opts.profileImageUrl ?? `https://cdn.example.com/${opts.userId}.png`,
      companyId,
      role: { id: `role-${opts.userId}`, name: opts.roleName ?? Roles.USER },
      company: { id: companyId, name: opts.companyName ?? `Company ${companyId}` },
      department: { id: "dept-1", name: "Sales Dept" },
      team: { id: "team-1", name: "Team 1" },
    },
  };
}

describe("leaderboard.service", () => {
  const FIXED_NOW = new Date("2026-11-28T12:00:00.000Z");

  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.deal.findMany.mockResolvedValue([]);
  });

  describe("resolveLeaderboardPeriod", () => {
    it("defaults to current_month for regular sales users, team leaders, and department heads", () => {
      const user = makeUser({ role: { id: "r1", name: Roles.USER, permissions: [] } });
      const { period } = resolveLeaderboardPeriod(user, {}, FIXED_NOW);

      expect(period.type).toBe("current_month");
      expect(period.month).toBe("2026-11");
      expect(period.year).toBe(2026);
      expect(period.monthNumber).toBe(11);
      expect(period.from).toBe("2026-11-01T00:00:00.000Z");
      expect(period.to).toBe("2026-11-30T23:59:59.999Z");
    });

    it("defaults to all_time for ADMIN and MANAGER", () => {
      const admin = makeUser({ companyId: null, role: { id: "r-a", name: Roles.ADMIN, permissions: [] } });
      const manager = makeUser({ role: { id: "r-m", name: Roles.MANAGER, permissions: [] } });

      expect(resolveLeaderboardPeriod(admin, {}, FIXED_NOW).period.type).toBe("all_time");
      expect(resolveLeaderboardPeriod(manager, {}, FIXED_NOW).period.type).toBe("all_time");
    });

    it("supports explicit month filter (YYYY-MM) and custom date range", () => {
      const manager = makeUser({ role: { id: "r-m", name: Roles.MANAGER, permissions: [] } });

      const monthRes = resolveLeaderboardPeriod(manager, { month: "2026-10" }, FIXED_NOW);
      expect(monthRes.period.type).toBe("month");
      expect(monthRes.period.month).toBe("2026-10");
      expect(monthRes.period.from).toBe("2026-10-01T00:00:00.000Z");
      expect(monthRes.period.to).toBe("2026-10-31T23:59:59.999Z");

      const customRes = resolveLeaderboardPeriod(
        manager,
        { from: "2026-09-01", to: "2026-09-15" },
        FIXED_NOW,
      );
      expect(customRes.period.type).toBe("custom");
      expect(customRes.period.month).toBeNull();
      expect(customRes.period.from).toBe("2026-09-01T00:00:00.000Z");
      expect(customRes.period.to).toBe("2026-09-15T23:59:59.999Z");
    });
  });

  describe("getSalesLeaderboard & getDashboardTopSales", () => {
    it("orders by distinct confirmed clients, deduplicates same client, and scopes company-wide for a regular USER", async () => {
      const user = makeUser({ id: "sales-2", companyId: "company-A", teamId: "team-1" });
      mockPrisma.deal.findMany.mockResolvedValue([
        // sales-1: 3 distinct clients (4 deals, cust-1 appears twice)
        makeDealRow({ userId: "sales-1", name: "Ahmed", customerId: "cust-1" }),
        makeDealRow({ userId: "sales-1", name: "Ahmed", customerId: "cust-1" }),
        makeDealRow({ userId: "sales-1", name: "Ahmed", customerId: "cust-2" }),
        makeDealRow({ userId: "sales-1", name: "Ahmed", customerId: "cust-3" }),
        // sales-2: 2 distinct clients
        makeDealRow({ userId: "sales-2", name: "Mona", customerId: "cust-4" }),
        makeDealRow({ userId: "sales-2", name: "Mona", customerId: "cust-5" }),
        // sales-3: 1 distinct client
        makeDealRow({ userId: "sales-3", name: "Youssef", customerId: "cust-6" }),
        // sales-4: 1 distinct client (tie-broken alphabetically after Youssef? No, Ali < Youssef)
        makeDealRow({ userId: "sales-4", name: "Ali", customerId: "cust-7" }),
      ]);

      const top = await getDashboardTopSales(user, {}, FIXED_NOW);

      // Should query company-wide (NOT restricted to teamId)
      expect(mockPrisma.deal.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            companyId: "company-A",
            status: { in: ["CONFIRMED", "WON"] },
            assignedTo: { role: { name: { notIn: [Roles.ADMIN, Roles.MANAGER] } } },
          }),
        }),
      );

      expect(top.period.month).toBe("2026-11");
      expect(top.totalRanked).toBe(4);
      expect(top.top3).toHaveLength(3);
      expect(top.top3.map((e) => ({ userId: e.userId, rank: e.rank, companyRank: e.companyRank, clients: e.confirmedClientsCount, deals: e.confirmedDealsCount, month: e.month }))).toEqual([
        { userId: "sales-1", rank: 1, companyRank: 1, clients: 3, deals: 4, month: "2026-11" },
        { userId: "sales-2", rank: 2, companyRank: 2, clients: 2, deals: 2, month: "2026-11" },
        { userId: "sales-4", rank: 3, companyRank: 3, clients: 1, deals: 1, month: "2026-11" },
      ]);
      expect(top.myRank?.userId).toBe("sales-2");
      expect(top.myRank?.companyRank).toBe(2);
    });

    it("computes both global rank and per-company companyRank for ADMIN viewing all companies", async () => {
      const admin = makeUser({ id: "admin-1", companyId: null, role: { id: "r-a", name: Roles.ADMIN, permissions: [] } });
      mockPrisma.deal.findMany.mockResolvedValue([
        // Company A - #1 (3 clients)
        makeDealRow({ userId: "a-1", name: "Sara", customerId: "c1", companyId: "comp-A" }),
        makeDealRow({ userId: "a-1", name: "Sara", customerId: "c2", companyId: "comp-A" }),
        makeDealRow({ userId: "a-1", name: "Sara", customerId: "c3", companyId: "comp-A" }),
        // Company B - #1 (2 clients)
        makeDealRow({ userId: "b-1", name: "Omar", customerId: "c4", companyId: "comp-B" }),
        makeDealRow({ userId: "b-1", name: "Omar", customerId: "c5", companyId: "comp-B" }),
        // Company A - #2 (1 client)
        makeDealRow({ userId: "a-2", name: "Nour", customerId: "c6", companyId: "comp-A" }),
      ]);

      const res = await getSalesLeaderboard(admin, {}, FIXED_NOW);

      expect(res.period.type).toBe("all_time");
      expect(res.items.map((i) => ({ userId: i.userId, rank: i.rank, companyRank: i.companyRank }))).toEqual([
        { userId: "a-1", rank: 1, companyRank: 1 },
        { userId: "b-1", rank: 2, companyRank: 1 },
        { userId: "a-2", rank: 3, companyRank: 2 },
      ]);
    });
  });

  describe("getUserLastTop1Month", () => {
    it("returns the most recent month in which the user ranked #1 in their company", async () => {
      mockPrisma.deal.findMany.mockResolvedValue([
        // 2026-11: sales-2 won (2 clients vs 1)
        makeDealRow({ userId: "sales-2", name: "Mona", customerId: "c1", reviewedAt: new Date("2026-11-10T00:00:00Z") }),
        makeDealRow({ userId: "sales-2", name: "Mona", customerId: "c2", reviewedAt: new Date("2026-11-12T00:00:00Z") }),
        makeDealRow({ userId: "sales-1", name: "Ahmed", customerId: "c3", reviewedAt: new Date("2026-11-15T00:00:00Z") }),
        // 2026-10: sales-1 won (2 clients vs 1)
        makeDealRow({ userId: "sales-1", name: "Ahmed", customerId: "c4", reviewedAt: new Date("2026-10-05T00:00:00Z") }),
        makeDealRow({ userId: "sales-1", name: "Ahmed", customerId: "c5", reviewedAt: new Date("2026-10-20T00:00:00Z") }),
        makeDealRow({ userId: "sales-2", name: "Mona", customerId: "c6", reviewedAt: new Date("2026-10-25T00:00:00Z") }),
        // 2026-09: sales-1 also won (1 client)
        makeDealRow({ userId: "sales-1", name: "Ahmed", customerId: "c7", reviewedAt: new Date("2026-09-10T00:00:00Z") }),
      ]);

      const lastTop1 = await getUserLastTop1Month("sales-1", "company-A", Roles.USER);

      expect(lastTop1).toEqual({
        month: "2026-10",
        year: 2026,
        monthNumber: 10,
        confirmedClientsCount: 2,
        confirmedDealsCount: 2,
      });
    });

    it("returns null for ADMIN/MANAGER without querying DB", async () => {
      const res = await getUserLastTop1Month("admin-1", "company-A", Roles.ADMIN);
      expect(res).toBeNull();
      expect(mockPrisma.deal.findMany).not.toHaveBeenCalled();
    });
  });
});
