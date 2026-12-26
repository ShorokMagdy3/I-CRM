import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma, mockPbx } = vi.hoisted(() => ({
  mockPrisma: {
    call: { findMany: vi.fn() },
    pbxConfig: { findFirst: vi.fn() },
    user: { findMany: vi.fn() },
    customer: { findMany: vi.fn() },
  },
  mockPbx: {
    listActiveChannels: vi.fn(),
  },
}));

vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));
vi.mock("../../../socket.js", () => ({
  io: { to: vi.fn().mockReturnThis(), emit: vi.fn(), in: vi.fn() },
}));
vi.mock("../../pbx/index.js", () => ({
  getPbxClient: vi.fn(async () => mockPbx),
}));

import { getActiveCalls } from "../calls.service.js";

const managerUser = {
  id: "mgr-1",
  companyId: "comp-1",
  pbxExtension: null,
  role: { name: "MANAGER", permissions: [] },
};

describe("getActiveCalls", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("combines CRM active calls and live Wave/UCM calls without duplicates", async () => {
    mockPrisma.call.findMany.mockResolvedValueOnce([
      {
        id: "call-crm-1",
        companyId: "comp-1",
        userId: "rep-1",
        extension: "102",
        phone: "966501112233",
        direction: "OUTBOUND",
        status: "RINGING",
        startedAt: new Date("2026-12-07T15:00:00Z"),
        user: { id: "rep-1", name: "Ahmed", email: "a@co.com", pbxExtension: "102", profileImageUrl: null },
        customer: { id: "cust-1", name: "Client A", phone: "966501112233" },
      },
    ]);

    mockPbx.listActiveChannels.mockResolvedValueOnce([
      // Matches existing CRM call on ext 102 -> upgrades status to ANSWERED, does NOT duplicate
      {
        bridgeId: "br-crm",
        callerId1: "102",
        callerId2: "0501112233",
        channel1: "PJSIP/102-0001",
        channel2: "PJSIP/trunk-0002",
        state: "ANSWERED",
        bridgeTime: null,
        duration: "00:00:45",
      },
      // Live call started directly from Wave on ext 103
      {
        bridgeId: "br-wave",
        callerId1: "103",
        callerId2: "0595061774",
        channel1: "PJSIP/103-0003",
        channel2: "PJSIP/trunk-0004",
        state: "ANSWERED",
        bridgeTime: "2026-12-07T15:05:00Z",
        duration: "00:02:10",
      },
    ]);

    mockPrisma.user.findMany.mockResolvedValueOnce([
      { id: "rep-1", name: "Ahmed", email: "a@co.com", pbxExtension: "102", profileImageUrl: null },
      { id: "rep-2", name: "Sara", email: "s@co.com", pbxExtension: "103", profileImageUrl: null },
    ]);
    mockPrisma.customer.findMany.mockResolvedValueOnce([
      { id: "cust-2", name: "Client B", phone: "966595061774" },
    ]);

    const res = await getActiveCalls(managerUser);

    expect(res.total).toBe(2);
    expect(res.crmCount).toBe(1);
    expect(res.waveCount).toBe(1);
    expect(res.ucmSynced).toBe(true);

    expect(res.calls[0]).toMatchObject({
      id: "call-crm-1",
      source: "CRM",
      extension: "102",
      salesName: "Ahmed",
      status: "ANSWERED",
      liveDuration: "00:00:45",
      canListenLive: true,
    });

    expect(res.calls[1]).toMatchObject({
      id: null,
      ucmBridgeId: "br-wave",
      source: "WAVE",
      extension: "103",
      salesName: "Sara",
      phone: "0595061774",
      customer: { id: "cust-2", name: "Client B" },
      status: "ANSWERED",
      liveDuration: "00:02:10",
      canListenLive: true,
    });
  });

  it("still returns CRM active calls cleanly if UCM fails", async () => {
    mockPrisma.call.findMany.mockResolvedValueOnce([
      {
        id: "call-crm-1",
        companyId: "comp-1",
        userId: "rep-1",
        extension: "102",
        phone: "966501112233",
        direction: "OUTBOUND",
        status: "RINGING",
        startedAt: new Date(),
        user: { id: "rep-1", name: "Ahmed", email: "a@co.com", pbxExtension: "102", profileImageUrl: null },
        customer: null,
      },
    ]);
    mockPbx.listActiveChannels.mockRejectedValueOnce(new Error("UCM listBridgedChannels failed (status -47)"));

    const res = await getActiveCalls(managerUser);
    expect(res.total).toBe(1);
    expect(res.crmCount).toBe(1);
    expect(res.waveCount).toBe(0);
    expect(res.ucmSynced).toBe(false);
    expect(res.ucmError).toContain("status -47");
  });
});
