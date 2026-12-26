import { describe, expect, it, vi } from "vitest";

vi.mock("../../../lib/prisma.js", () => ({ prisma: {} }));
vi.mock("../../../socket.js", () => ({
  io: { to: vi.fn().mockReturnThis(), emit: vi.fn(), in: vi.fn() },
}));

import { AppError } from "../../../utils/appError.js";
import { parseCallDateFilter } from "../calls.service.js";

describe("parseCallDateFilter", () => {
  it("returns undefined when no date parameters are passed", () => {
    expect(parseCallDateFilter({})).toBeUndefined();
    expect(parseCallDateFilter({ date: "   " })).toBeUndefined();
  });

  it("parses a single YYYY-MM-DD date to full UTC day bounds", () => {
    const result = parseCallDateFilter({ date: "2026-12-07" });
    expect(result).toEqual({
      gte: new Date("2026-12-07T00:00:00.000Z"),
      lte: new Date("2026-12-07T23:59:59.999Z"),
    });
  });

  it("parses D/M/YYYY and DD/MM/YYYY dates like 6/7/2023", () => {
    const result = parseCallDateFilter({ date: "6/7/2023" });
    expect(result).toEqual({
      gte: new Date("2023-07-06T00:00:00.000Z"),
      lte: new Date("2023-07-06T23:59:59.999Z"),
    });
  });

  it("supports from/to and startDate/endDate ranges including open-ended bounds", () => {
    expect(parseCallDateFilter({ from: "6/7/2023", to: "10/07/2023" })).toEqual({
      gte: new Date("2023-07-06T00:00:00.000Z"),
      lte: new Date("2023-07-10T23:59:59.999Z"),
    });

    expect(parseCallDateFilter({ startDate: "2026-12-01" })).toEqual({
      gte: new Date("2026-12-01T00:00:00.000Z"),
    });

    expect(parseCallDateFilter({ endDate: "2026-12-07" })).toEqual({
      lte: new Date("2026-12-07T23:59:59.999Z"),
    });
  });

  it("supports full ISO datetime strings", () => {
    expect(
      parseCallDateFilter({
        from: "2026-12-07T08:30:00.000Z",
        to: "2026-12-07T17:45:00.000Z",
      })
    ).toEqual({
      gte: new Date("2026-12-07T08:30:00.000Z"),
      lte: new Date("2026-12-07T17:45:00.000Z"),
    });
  });

  it("rejects invalid calendar dates and rolled-over dates with 400 AppError", () => {
    for (const bad of ["31/02/2026", "2026-13-01", "not-a-date"]) {
      expect(() => parseCallDateFilter({ date: bad })).toThrowError(AppError);
      try {
        parseCallDateFilter({ date: bad });
      } catch (err) {
        expect((err as AppError).statusCode).toBe(400);
      }
    }
  });

  it("rejects inverted date ranges where from > to", () => {
    expect(() =>
      parseCallDateFilter({ from: "2026-12-10", to: "2026-12-07" })
    ).toThrowError(AppError);
  });
});
