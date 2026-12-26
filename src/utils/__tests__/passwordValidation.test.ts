import { describe, it, expect } from "vitest";
import { getMissingPasswordRequirements, strongPasswordSchema } from "../passwordValidation.js";

describe("strongPasswordSchema", () => {
  it("accepts a strong password with upper, lower, digit, special char, and >= 8 chars", () => {
    expect(strongPasswordSchema.safeParse("Abcd1234@").success).toBe(true);
    expect(strongPasswordSchema.safeParse("MyP@ssw0rd!").success).toBe(true);
  });

  it("lists all missing requirements clearly", () => {
    const res = strongPasswordSchema.safeParse("abc");
    expect(res.success).toBe(false);
    if (!res.success) {
      const msg = res.error.issues[0]?.message ?? "";
      expect(msg).toContain("8 أحرف على الأقل");
      expect(msg).toContain("حرف كبير (A-Z)");
      expect(msg).toContain("رقم (0-9)");
      expect(msg).toContain("رمز خاص");
    }
  });

  it("reports only the specific missing requirement", () => {
    expect(getMissingPasswordRequirements("Abcdef12")).toEqual(["رمز خاص (مثل !@#$%^&*)"]);
    expect(getMissingPasswordRequirements("abcdef1@")).toEqual(["حرف كبير (A-Z)"]);
    expect(getMissingPasswordRequirements("ABCDEF1@")).toEqual(["حرف صغير (a-z)"]);
    expect(getMissingPasswordRequirements("Abcdefg@")).toEqual(["رقم (0-9)"]);
  });
});
