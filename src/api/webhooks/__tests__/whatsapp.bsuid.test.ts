import { describe, it, expect } from "vitest";
import { isWhatsAppBsuid, buildWhatsAppRecipientField } from "../../../utils/whatsapp.js";
import { extractWhatsAppSenderIdentity } from "../webhook.services.js";
import { formatCustomerInfo } from "../../../utils/customerInfo.js";

describe("WhatsApp BSUID & Username Support", () => {
  it("detects valid BSUID strings vs phone numbers", () => {
    expect(isWhatsAppBsuid("EG.13491208655302741918")).toBe(true);
    expect(isWhatsAppBsuid("US.abc_123-XYZ")).toBe(true);
    expect(isWhatsAppBsuid("201012345678")).toBe(false);
    expect(isWhatsAppBsuid("+201012345678")).toBe(false);
    expect(isWhatsAppBsuid("")).toBe(false);
    expect(isWhatsAppBsuid(null)).toBe(false);
  });

  it("builds recipient field for BSUID and to field for phone numbers", () => {
    expect(buildWhatsAppRecipientField("EG.13491208655302741918")).toEqual({
      recipient: "EG.13491208655302741918",
    });
    expect(buildWhatsAppRecipientField("201012345678")).toEqual({
      to: "201012345678",
    });
  });

  it("extracts identity when phone is hidden and only BSUID + username are sent", () => {
    const identity = extractWhatsAppSenderIdentity({
      from: "",
      from_user_id: "EG.13491208655302741918",
      whatsappUsername: "ahmed_dev",
    });

    expect(identity).toEqual({
      phone: null,
      whatsappUserId: "EG.13491208655302741918",
      whatsappUsername: "ahmed_dev",
      senderIdentifier: "EG.13491208655302741918",
    });
  });

  it("extracts both normalized phone and BSUID when both are present", () => {
    const identity = extractWhatsAppSenderIdentity({
      from: "201012345678",
      from_user_id: "EG.13491208655302741918",
      whatsappUsername: "ahmed_dev",
    });

    expect(identity).toEqual({
      phone: "201012345678",
      whatsappUserId: "EG.13491208655302741918",
      whatsappUsername: "ahmed_dev",
      senderIdentifier: "201012345678",
    });
  });

  it("falls back to BSUID if raw phone cannot be normalized", () => {
    const identity = extractWhatsAppSenderIdentity({
      from: "invalid-phone",
      whatsappUserId: "US.99887766",
    });

    expect(identity).toEqual({
      phone: null,
      whatsappUserId: "US.99887766",
      whatsappUsername: null,
      senderIdentifier: "US.99887766",
    });
  });

  it("throws when neither phone nor BSUID is present", () => {
    expect(() => extractWhatsAppSenderIdentity({ from: "" })).toThrow();
  });

  it("formats customer info with country flag from BSUID when phone is null", () => {
    const formatted = formatCustomerInfo({
      id: "cust-1",
      phone: null,
      whatsappUserId: "EG.13491208655302741918",
      whatsappUsername: "ahmed_dev",
      name: "@ahmed_dev",
    });

    expect(formatted.formattedPhone).toBeNull();
    expect(formatted.country).toBe("EG");
    expect(formatted.countryFlag).toBeTruthy();
    expect(formatted.avatar.initials).toBe("@A");
  });
});
