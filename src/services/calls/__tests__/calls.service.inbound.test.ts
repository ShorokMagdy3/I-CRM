import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma, mockFetchSockets, mockIoIn } = vi.hoisted(() => {
  const fetchSockets = vi.fn();
  const ioIn = vi.fn(() => ({ fetchSockets }));
  return {
    mockPrisma: {
      user: { findUnique: vi.fn(), findMany: vi.fn() },
      customer: { findFirst: vi.fn(), upsert: vi.fn() },
      chat: { findFirst: vi.fn(), create: vi.fn() },
      call: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
      pbxConfig: { findUnique: vi.fn(), update: vi.fn() },
    },
    mockFetchSockets: fetchSockets,
    mockIoIn: ioIn,
  };
});

vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));
vi.mock("../../../socket.js", () => ({
  io: { to: vi.fn().mockReturnThis(), emit: vi.fn(), in: mockIoIn },
}));

import {
  answerInboundCall,
  checkInboundCall,
  getInboundRingUsers,
  ingestCdrWebhook,
  setInboundRingUsers,
} from "../calls.service.js";
import { canManageInboundCalls } from "../calls.access.js";

const makeUser = (overrides: Partial<{
  id: string;
  name: string;
  email: string;
  pbxExtension: string | null;
  isActive: boolean;
  availability: "ONLINE" | "BUSY" | "OFFLINE";
  permissions: string[];
}> = {}) => ({
  id: overrides.id ?? "rep-1",
  name: overrides.name ?? "Ahmed",
  email: overrides.email ?? "rep@company.com",
  pbxExtension: overrides.pbxExtension === undefined ? "101" : overrides.pbxExtension,
  isActive: overrides.isActive ?? true,
  availability: overrides.availability ?? ("ONLINE" as const),
  role: { permissions: overrides.permissions ?? ["RECEIVE_REQUESTS"] },
});

describe("canManageInboundCalls", () => {
  it("grants access to ADMIN, MANAGER, and MANAGE_INBOUND_CALLS only", () => {
    expect(canManageInboundCalls({ role: { name: "ADMIN", permissions: [] } })).toBe(true);
    expect(canManageInboundCalls({ role: { name: "MANAGER", permissions: [] } })).toBe(true);
    expect(canManageInboundCalls({ role: { name: "TEAM_LEADER", permissions: ["MANAGE_INBOUND_CALLS"] } })).toBe(true);
    expect(canManageInboundCalls({ role: { name: "TEAM_LEADER", permissions: ["MANAGE_PBX"] } })).toBe(false);
    expect(canManageInboundCalls({ role: { name: "USER", permissions: [] } })).toBe(false);
  });
});

describe("inbound ring users config", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects users from outside the company, inactive users, or users without pbxExtension", async () => {
    mockPrisma.pbxConfig.findUnique.mockResolvedValue({ id: "cfg-1" });

    // User from another company -> findMany returns fewer users than requested
    mockPrisma.user.findMany.mockResolvedValueOnce([makeUser({ id: "rep-1" })]);
    await expect(setInboundRingUsers("comp-1", ["rep-1", "foreign-user"])).rejects.toThrow(
      "نفس الشركة",
    );

    // Inactive user
    mockPrisma.user.findMany.mockResolvedValueOnce([makeUser({ id: "rep-1", isActive: false })]);
    await expect(setInboundRingUsers("comp-1", ["rep-1"])).rejects.toThrow("غير نشط");

    // Missing pbxExtension
    mockPrisma.user.findMany.mockResolvedValueOnce([makeUser({ id: "rep-1", pbxExtension: null })]);
    await expect(setInboundRingUsers("comp-1", ["rep-1"])).rejects.toThrow("Extension");
  });

  it("saves unique valid company users and allows resetting to empty ALL mode", async () => {
    mockPrisma.pbxConfig.findUnique.mockResolvedValue({ id: "cfg-1" });
    mockPrisma.user.findMany.mockResolvedValueOnce([
      makeUser({ id: "rep-1", pbxExtension: "101" }),
      makeUser({ id: "rep-2", name: "Sara", pbxExtension: "102" }),
    ]);

    const saved = await setInboundRingUsers("comp-1", ["rep-1", "rep-2", "rep-1"]);
    expect(mockPrisma.pbxConfig.update).toHaveBeenCalledWith({
      where: { companyId: "comp-1" },
      data: { inboundRingUserIds: ["rep-1", "rep-2"] },
    });
    expect(saved.mode).toBe("SELECTED");
    expect(saved.userIds).toEqual(["rep-1", "rep-2"]);

    const cleared = await setInboundRingUsers("comp-1", []);
    expect(cleared.mode).toBe("ALL");
    expect(cleared.userIds).toEqual([]);

    mockPrisma.pbxConfig.findUnique.mockResolvedValueOnce({ inboundRingUserIds: [] });
    expect(await getInboundRingUsers("comp-1")).toEqual({ mode: "ALL", userIds: [], users: [] });
  });
});

