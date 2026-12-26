export const DEFAULT_COMPANY_TIMEZONE = "Africa/Cairo";

export type CompanyWorkingHourDay = {
  dayOfWeek: number; // 0 = Sunday ... 6 = Saturday
  isWorkingDay: boolean;
  startTime: string; // "HH:mm"
  endTime: string; // "HH:mm"
};

export type WorkWindowEvaluation = {
  configured: boolean;
  isWithinWorkingHours: boolean;
  timezone: string;
  shiftStartAt: Date | null;
  shiftEndAt: Date | null;
  elapsedMinutes: number | null;
  dayStartAt: Date;
};

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export function isValidTimezone(timeZone: string): boolean {
  try {
    Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function parseTimeToMinutes(time: string): number {
  const [hStr, mStr] = time.split(":");
  const hours = Number(hStr ?? 0);
  const minutes = Number(mStr ?? 0);
  return hours * 60 + minutes;
}

type LocalDateParts = {
  year: number;
  month: number;
  day: number;
  dayOfWeek: number;
  hour: number;
  minute: number;
  second: number;
};

function getLocalParts(date: Date, timeZone: string): LocalDateParts {
  const safeTz = isValidTimezone(timeZone) ? timeZone : DEFAULT_COMPANY_TIMEZONE;
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: safeTz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts = formatter.formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? "0";

  let hour = Number(get("hour"));
  if (hour === 24) hour = 0;

  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    dayOfWeek: WEEKDAY_MAP[get("weekday")] ?? 0,
    hour,
    minute: Number(get("minute")),
    second: Number(get("second")),
  };
}

function zonedDateTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const safeTz = isValidTimezone(timeZone) ? timeZone : DEFAULT_COMPANY_TIMEZONE;
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);

  let guess = targetAsUtc;
  for (let i = 0; i < 2; i++) {
    const local = getLocalParts(new Date(guess), safeTz);
    const localAsUtc = Date.UTC(
      local.year,
      local.month - 1,
      local.day,
      local.hour,
      local.minute,
      local.second,
      0,
    );
    const diff = localAsUtc - targetAsUtc;
    if (diff === 0) break;
    guess -= diff;
  }

  return new Date(guess);
}

function shiftCalendarDate(
  year: number,
  month: number,
  day: number,
  deltaDays: number,
): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

export function getLocalDayStart(now: Date, timeZone = DEFAULT_COMPANY_TIMEZONE): Date {
  const safeTz = isValidTimezone(timeZone) ? timeZone : DEFAULT_COMPANY_TIMEZONE;
  const local = getLocalParts(now, safeTz);
  return zonedDateTimeToUtc(local.year, local.month, local.day, 0, 0, safeTz);
}

