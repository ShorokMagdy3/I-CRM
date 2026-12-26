import { describe, it, expect, vi } from "vitest";
import { AppError } from "../appError.js";
import { successResponse, errorResponse } from "../responseHandler.js";
import { hashPassword, comparePassword } from "../password.js";
import { formatCustomerInfo, getCountryFlagEmoji } from "../customerInfo.js";
import { formatOutgoingText, formatOutgoingCaption } from "../../workers/processors/sendMessage.js";

vi.mock("../../lib/prisma.js", () => ({
  prisma: { user: { findMany: vi.fn() } },
}));
import { departmentScope, departmentIdScope, userScope } from "../scope.js";

// ─── AppError ───────────────────────────────────────────────────

describe("AppError", () => {
  it("should set status 'fail' and isOperational true for 4xx codes", () => {
    const err = new AppError("Not found", 404);
    expect(err.statusCode).toBe(404);
    expect(err.status).toBe("fail");
    expect(err.isOperational).toBe(true);
    expect(err.message).toBe("Not found");
  });

  it("should set status 'error' for 5xx codes", () => {
    const err = new AppError("Server error", 500);
    expect(err.statusCode).toBe(500);
    expect(err.status).toBe("error");
    expect(err.isOperational).toBe(true);
  });

  it("should extend Error so instanceof checks work", () => {
    const err = new AppError("Something", 400);
    expect(err).toBeInstanceOf(Error);
  });
});

// ─── responseHandler ────────────────────────────────────────────

