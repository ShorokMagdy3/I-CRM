import { describe, expect, it } from "vitest";
import {
  createCustomerSchema,
  exportCustomersQuerySchema,
  listCustomersQuerySchema,
  summaryCustomersQuerySchema,
  updateCustomerProfileSchema,
} from "../customer.schema.js";

describe("exportCustomersQuerySchema", () => {
  it("accepts a single status", () => {
    expect(exportCustomersQuerySchema.parse({ status: "CONFIRMED" }).status).toEqual([
      "CONFIRMED",
    ]);
  });

  it("accepts comma-separated and repeated statuses", () => {
    expect(exportCustomersQuerySchema.parse({ status: "CONFIRMED,NEW" }).status).toEqual([
      "CONFIRMED",
      "NEW",
    ]);
    expect(exportCustomersQuerySchema.parse({ status: ["CONFIRMED", "NEW"] }).status).toEqual([
      "CONFIRMED",
      "NEW",
    ]);
  });

  it("treats ALL as no status filter", () => {
    expect(exportCustomersQuerySchema.parse({ status: "ALL" }).status).toBeUndefined();
  });

  it("validates optional companyId across list, export, and summary schemas", () => {
    const companyId = "00000000-0000-4000-8000-000000000001";

    expect(listCustomersQuerySchema.parse({ companyId }).companyId).toBe(companyId);
    expect(listCustomersQuerySchema.parse({ companyId: "" }).companyId).toBeUndefined();
    expect(() => listCustomersQuerySchema.parse({ companyId: "invalid" })).toThrow();

    expect(exportCustomersQuerySchema.parse({ companyId }).companyId).toBe(companyId);
    expect(summaryCustomersQuerySchema.parse({ companyId }).companyId).toBe(companyId);
  });
});

describe("customer phone schemas", () => {
  it("normalizes phoneCode + local phone on create", () => {
    expect(
      createCustomerSchema.parse({ phoneCode: "+966", phone: "0543349495", name: "عميل" }),
    ).toMatchObject({ phone: "966543349495", name: "عميل" });

    expect(
      createCustomerSchema.parse({ phoneCode: "0020", phone: "01012345678" }),
    ).toMatchObject({ phone: "201012345678" });
  });

  it("keeps accepting full phone without phoneCode on create", () => {
    expect(createCustomerSchema.parse({ phone: "+966543349495" }).phone).toBe("966543349495");
  });

  it("rejects invalid phone numbers and country codes", () => {
    expect(() => createCustomerSchema.parse({ phoneCode: "+966", phone: "543" })).toThrow();
    expect(() => createCustomerSchema.parse({ phoneCode: "+999", phone: "543349495" })).toThrow();
    expect(() => createCustomerSchema.parse({ phoneCode: "+966", phone: "966543349495" })).toThrow();
  });

  it("supports updating profile with or without phone/phoneCode", () => {
    expect(updateCustomerProfileSchema.parse({ name: "أحمد" })).toEqual({ name: "أحمد" });
    expect(
      updateCustomerProfileSchema.parse({ phoneCode: "+966", phone: "0543349495" }).phone,
    ).toBe("966543349495");
    expect(updateCustomerProfileSchema.parse({ phone: "+201012345678" }).phone).toBe(
      "201012345678",
    );
    expect(() => updateCustomerProfileSchema.parse({ phoneCode: "+966" })).toThrow();
  });
});
