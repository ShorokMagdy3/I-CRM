import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma, mockUcmCtor } = vi.hoisted(() => ({
  mockPrisma: {
    pbxConfig: { findUnique: vi.fn() },
  },
  mockUcmCtor: vi.fn(),
}));

vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));
vi.mock("../../../utils/secretBox.js", () => ({
  decryptSecret: (val: string) => `dec:${val}`,
}));
vi.mock("../ucm.client.js", () => ({
  UcmClient: class MockUcmClient {
    constructor(opts: unknown) {
      mockUcmCtor(opts);
    }
  },
}));

import { AppError } from "../../../utils/appError.js";
import { getPbxClient } from "../index.js";

describe("getPbxClient", () => {
  const prevEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.PBX_MODE = "webrtc";
    delete process.env.UCM_API_HOST;
    delete process.env.UCM_API_PORT;
  });

  afterEach(() => {
    process.env = { ...prevEnv };
  });

  it("throws operational 400 AppError when PBX config is missing or disabled", async () => {
    mockPrisma.pbxConfig.findUnique.mockResolvedValueOnce(null);
    await expect(getPbxClient("comp-disabled")).rejects.toThrowError(AppError);
  });

  it("falls back to cfg.host when cfg.apiHost is not set", async () => {
    mockPrisma.pbxConfig.findUnique.mockResolvedValueOnce({
      host: "ticket.a.gdms.cloud",
      apiHost: null,
      port: 8089,
      apiUser: "crm",
      apiPasswordEnc: "enc-pass",
      verifyTls: false,
      enabled: true,
    });

    await getPbxClient("comp-vpn-1");

    expect(mockUcmCtor).toHaveBeenCalledWith({
      host: "ticket.a.gdms.cloud",
      port: 8089,
      user: "crm",
      password: "dec:enc-pass",
      verifyTls: false,
    });
  });

  it("prefers per-company cfg.apiHost over cfg.host for multi-company VPN", async () => {
    mockPrisma.pbxConfig.findUnique.mockResolvedValueOnce({
      host: "zahab.a.gdms.cloud",
      apiHost: "10.8.0.3",
      port: 8089,
      apiUser: "crm",
      apiPasswordEnc: "enc-pass",
      verifyTls: false,
      enabled: true,
    });

    await getPbxClient("comp-zahab");

    expect(mockUcmCtor).toHaveBeenCalledWith({
      host: "10.8.0.3",
      port: 8089,
      user: "crm",
      password: "dec:enc-pass",
      verifyTls: false,
    });
  });
});
