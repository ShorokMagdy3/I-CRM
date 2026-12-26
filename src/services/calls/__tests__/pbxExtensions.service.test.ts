import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma, mockPbx, mockInvalidateCache } = vi.hoisted(() => ({
  mockPrisma: {
    user: { findMany: vi.fn(), findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    pbxConfig: { findUnique: vi.fn(), update: vi.fn() },
  },
  mockPbx: {
    listExtensions: vi.fn(),
    getExtension: vi.fn(),
    createExtension: vi.fn(),
    updateExtension: vi.fn(),
    deleteExtension: vi.fn(),
    applyChanges: vi.fn(),
  },
  mockInvalidateCache: vi.fn(),
}));

vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));
vi.mock("../../../lib/authCache.js", () => ({
  invalidateAuthUserCache: mockInvalidateCache,
  expandRolePermissions: (perms: string[] | undefined) => perms ?? [],
}));
vi.mock("../../pbx/index.js", () => ({ getPbxClient: vi.fn(async () => mockPbx) }));
vi.mock("../../../utils/secretBox.js", () => ({ encryptSecret: vi.fn((s: string) => `enc:${s}`) }));

import { AppError } from "../../../utils/appError.js";
import {
  assertExtensionAvailable,
  createCompanyPbxExtension,
  deleteCompanyPbxExtension,
  listCompanyPbxExtensions,
  setExtensionListenAccess,
  suggestNextExtension,
  updateCompanyPbxExtension,
} from "../pbxExtensions.service.js";

