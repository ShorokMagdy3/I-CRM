import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import express from "express";

const defaultAdminUser = {
  id: "admin-1",
  name: "Admin User",
  email: "admin@test.com",
  role: { id: "role-admin", name: "ADMIN", permissions: [] },
};

const mockAuthState = vi.hoisted(() => ({
  user: null as any,
}));

vi.mock("../../../middlewares/protectRoutes.js", () => ({
  protect: (req: any, _res: any, next: any) => {
    req.user = mockAuthState.user;
    next();
  },
  restrictTo: () => (_req: any, _res: any, next: any) => next(),
  authorize: () => (_req: any, _res: any, next: any) => next(),
}));

vi.mock("../../../constants/roles.js", () => ({
  Roles: { MANAGER: "MANAGER", ADMIN: "ADMIN" },
}));

const mockPrisma = vi.hoisted(() => ({
  company: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
  companyWhatsappProfile: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
    update: vi.fn(),
  },
  user: { findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn() },
  role: { findUnique: vi.fn() },
}));

const mockWhatsapp = vi.hoisted(() => ({
  updateWhatsappBusinessProfile: vi.fn().mockResolvedValue({ success: true }),
  updateWhatsappDisplayName: vi.fn().mockResolvedValue({ success: true }),
  uploadWhatsappProfilePicture: vi.fn().mockResolvedValue("4::mock_handle"),
  getWhatsappBusinessProfile: vi.fn().mockResolvedValue({
    about: "Live Meta About",
    description: "Live Meta Description",
    websites: ["https://example.com"],
  }),
  getWhatsappPhoneNumberDetails: vi.fn().mockResolvedValue({
    verified_name: "Live Meta Name",
    name_status: "APPROVED",
  }),
}));

const mockS3 = vi.hoisted(() => ({
  uploadToS3: vi.fn().mockResolvedValue("https://storage.example.com/uploaded.png"),
}));

const mockTiktok = vi.hoisted(() => ({
  setupCompanyTikTokCTM: vi.fn().mockResolvedValue({ syncStatus: "ACTIVE" }),
  disconnectCompanyTikTokCTM: vi.fn().mockResolvedValue({ syncStatus: "DISCONNECTED" }),
  assignCompanyTikTokApp: vi.fn().mockResolvedValue({ company: { id: "c1" }, disconnected: false, notifiedManager: false }),
  generateTikTokAuthUrl: vi.fn().mockResolvedValue("https://ads.tiktok.com/oauth"),
  handleTikTokOAuthCallback: vi.fn().mockResolvedValue({ companyId: "c1", company: { id: "c1" } }),
}));

vi.mock("../../../services/tiktok/tiktok.ctm.js", () => mockTiktok);

vi.mock("../../../utils/s3.js", () => mockS3);
vi.mock("../../../utils/whatsapp.js", () => mockWhatsapp);

vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));

vi.mock("../../../utils/responseHandler.js", () => ({
  successResponse: (res: any, statusCode: number, message: string | undefined, data: any) => {
    res.status(statusCode).json({ success: true, message: message ?? "success", data });
  },
  errorResponse: (res: any, statusCode: number, error: any) => {
    res.status(statusCode).json({ success: false, error: typeof error === "string" ? error : error.message });
  },
}));

vi.mock("../../../utils/appError.js", () => ({
  AppError: class extends Error {
    statusCode: number;
    status: string;
    isOperational: boolean;
    constructor(message: string, statusCode: number) {
      super(message);
      this.statusCode = statusCode;
      this.status = `${statusCode}`.startsWith("4") ? "fail" : "error";
      this.isOperational = true;
    }
  },
}));

import router from "../company.routes.js";

function createApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/companies", router);
  app.use((err: any, _req: any, res: any, _next: any) => {
    const statusCode = err.statusCode || 500;
    res.status(statusCode).json({
      status: err.status || (statusCode >= 400 && statusCode < 500 ? "fail" : "error"),
      message: err.message || "Internal server error",
      success: false,
    });
  });
  return app;
}

