import { describe, it, expect, vi, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  company: {
    findUnique: vi.fn(),
    update: vi.fn(),
  },
  tikTokApp: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
  },
}));

const mockAxios = vi.hoisted(() => ({
  post: vi.fn(),
  get: vi.fn(),
}));

const mockNotify = vi.hoisted(() => ({
  notifyCompanyManager: vi.fn().mockResolvedValue(undefined),
}));

const mockEnv = vi.hoisted(() => ({
  JWT_SECRET: "test-jwt-secret-123456",
  TIKTOK_APP_ID: "env-app-id",
  TIKTOK_APP_SECRET: "env-app-secret",
  TIKTOK_REDIRECT_URI: "https://api.example.com/api/companies/tiktok/callback",
  TIKTOK_ACCESS_TOKEN: "env-access-token",
}));

vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));
vi.mock("axios", () => ({ default: mockAxios }));
vi.mock("../../notification.service.js", () => mockNotify);
vi.mock("../../../env.js", () => ({ default: mockEnv }));

import {
  resolveTikTokAppForCompany,
  signTikTokOAuthState,
  verifyTikTokOAuthState,
  generateTikTokAuthUrl,
  handleTikTokOAuthCallback,
  assignCompanyTikTokApp,
  setupCompanyTikTokCTM,
} from "../tiktok.ctm.js";

