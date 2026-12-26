import { describe, it, expect, vi, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  company: {
    findUnique: vi.fn(),
  },
  message: {
    findMany: vi.fn(),
    count: vi.fn(),
  },
  notification: {
    findFirst: vi.fn(),
    create: vi.fn(),
  },
  user: {
    findMany: vi.fn(),
  },
}));

const mockWhatsApp = vi.hoisted(() => ({
  getMetaPricingAnalytics: vi.fn(),
}));

const mockIo = vi.hoisted(() => ({
  to: vi.fn().mockReturnThis(),
  emit: vi.fn(),
}));

vi.mock("../../lib/prisma.js", () => ({ prisma: mockPrisma }));
vi.mock("../../utils/whatsapp.js", () => mockWhatsApp);
vi.mock("../../socket.js", () => ({ io: mockIo }));

import {
  getWhatsAppUsageStats,
  checkWhatsAppUsageThresholds,
  FREE_SERVICE_TIER_LIMIT,
} from "../whatsappUsage.service.js";
import { extractPricingMetadata } from "../../workers/processors/statusUpdate.js";

describe("whatsappUsage.service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIo.to.mockReturnValue(mockIo);
  });

  it("extracts pricing metadata from Meta webhook status payload", () => {
    expect(
      extractPricingMetadata({
        pricing: {
          billable: false,
          category: "service",
          type: "free_entry_point",
        },
      }),
    ).toEqual({
      pricingBillable: false,
      pricingCategory: "SERVICE",
      pricingType: "FREE_ENTRY_POINT",
    });

    expect(extractPricingMetadata({ status: "read" })).toBeNull();
  });

  it("aggregates free tier, free-from-ads, billable categories, employees, and Meta cost", async () => {
    mockPrisma.company.findUnique.mockResolvedValue({
      id: "comp-1",
      name: "Acme Travel",
      phoneNumber: "+201000000000",
      whatsappBusinessAccountId: "waba-123",
      whatsappToken: "tok-1",
    });

    mockPrisma.message.findMany.mockResolvedValue([
      {
        id: "m1",
        type: "text",
        createdAt: new Date("2026-12-05T10:00:00.000Z"),
        senderId: "u1",
        senderName: "Sara",
        pricingBillable: false,
        pricingCategory: "SERVICE",
        pricingType: "FREE_CUSTOMER_SERVICE",
        sender: { id: "u1", name: "Sara" },
      },
      {
        id: "m2",
        type: "text",
        createdAt: new Date("2026-12-05T11:00:00.000Z"),
        senderId: "u1",
        senderName: "Sara",
        pricingBillable: false,
        pricingCategory: "SERVICE",
        pricingType: "FREE_ENTRY_POINT",
        sender: { id: "u1", name: "Sara" },
      },
      {
        id: "m3",
        type: "template",
        createdAt: new Date("2026-12-06T09:00:00.000Z"),
        senderId: "u2",
        senderName: "Omar",
        pricingBillable: true,
        pricingCategory: "MARKETING",
        pricingType: "REGULAR",
        sender: { id: "u2", name: "Omar" },
      },
    ]);

    mockWhatsApp.getMetaPricingAnalytics.mockResolvedValue({
      data: [
        {
          data_points: [
            {
              start: Math.floor(new Date("2026-12-06T00:00:00.000Z").getTime() / 1000),
              volume: 1,
              cost: 0.0644,
              pricing_category: "MARKETING",
              country: "EG",
            },
          ],
        },
      ],
    });

    const stats = await getWhatsAppUsageStats({
      companyId: "comp-1",
      month: "2026-12",
    });

    expect(stats.freeTier).toEqual({
      limit: FREE_SERVICE_TIER_LIMIT,
      used: 1,
      remaining: 999,
      percentage: 0,
      exceeded: false,
    });
    expect(stats.summary).toEqual({
      totalOutgoingMessages: 3,
      freeServiceMessages: 1,
      freeFromAdsMessages: 1,
      billableMessages: 1,
      billableServiceMessages: 0,
    });
    expect(stats.byCategory.MARKETING).toEqual({ total: 1, free: 0, billable: 1 });
    expect(stats.byEmployee[0]).toEqual({
      senderId: "u1",
      senderName: "Sara",
      totalMessages: 2,
      billableMessages: 0,
      freeFromAdsMessages: 1,
    });
    expect(stats.metaAnalytics.available).toBe(true);
    expect(stats.metaAnalytics.totalCost).toBe(0.0644);
    expect(stats.metaAnalytics.byCountry.EG).toEqual({ volume: 1, cost: 0.0644 });
  });

  it("sends 80% threshold alert notification to managers/admins once per month", async () => {
    mockPrisma.message.count.mockResolvedValue(820);
    mockPrisma.notification.findFirst.mockResolvedValue(null);
    mockPrisma.user.findMany.mockResolvedValue([{ id: "mgr-1" }]);
    mockPrisma.notification.create.mockResolvedValue({
      id: "notif-1",
      userId: "mgr-1",
      type: "WHATSAPP_USAGE_80",
    });

    await checkWhatsAppUsageThresholds("comp-alert-1");

    expect(mockPrisma.notification.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.notification.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: "mgr-1",
          type: "WHATSAPP_USAGE_80",
        }),
      }),
    );
    expect(mockIo.emit).toHaveBeenCalledWith(
      "newNotification",
      expect.objectContaining({ id: "notif-1" }),
    );
  });
});