export function evaluateWorkingHours(
  workingHours: CompanyWorkingHourDay[],
  timeZone = DEFAULT_COMPANY_TIMEZONE,
  now = new Date(),
): WorkWindowEvaluation {
  const safeTz = isValidTimezone(timeZone) ? timeZone : DEFAULT_COMPANY_TIMEZONE;
  const local = getLocalParts(now, safeTz);
  const todayLocalMidnight = zonedDateTimeToUtc(
    local.year,
    local.month,
    local.day,
    0,
    0,
    safeTz,
  );

  if (!workingHours || workingHours.length === 0) {
    return {
      configured: false,
      isWithinWorkingHours: true,
      timezone: safeTz,
      shiftStartAt: null,
      shiftEndAt: null,
      elapsedMinutes: null,
      dayStartAt: todayLocalMidnight,
    };
  }

  const byDay = new Map(workingHours.map((d) => [d.dayOfWeek, d]));
  const currentMinutes = local.hour * 60 + local.minute;

  // 1. Check if we are currently inside yesterday's overnight shift (e.g., 20:00 -> 04:00)
  const yesterdayDow = (local.dayOfWeek + 6) % 7;
  const yesterdayRule = byDay.get(yesterdayDow);
  if (yesterdayRule?.isWorkingDay) {
    const startMin = parseTimeToMinutes(yesterdayRule.startTime);
    const endMin = parseTimeToMinutes(yesterdayRule.endTime);
    if (endMin <= startMin && currentMinutes < endMin) {
      const yDate = shiftCalendarDate(local.year, local.month, local.day, -1);
      const shiftStartAt = zonedDateTimeToUtc(
        yDate.year,
        yDate.month,
        yDate.day,
        Math.floor(startMin / 60),
        startMin % 60,
        safeTz,
      );
      const shiftEndAt = zonedDateTimeToUtc(
        local.year,
        local.month,
        local.day,
        Math.floor(endMin / 60),
        endMin % 60,
        safeTz,
      );
      const dayStartAt = zonedDateTimeToUtc(yDate.year, yDate.month, yDate.day, 0, 0, safeTz);
      const elapsedMinutes = Math.max(
        0,
        Math.floor((now.getTime() - shiftStartAt.getTime()) / 60_000),
      );
      return {
        configured: true,
        isWithinWorkingHours: true,
        timezone: safeTz,
        shiftStartAt,
        shiftEndAt,
        elapsedMinutes,
        dayStartAt,
      };
    }
  }

  // 2. Check today's schedule
  const todayRule = byDay.get(local.dayOfWeek);
  if (!todayRule || !todayRule.isWorkingDay) {
    return {
      configured: true,
      isWithinWorkingHours: false,
      timezone: safeTz,
      shiftStartAt: null,
      shiftEndAt: null,
      elapsedMinutes: null,
      dayStartAt: todayLocalMidnight,
    };
  }

  const startMin = parseTimeToMinutes(todayRule.startTime);
  const endMin = parseTimeToMinutes(todayRule.endTime);

  const shiftStartAt = zonedDateTimeToUtc(
    local.year,
    local.month,
    local.day,
    Math.floor(startMin / 60),
    startMin % 60,
    safeTz,
  );

  if (endMin > startMin) {
    const shiftEndAt = zonedDateTimeToUtc(
      local.year,
      local.month,
      local.day,
      Math.floor(endMin / 60),
      endMin % 60,
      safeTz,
    );
    const isWithin = currentMinutes >= startMin && currentMinutes < endMin;
    const elapsedMinutes = isWithin
      ? Math.max(0, Math.floor((now.getTime() - shiftStartAt.getTime()) / 60_000))
      : null;
    return {
      configured: true,
      isWithinWorkingHours: isWithin,
      timezone: safeTz,
      shiftStartAt,
      shiftEndAt,
      elapsedMinutes,
      dayStartAt: todayLocalMidnight,
    };
  }

  // Overnight shift starting today
  const tDate = shiftCalendarDate(local.year, local.month, local.day, 1);
  const shiftEndAt = zonedDateTimeToUtc(
    tDate.year,
    tDate.month,
    tDate.day,
    Math.floor(endMin / 60),
    endMin % 60,
    safeTz,
  );
  const isWithin = currentMinutes >= startMin;
  const elapsedMinutes = isWithin
    ? Math.max(0, Math.floor((now.getTime() - shiftStartAt.getTime()) / 60_000))
    : null;

  return {
    configured: true,
    isWithinWorkingHours: isWithin,
    timezone: safeTz,
    shiftStartAt,
    shiftEndAt,
    elapsedMinutes,
    dayStartAt: todayLocalMidnight,
  };
}

/**
 * Returns the most recent shift end timestamp at or before `now` for the given
 * company working-hours schedule, or null if no working day exists in the schedule.
 */
export function getLastShiftEndAt(
  workingHours: CompanyWorkingHourDay[],
  timeZone = DEFAULT_COMPANY_TIMEZONE,
  now = new Date(),
): Date | null {
  if (!workingHours || workingHours.length === 0) {
    return null;
  }

  const safeTz = isValidTimezone(timeZone) ? timeZone : DEFAULT_COMPANY_TIMEZONE;
  const local = getLocalParts(now, safeTz);
  const byDay = new Map(workingHours.map((d) => [d.dayOfWeek, d]));
  const nowMs = now.getTime();

  let latestEnd: Date | null = null;

  for (let delta = 0; delta >= -7; delta--) {
    const dow = (((local.dayOfWeek + delta) % 7) + 7) % 7;
    const rule = byDay.get(dow);
    if (!rule || !rule.isWorkingDay) continue;

    const startMin = parseTimeToMinutes(rule.startTime);
    const endMin = parseTimeToMinutes(rule.endTime);
    const endDelta = endMin > startMin ? delta : delta + 1;
    const endDate = shiftCalendarDate(local.year, local.month, local.day, endDelta);
    const candidateEnd = zonedDateTimeToUtc(
      endDate.year,
      endDate.month,
      endDate.day,
      Math.floor(endMin / 60),
      endMin % 60,
      safeTz,
    );

    if (candidateEnd.getTime() <= nowMs) {
      if (!latestEnd || candidateEnd.getTime() > latestEnd.getTime()) {
        latestEnd = candidateEnd;
      }
    }
  }

  return latestEnd;
}

/**
 * During the first 2 hours of a shift, auto-distribution paces requests to
 * at most 1 request per hour per employee (1 in hour 1, 2 total in hour 2).
 * After 2 hours (or when manager triggers auto-distribute manually), returns null (no warmup cap).
 */
export function getWarmupQuotaCap(
  elapsedMinutes: number | null,
  bypassWarmup = false,
): number | null {
  if (bypassWarmup || elapsedMinutes === null) {
    return null;
  }
  if (elapsedMinutes < 60) {
    return 1;
  }
  if (elapsedMinutes < 120) {
    return 2;
  }
  return null;
}