const app = createApp();

beforeEach(() => {
  vi.clearAllMocks();
  mockAuthState.user = defaultAdminUser;
  mockPrisma.user.findMany.mockResolvedValue([]);
});

describe("GET /api/companies", () => {
  it("should return all companies", async () => {
    const companies = [
      { id: "c1", name: "Company A", manager: null, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
      { id: "c2", name: "Company B", manager: null, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
    ];
    mockPrisma.company.findMany.mockResolvedValue(companies);

    const res = await request(app).get("/api/companies");

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual(companies.map((c) => ({ ...c, managers: [] })));
    expect(mockPrisma.company.findMany).toHaveBeenCalledWith({
      include: expect.any(Object),
      omit: {
        metaAdsAccessToken: true,
        metaConversionsAccessToken: true,
        whatsappToken: true,
        instagramAccessToken: true,
        metaAppSecret: true,
        tiktokAccessToken: true,
      },
      orderBy: { createdAt: "asc" },
    });
  });
});

describe("POST /api/companies", () => {
  it("should create a company with managerId and call assignManagerRole", async () => {
    const companyId = "00000000-0000-4000-8000-000000000001";
    const managerId = "00000000-0000-4000-8000-000000000002";
    const now = new Date().toISOString();
    const company = {
      id: companyId,
      name: "New Company",
      slug: "new-company",
      managerId,
      manager: { id: managerId, name: "Mgr", email: "m@t.com", jobTitle: null, profileImageUrl: null },
      createdAt: now,
      updatedAt: now,
    };
    const managerRole = { id: "role-mgr", name: "MANAGER" };

    mockPrisma.company.findFirst.mockResolvedValue(null);
    mockPrisma.user.findUnique.mockResolvedValue({ id: managerId });
    mockPrisma.company.findUnique.mockResolvedValue(null);
    mockPrisma.company.create.mockResolvedValue(company);
    mockPrisma.role.findUnique.mockResolvedValue(managerRole);
    mockPrisma.user.update.mockResolvedValue({});

    const res = await request(app)
      .post("/api/companies")
      .send({ name: "New Company", managerId });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual({ ...company, managers: [company.manager] });
    expect(mockPrisma.company.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          name: "New Company",
          slug: "new-company",
        }),
      }),
    );
    expect(mockPrisma.role.findUnique).toHaveBeenCalledWith({ where: { name: "MANAGER" } });
    expect(mockPrisma.user.update).toHaveBeenCalledWith({
      where: { id: managerId },
      data: { roleId: managerRole.id, companyId },
    });
  });

  it("should return 400 if manager already manages another company", async () => {
    const managerId = "00000000-0000-4000-8000-000000000002";

    mockPrisma.company.findFirst.mockResolvedValue(null);
    mockPrisma.user.findUnique.mockResolvedValue({ id: managerId, name: "Mgr" });
    mockPrisma.company.findUnique.mockResolvedValue({ id: "other-co", name: "Other" });

    const res = await request(app)
      .post("/api/companies")
      .send({ name: "New Company", managerId });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(mockPrisma.company.create).not.toHaveBeenCalled();
  });

  it("should create a company with multiple managerIds and return managers array", async () => {
    const companyId = "00000000-0000-4000-8000-000000000010";
    const m1 = "00000000-0000-4000-8000-000000000011";
    const m2 = "00000000-0000-4000-8000-000000000012";
    const now = new Date().toISOString();
    const mgr1Obj = { id: m1, name: "Mgr 1", email: "m1@t.com", jobTitle: null, profileImageUrl: null };
    const mgr2Obj = { id: m2, name: "Mgr 2", email: "m2@t.com", jobTitle: null, profileImageUrl: null };
    const company = {
      id: companyId,
      name: "Multi Mgr Co",
      slug: "multi-mgr-co",
      managerId: m1,
      manager: mgr1Obj,
      createdAt: now,
      updatedAt: now,
    };
    const managerRole = { id: "role-mgr", name: "MANAGER" };

    mockPrisma.company.findFirst.mockResolvedValue(null);
    mockPrisma.user.findUnique.mockResolvedValueOnce({ id: m1 }).mockResolvedValueOnce({ id: m2 });
    mockPrisma.company.findUnique.mockResolvedValue(null);
    mockPrisma.company.create.mockResolvedValue(company);
    mockPrisma.role.findUnique.mockResolvedValue(managerRole);
    mockPrisma.user.update.mockResolvedValue({});
    mockPrisma.user.findMany.mockResolvedValue([
      { ...mgr1Obj, companyId },
      { ...mgr2Obj, companyId },
    ]);

    const res = await request(app)
      .post("/api/companies")
      .send({ name: "Multi Mgr Co", managerIds: [m1, m2] });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data.manager).toEqual(mgr1Obj);
    expect(res.body.data.managers).toEqual([mgr1Obj, mgr2Obj]);
    expect(mockPrisma.user.update).toHaveBeenCalledTimes(2);
  });
});