describe("pbxExtensions.service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("suggests next available extension number", () => {
    expect(suggestNextExtension([])).toBe("1001");
    expect(suggestNextExtension(["1001", "1002"])).toBe("1003");
    expect(suggestNextExtension(["1001", "1003"])).toBe("1004");
  });

  it("lists extensions with Idle/InUse flags, counts, and linked CRM users", async () => {
    mockPbx.listExtensions.mockResolvedValue([
      { extension: "1001", accountType: "SIP(WebRTC)", fullname: "Ahmed", status: "Idle", addr: "1.1.1.1:5060" },
      { extension: "1002", accountType: "SIP(WebRTC)", fullname: "Sara", status: "InUse", addr: "1.1.1.2:5060" },
      { extension: "1003", accountType: "SIP(WebRTC)", fullname: null, status: "Unavailable", addr: null },
    ]);
    mockPrisma.user.findMany.mockResolvedValue([
      {
        id: "u-1",
        name: "Ahmed",
        email: "a@co.com",
        profileImageUrl: "https://cdn.example.com/a.jpg",
        jobTitle: "Senior Sales",
        pbxExtension: "1001",
        isActive: true,
        availability: "ONLINE",
        role: { id: "r-1", name: "USER" },
        department: { id: "d-1", name: "Sales" },
        team: { id: "t-1", name: "Team A" },
      },
    ]);

    const res = await listCompanyPbxExtensions("comp-1");
    expect(res.counts).toEqual({
      total: 3,
      idle: 1,
      inUse: 1,
      unavailable: 1,
      busy: 0,
      ringing: 0,
    });
    expect(res.suggestedNextExtension).toBe("1004");
    expect(res.extensions[0]).toMatchObject({
      extension: "1001",
      idle: true,
      inUse: false,
      assignedUser: {
        id: "u-1",
        email: "a@co.com",
        jobTitle: "Senior Sales",
        role: { id: "r-1", name: "USER" },
        team: { id: "t-1", name: "Team A" },
      },
    });
    expect(res.extensions[1]).toMatchObject({
      extension: "1002",
      idle: false,
      inUse: true,
      assignedUser: null,
    });
  });

  it("creates extension on UCM, auto-generates secret/extension, and links CRM user", async () => {
    mockPbx.listExtensions.mockResolvedValue([
      { extension: "1001", accountType: "SIP(WebRTC)", fullname: "Ahmed", status: "Idle", addr: null },
    ]);
    mockPrisma.user.findFirst
      .mockResolvedValueOnce({
        id: "u-2",
        name: "Sara",
        email: "sara@co.com",
        pbxExtension: null,
        isActive: true,
        availability: "ONLINE",
      })
      .mockResolvedValueOnce(null);
    mockPbx.createExtension.mockResolvedValue({ extension: "1002", applied: true });
    mockPrisma.user.update.mockResolvedValue({
      id: "u-2",
      name: "Sara",
      email: "sara@co.com",
      pbxExtension: "1002",
      isActive: true,
      availability: "ONLINE",
    });

    const created = await createCompanyPbxExtension("comp-1", { userId: "u-2" });

    expect(created.extension).toBe("1002");
    expect(created.secret.length).toBeGreaterThanOrEqual(12);
    expect(mockPbx.createExtension).toHaveBeenCalledWith(
      expect.objectContaining({
        extension: "1002",
        fullname: "Sara",
        email: "sara@co.com",
        permission: "local",
        enableWebrtc: true,
        maxContacts: 10,
      }),
    );
    expect(mockPrisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "u-2" },
        data: { pbxExtension: "1002", pbxSipPasswordEnc: `enc:${created.secret}` },
      }),
    );
    expect(mockInvalidateCache).toHaveBeenCalledWith("u-2");
  });

  it("rejects creating a duplicate extension or non-company user", async () => {
    mockPbx.listExtensions.mockResolvedValue([
      { extension: "1001", accountType: "SIP", fullname: null, status: "Idle", addr: null },
    ]);
    await expect(createCompanyPbxExtension("comp-1", { extension: "1001" })).rejects.toThrow("موجود بالفعل");

    mockPrisma.user.findFirst.mockResolvedValue(null);
    await expect(createCompanyPbxExtension("comp-1", { extension: "1002", userId: "foreign" })).rejects.toThrow(
      "الشركة",
    );
  });

  it("updates secret on UCM and syncs encrypted password to linked CRM user", async () => {
    mockPbx.updateExtension.mockResolvedValue({ extension: "1001", applied: true });
    mockPrisma.user.findMany.mockResolvedValue([{ id: "u-1" }]);

    await updateCompanyPbxExtension("comp-1", "1001", { secret: "NewSecret123!" });

    expect(mockPrisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["u-1"] } },
      data: { pbxSipPasswordEnc: "enc:NewSecret123!" },
    });
    expect(mockInvalidateCache).toHaveBeenCalledWith("u-1");
  });

  it("deletes extension on UCM, unlinks CRM users, and removes from inboundRingUserIds", async () => {
    mockPbx.deleteExtension.mockResolvedValue({ extension: "1001", applied: true });
    mockPrisma.user.findMany.mockResolvedValue([{ id: "u-1" }]);
    mockPrisma.pbxConfig.findUnique.mockResolvedValue({ inboundRingUserIds: ["u-1", "u-2"] });

    await deleteCompanyPbxExtension("comp-1", "1001");

    expect(mockPrisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["u-1"] } },
      data: { pbxExtension: null, pbxSipPasswordEnc: null },
    });
    expect(mockPrisma.pbxConfig.update).toHaveBeenCalledWith({
      where: { companyId: "comp-1" },
      data: { inboundRingUserIds: ["u-2"] },
    });
    expect(mockInvalidateCache).toHaveBeenCalledWith("u-1");
  });

  it("matches users linked via department/team and trims extension whitespace while exposing isAssigned", async () => {
    mockPbx.listExtensions.mockResolvedValue([
      { extension: "103", accountType: "SIP(WebRTC)", fullname: "Rep 103", status: "Idle", addr: null },
      { extension: "104", accountType: "SIP(WebRTC)", fullname: "Free 104", status: "Unavailable", addr: null },
    ]);
    mockPrisma.user.findMany.mockResolvedValue([
      {
        id: "u-dept",
        name: "Sales Rep",
        email: "sales@co.com",
        profileImageUrl: null,
        jobTitle: "Sales",
        pbxExtension: " 103 ",
        isActive: true,
        availability: "ONLINE",
        role: { id: "r-1", name: "USER" },
        department: { id: "d-1", name: "Sales" },
        team: null,
      },
    ]);

    const res = await listCompanyPbxExtensions("comp-1");

    expect(mockPrisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: expect.arrayContaining([
            { companyId: "comp-1" },
            { department: { companyId: "comp-1" } },
            { team: { department: { companyId: "comp-1" } } },
          ]),
        }),
      }),
    );
    expect(res.extensions[0]).toMatchObject({
      extension: "103",
      isAssigned: true,
      assignedUser: { id: "u-dept" },
    });
    expect(res.extensions[1]).toMatchObject({
      extension: "104",
      isAssigned: false,
      assignedUser: null,
    });
  });

  it("filters to unassigned extensions only when availableOnly is true", async () => {
    mockPbx.listExtensions.mockResolvedValue([
      { extension: "103", accountType: "SIP(WebRTC)", fullname: "Rep 103", status: "Idle", addr: null },
      { extension: "104", accountType: "SIP(WebRTC)", fullname: "Free 104", status: "Unavailable", addr: null },
    ]);
    mockPrisma.user.findMany.mockResolvedValue([
      {
        id: "u-1",
        name: "Rep 103",
        email: "rep@co.com",
        profileImageUrl: null,
        jobTitle: null,
        pbxExtension: "103",
        isActive: true,
        availability: "ONLINE",
        role: null,
        department: null,
        team: null,
      },
    ]);

    const res = await listCompanyPbxExtensions("comp-1", { availableOnly: true });
    expect(res.extensions).toHaveLength(1);
    expect(res.extensions[0]).toMatchObject({ extension: "104", isAssigned: false, assignedUser: null });
    expect(res.counts.total).toBe(2);
    expect(res.suggestedNextExtension).toBe("1001");
  });

  it("enforces unique pbxExtension per company via assertExtensionAvailable", async () => {
    mockPrisma.user.findFirst.mockResolvedValueOnce({ id: "u-1", name: "Ahmed", email: "a@co.com" });
    await expect(assertExtensionAvailable("comp-1", " 103 ", "u-2")).rejects.toThrowError(AppError);

    mockPrisma.user.findFirst.mockResolvedValueOnce(null);
    expect(await assertExtensionAvailable("comp-1", " 104 ", "u-2")).toBe("104");
    expect(await assertExtensionAvailable("comp-1", "   ", "u-2")).toBeNull();
  });

  it("grants UCM callbarging_monitor only when linked user has LISTEN_CALL_RECORDINGS (or ADMIN/MANAGER)", async () => {
    mockPrisma.user.findFirst.mockResolvedValueOnce({
      id: "u-rep",
      name: "Rep",
      email: "rep@co.com",
      role: { id: "r-1", name: "USER", permissions: [] },
    });

    await expect(
      setExtensionListenAccess("comp-1", "106", { targetExtensions: ["102", "103"] }),
    ).rejects.toThrow("LISTEN_CALL_RECORDINGS");
    expect(mockPbx.updateExtension).not.toHaveBeenCalled();

    mockPrisma.user.findFirst.mockResolvedValueOnce({
      id: "u-adm",
      name: "Admin",
      email: "admin@co.com",
      role: { id: "r-adm", name: "ADMIN", permissions: [] },
    });
    mockPbx.getExtension
      .mockResolvedValueOnce({ extension: "102", callbarging_monitor: "102" })
      .mockResolvedValueOnce({ extension: "103", callbarging_monitor: "103" });
    mockPbx.updateExtension.mockResolvedValue({ extension: "102", applied: false });
    mockPbx.applyChanges.mockResolvedValue(undefined);

    const res = await setExtensionListenAccess("comp-1", "106", { targetExtensions: ["102", "103"] });
    expect(res).toEqual({
      supervisorExtension: "106",
      allow: true,
      updatedExtensions: ["102", "103"],
      failed: [],
      applied: true,
    });
    expect(mockPbx.updateExtension).toHaveBeenCalledWith(
      "103",
      { enCallbarging: true, enableMonitor: true, callbargingMonitor: "103,106" },
      { apply: false },
    );
    expect(mockPbx.applyChanges).toHaveBeenCalledTimes(1);
  });
});
