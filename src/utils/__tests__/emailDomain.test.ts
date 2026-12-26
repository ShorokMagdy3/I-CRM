import { describe, it, expect } from "vitest";
import { isAllowedEmailDomain } from "../emailDomain.js";

describe("isAllowedEmailDomain", () => {
  it("allows well-known public email providers", () => {
    expect(isAllowedEmailDomain("user@gmail.com")).toBe(true);
    expect(isAllowedEmailDomain("USER@Hotmail.com")).toBe(true);
    expect(isAllowedEmailDomain("user@outlook.com")).toBe(true);
    expect(isAllowedEmailDomain("user@outlook.sa")).toBe(true);
    expect(isAllowedEmailDomain("user@yahoo.com")).toBe(true);
    expect(isAllowedEmailDomain("user@icloud.com")).toBe(true);
    expect(isAllowedEmailDomain("user@live.com")).toBe(true);
    expect(isAllowedEmailDomain("user@proton.me")).toBe(true);
    expect(isAllowedEmailDomain("user@zoho.com")).toBe(true);
  });

  it("allows all company domains with standard TLDs and subdomains", () => {
    expect(isAllowedEmailDomain("sales@tickiets.com")).toBe(true);
    expect(isAllowedEmailDomain("sales@tickiets.sa")).toBe(true);
    expect(isAllowedEmailDomain("sales@almounafis.com")).toBe(true);
    expect(isAllowedEmailDomain("sales@almounafis.com.sa")).toBe(true);
    expect(isAllowedEmailDomain("sales@almounafies.com")).toBe(true);
    expect(isAllowedEmailDomain("sales@zahabweawdeh.com")).toBe(true);
    expect(isAllowedEmailDomain("sales@mawisam.com")).toBe(true);
    expect(isAllowedEmailDomain("sales@mail.mawisam.sa")).toBe(true);
  });

  it("rejects unknown, fake, or typo email domains", () => {
    expect(isAllowedEmailDomain("fake@gmial.com")).toBe(false);
    expect(isAllowedEmailDomain("fake@randomdomain123.com")).toBe(false);
    expect(isAllowedEmailDomain("fake@mailinator.com")).toBe(false);
    expect(isAllowedEmailDomain("fake@test.com")).toBe(false);
    expect(isAllowedEmailDomain("not-an-email")).toBe(false);
  });
});