describe("GET /api/companies/:id", () => {
  it("should return a company by id", async () => {
    const company = {
      id: "00000000-0000-4000-8000-000000000001",
      name: "Test Corp",
      manager: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    mockPrisma.company.findUnique.mockResolvedValue(company);

    const res = await request(app).get(`/api/companies/${company.id}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual({ ...company, managers: [] });
  });
});

describe("Instagram company credentials", () => {
  const companyId = "00000000-0000-4000-8000-000000000001";

  it("returns Instagram account configuration without exposing its token", async () => {
    mockPrisma.company.findUnique.mockResolvedValue({
      id: companyId,
      name: "Test Corp",
      instagramAccountId: "ig-account-1",
      instagramAccessToken: "secret-token",
      metaAppSecret: "company-meta-secret",
    });

    const res = await request(app).get(`/api/companies/${companyId}/instagram`);

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      companyId,
      companyName: "Test Corp",
      canManageIntegrations: true,
      instagramAccountId: "ig-account-1",
      hasInstagramAccessToken: true,
      instagramAccessToken: "secr••••••oken",
      hasMetaAppSecret: true,
      metaAppSecret: "comp••••••cret",
    });
    expect(JSON.stringify(res.body)).not.toContain("secret-token");
    expect(JSON.stringify(res.body)).not.toContain("company-meta-secret");
  });

  it("stores Instagram credentials but returns only token presence", async () => {
    mockPrisma.company.findUnique.mockResolvedValue({ id: companyId });
    mockPrisma.company.findFirst.mockResolvedValue(null);
    mockPrisma.company.update.mockResolvedValue({
      id: companyId,
      name: "Test Corp",
      instagramAccountId: "ig-account-1",
      instagramAccessToken: "secret-token",
      metaAppSecret: "company-meta-secret",
    });

    const res = await request(app)
      .patch(`/api/companies/${companyId}/instagram`)
      .send({
        instagramAccountId: "ig-account-1",
        instagramAccessToken: "secret-token",
        metaAppSecret: "company-meta-secret",
      });

    expect(res.status).toBe(200);
    expect(res.body.data.hasInstagramAccessToken).toBe(true);
    expect(res.body.data.hasMetaAppSecret).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain("secret-token");
    expect(JSON.stringify(res.body)).not.toContain("company-meta-secret");
    expect(mockPrisma.company.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: companyId },
        data: {
          instagramAccountId: "ig-account-1",
          instagramAccessToken: "secret-token",
          metaAppSecret: "company-meta-secret",
        },
      }),
    );
  });
});

describe("PATCH /api/companies/:id", () => {
  it("should update company name", async () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const existing = { id, name: "Old Name", managerId: null, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
    const updated = { ...existing, name: "Updated Name" };

    mockPrisma.company.findUnique.mockResolvedValueOnce(existing);
    mockPrisma.company.findFirst.mockResolvedValue(null);
    mockPrisma.company.update.mockResolvedValue(updated);

    const res = await request(app)
      .patch(`/api/companies/${id}`)
      .send({ name: "Updated Name" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.name).toBe("Updated Name");
    expect(mockPrisma.company.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id }, data: { name: "Updated Name" } }),
    );
  });

  it("should change managerId and upgrade new manager to MANAGER role", async () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const newManagerId = "00000000-0000-4000-8000-000000000002";
    const existing = { id, name: "Company", managerId: null, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
    const updated = { ...existing, managerId: newManagerId };
    const managerRole = { id: "role-mgr", name: "MANAGER" };

    mockPrisma.company.findUnique.mockResolvedValueOnce(existing);
    mockPrisma.user.findUnique.mockResolvedValue({ id: newManagerId, name: "New Mgr" });
    mockPrisma.company.findFirst.mockResolvedValue(null);
    mockPrisma.company.update.mockResolvedValue(updated);
    mockPrisma.role.findUnique.mockResolvedValue(managerRole);
    mockPrisma.user.update.mockResolvedValue({});

    const res = await request(app)
      .patch(`/api/companies/${id}`)
      .send({ managerId: newManagerId });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.managerId).toBe(newManagerId);
    expect(mockPrisma.role.findUnique).toHaveBeenCalledWith({ where: { name: "MANAGER" } });
    expect(mockPrisma.user.update).toHaveBeenCalledWith({
      where: { id: newManagerId },
      data: { roleId: managerRole.id, companyId: id },
    });
  });
});

describe("DELETE /api/companies/:id", () => {
  it("should delete a company", async () => {
    const id = "00000000-0000-4000-8000-000000000001";
    mockPrisma.company.findUnique.mockResolvedValue({ id, name: "To Delete" });
    mockPrisma.company.delete.mockResolvedValue({ id });

    const res = await request(app).delete(`/api/companies/${id}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockPrisma.company.delete).toHaveBeenCalledWith({ where: { id } });
  });
});

describe("GET /api/companies/:id/whatsapp-profile", () => {
  it("should return the company whatsapp profile", async () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const company = {
      id,
      name: "Acme Corp",
      phoneNumber: "+201000000000",
      phoneNumberId: "phone-id-123",
      whatsappToken: "token-123",
      whatsappProfile: {
        id: "profile-1",
        name: "Acme Official",
        description: "Official WhatsApp",
        address: "Cairo, Egypt",
        email: "info@acme.com",
        website: "https://acme.com",
        facebook: "https://facebook.com/acme",
        instagram: "https://instagram.com/acme",
        imageUrl: "https://storage.example.com/logo.png",
        metaSyncStatus: "SYNCED",
      },
    };
    mockPrisma.company.findUnique.mockResolvedValue(company);

    const res = await request(app).get(`/api/companies/${id}/whatsapp-profile`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.companyId).toBe(id);
    expect(res.body.data.profile.name).toBe("Acme Official");
  });

  it("should return 404 if company not found", async () => {
    mockPrisma.company.findUnique.mockResolvedValue(null);

    const res = await request(app).get("/api/companies/00000000-0000-4000-8000-000000000099/whatsapp-profile");

    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
  });
});