describe("checkInboundCall", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.call.findFirst.mockResolvedValue(null);
    mockFetchSockets.mockResolvedValue([{ id: "sock-1" }]);
  });

  it("Option A: rings assigned rep even if not in inboundRingUserIds, and suppresses other reps", async () => {
    mockPrisma.pbxConfig.findUnique.mockResolvedValue({ inboundRingUserIds: ["rep-2"] });
    mockPrisma.customer.findFirst.mockResolvedValue({ id: "cust-1", name: "Ali", phone: "966543349495" });
    mockPrisma.chat.findFirst.mockResolvedValue({ assignedTo: "rep-1" });

    // Assigned rep (rep-1, NOT in rep-2 list) checks -> rings!
    mockPrisma.user.findUnique.mockResolvedValueOnce(makeUser({ id: "rep-1" }));
    const resAssigned = await checkInboundCall({ companyId: "comp-1", userId: "rep-1", phone: "0543349495" });
    expect(resAssigned).toMatchObject({
      shouldRing: true,
      assignedToMe: true,
      restrictedToSelectedUsers: true,
      fallbackToAll: false,
    });

    // Selected rep (rep-2) checks while rep-1 is ONLINE -> does NOT ring!
    mockPrisma.user.findUnique
      .mockResolvedValueOnce(makeUser({ id: "rep-2", name: "Sara" }))
      .mockResolvedValueOnce(makeUser({ id: "rep-1" }));
    const resOther = await checkInboundCall({ companyId: "comp-1", userId: "rep-2", phone: "0543349495" });
    expect(resOther).toMatchObject({
      shouldRing: false,
      assignedToMe: false,
      fallbackToAll: false,
    });
  });

  it("falls back ONLY to selected group when inboundRingUserIds is set and assigned rep is OFFLINE/BUSY/IN_CALL", async () => {
    mockPrisma.pbxConfig.findUnique.mockResolvedValue({ inboundRingUserIds: ["rep-2"] });
    mockPrisma.customer.findFirst.mockResolvedValue({ id: "cust-1", name: "Ali", phone: "966543349495" });
    mockPrisma.chat.findFirst.mockResolvedValue({ assignedTo: "rep-1" });

    // rep-2 (in selected group) checks while rep-1 is BUSY -> rings!
    mockPrisma.user.findUnique
      .mockResolvedValueOnce(makeUser({ id: "rep-2", name: "Sara" }))
      .mockResolvedValueOnce(makeUser({ id: "rep-1", availability: "BUSY" }));
    const resSelected = await checkInboundCall({ companyId: "comp-1", userId: "rep-2", phone: "0543349495" });
    expect(resSelected).toMatchObject({
      shouldRing: true,
      assignedToUnavailable: true,
      unavailableReason: "BUSY",
      fallbackToAll: true,
      restrictedToSelectedUsers: true,
    });

    // rep-3 (NOT in selected group) checks while rep-1 is OFFLINE -> does NOT ring!
    mockPrisma.user.findUnique
      .mockResolvedValueOnce(makeUser({ id: "rep-3", name: "Mona" }))
      .mockResolvedValueOnce(makeUser({ id: "rep-1", availability: "OFFLINE" }));
    const resNotSelected = await checkInboundCall({ companyId: "comp-1", userId: "rep-3", phone: "0543349495" });
    expect(resNotSelected).toMatchObject({
      shouldRing: false,
      assignedToUnavailable: true,
      unavailableReason: "OFFLINE",
      fallbackToAll: true,
      restrictedToSelectedUsers: true,
    });
  });

  it("falls back to ALL available reps when no selected group is configured, unless caller is IN_CALL", async () => {
    mockPrisma.pbxConfig.findUnique.mockResolvedValue({ inboundRingUserIds: [] });
    mockPrisma.customer.findFirst.mockResolvedValue({ id: "cust-1", name: "Ali", phone: "966543349495" });
    mockPrisma.chat.findFirst.mockResolvedValue({ assignedTo: "rep-1" });

    // rep-1 closed site (socket=0), rep-3 is free -> rings for rep-3
    mockPrisma.user.findUnique
      .mockResolvedValueOnce(makeUser({ id: "rep-3" }))
      .mockResolvedValueOnce(makeUser({ id: "rep-1" }));
    mockFetchSockets.mockResolvedValueOnce([]);
    const resAll = await checkInboundCall({ companyId: "comp-1", userId: "rep-3", phone: "0543349495" });
    expect(resAll).toMatchObject({
      shouldRing: true,
      assignedToUnavailable: true,
      unavailableReason: "OFFLINE",
      fallbackToAll: true,
      restrictedToSelectedUsers: false,
    });

    // rep-3 is currently IN_CALL -> suppressed even on fallback
    mockPrisma.user.findUnique
      .mockResolvedValueOnce(makeUser({ id: "rep-3" }))
      .mockResolvedValueOnce(makeUser({ id: "rep-1", availability: "OFFLINE" }));
    mockPrisma.call.findFirst.mockResolvedValueOnce({ id: "active-call" });
    const resCallerBusy = await checkInboundCall({ companyId: "comp-1", userId: "rep-3", phone: "0543349495" });
    expect(resCallerBusy.shouldRing).toBe(false);
  });

  it("restricts new/unassigned customers to selected group when configured", async () => {
    mockPrisma.pbxConfig.findUnique.mockResolvedValue({ inboundRingUserIds: ["rep-2"] });
    mockPrisma.customer.findFirst.mockResolvedValue(null);

    mockPrisma.user.findUnique.mockResolvedValueOnce(makeUser({ id: "rep-2" }));
    expect((await checkInboundCall({ companyId: "comp-1", userId: "rep-2", phone: "0543349495" })).shouldRing).toBe(true);

    mockPrisma.user.findUnique.mockResolvedValueOnce(makeUser({ id: "rep-3" }));
    expect((await checkInboundCall({ companyId: "comp-1", userId: "rep-3", phone: "0543349495" })).shouldRing).toBe(false);
  });

  it("supports global ADMIN with companyId: null on inbound check", async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce(makeUser({ id: "admin-1", permissions: [] }));
    mockPrisma.customer.findFirst.mockResolvedValueOnce(null);

    const res = await checkInboundCall({ companyId: null, userId: "admin-1", phone: "0543349495" });
    expect(res).toMatchObject({ shouldRing: true, isNewCustomer: true });
    expect(mockPrisma.pbxConfig.findUnique).not.toHaveBeenCalled();
  });
});

