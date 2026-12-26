import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_COMPANY_ID = "22222222-2222-4222-8222-222222222222";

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

const mockPrisma = vi.hoisted(() => ({
  company: {
    findUnique: vi.fn(),
    update: vi.fn(),
  },
}));

vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));
vi.mock("../../../utils/s3.js", () => ({ uploadToS3: vi.fn() }));
vi.mock("../../../utils/whatsapp.js", () => ({
  updateWhatsappBusinessProfile: vi.fn(),
  updateWhatsappDisplayName: vi.fn(),
  uploadWhatsappProfilePicture: vi.fn(),
  getWhatsappBusinessProfile: vi.fn(),
  getWhatsappPhoneNumberDetails: vi.fn(),
}));
vi.mock("../../../services/tiktok/tiktok.ctm.js", () => ({
  setupCompanyTikTokCTM: vi.fn(),
  disconnectCompanyTikTokCTM: vi.fn(),
  generateTikTokAuthUrl: vi.fn(),
  handleTikTokOAuthCallback: vi.fn(),
}));

import router from "../company.routes.js";
import errorHandler from "../../../middlewares/errorHandler.js";
import { Permissions } from "../../../constants/permissions.js";

const app = express();
app.use(express.json());
app.use("/api/companies", router);
app.use(errorHandler);

beforeEach(() => {
  vi.clearAllMocks();
  mockAuthState.user = {
    id: "admin-1",
    role: { name: "ADMIN", permissions: [] },
  };
  mockPrisma.company.findUnique.mockResolvedValue({
    id: COMPANY_ID,
    name: "Acme Co",
    welcomeMessageEnabled: false,
    welcomeMessageText: null,
  });
  mockPrisma.company.update.mockResolvedValue({
    id: COMPANY_ID,
    name: "Acme Co",
    welcomeMessageEnabled: true,
    welcomeMessageText: "أهلاً بك! يرجى إرسال اسمك ورقمك.",
  });
});

describe("Company Welcome Message Endpoints", () => {
  it("allows ADMIN to read welcome message settings", async () => {
    const res = await request(app).get(`/api/companies/${COMPANY_ID}/welcome-message`);

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      companyId: COMPANY_ID,
      companyName: "Acme Co",
      enabled: false,
      message: null,
      defaultMessage: expect.any(String),
    });
  });

  it("allows a user with MANAGE_WELCOME_MESSAGE permission to update their company welcome message", async () => {
    mockAuthState.user = {
      id: "manager-1",
      companyId: COMPANY_ID,
      role: { name: "MANAGER", permissions: [Permissions.MANAGE_WELCOME_MESSAGE] },
    };

    const res = await request(app)
      .patch(`/api/companies/${COMPANY_ID}/welcome-message`)
      .send({ enabled: true, message: "أهلاً بك! يرجى إرسال اسمك ورقمك." });

    expect(res.status).toBe(200);
    expect(mockPrisma.company.update).toHaveBeenCalledWith({
      where: { id: COMPANY_ID },
      data: {
        welcomeMessageEnabled: true,
        welcomeMessageText: "أهلاً بك! يرجى إرسال اسمك ورقمك.",
      },
      select: {
        id: true,
        name: true,
        welcomeMessageEnabled: true,
        welcomeMessageText: true,
      },
    });
    expect(res.body.data.enabled).toBe(true);
  });

  it("rejects users without ADMIN role or MANAGE_WELCOME_MESSAGE permission", async () => {
    mockAuthState.user = {
      id: "sales-1",
      companyId: COMPANY_ID,
      role: { name: "USER", permissions: [Permissions.READ_WHATSAPP] },
    };

    const res = await request(app)
      .patch(`/api/companies/${COMPANY_ID}/welcome-message`)
      .send({ enabled: true, message: "مرحباً" });

    expect(res.status).toBe(403);
    expect(mockPrisma.company.update).not.toHaveBeenCalled();
  });

  it("rejects cross-company access for non-admin with MANAGE_WELCOME_MESSAGE", async () => {
    mockAuthState.user = {
      id: "manager-1",
      companyId: COMPANY_ID,
      role: { name: "MANAGER", permissions: [Permissions.MANAGE_WELCOME_MESSAGE] },
    };

    const res = await request(app)
      .patch(`/api/companies/${OTHER_COMPANY_ID}/welcome-message`)
      .send({ enabled: true, message: "مرحباً" });

    expect(res.status).toBe(403);
    expect(mockPrisma.company.update).not.toHaveBeenCalled();
  });

  it("rejects enabling welcome message when message text is empty", async () => {
    const res = await request(app)
      .patch(`/api/companies/${COMPANY_ID}/welcome-message`)
      .send({ enabled: true });

    expect(res.status).toBe(400);
    expect(mockPrisma.company.update).not.toHaveBeenCalled();
  });
});