describe("PATCH /api/companies/:id/whatsapp-profile", () => {
  it("should update whatsapp profile and trigger meta sync when credentials exist", async () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const company = {
      id,
      name: "Acme Corp",
      phoneNumberId: "phone-id-123",
      whatsappToken: "token-123",
      whatsappProfile: null,
    };
    const updatedProfile = {
      id: "profile-1",
      companyId: id,
      name: "Acme Updated",
      description: "Leading tech provider",
      address: "123 Business Way",
      email: "contact@acme.com",
      website: "https://acme.com",
      facebook: "https://facebook.com/acme",
      instagram: "https://instagram.com/acme",
      imageUrl: "https://storage.example.com/acme.jpg",
      metaSyncStatus: "SYNCED",
      metaSyncError: null,
    };

    mockPrisma.company.findUnique.mockResolvedValue(company);
    mockPrisma.companyWhatsappProfile.upsert.mockResolvedValue(updatedProfile);

    const res = await request(app)
      .patch(`/api/companies/${id}/whatsapp-profile`)
      .send({
        name: "Acme Updated",
        description: "Leading tech provider",
        address: "123 Business Way",
        email: "contact@acme.com",
        website: "https://acme.com",
        facebook: "https://facebook.com/acme",
        instagram: "https://instagram.com/acme",
        imageUrl: "https://storage.example.com/acme.jpg",
      });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.profile.name).toBe("Acme Updated");
    expect(mockWhatsapp.updateWhatsappBusinessProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        description: "Leading tech provider",
        address: "123 Business Way",
        email: "contact@acme.com",
        websites: ["https://acme.com", "https://facebook.com/acme"],
      }),
      { phoneNumberId: "phone-id-123", whatsappToken: "token-123" },
    );
    expect(mockWhatsapp.updateWhatsappDisplayName).toHaveBeenCalledWith(
      "Acme Updated",
      { phoneNumberId: "phone-id-123", whatsappToken: "token-123" },
    );
  });

  it("should set metaSyncStatus to NOT_CONFIGURED if whatsapp credentials missing", async () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const company = {
      id,
      name: "No Token Corp",
      phoneNumberId: null,
      whatsappToken: null,
      whatsappProfile: null,
    };
    const savedProfile = {
      id: "profile-2",
      companyId: id,
      name: "No Token Name",
      metaSyncStatus: "NOT_CONFIGURED",
    };

    mockPrisma.company.findUnique.mockResolvedValue(company);
    mockPrisma.companyWhatsappProfile.upsert.mockResolvedValue(savedProfile);

    const res = await request(app)
      .patch(`/api/companies/${id}/whatsapp-profile`)
      .send({ name: "No Token Name" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockPrisma.companyWhatsappProfile.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          metaSyncStatus: "NOT_CONFIGURED",
        }),
      }),
    );
  });
});