describe("answerInboundCall & inbound CDR deduplication", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("records internal calls for extensions linked through company departments and teams", async () => {
    mockPrisma.call.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    mockPrisma.user.findMany.mockResolvedValueOnce([
      { id: "rep-1", pbxExtension: "101" },
      { id: "rep-2", pbxExtension: "102" },
    ]);
    mockPrisma.customer.findFirst.mockResolvedValueOnce(null);
    mockPrisma.call.create.mockResolvedValueOnce({ id: "internal-call-1", companyId: "comp-1" });

    const result = await ingestCdrWebhook("comp-1", {
      session: "internal-cdr-1",
      src: "101",
      dst: "102",
      disposition: "ANSWERED",
      billsec: 32,
      start: "2026-12-06 10:00:00",
      answer: "2026-12-06 10:00:02",
      end: "2026-12-06 10:00:34",
    });

    expect(result).toEqual({ processed: 1 });
    expect(mockPrisma.user.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        OR: expect.arrayContaining([
          { department: { companyId: "comp-1" } },
          { team: { department: { companyId: "comp-1" } } },
        ]),
        pbxExtension: { in: ["101", "102"] },
      }),
    }));
    expect(mockPrisma.call.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        direction: "INTERNAL",
        userId: "rep-1",
        calleeUserId: "rep-2",
        phone: "102",
      }),
    }));
  });

  it("creates customer, assigns chat if unassigned, and creates ONE INBOUND ANSWERED call on answer", async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce({ id: "rep-1", pbxExtension: "101" });
    mockPrisma.customer.findFirst.mockResolvedValueOnce(null);
    mockPrisma.customer.upsert.mockResolvedValueOnce({
      id: "cust-new",
      name: null,
      phone: "966543349495",
      companyId: "comp-1",
    });
    mockPrisma.chat.findFirst.mockResolvedValueOnce(null);
    mockPrisma.call.findFirst.mockResolvedValueOnce(null);
    mockPrisma.call.create.mockResolvedValueOnce({
      id: "call-inbound-1",
      companyId: "comp-1",
      customerId: "cust-new",
      userId: "rep-1",
      extension: "101",
      phone: "966543349495",
      direction: "INBOUND",
      status: "RINGING",
    });

    const res = await answerInboundCall({ companyId: "comp-1", userId: "rep-1", phone: "0543349495" });

    expect(mockPrisma.customer.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { companyId_phone: { companyId: "comp-1", phone: "966543349495" } },
      }),
    );
    expect(mockPrisma.chat.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ customerId: "cust-new", assignedTo: "rep-1" }),
      }),
    );
    expect(res.call.id).toBe("call-inbound-1");
    expect(res.call.direction).toBe("INBOUND");
    expect(res.call.status).toBe("RINGING");
  });

  it("deduplicates double /inbound/answer calls from the same answering rep", async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce({ id: "rep-1", pbxExtension: "101" });
    mockPrisma.customer.findFirst.mockResolvedValueOnce({
      id: "cust-1",
      name: "Ali",
      phone: "966543349495",
      companyId: "comp-1",
    });
    mockPrisma.chat.findFirst.mockResolvedValueOnce({ id: "chat-1" });
    mockPrisma.call.findFirst.mockResolvedValueOnce({
      id: "existing-call-1",
      direction: "INBOUND",
      status: "ANSWERED",
    });

    const res = await answerInboundCall({ companyId: "comp-1", userId: "rep-1", phone: "0543349495" });
    expect(res.call.id).toBe("existing-call-1");
    expect(mockPrisma.call.create).not.toHaveBeenCalled();
    expect(mockPrisma.chat.create).not.toHaveBeenCalled();
  });

  it("matches existing INBOUND call in ingestCdrWebhook without creating a duplicate and preserves READY recording", async () => {
    const existingCall = {
      id: "call-inbound-1",
      companyId: "comp-1",
      userId: "rep-1",
      extension: "101",
      phone: "966543349495",
      direction: "INBOUND",
      status: "COMPLETED",
      answeredAt: new Date("2026-12-06T08:00:00Z"),
      recordingFile: null,
      recordingStatus: "READY",
    };

    mockPrisma.call.findFirst
      .mockResolvedValueOnce(null) // pbxCallId lookup
      .mockResolvedValueOnce(existingCall); // INBOUND pair lookup
    mockPrisma.call.update.mockResolvedValueOnce({
      ...existingCall,
      pbxCallId: "cdr-99",
      durationSec: 42,
    });

    const result = await ingestCdrWebhook("comp-1", {
      AcctId: "cdr-99",
      src: "0543349495",
      dst: "101",
      disposition: "ANSWERED",
      billsec: 42,
      start: "2026-12-06 10:00:00",
      end: "2026-12-06 10:00:42",
      recordfiles: "2026-12/auto-123.wav@",
    });

    expect(result).toEqual({ processed: 1 });
    expect(mockPrisma.call.create).not.toHaveBeenCalled();
    expect(mockPrisma.call.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "call-inbound-1" },
        data: expect.objectContaining({
          pbxCallId: "cdr-99",
          durationSec: 42,
          recordingFile: "2026-12/auto-123.wav",
        }),
      }),
    );
    // Must not overwrite READY back to PENDING
    const updateArg = mockPrisma.call.update.mock.calls[0]![0];
    expect(updateArg.data.recordingStatus).toBeUndefined();
  });
});
