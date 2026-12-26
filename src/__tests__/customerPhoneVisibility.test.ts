import { describe, expect, it } from "vitest";
import { canViewCustomerPhone, stripCustomerPhones } from "../utils/customerPhoneVisibility.js";

describe("canViewCustomerPhone", () => {
  it("needs VIEW_CUSTOMER_PHONE for every role, including admins, managers and team leaders", () => {
    for (const name of ["ADMIN", "MANAGER", "TEAM_LEADER"]) {
      expect(canViewCustomerPhone({ role: { name, permissions: [] } })).toBe(false);
      expect(canViewCustomerPhone({ role: { name, permissions: ["VIEW_CUSTOMER_PHONE"] } })).toBe(true);
    }
    expect(canViewCustomerPhone({ managedCompany: { id: "c1" }, role: { name: "MANAGER", permissions: [] } })).toBe(false);
  });

  it("needs VIEW_CUSTOMER_PHONE for any other role", () => {
    expect(canViewCustomerPhone({ role: { name: "Sales", permissions: [] } })).toBe(false);
    expect(canViewCustomerPhone({ role: { name: "Sales", permissions: ["VIEW_CUSTOMER_PHONE"] } })).toBe(true);
  });
});

describe("stripCustomerPhones", () => {
  it("removes the customer's number from chats and messages without touching the original", () => {
    const createdAt = new Date();
    const chat = {
      id: "c1",
      customer: { id: "cu1", name: "Ali", phone: "201000000000", formattedPhone: "+20 100", whatsappUserId: "201000000000" },
      messages: [
        { id: "m1", direction: "INCOMING", from: "201000000000", to: "2010999", waRemoteJid: "201000000000@s.whatsapp.net", createdAt },
        { id: "m2", direction: "OUTGOING", from: "2010999", to: "201000000000" },
      ],
      user: { id: "u1", name: "Sara" },
    };

    const out = stripCustomerPhones(chat);

    expect(out.customer).toMatchObject({ name: "Ali", phone: null, formattedPhone: null, whatsappUserId: null });
    expect(out.messages[0]).toMatchObject({ from: null, to: "2010999", waRemoteJid: null });
    expect(out.messages[0]!.createdAt).toBe(createdAt);
    expect(out.messages[1]).toMatchObject({ from: "2010999", to: null });
    expect(chat.customer.phone).toBe("201000000000");
  });

  it("keeps BSUID WhatsApp ids and hides old history chats' numbers", () => {
    const out = stripCustomerPhones({
      data: [
        { customer: { phone: null, whatsappUserId: "EG.abc" } },
        { id: "h1", numberId: "n1", jid: "2010@s.whatsapp.net", phone: "2010", name: "X" },
      ],
    });
    expect(out.data[0]!.customer!.whatsappUserId).toBe("EG.abc");
    expect(out.data[1]).toMatchObject({ jid: null, phone: null, name: "X" });
  });
});