describe("Integration credentials permissions (MANAGE_INTEGRATIONS)", () => {
  const companyId = "00000000-0000-4000-8000-000000000001";

  const managerWithoutPermission = {
    id: "mgr-1",
    name: "Manager",
    email: "mgr@test.com",
    companyId,
    role: {
      id: "role-mgr",
      name: "MANAGER",
      permissions: ["READ_COMPANIES", "UPDATE_COMPANY", "MANAGE_META_ADS"],
    },
  };

  const userWithPermission = {
    id: "integrator-1",
    name: "Integrator",
    email: "int@test.com",
    companyId,
    role: {
      id: "role-int",
      name: "CUSTOM",
      permissions: ["READ_COMPANIES", "MANAGE_INTEGRATIONS"],
    },
  };

  it("blocks non-admin without MANAGE_INTEGRATIONS from editing WhatsApp, Meta, and TikTok integrations", async () => {
    mockAuthState.user = managerWithoutPermission;

    const whatsappRes = await request(app)
      .patch(`/api/companies/${companyId}/whatsapp`)
      .send({ phoneNumberId: "123", whatsappToken: "tok" });
    expect(whatsappRes.status).toBe(403);

    const instagramRes = await request(app)
      .patch(`/api/companies/${companyId}/instagram`)
      .send({ instagramAccountId: "ig-1", instagramAccessToken: "ig-tok" });
    expect(instagramRes.status).toBe(403);

    const attributionRes = await request(app)
      .patch(`/api/companies/${companyId}/attribution`)
      .send({ metaDatasetId: "ds-1", metaAdsAccessToken: "meta-tok" });
    expect(attributionRes.status).toBe(403);

    const tiktokConnectRes = await request(app)
      .get(`/api/companies/${companyId}/tiktok/connect`);
    expect(tiktokConnectRes.status).toBe(403);

    const tiktokPostRes = await request(app)
      .post(`/api/companies/${companyId}/tiktok`)
      .send({ advertiserId: "adv-1", accessToken: "tt-tok" });
    expect(tiktokPostRes.status).toBe(403);

    const tiktokDeleteRes = await request(app)
      .delete(`/api/companies/${companyId}/tiktok`);
    expect(tiktokDeleteRes.status).toBe(403);

    const companyPatchRes = await request(app)
      .patch(`/api/companies/${companyId}`)
      .send({ whatsappToken: "bypass-tok" });
    expect(companyPatchRes.status).toBe(403);

    expect(mockPrisma.company.update).not.toHaveBeenCalled();
    expect(mockTiktok.setupCompanyTikTokCTM).not.toHaveBeenCalled();
    expect(mockTiktok.disconnectCompanyTikTokCTM).not.toHaveBeenCalled();
  });

  it("allows non-admin with MANAGE_INTEGRATIONS to edit their own company integrations", async () => {
    mockAuthState.user = userWithPermission;
    mockPrisma.company.findUnique.mockResolvedValue({ id: companyId });
    mockPrisma.company.findFirst.mockResolvedValue(null);
    mockPrisma.company.update.mockResolvedValue({
      id: companyId,
      name: "Test Corp",
      phoneNumber: "+201000000000",
      phoneNumberId: "123",
      whatsappToken: "tok",
    });

    const whatsappRes = await request(app)
      .patch(`/api/companies/${companyId}/whatsapp`)
      .send({ phoneNumberId: "123", whatsappToken: "tok" });
    expect(whatsappRes.status).toBe(200);

    const tiktokConnectRes = await request(app)
      .get(`/api/companies/${companyId}/tiktok/connect`);
    expect(tiktokConnectRes.status).toBe(200);
    expect(tiktokConnectRes.body.data.url).toBe("https://ads.tiktok.com/oauth");

    const tiktokPostRes = await request(app)
      .post(`/api/companies/${companyId}/tiktok`)
      .send({ advertiserId: "adv-1", accessToken: "tt-tok" });
    expect(tiktokPostRes.status).toBe(200);

    const tiktokDeleteRes = await request(app)
      .delete(`/api/companies/${companyId}/tiktok`);
    expect(tiktokDeleteRes.status).toBe(200);
  });

  it("always allows ADMIN to edit integrations even without explicit permission in role array", async () => {
    mockAuthState.user = defaultAdminUser; // permissions: []
    mockPrisma.company.findUnique.mockResolvedValue({ id: companyId });
    mockPrisma.company.findFirst.mockResolvedValue(null);
    mockPrisma.company.update.mockResolvedValue({
      id: companyId,
      name: "Test Corp",
      metaDatasetId: "ds-1",
      metaAdsAccessToken: "meta-tok",
      metaConversionsAccessToken: null,
    });

    const attributionRes = await request(app)
      .patch(`/api/companies/${companyId}/attribution`)
      .send({ metaDatasetId: "ds-1", metaAdsAccessToken: "meta-tok" });
    expect(attributionRes.status).toBe(200);
  });

  it("masks tokens fully in GET /profile for users without MANAGE_INTEGRATIONS and partially for authorized users", async () => {
    const companyRecord = {
      id: companyId,
      name: "Test Corp",
      slug: "test-corp",
      tradeName: null,
      logoUrl: null,
      email: null,
      website: null,
      address: null,
      industry: null,
      employeeCountRange: null,
      additionalPhones: [],
      phoneNumber: "+201000000000",
      phoneNumberId: "pn-123",
      whatsappToken: "EAAG1234567890WXYZ",
      metaDatasetId: "ds-123",
      metaAdsAccessToken: "METAADS1234567890ABCD",
      metaConversionsAccessToken: "METACAPI1234567890EFGH",
      instagramAccountId: "ig-123",
      instagramAccessToken: "IGTOK1234567890IJKL",
      metaAppSecret: "APPSECRET1234567890MNOP",
      tiktokAdvertiserId: "tt-adv-1",
      tiktokEventSetId: "tt-es-1",
      tiktokEventSetName: "Events",
      tiktokSyncStatus: "ACTIVE",
      tiktokSyncError: null,
      tiktokLastSyncedAt: null,
      tiktokAccessToken: "TTTOK1234567890QRST",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      manager: null,
      whatsappProfile: null,
      _count: { employees: 3, departments: 1, customers: 10, deals: 2 },
    };

    // 1) Manager without MANAGE_INTEGRATIONS -> full mask & canManageIntegrations: false
    mockAuthState.user = managerWithoutPermission;
    mockPrisma.company.findUnique.mockResolvedValue(companyRecord);

    const mgrRes = await request(app).get(`/api/companies/${companyId}/profile`);
    expect(mgrRes.status).toBe(200);
    expect(mgrRes.body.data.canManageIntegrations).toBe(false);
    expect(mgrRes.body.data.integrations.whatsapp.whatsappToken).toBe("••••••••••••");
    expect(mgrRes.body.data.integrations.meta.metaAdsAccessToken).toBe("••••••••••••");
    expect(mgrRes.body.data.integrations.meta.metaConversionsAccessToken).toBe("••••••••••••");
    expect(mgrRes.body.data.integrations.meta.instagramAccessToken).toBe("••••••••••••");
    expect(mgrRes.body.data.integrations.meta.metaAppSecret).toBe("••••••••••••");
    expect(mgrRes.body.data.integrations.tiktok.tiktokAccessToken).toBe("••••••••••••");
    expect(JSON.stringify(mgrRes.body)).not.toContain("EAAG1234567890WXYZ");

    // 2) User with MANAGE_INTEGRATIONS -> partial preview mask & canManageIntegrations: true
    mockAuthState.user = userWithPermission;
    mockPrisma.company.findUnique.mockResolvedValue(companyRecord);

    const authRes = await request(app).get(`/api/companies/${companyId}/profile`);
    expect(authRes.status).toBe(200);
    expect(authRes.body.data.canManageIntegrations).toBe(true);
    expect(authRes.body.data.integrations.whatsapp.whatsappToken).toBe("EAAG••••••WXYZ");
    expect(authRes.body.data.integrations.meta.metaAdsAccessToken).toBe("META••••••ABCD");
    expect(authRes.body.data.integrations.tiktok.tiktokAccessToken).toBe("TTTO••••••QRST");
    expect(JSON.stringify(authRes.body)).not.toContain("EAAG1234567890WXYZ");
  });

  it("ignores masked placeholder tokens on PATCH so existing secrets are not overwritten", async () => {
    mockAuthState.user = defaultAdminUser;
    mockPrisma.company.findUnique.mockResolvedValue({ id: companyId });
    mockPrisma.company.findFirst.mockResolvedValue(null);
    mockPrisma.company.update.mockResolvedValue({
      id: companyId,
      name: "Test Corp",
      phoneNumber: "+201000000000",
      phoneNumberId: "pn-new",
      whatsappToken: "EAAG1234567890WXYZ",
    });

    const res = await request(app)
      .patch(`/api/companies/${companyId}/whatsapp`)
      .send({ phoneNumberId: "pn-new", whatsappToken: "EAAG••••••WXYZ" });

    expect(res.status).toBe(200);
    expect(mockPrisma.company.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { phoneNumberId: "pn-new" },
      }),
    );
  });
});

