import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "../../../../generated/prisma/index.js";
import {
  ensureTeamDefaultGroup,
  syncUserTeamGroup,
} from "../group.service.js";

const transactionMock = vi.hoisted(() => ({
  team: { findUnique: vi.fn() },
  group: { upsert: vi.fn(), findUnique: vi.fn() },
  groupMember: { upsert: vi.fn(), deleteMany: vi.fn() },
}));

const tx = transactionMock as unknown as Prisma.TransactionClient;

beforeEach(() => {
  vi.clearAllMocks();
  transactionMock.team.findUnique.mockResolvedValue({
    id: "team-1",
    name: "Sales",
    leaderId: null,
    department: { companyId: "company-1" },
  });
  transactionMock.group.upsert.mockResolvedValue({ id: "group-new" });
  transactionMock.group.findUnique.mockResolvedValue({
    id: "group-old",
    isDefault: true,
  });
  transactionMock.groupMember.upsert.mockResolvedValue({});
  transactionMock.groupMember.deleteMany.mockResolvedValue({ count: 1 });
});

describe("default team groups", () => {
  it("creates or reuses one company-scoped default group per team", async () => {
    await ensureTeamDefaultGroup(tx, "team-1");

    expect(transactionMock.group.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { teamId: "team-1" },
        create: expect.objectContaining({
          name: "Sales",
          isDefault: true,
          companyId: "company-1",
          teamId: "team-1",
        }),
        update: expect.objectContaining({ isDefault: true }),
      }),
    );
  });

  it("keeps repeated sync idempotent and promotes the team leader", async () => {
    transactionMock.team.findUnique.mockResolvedValue({
      id: "team-1",
      leaderId: "user-1",
      name: "Sales",
      department: { companyId: "company-1" },
    });

    await syncUserTeamGroup(tx, "user-1", "team-1", "team-1");
    await syncUserTeamGroup(tx, "user-1", "team-1", "team-1");

    expect(transactionMock.groupMember.deleteMany).not.toHaveBeenCalled();
    expect(transactionMock.groupMember.upsert).toHaveBeenCalledTimes(2);
    expect(transactionMock.groupMember.upsert).toHaveBeenLastCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ role: "ADMIN" }),
        update: { role: "ADMIN" },
      }),
    );
  });

  it("removes old membership and adds new membership when a user changes teams", async () => {
    await syncUserTeamGroup(tx, "user-1", "team-old", "team-1");

    expect(transactionMock.groupMember.deleteMany).toHaveBeenCalledWith({
      where: { groupId: "group-old", userId: "user-1" },
    });
    expect(transactionMock.groupMember.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          groupId: "group-new",
          userId: "user-1",
          role: "MEMBER",
        }),
      }),
    );
  });

  it("removes membership when a user leaves their team", async () => {
    await syncUserTeamGroup(tx, "user-1", "team-old", null);

    expect(transactionMock.groupMember.deleteMany).toHaveBeenCalledWith({
      where: { groupId: "group-old", userId: "user-1" },
    });
    expect(transactionMock.groupMember.upsert).not.toHaveBeenCalled();
  });
});
