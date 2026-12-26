import { prisma } from "../../lib/prisma.js";
import { AppError } from "../../utils/appError.js";
import type {
  CreateQuranVerseInput,
  UpdateQuranVerseInput,
  UpdateQuranVerseSettingsInput,
} from "./quran-verse.schema.js";

const SETTINGS_ID = "default";
const MS_PER_DAY = 86_400_000;

const VERSE_SELECT = {
  id: true,
  text: true,
  surahName: true,
  ayahNumber: true,
  isActive: true,
  isPinned: true,
  createdAt: true,
  updatedAt: true,
  createdBy: {
    select: {
      id: true,
      name: true,
    },
  },
} as const;

function normalizeOptionalString(
  value: string | null | undefined,
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Returns an integer day number in Africa/Cairo timezone so daily rotation
 * switches deterministically at midnight local time.
 */
export function getCairoDayNumber(date: Date = new Date()): number {
  const formatted = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Cairo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
  const [year, month, day] = formatted.split("-").map(Number);
  return Math.floor(Date.UTC(year!, month! - 1, day!) / MS_PER_DAY);
}

export async function getQuranVerseSettings() {
  const row = await prisma.quranVerseSetting.findUnique({
    where: { id: SETTINGS_ID },
    select: {
      dailyRotationEnabled: true,
      updatedAt: true,
    },
  });

  return {
    dailyRotationEnabled: row?.dailyRotationEnabled ?? false,
    updatedAt: row?.updatedAt ?? null,
  };
}

export async function updateQuranVerseSettings(
  input: UpdateQuranVerseSettingsInput,
) {
  const updated = await prisma.quranVerseSetting.upsert({
    where: { id: SETTINGS_ID },
    create: {
      id: SETTINGS_ID,
      dailyRotationEnabled: input.dailyRotationEnabled,
    },
    update: {
      dailyRotationEnabled: input.dailyRotationEnabled,
    },
    select: {
      dailyRotationEnabled: true,
      updatedAt: true,
    },
  });

  return updated;
}

export async function getActiveQuranVerse(now: Date = new Date()) {
  const settings = await getQuranVerseSettings();

  if (settings.dailyRotationEnabled) {
    const activeVerses = await prisma.quranVerse.findMany({
      where: { isActive: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: VERSE_SELECT,
    });

    if (activeVerses.length === 0) {
      return null;
    }

    const index = getCairoDayNumber(now) % activeVerses.length;
    return activeVerses[index] ?? null;
  }

  return prisma.quranVerse.findFirst({
    where: {
      isPinned: true,
      isActive: true,
    },
    orderBy: { updatedAt: "desc" },
    select: VERSE_SELECT,
  });
}

export async function getActiveQuranVerseWithSettings(now: Date = new Date()) {
  const settings = await getQuranVerseSettings();

  if (settings.dailyRotationEnabled) {
    const activeVerses = await prisma.quranVerse.findMany({
      where: { isActive: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: VERSE_SELECT,
    });

    const verse =
      activeVerses.length > 0
        ? (activeVerses[getCairoDayNumber(now) % activeVerses.length] ?? null)
        : null;

    return {
      verse,
      dailyRotationEnabled: true,
    };
  }

  const verse = await prisma.quranVerse.findFirst({
    where: {
      isPinned: true,
      isActive: true,
    },
    orderBy: { updatedAt: "desc" },
    select: VERSE_SELECT,
  });

  return {
    verse,
    dailyRotationEnabled: false,
  };
}

export async function listQuranVerses() {
  const [verses, settings] = await Promise.all([
    prisma.quranVerse.findMany({
      orderBy: [{ isPinned: "desc" }, { createdAt: "desc" }],
      select: VERSE_SELECT,
    }),
    getQuranVerseSettings(),
  ]);

  return {
    verses,
    settings,
  };
}

export async function createQuranVerse(
  input: CreateQuranVerseInput,
  createdById: string,
) {
  const isPinned = input.isPinned ?? false;
  const isActive = input.isActive ?? true;

  return prisma.$transaction(async (tx) => {
    if (isPinned) {
      await tx.quranVerse.updateMany({
        where: { isPinned: true },
        data: { isPinned: false },
      });
    }

    return tx.quranVerse.create({
      data: {
        text: input.text.trim(),
        surahName: normalizeOptionalString(input.surahName) ?? null,
        ayahNumber: normalizeOptionalString(input.ayahNumber) ?? null,
        isActive,
        isPinned,
        createdById,
      },
      select: VERSE_SELECT,
    });
  });
}

export async function updateQuranVerse(
  id: string,
  input: UpdateQuranVerseInput,
) {
  const existing = await prisma.quranVerse.findUnique({
    where: { id },
    select: { id: true },
  });

  if (!existing) {
    throw new AppError("الآية القرآنية غير موجودة", 404);
  }

  return prisma.$transaction(async (tx) => {
    if (input.isPinned === true) {
      await tx.quranVerse.updateMany({
        where: {
          id: { not: id },
          isPinned: true,
        },
        data: { isPinned: false },
      });
    }

    const data: Record<string, unknown> = {};
    if (input.text !== undefined) data.text = input.text.trim();
    if (input.surahName !== undefined) {
      data.surahName = normalizeOptionalString(input.surahName);
    }
    if (input.ayahNumber !== undefined) {
      data.ayahNumber = normalizeOptionalString(input.ayahNumber);
    }
    if (input.isActive !== undefined) data.isActive = input.isActive;
    if (input.isPinned !== undefined) data.isPinned = input.isPinned;

    return tx.quranVerse.update({
      where: { id },
      data,
      select: VERSE_SELECT,
    });
  });
}

export async function deleteQuranVerse(id: string) {
  const existing = await prisma.quranVerse.findUnique({
    where: { id },
    select: { id: true },
  });

  if (!existing) {
    throw new AppError("الآية القرآنية غير موجودة", 404);
  }

  await prisma.quranVerse.delete({
    where: { id },
  });
}
