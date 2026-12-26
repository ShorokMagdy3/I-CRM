import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    quranVerse: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      delete: vi.fn(),
    },
    quranVerseSetting: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
    },
    $transaction: vi.fn(),
  },
}));

vi.mock("../../../lib/prisma.js", () => ({
  prisma: mockPrisma,
}));

import {
  createQuranVerse,
  deleteQuranVerse,
  getActiveQuranVerse,
  getActiveQuranVerseWithSettings,
  getCairoDayNumber,
  updateQuranVerse,
  updateQuranVerseSettings,
} from "../quran-verse.service.js";

describe("quran-verse.service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.$transaction.mockImplementation(async (cb: any) => cb(mockPrisma));
  });

  it("returns the pinned active verse when daily rotation is disabled", async () => {
    const pinnedVerse = {
      id: "v-1",
      text: "وَمَن يَتَّقِ اللَّهَ يَجْعَل لَّهُ مَخْرَجًا",
      surahName: "الطلاق",
      ayahNumber: "2",
      isActive: true,
      isPinned: true,
    };
    mockPrisma.quranVerseSetting.findUnique.mockResolvedValue({
      dailyRotationEnabled: false,
      updatedAt: new Date(),
    });
    mockPrisma.quranVerse.findFirst.mockResolvedValue(pinnedVerse);

    const result = await getActiveQuranVerse();

    expect(result).toEqual(pinnedVerse);
    expect(mockPrisma.quranVerse.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { isPinned: true, isActive: true },
      }),
    );
    expect(mockPrisma.quranVerse.findMany).not.toHaveBeenCalled();
  });

  it("returns null when rotation is disabled and no pinned active verse exists", async () => {
    mockPrisma.quranVerseSetting.findUnique.mockResolvedValue(null);
    mockPrisma.quranVerse.findFirst.mockResolvedValue(null);

    const result = await getActiveQuranVerseWithSettings();

    expect(result).toEqual({
      verse: null,
      dailyRotationEnabled: false,
    });
  });

  it("rotates deterministically across consecutive Cairo days when daily rotation is enabled", async () => {
    const verses = [
      { id: "v-1", text: "آية 1", isActive: true, isPinned: false },
      { id: "v-2", text: "آية 2", isActive: true, isPinned: false },
      { id: "v-3", text: "آية 3", isActive: true, isPinned: false },
    ];
    mockPrisma.quranVerseSetting.findUnique.mockResolvedValue({
      dailyRotationEnabled: true,
      updatedAt: new Date(),
    });
    mockPrisma.quranVerse.findMany.mockResolvedValue(verses);

    const day1 = new Date("2026-11-28T10:00:00Z");
    const day1Later = new Date("2026-11-28T18:00:00Z");
    const day2 = new Date("2026-11-29T10:00:00Z");
    const day3 = new Date("2026-11-30T10:00:00Z");

    expect(getCairoDayNumber(day2) - getCairoDayNumber(day1)).toBe(1);

    const r1 = await getActiveQuranVerse(day1);
    const r1Later = await getActiveQuranVerse(day1Later);
    const r2 = await getActiveQuranVerse(day2);
    const r3 = await getActiveQuranVerse(day3);

    expect(r1?.id).toBe(r1Later?.id);
    expect(new Set([r1?.id, r2?.id, r3?.id]).size).toBe(3);
  });

  it("unpins other verses when creating a pinned verse", async () => {
    mockPrisma.quranVerse.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.quranVerse.create.mockResolvedValue({
      id: "v-new",
      text: "إِنَّ مَعَ الْعُسْرِ يُسْرًا",
      surahName: "الشرح",
      ayahNumber: "6",
      isActive: true,
      isPinned: true,
    });

    await createQuranVerse(
      {
        text: "  إِنَّ مَعَ الْعُسْرِ يُسْرًا  ",
        surahName: "الشرح",
        ayahNumber: "6",
        isPinned: true,
      },
      "admin-1",
    );

    expect(mockPrisma.quranVerse.updateMany).toHaveBeenCalledWith({
      where: { isPinned: true },
      data: { isPinned: false },
    });
    expect(mockPrisma.quranVerse.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          text: "إِنَّ مَعَ الْعُسْرِ يُسْرًا",
          surahName: "الشرح",
          ayahNumber: "6",
          isActive: true,
          isPinned: true,
          createdById: "admin-1",
        }),
      }),
    );
  });

  it("unpins other verses when updating a verse to isPinned = true", async () => {
    mockPrisma.quranVerse.findUnique.mockResolvedValue({ id: "v-2" });
    mockPrisma.quranVerse.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.quranVerse.update.mockResolvedValue({
      id: "v-2",
      isPinned: true,
    });

    await updateQuranVerse("v-2", { isPinned: true });

    expect(mockPrisma.quranVerse.updateMany).toHaveBeenCalledWith({
      where: { id: { not: "v-2" }, isPinned: true },
      data: { isPinned: false },
    });
    expect(mockPrisma.quranVerse.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "v-2" },
        data: { isPinned: true },
      }),
    );
  });

  it("throws 404 when updating or deleting a non-existent verse", async () => {
    mockPrisma.quranVerse.findUnique.mockResolvedValue(null);

    await expect(updateQuranVerse("missing-id", { isActive: false })).rejects.toMatchObject({
      statusCode: 404,
    });
    await expect(deleteQuranVerse("missing-id")).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it("upserts dailyRotationEnabled setting", async () => {
    mockPrisma.quranVerseSetting.upsert.mockResolvedValue({
      dailyRotationEnabled: true,
      updatedAt: new Date(),
    });

    const res = await updateQuranVerseSettings({ dailyRotationEnabled: true });
    expect(res.dailyRotationEnabled).toBe(true);
    expect(mockPrisma.quranVerseSetting.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "default" },
        create: { id: "default", dailyRotationEnabled: true },
        update: { dailyRotationEnabled: true },
      }),
    );
  });
});
