import { describe, expect, it } from "vitest";
import {
  evaluateWorkingHours,
  getLastShiftEndAt,
  getWarmupQuotaCap,
  type CompanyWorkingHourDay,
} from "../workingHours.js";

const standardSchedule: CompanyWorkingHourDay[] = [
  { dayOfWeek: 0, isWorkingDay: true, startTime: "09:00", endTime: "17:00" }, // Sun
  { dayOfWeek: 1, isWorkingDay: true, startTime: "09:00", endTime: "17:00" }, // Mon
  { dayOfWeek: 2, isWorkingDay: true, startTime: "09:00", endTime: "17:00" }, // Tue
  { dayOfWeek: 3, isWorkingDay: true, startTime: "09:00", endTime: "17:00" }, // Wed
  { dayOfWeek: 4, isWorkingDay: true, startTime: "09:00", endTime: "17:00" }, // Thu
  { dayOfWeek: 5, isWorkingDay: false, startTime: "09:00", endTime: "17:00" }, // Fri (off)
  { dayOfWeek: 6, isWorkingDay: false, startTime: "09:00", endTime: "17:00" }, // Sat (off)
];

describe("workingHours utility", () => {
  it("treats unconfigured schedule as always open (backward-compatible)", () => {
    const res = evaluateWorkingHours([], "UTC", new Date("2026-11-26T03:00:00Z"));
    expect(res.configured).toBe(false);
    expect(res.isWithinWorkingHours).toBe(true);
    expect(res.elapsedMinutes).toBeNull();
  });

  it("detects inside working hours and computes elapsedMinutes accurately", () => {
    // 2026-11-26 is Thursday (dayOfWeek = 4)
    const hour1 = evaluateWorkingHours(standardSchedule, "UTC", new Date("2026-11-26T09:30:00Z"));
    expect(hour1.configured).toBe(true);
    expect(hour1.isWithinWorkingHours).toBe(true);
    expect(hour1.elapsedMinutes).toBe(30);
    expect(getWarmupQuotaCap(hour1.elapsedMinutes)).toBe(1);

    const hour2 = evaluateWorkingHours(standardSchedule, "UTC", new Date("2026-11-26T10:15:00Z"));
    expect(hour2.isWithinWorkingHours).toBe(true);
    expect(hour2.elapsedMinutes).toBe(75);
    expect(getWarmupQuotaCap(hour2.elapsedMinutes)).toBe(2);

    const after2h = evaluateWorkingHours(standardSchedule, "UTC", new Date("2026-11-26T11:05:00Z"));
    expect(after2h.isWithinWorkingHours).toBe(true);
    expect(after2h.elapsedMinutes).toBe(125);
    expect(getWarmupQuotaCap(after2h.elapsedMinutes)).toBeNull();
  });

  it("detects outside working hours (before start, after end, and off-days)", () => {
    const before = evaluateWorkingHours(standardSchedule, "UTC", new Date("2026-11-26T08:59:00Z"));
    expect(before.isWithinWorkingHours).toBe(false);

    const after = evaluateWorkingHours(standardSchedule, "UTC", new Date("2026-11-26T17:00:00Z"));
    expect(after.isWithinWorkingHours).toBe(false);

    // 2026-11-27 is Friday (off)
    const friday = evaluateWorkingHours(standardSchedule, "UTC", new Date("2026-11-27T12:00:00Z"));
    expect(friday.isWithinWorkingHours).toBe(false);
  });

  it("supports overnight shifts crossing midnight", () => {
    const overnight: CompanyWorkingHourDay[] = [
      { dayOfWeek: 4, isWorkingDay: true, startTime: "20:00", endTime: "04:00" }, // Thu 20:00 -> Fri 04:00
      { dayOfWeek: 5, isWorkingDay: false, startTime: "09:00", endTime: "17:00" },
    ];

    const lateNight = evaluateWorkingHours(overnight, "UTC", new Date("2026-11-26T22:30:00Z"));
    expect(lateNight.isWithinWorkingHours).toBe(true);
    expect(lateNight.elapsedMinutes).toBe(150);

    const afterMidnight = evaluateWorkingHours(overnight, "UTC", new Date("2026-11-27T02:00:00Z"));
    expect(afterMidnight.isWithinWorkingHours).toBe(true);
    expect(afterMidnight.elapsedMinutes).toBe(360);

    const afterShiftEnd = evaluateWorkingHours(overnight, "UTC", new Date("2026-11-27T04:05:00Z"));
    expect(afterShiftEnd.isWithinWorkingHours).toBe(false);
  });

  it("bypasses warmup cap when bypassWarmup is true", () => {
    expect(getWarmupQuotaCap(15, true)).toBeNull();
    expect(getWarmupQuotaCap(75, true)).toBeNull();
  });

  it("computes getLastShiftEndAt across after-hours, before-shift, off-days, and overnight shifts", () => {
    // Thursday 18:00 UTC -> same day 17:00 UTC
    expect(
      getLastShiftEndAt(standardSchedule, "UTC", new Date("2026-11-26T18:00:00Z"))?.toISOString(),
    ).toBe("2026-11-26T17:00:00.000Z");

    // Thursday 07:00 UTC (before today's shift) -> Wednesday 17:00 UTC
    expect(
      getLastShiftEndAt(standardSchedule, "UTC", new Date("2026-11-26T07:00:00Z"))?.toISOString(),
    ).toBe("2026-11-25T17:00:00.000Z");

    // Friday 14:00 UTC (off-day) -> Thursday 17:00 UTC
    expect(
      getLastShiftEndAt(standardSchedule, "UTC", new Date("2026-11-27T14:00:00Z"))?.toISOString(),
    ).toBe("2026-11-26T17:00:00.000Z");

    // Overnight shift Thu 20:00 -> Fri 04:00, checked at Fri 06:00 UTC
    const overnight: CompanyWorkingHourDay[] = [
      { dayOfWeek: 4, isWorkingDay: true, startTime: "20:00", endTime: "04:00" },
      { dayOfWeek: 5, isWorkingDay: false, startTime: "09:00", endTime: "17:00" },
    ];
    expect(
      getLastShiftEndAt(overnight, "UTC", new Date("2026-11-27T06:00:00Z"))?.toISOString(),
    ).toBe("2026-11-27T04:00:00.000Z");
  });
});
