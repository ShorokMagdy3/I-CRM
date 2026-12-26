import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: {
    company: { findMany: vi.fn(), findUnique: vi.fn() },
    user: { updateMany: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
    $transaction: vi.fn(),
  },
  ioTo: vi.fn(),
  ioEmit: vi.fn(),
}));

mocks.ioTo.mockReturnValue({ emit: mocks.ioEmit });

vi.mock("../../../lib/prisma.js", () => ({ prisma: mocks.prisma }));
vi.mock("../../../socket.js", () => ({ io: { to: mocks.ioTo } }));
vi.mock("../../../services/notification.service.js", () => ({ sendNotification: vi.fn() }));

import { enforceWorkingHoursOffline, updateAvailability } from "../request.services.js";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.ioTo.mockReturnValue({ emit: mocks.ioEmit });
});

describe("enforceWorkingHoursOffline", () => {
  it("switches online/busy employees to OFFLINE when company is outside working hours and emits socket events", async () => {
    // 2026-12-01 is Tuesday (dayOfWeek = 2). 20:00 Cairo (18:00 UTC) is outside 09:00-17:00
    const afterHours = new Date("2026-12-01T18:00:00.000Z");

    mocks.prisma.company.findMany.mockResolvedValue([
      {
        id: "comp-1",
        timezone: "Africa/Cairo",
        workingHours: [
          { dayOfWeek: 2, isWorkingDay: true, startTime: "09:00", endTime: "17:00" },
        ],
        employees: [
          {
            id: "agent-1",
            onlineSince: new Date("2026-12-01T07:00:00.000Z"),
            lastOfflineAt: null,
            role: { permissions: ["RECEIVE_REQUESTS"] },
          },
          {
            id: "staff-1",
            onlineSince: null,
            lastOfflineAt: null,
            role: { permissions: ["READ_WHATSAPP"] },
          },
        ],
      },
    ]);
    mocks.prisma.user.updateMany.mockResolvedValue({ count: 1 });

    const count = await enforceWorkingHoursOffline(afterHours);

    expect(count).toBe(2);
    expect(mocks.prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["agent-1"] }, availability: { not: "OFFLINE" } },
      data: { availability: "OFFLINE", lastOfflineAt: afterHours },
    });
    expect(mocks.prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["staff-1"] }, availability: { not: "OFFLINE" } },
      data: { availability: "OFFLINE" },
    });
    expect(mocks.ioEmit).toHaveBeenCalledWith(
      "availabilityChanged",
      expect.objectContaining({
        userId: "agent-1",
        availability: "OFFLINE",
        companyId: "comp-1",
        reason: "OUTSIDE_WORKING_HOURS",
      }),
    );
  });

  it("does NOT switch employees offline when company is within working hours", async () => {
    // 2026-12-01 12:00 Cairo (10:00 UTC) is inside 09:00-17:00
    const duringHours = new Date("2026-12-01T10:00:00.000Z");

    mocks.prisma.company.findMany.mockResolvedValue([
      {
        id: "comp-1",
        timezone: "Africa/Cairo",
        workingHours: [
          { dayOfWeek: 2, isWorkingDay: true, startTime: "09:00", endTime: "17:00" },
        ],
        employees: [
          {
            id: "agent-1",
            onlineSince: new Date("2026-12-01T07:00:00.000Z"),
            lastOfflineAt: null,
            role: { permissions: ["RECEIVE_REQUESTS"] },
          },
        ],
      },
    ]);

    const count = await enforceWorkingHoursOffline(duringHours);

    expect(count).toBe(0);
    expect(mocks.prisma.user.updateMany).not.toHaveBeenCalled();
    expect(mocks.ioEmit).not.toHaveBeenCalled();
  });

  it("preserves employees who manually switched ONLINE after the last shift ended", async () => {
    // 2026-12-01 is Tuesday (dayOfWeek = 2). Shift is 09:00-17:00 Cairo (07:00-15:00 UTC).
    // Current time: 20:00 Cairo (18:00 UTC).
    const afterHours = new Date("2026-12-01T18:00:00.000Z");

    mocks.prisma.company.findMany.mockResolvedValue([
      {
        id: "comp-1",
        timezone: "Africa/Cairo",
        workingHours: [
          { dayOfWeek: 2, isWorkingDay: true, startTime: "09:00", endTime: "17:00" },
        ],
        employees: [
          {
            id: "agent-left-on",
            // Went online during shift (09:00 Cairo / 07:00 UTC) -> should be switched OFFLINE
            onlineSince: new Date("2026-12-01T07:00:00.000Z"),
            lastOfflineAt: null,
            role: { permissions: ["RECEIVE_REQUESTS"] },
          },
          {
            id: "agent-manual-after-hours",
            // Manually went online at 18:00 Cairo (16:00 UTC, after 15:00 UTC shift end) -> must stay ONLINE
            onlineSince: new Date("2026-12-01T16:00:00.000Z"),
            lastOfflineAt: new Date("2026-12-01T15:00:30.000Z"),
            role: { permissions: ["RECEIVE_REQUESTS"] },
          },
        ],
      },
    ]);
    mocks.prisma.user.updateMany.mockResolvedValue({ count: 1 });

    const count = await enforceWorkingHoursOffline(afterHours);

    expect(count).toBe(1);
    expect(mocks.prisma.user.updateMany).toHaveBeenCalledTimes(1);
    expect(mocks.prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["agent-left-on"] }, availability: { not: "OFFLINE" } },
      data: { availability: "OFFLINE", lastOfflineAt: afterHours },
    });
    expect(mocks.ioEmit).not.toHaveBeenCalledWith(
      "availabilityChanged",
      expect.objectContaining({ userId: "agent-manual-after-hours" }),
    );
  });

  it("allows an employee to manually switch ONLINE outside company working hours", async () => {
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      user: {
        findUnique: vi.fn().mockResolvedValue({
          id: "agent-remote",
          companyId: "comp-1",
          availability: "OFFLINE",
          onlineSince: new Date("2026-12-01T07:00:00.000Z"),
          lastOfflineAt: new Date("2026-12-01T15:00:30.000Z"),
          role: { permissions: ["RECEIVE_REQUESTS"] },
        }),
        update: vi.fn().mockImplementation(async (args: any) => ({
          id: "agent-remote",
          companyId: "comp-1",
          availability: args.data.availability,
          onlineSince: args.data.onlineSince,
          lastOfflineAt: args.data.lastOfflineAt,
        })),
      },
      company: {
        findUnique: vi.fn().mockResolvedValue({
          timezone: "Africa/Cairo",
          workingHours: [
            { dayOfWeek: 0, isWorkingDay: false, startTime: "09:00", endTime: "17:00" },
            { dayOfWeek: 1, isWorkingDay: false, startTime: "09:00", endTime: "17:00" },
            { dayOfWeek: 2, isWorkingDay: false, startTime: "09:00", endTime: "17:00" },
            { dayOfWeek: 3, isWorkingDay: false, startTime: "09:00", endTime: "17:00" },
            { dayOfWeek: 4, isWorkingDay: false, startTime: "09:00", endTime: "17:00" },
            { dayOfWeek: 5, isWorkingDay: false, startTime: "09:00", endTime: "17:00" },
            { dayOfWeek: 6, isWorkingDay: false, startTime: "09:00", endTime: "17:00" },
          ],
        }),
      },
    };
    mocks.prisma.$transaction.mockImplementation(async (cb: any) => cb(tx));

    const updated = await updateAvailability("agent-remote", "ONLINE");

    expect(updated.availability).toBe("ONLINE");
    expect(updated.onlineSince).toBeInstanceOf(Date);
    expect(tx.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "agent-remote" },
        data: expect.objectContaining({ availability: "ONLINE" }),
      }),
    );
  });
});
