

const DEFAULT_PBX_TIMEZONE = "Asia/Riyadh";

const NAIVE_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/;

/** فرق التوقيت بالمللي ثانية بين المنطقة الزمنية دي وUTC في اللحظة دي */
function timeZoneOffsetMs(date: Date, timeZone: string): number {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts = dtf.formatToParts(date);
  const value = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(
    value("year"),
    value("month") - 1,
    value("day"),
    value("hour") % 24,
    value("minute"),
    value("second"),
  );
  return asUtc - date.getTime();
}

export function pbxTimeZone(): string {
  return process.env.PBX_TIMEZONE?.trim() || DEFAULT_PBX_TIMEZONE;
}

/**
 * بيحوّل تاريخ السنترال لـ Date بالـ UTC.
 * - لو النص فيه Z أو offset صريح، بيتقرا زي ما هو.
 * - لو نص من غير منطقة، بيتفسّر بتوقيت PBX_TIMEZONE (افتراضيًا Asia/Riyadh).
 */
export function parsePbxDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  if (!raw) return null;

  const match = NAIVE_DATE_RE.exec(raw);
  if (!match) {
    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  const [, year, month, day, hour, minute, second] = match;
  const wallTimeAsUtc = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second ?? 0),
  );

  const timeZone = pbxTimeZone();
  // مرتين: الأولى تقدير والثانية بتصحّح لو اليوم فيه تغيير توقيت
  let utcMs = wallTimeAsUtc - timeZoneOffsetMs(new Date(wallTimeAsUtc), timeZone);
  utcMs = wallTimeAsUtc - timeZoneOffsetMs(new Date(utcMs), timeZone);
  return new Date(utcMs);
}
