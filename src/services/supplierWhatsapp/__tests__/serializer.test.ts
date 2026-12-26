import { describe, it, expect } from "vitest";
import {
  buildMentionLookupMap,
  canViewSupplierSensitiveInfo,
  getSupplierDisplayName,
  MASKED_MENTION_FALLBACK,
  sanitizeMentionsInText,
  serializeParticipant,
  serializeSupplier,
  serializeSupplierChat,
  serializeSupplierMessage,
  UNREGISTERED_SUPPLIER_LABEL,
} from "../serializer.js";
import { Permissions } from "../../../constants/permissions.js";
import { Roles } from "../../../constants/roles.js";
import { expandRolePermissions } from "../../../lib/authCache.js";

describe("Supplier WhatsApp Privacy Serializer", () => {
  const registeredSupplier = {
    id: "sup-1",
    name: "شركة النور للتوريدات",
    phone: "201012345678",
    jid: "201012345678@s.whatsapp.net",
    lid: "9988776655@lid",
    pushName: "Ahmed WA",
    notes: "ملاحظة إدارية سرية",
    isRegistered: true,
  };

  const unsavedWithPushName = {
    id: "sup-2",
    name: null,
    phone: "966501112222",
    jid: "966501112222@s.whatsapp.net",
    lid: null,
    pushName: "Khaled Supplies",
    notes: null,
    isRegistered: false,
  };

  const completelyUnknownSupplier = {
    id: "sup-3",
    name: null,
    phone: "201199887766",
    jid: "201199887766@s.whatsapp.net",
    lid: null,
    pushName: null,
    notes: null,
    isRegistered: false,
  };

  it("uses saved name -> WA pushName -> fallback, and never phone in getSupplierDisplayName", () => {
    expect(getSupplierDisplayName(registeredSupplier)).toBe("شركة النور للتوريدات");
    expect(getSupplierDisplayName(unsavedWithPushName)).toBe("Khaled Supplies");
    expect(getSupplierDisplayName(completelyUnknownSupplier)).toBe(UNREGISTERED_SUPPLIER_LABEL);
    expect(getSupplierDisplayName(null)).toBe(UNREGISTERED_SUPPLIER_LABEL);
  });

  it("strips phone, jid, lid, and notes for regular users in serializeSupplier", () => {
    const serialized = serializeSupplier(registeredSupplier, false) as Record<string, unknown>;
    expect(serialized.displayName).toBe("شركة النور للتوريدات");
    expect(serialized).not.toHaveProperty("phone");
    expect(serialized).not.toHaveProperty("jid");
    expect(serialized).not.toHaveProperty("lid");
    expect(serialized).not.toHaveProperty("notes");

    const unsavedSerialized = serializeSupplier(unsavedWithPushName, false) as Record<string, unknown>;
    expect(unsavedSerialized.displayName).toBe("Khaled Supplies");
    expect(unsavedSerialized).not.toHaveProperty("phone");

    const adminSerialized = serializeSupplier(registeredSupplier, true) as Record<string, unknown>;
    expect(adminSerialized.phone).toBe("201012345678");
    expect(adminSerialized.pushName).toBe("Ahmed WA");
    expect(adminSerialized.notes).toBe("ملاحظة إدارية سرية");
  });

  it("masks phone mentions in group message text for regular users", () => {
    const mentionMap = buildMentionLookupMap([
      registeredSupplier,
      unsavedWithPushName,
      completelyUnknownSupplier,
    ]);
    const rawText = "يا @201012345678 ابعت الفاتورة مع @966501112222 و @201199887766";

    const masked = sanitizeMentionsInText(rawText, mentionMap);
    expect(masked).toBe(
      `يا @شركة النور للتوريدات ابعت الفاتورة مع @Khaled Supplies و ${MASKED_MENTION_FALLBACK}`,
    );
    expect(masked).not.toContain("201012345678");
    expect(masked).not.toContain("966501112222");
    expect(masked).not.toContain("201199887766");
  });

  it("masks sender phone, quotedMessage, and text mentions in serializeSupplierMessage", () => {
    const mentionMap = buildMentionLookupMap([
      registeredSupplier,
      unsavedWithPushName,
      completelyUnknownSupplier,
    ]);
    const msg = {
      id: "msg-1",
      chatId: "chat-1",
      direction: "INCOMING",
      status: "DELIVERED",
      type: "text",
      content: "تأكيد لـ @201012345678",
      createdAt: new Date("2026-12-03T10:00:00Z"),
      senderSupplierId: completelyUnknownSupplier.id,
      senderSupplier: completelyUnknownSupplier,
      quotedMessageId: "msg-0",
      quotedMessage: {
        id: "msg-0",
        chatId: "chat-1",
        direction: "INCOMING",
        status: "DELIVERED",
        type: "text",
        content: "رسالة من @201199887766",
        createdAt: new Date("2026-12-03T09:55:00Z"),
        senderSupplierId: unsavedWithPushName.id,
        senderSupplier: unsavedWithPushName,
      },
    };

    const userView = serializeSupplierMessage(msg, false, mentionMap);
    const jsonString = JSON.stringify(userView);

    expect(jsonString).not.toContain("201012345678");
    expect(jsonString).not.toContain("966501112222");
    expect(jsonString).not.toContain("201199887766");
    expect(jsonString).not.toContain("@s.whatsapp.net");
    expect(userView.content).toBe("تأكيد لـ @شركة النور للتوريدات");
    expect((userView.sender as any).displayName).toBe(UNREGISTERED_SUPPLIER_LABEL);
    expect((userView.quotedMessage as any).sender.displayName).toBe("Khaled Supplies");
    expect((userView.quotedMessage as any).content).toBe(`رسالة من ${MASKED_MENTION_FALLBACK}`);
  });

  it("never leaks remoteJid or participant phones in serializeSupplierChat", () => {
    const groupChat = {
      id: "chat-g1",
      type: "GROUP",
      remoteJid: "120363000000000001@g.us",
      subject: "موردين القاهرة",
      description: "جروب الطلبيات",
      unreadCount: 2,
      participants: [
        { id: "p-1", supplierId: registeredSupplier.id, isAdmin: true, supplier: registeredSupplier },
        { id: "p-2", supplierId: unsavedWithPushName.id, isAdmin: false, supplier: unsavedWithPushName },
        { id: "p-3", supplierId: completelyUnknownSupplier.id, isAdmin: false, supplier: completelyUnknownSupplier },
      ],
    };

    const userView = serializeSupplierChat(groupChat, false);
    const jsonString = JSON.stringify(userView);
    expect(jsonString).not.toContain("201012345678");
    expect(jsonString).not.toContain("966501112222");
    expect(jsonString).not.toContain("201199887766");
    expect(jsonString).not.toContain("@g.us");
    expect(userView.title).toBe("موردين القاهرة");
    expect((userView.participants as any[])[0].displayName).toBe("شركة النور للتوريدات");
    expect((userView.participants as any[])[1].displayName).toBe("Khaled Supplies");
    expect((userView.participants as any[])[2].displayName).toBe(UNREGISTERED_SUPPLIER_LABEL);
  });

  it("masks participant phone for regular users and includes it for admins", () => {
    const participant = {
      id: "p-1",
      supplierId: registeredSupplier.id,
      isAdmin: false,
      supplier: registeredSupplier,
    };

    const regular = serializeParticipant(participant, false) as Record<string, unknown>;
    expect(regular.displayName).toBe("شركة النور للتوريدات");
    expect(regular).not.toHaveProperty("phone");

    const admin = serializeParticipant(participant, true) as Record<string, unknown>;
    expect(admin.phone).toBe("201012345678");
    expect(admin.pushName).toBe("Ahmed WA");
  });

  it("gates sensitive supplier info strictly to ADMIN, MANAGER, and MANAGE_SUPPLIER_WHATSAPP", () => {
    expect(canViewSupplierSensitiveInfo({ role: { name: Roles.ADMIN, permissions: [] } })).toBe(true);
    expect(canViewSupplierSensitiveInfo({ role: { name: Roles.MANAGER, permissions: [] } })).toBe(true);
    expect(
      canViewSupplierSensitiveInfo({
        role: { name: Roles.USER, permissions: [Permissions.MANAGE_SUPPLIER_WHATSAPP] },
      }),
    ).toBe(true);

    expect(
      canViewSupplierSensitiveInfo({
        role: {
          name: Roles.USER,
          permissions: [
            Permissions.READ_SUPPLIER_CHATS,
            Permissions.READ_WRITE_SUPPLIER_CHATS,
            Permissions.CREATE_SUPPLIER_GROUP,
            Permissions.UPDATE_SUPPLIER_GROUP,
          ],
        },
      }),
    ).toBe(false);
  });

  it("expands supplier permissions properly in expandRolePermissions", () => {
    const fromWrite = expandRolePermissions([Permissions.READ_WRITE_SUPPLIER_CHATS]);
    expect(fromWrite).toContain(Permissions.READ_SUPPLIER_CHATS);
    expect(fromWrite).not.toContain(Permissions.MANAGE_SUPPLIER_WHATSAPP);

    const fromManage = expandRolePermissions([Permissions.MANAGE_SUPPLIER_WHATSAPP]);
    expect(fromManage).toContain(Permissions.READ_SUPPLIER_CHATS);
    expect(fromManage).toContain(Permissions.READ_WRITE_SUPPLIER_CHATS);
    expect(fromManage).toContain(Permissions.CREATE_SUPPLIER_GROUP);
    expect(fromManage).toContain(Permissions.UPDATE_SUPPLIER_GROUP);
  });
});