describe("TikTok Multi-App Service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("resolveTikTokAppForCompany", () => {
    it("returns the company's assigned active TikTokApp", async () => {
      mockPrisma.company.findUnique.mockResolvedValue({
        id: "comp-1",
        tiktokApp: {
          id: "app-db-1",
          name: "App KSA",
          appId: "711111",
          appSecret: "secret-ksa",
          redirectUri: "https://ksa.example.com/callback",
          isActive: true,
        },
      });

      const resolved = await resolveTikTokAppForCompany("comp-1");
      expect(resolved).toEqual({
        id: "app-db-1",
        name: "App KSA",
        appId: "711111",
        appSecret: "secret-ksa",
        redirectUri: "https://ksa.example.com/callback",
      });
    });

    it("throws 400 if the assigned TikTokApp is inactive", async () => {
      mockPrisma.company.findUnique.mockResolvedValue({
        id: "comp-1",
        tiktokApp: {
          id: "app-db-1",
          name: "Disabled App",
          appId: "711111",
          appSecret: "secret",
          redirectUri: null,
          isActive: false,
        },
      });

      await expect(resolveTikTokAppForCompany("comp-1")).rejects.toThrow("غير مفعّل");
    });

    it("falls back to default active DB app when company has no assigned app", async () => {
      mockPrisma.company.findUnique.mockResolvedValue({
        id: "comp-1",
        tiktokApp: null,
      });
      mockPrisma.tikTokApp.findFirst.mockResolvedValue({
        id: "app-default",
        name: "Default App",
        appId: "700000",
        appSecret: "secret-default",
        redirectUri: null,
      });

      const resolved = await resolveTikTokAppForCompany("comp-1");
      expect(resolved.id).toBe("app-default");
      expect(resolved.appId).toBe("700000");
      expect(resolved.redirectUri).toBe(mockEnv.TIKTOK_REDIRECT_URI);
    });

    it("falls back to env when no DB default app exists", async () => {
      mockPrisma.company.findUnique.mockResolvedValue({
        id: "comp-1",
        tiktokApp: null,
      });
      mockPrisma.tikTokApp.findFirst.mockResolvedValue(null);

      const resolved = await resolveTikTokAppForCompany("comp-1");
      expect(resolved.id).toBeNull();
      expect(resolved.appId).toBe("env-app-id");
      expect(resolved.appSecret).toBe("env-app-secret");
    });
  });

  describe("OAuth state & callback", () => {
    it("signs and verifies OAuth state containing companyId and tiktokAppId", () => {
      const state = signTikTokOAuthState("comp-1", "app-db-2");
      const verified = verifyTikTokOAuthState(state);
      expect(verified).toEqual({ companyId: "comp-1", tiktokAppId: "app-db-2" });
    });

    it("rejects tampered state token", () => {
      expect(() => verifyTikTokOAuthState("invalid-token")).toThrow("غير صالح");
    });

    it("generates OAuth URL using company's assigned appId and exchanges auth_code with its secret", async () => {
      mockPrisma.company.findUnique.mockResolvedValueOnce({
        id: "comp-1",
        tiktokApp: {
          id: "app-db-2",
          name: "App UAE",
          appId: "722222",
          appSecret: "secret-uae",
          redirectUri: null,
          isActive: true,
        },
      });

      const url = await generateTikTokAuthUrl("comp-1");
      const parsed = new URL(url);
      expect(parsed.searchParams.get("app_id")).toBe("722222");
      const state = parsed.searchParams.get("state")!;
      expect(state).toBeTruthy();

      // Now simulate callback
      mockPrisma.tikTokApp.findUnique.mockResolvedValueOnce({
        id: "app-db-2",
        name: "App UAE",
        appId: "722222",
        appSecret: "secret-uae",
        redirectUri: null,
        isActive: true,
      });

      mockAxios.post
        .mockResolvedValueOnce({
          data: {
            code: 0,
            data: { access_token: "tok-uae", advertiser_ids: ["adv-99"] },
          },
        })
        .mockResolvedValueOnce({
          data: {
            code: 0,
            data: { event_set: { event_set_id_str: "es-1", name: "es-name" } },
          },
        });

      mockAxios.get.mockResolvedValueOnce({ data: { code: 0, data: {} } });

      mockPrisma.company.findUnique.mockResolvedValueOnce({
        id: "comp-1",
        phoneNumber: "+971500000000",
        tiktokAccessToken: null,
      });

      mockPrisma.company.update.mockResolvedValueOnce({
        id: "comp-1",
        tiktokAppId: "app-db-2",
        tiktokSyncStatus: "ACTIVE",
      });

      const result = await handleTikTokOAuthCallback("auth-code-123", state);
      expect(result.companyId).toBe("comp-1");
      expect(mockAxios.post).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining("/oauth2/access_token/"),
        { app_id: "722222", secret: "secret-uae", auth_code: "auth-code-123" },
        expect.any(Object)
      );
      expect(mockPrisma.company.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "comp-1" },
          data: expect.objectContaining({
            tiktokAppId: "app-db-2",
            tiktokAccessToken: "tok-uae",
            tiktokAdvertiserId: "adv-99",
          }),
        })
      );
    });
  });

  describe("setupCompanyTikTokCTM", () => {
    const company = {
      id: "comp-1",
      phoneNumber: "+971 50 000 0000",
      tiktokAccessToken: "tok",
      tiktokAdvertiserId: null as string | null,
      tiktokEventSetId: null as string | null,
      tiktokEventSetName: null as string | null,
    };
    const mockTikTokGet = (matchedResponse: unknown) =>
      mockAxios.get.mockImplementation(async (url: string) =>
        url.includes("/ctm/message_event_set/get/")
          ? { data: matchedResponse }
          : { data: { code: 0, data: { event_set_list: [{ event_set_id: "offline-1" }] } } });
    const savedEventSet = () => mockPrisma.company.update.mock.calls[0]?.[0].data.tiktokEventSetId;

    it("uses the event set bound to the number without creating one", async () => {
      mockPrisma.company.findUnique.mockResolvedValue(company);
      mockTikTokGet({
        code: 0,
        data: { matched_event_set: { message_event_set_id: "es-bound", message_event_name: "bound" } },
      });

      await setupCompanyTikTokCTM("comp-1", "adv-1");

      expect(savedEventSet()).toBe("es-bound");
      expect(mockAxios.get).toHaveBeenCalledWith(
        expect.stringContaining("/ctm/message_event_set/get/"),
        expect.objectContaining({
          params: expect.objectContaining({ messaging_app_account_id: "971500000000" }),
          headers: { "Access-Token": "tok" },
        }),
      );
      expect(mockAxios.post).not.toHaveBeenCalled();
    });

    it("creates an event set without a partner name when the number has none", async () => {
      mockPrisma.company.findUnique.mockResolvedValue(company);
      mockTikTokGet({ code: 0, data: {} });
      mockAxios.post.mockResolvedValueOnce({
        data: { code: 0, data: { event_set: { event_set_id_str: "es-new", name: "new" } } },
      });

      await setupCompanyTikTokCTM("comp-1", "adv-1");

      expect(savedEventSet()).toBe("es-new");
      expect(mockAxios.post).toHaveBeenCalledTimes(1);
      expect(mockAxios.post.mock.calls[0]?.[0]).toContain("/ctm/create/");
      expect(mockAxios.post.mock.calls[0]?.[1]).not.toHaveProperty("partner");
    });

    it("keeps the saved event set when reconnecting the same ad account", async () => {
      mockPrisma.company.findUnique.mockResolvedValue({
        ...company,
        tiktokAdvertiserId: "adv-1",
        tiktokEventSetId: "es-saved",
      });
      mockTikTokGet({ code: 0, data: {} });

      await setupCompanyTikTokCTM("comp-1", "adv-1");

      expect(savedEventSet()).toBe("es-saved");
      expect(mockAxios.post).not.toHaveBeenCalled();
    });

    it("does not create an event set when the lookup fails", async () => {
      mockPrisma.company.findUnique.mockResolvedValue(company);
      mockTikTokGet({ code: 50000, message: "system error" });

      await expect(setupCompanyTikTokCTM("comp-1", "adv-1")).rejects.toThrow("system error");
      expect(mockAxios.post).not.toHaveBeenCalled();
      expect(mockPrisma.company.update).not.toHaveBeenCalled();
    });
  });

  describe("assignCompanyTikTokApp", () => {
    it("disconnects and notifies company manager when changing app of a connected company", async () => {
      mockPrisma.company.findUnique.mockResolvedValue({
        id: "comp-1",
        name: "Acme",
        tiktokAppId: "app-1",
        tiktokSyncStatus: "ACTIVE",
        tiktokAccessToken: "existing-token",
      });
      mockPrisma.tikTokApp.findUnique.mockResolvedValue({
        id: "app-2",
        name: "App 2",
        appId: "722222",
        isActive: true,
        isDefault: false,
      });
      mockPrisma.company.update.mockResolvedValue({
        id: "comp-1",
        tiktokAppId: "app-2",
        tiktokSyncStatus: "DISCONNECTED",
      });

      const res = await assignCompanyTikTokApp("comp-1", "app-2");

      expect(res.disconnected).toBe(true);
      expect(res.notifiedManager).toBe(true);
      expect(mockPrisma.company.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "comp-1" },
          data: expect.objectContaining({
            tiktokAppId: "app-2",
            tiktokAccessToken: null,
            tiktokAdvertiserId: null,
            tiktokEventSetId: null,
            tiktokSyncStatus: "DISCONNECTED",
          }),
        })
      );
      expect(mockNotify.notifyCompanyManager).toHaveBeenCalledWith(
        "comp-1",
        expect.objectContaining({
          type: "TIKTOK_DISCONNECTED",
          link: "/settings/integrations",
        })
      );
    });

    it("updates app without disconnecting or notifying when company is not connected", async () => {
      mockPrisma.company.findUnique.mockResolvedValue({
        id: "comp-1",
        name: "Acme",
        tiktokAppId: null,
        tiktokSyncStatus: "DISCONNECTED",
        tiktokAccessToken: null,
      });
      mockPrisma.tikTokApp.findUnique.mockResolvedValue({
        id: "app-2",
        name: "App 2",
        appId: "722222",
        isActive: true,
        isDefault: false,
      });
      mockPrisma.company.update.mockResolvedValue({
        id: "comp-1",
        tiktokAppId: "app-2",
        tiktokSyncStatus: "DISCONNECTED",
      });

      const res = await assignCompanyTikTokApp("comp-1", "app-2");
      expect(res.disconnected).toBe(false);
      expect(res.notifiedManager).toBe(false);
      expect(mockNotify.notifyCompanyManager).not.toHaveBeenCalled();
    });

    it("rejects assigning an inactive TikTok app", async () => {
      mockPrisma.company.findUnique.mockResolvedValue({
        id: "comp-1",
        name: "Acme",
        tiktokAppId: null,
        tiktokSyncStatus: "DISCONNECTED",
        tiktokAccessToken: null,
      });
      mockPrisma.tikTokApp.findUnique.mockResolvedValue({
        id: "app-inactive",
        name: "Old App",
        appId: "799999",
        isActive: false,
        isDefault: false,
      });

      await expect(assignCompanyTikTokApp("comp-1", "app-inactive")).rejects.toThrow("غير مفعّل");
    });
  });
});