describe("successResponse", () => {
  it("should return the correct shape", () => {
    const json = vi.fn();
    const res = { status: vi.fn(() => ({ json })) } as any;

    successResponse(res, 201, "created", { id: 1 });

    expect(res.status).toHaveBeenCalledWith(201);
    expect(json).toHaveBeenCalledWith({
      success: true,
      message: "created",
      data: { id: 1 },
    });
  });

  it("should use defaults when not provided", () => {
    const json = vi.fn();
    const res = { status: vi.fn(() => ({ json })) } as any;

    successResponse(res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(json).toHaveBeenCalledWith({
      success: true,
      message: "success",
      data: undefined,
    });
  });
});

describe("errorResponse", () => {
  it("should return the correct shape", () => {
    const json = vi.fn();
    const res = { status: vi.fn(() => ({ json })) } as any;

    errorResponse(res, 400, "Bad request");

    expect(res.status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({
      success: false,
      error: "Bad request",
    });
  });
});

// ─── scope ──────────────────────────────────────────────────────

describe("userScope", () => {
  const makeUser = (roleName: string, extra: any = {}) =>
    ({ role: { name: roleName }, ...extra }) as any;

  it("should exclude ADMIN for ADMIN (only roles below ADMIN)", () => {
    expect(userScope(makeUser("ADMIN"))).toEqual({
      role: { name: { not: "ADMIN" } },
    });
  });

  it("should return companyId and exclude ADMIN & MANAGER for MANAGER with companyId", () => {
    expect(userScope(makeUser("MANAGER", { id: "mgr-1", companyId: "comp-1" }))).toEqual({
      companyId: "comp-1",
      role: {
        name: {
          notIn: ["ADMIN", "MANAGER"],
        },
      },
    });
  });

  it("should return companyId and exclude ADMIN & MANAGER for MANAGER with managedCompany", () => {
    expect(
      userScope(makeUser("MANAGER", { id: "mgr-2", managedCompany: { id: "comp-2" } })),
    ).toEqual({
      companyId: "comp-2",
      role: {
        name: {
          notIn: ["ADMIN", "MANAGER"],
        },
      },
    });
  });

  it("should return __NO_COMPANY__ for MANAGER with no company", () => {
    expect(userScope(makeUser("MANAGER"))).toEqual({
      companyId: "__NO_COMPANY__",
    });
  });

  it("should return departmentId and exclude higher/same roles for HEAD_OF_DEPARTMENT", () => {
    expect(
      userScope(makeUser("HEAD_OF_DEPARTMENT", { companyId: "comp-1", headedDepartment: { id: "dept-1" } })),
    ).toEqual({
      companyId: "comp-1",
      departmentId: "dept-1",
      role: {
        name: {
          notIn: ["ADMIN", "MANAGER", "HEAD_OF_DEPARTMENT"],
        },
      },
    });
  });

  it("should return teamId and exclude higher/same roles for TEAM_LEADER", () => {
    expect(
      userScope(makeUser("TEAM_LEADER", { companyId: "comp-1", ledTeam: { id: "team-1" } })),
    ).toEqual({
      companyId: "comp-1",
      teamId: "team-1",
      role: {
        name: {
          notIn: ["ADMIN", "MANAGER", "HEAD_OF_DEPARTMENT", "TEAM_LEADER"],
        },
      },
    });
  });

  it("should return __NO_SUBORDINATES__ for regular USER", () => {
    expect(userScope(makeUser("USER", { companyId: "comp-3" }))).toEqual({
      id: "__NO_SUBORDINATES__",
    });
  });

  it("should scope custom roles to non-management users in their company", () => {
    expect(userScope(makeUser("REVIEWER", { id: "rev-1", companyId: "comp-3" }))).toEqual({
      companyId: "comp-3",
      id: { not: "rev-1" },
      role: {
        name: {
          notIn: ["ADMIN", "MANAGER", "HEAD_OF_DEPARTMENT", "TEAM_LEADER"],
        },
      },
    });
  });
});

describe("departmentScope", () => {
  const makeUser = (roleName: string, headedDepartment?: { id: string } | null) =>
    ({ role: { name: roleName }, headedDepartment }) as any;

  it("should return empty filter for ADMIN", () => {
    expect(departmentScope(makeUser("ADMIN"))).toEqual({});
  });

  it("should return empty filter for MANAGER", () => {
    expect(departmentScope(makeUser("MANAGER"))).toEqual({});
  });

  it("should return departmentId filter for HEAD_OF_DEPARTMENT", () => {
    expect(
      departmentScope(makeUser("HEAD_OF_DEPARTMENT", { id: "dept-1" })),
    ).toEqual({ departmentId: "dept-1" });
  });
});

describe("departmentIdScope", () => {
  const makeUser = (roleName: string, headedDepartment?: { id: string } | null) =>
    ({ role: { name: roleName }, headedDepartment }) as any;

  it("should return empty filter for ADMIN", () => {
    expect(departmentIdScope(makeUser("ADMIN"))).toEqual({});
  });

  it("should return empty filter for MANAGER", () => {
    expect(departmentIdScope(makeUser("MANAGER"))).toEqual({});
  });

  it("should return id filter for HEAD_OF_DEPARTMENT", () => {
    expect(
      departmentIdScope(makeUser("HEAD_OF_DEPARTMENT", { id: "dept-1" })),
    ).toEqual({ id: "dept-1" });
  });
});

// ─── password ───────────────────────────────────────────────────

describe("hashPassword", () => {
  it("should return a hashed string different from the input", async () => {
    const hashed = await hashPassword("mySecret123");
    expect(hashed).toBeDefined();
    expect(typeof hashed).toBe("string");
    expect(hashed).not.toBe("mySecret123");
  });
});

describe("comparePassword", () => {
  it("should return true for matching passwords", async () => {
    const hashed = await hashPassword("mySecret123");
    const match = await comparePassword("mySecret123", hashed);
    expect(match).toBe(true);
  });

  it("should return false for mismatching passwords", async () => {
    const hashed = await hashPassword("mySecret123");
    const match = await comparePassword("wrongPassword", hashed);
    expect(match).toBe(false);
  });
});

// ─── customerInfo ────────────────────────────────────────────────

describe("customerInfo", () => {
  it("getCountryFlagEmoji should return correct emoji for country code", () => {
    expect(getCountryFlagEmoji("EG")).toBe("🇪🇬");
    expect(getCountryFlagEmoji("SA")).toBe("🇸🇦");
    expect(getCountryFlagEmoji("US")).toBe("🇺🇸");
    expect(getCountryFlagEmoji("")).toBeNull();
    expect(getCountryFlagEmoji(null)).toBeNull();
  });

  it("formatCustomerInfo should parse phone, initials and assign avatar color", () => {
    const customer = {
      id: "cust-1",
      phone: "+201012345678",
      name: "Ahmed Ali",
      avatarUrl: null,
      email: "ahmed@example.com",
      notes: "VIP Client",
    };

    const formatted = formatCustomerInfo(customer);
    expect(formatted.country).toBe("EG");
    expect(formatted.countryCallingCode).toBe("+20");
    expect(formatted.countryFlag).toBe("🇪🇬");
    expect(formatted.avatar.initials).toBe("AA");
    expect(formatted.avatar.url).toBeNull();
    expect(typeof formatted.avatar.color).toBe("string");
  });

  it("formatCustomerInfo should fallback to phone digits for initials if name is default or missing", () => {
    const customer = {
      id: "cust-2",
      phone: "+966501234567",
      name: "عميل جديد",
      avatarUrl: "https://example.com/avatar.jpg",
    };

    const formatted = formatCustomerInfo(customer);
    expect(formatted.country).toBe("SA");
    expect(formatted.countryFlag).toBe("🇸🇦");
    expect(formatted.avatar.initials).toBe("67");
    expect(formatted.avatar.url).toBe("https://example.com/avatar.jpg");
  });

  it("formatCustomerInfo supports Instagram customers without phone numbers", () => {
    const formatted = formatCustomerInfo({
      id: "cust-ig",
      phone: null,
      instagramScopedUserId: "instagram-user-1234",
      name: "عميل Instagram",
    });

    expect(formatted.formattedPhone).toBeNull();
    expect(formatted.country).toBeNull();
    expect(formatted.avatar.initials).toBe("IG");
  });
});

// ─── formatOutgoingMessageWithSender ─────────────────────────────

describe("formatOutgoingMessageWithSender", () => {
  it("formatOutgoingText should prefix sender name in bold on separate line", () => {
    const formatted = formatOutgoingText("مرحباً بك", "أحمد علي");
    expect(formatted).toBe("*أحمد علي:*\nمرحباً بك");
  });

  it("formatOutgoingText should not double prefix if already prefixed", () => {
    const formatted = formatOutgoingText("*أحمد علي:*\nمرحباً بك", "أحمد علي");
    expect(formatted).toBe("*أحمد علي:*\nمرحباً بك");
  });

  it("formatOutgoingText should return original content if senderName is missing or empty", () => {
    expect(formatOutgoingText("مرحباً بك", "")).toBe("مرحباً بك");
    expect(formatOutgoingText("مرحباً بك", null)).toBe("مرحباً بك");
  });

  it("formatOutgoingCaption should format caption or return bold name if caption empty", () => {
    expect(formatOutgoingCaption("عرض خاص", "سارة")).toBe("*سارة:*\nعرض خاص");
    expect(formatOutgoingCaption("", "سارة")).toBe("*سارة*");
    expect(formatOutgoingCaption(null, "سارة")).toBe("*سارة*");
    expect(formatOutgoingCaption("عرض خاص", "")).toBe("عرض خاص");
  });
});
