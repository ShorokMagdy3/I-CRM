import { describe, it, expect, vi, beforeEach } from "vitest";

const {
  prismaMock,
  dispatchSupplierWaCommandMock,
  publishSupplierWaEventMock,
  uploadToS3Mock,
} = vi.hoisted(() => ({
  prismaMock: {
    supplierChat: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
    },
    supplierWhatsAppSession: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
    },
    supplier: {
      findMany: vi.fn(),
    },
    supplierMessage: {
      create: vi.fn(),
    },
    supplierChatReadState: {
      upsert: vi.fn(),
    },
  },
  dispatchSupplierWaCommandMock: vi.fn(),
  publishSupplierWaEventMock: vi.fn(),
  uploadToS3Mock: vi.fn(),
}));

vi.mock("../../../lib/prisma.js", () => ({
  prisma: prismaMock,
}));

vi.mock("../../../services/supplierWhatsapp/redisBridge.js", () => ({
  dispatchSupplierWaCommand: dispatchSupplierWaCommandMock,
  publishSupplierWaEvent: publishSupplierWaEventMock,
}));

vi.mock("../../../utils/s3.js", () => ({
  uploadToS3: uploadToS3Mock,
}));

import {
  broadcastBodySchema,
  sendMessageBodySchema,
} from "../supplier-whatsapp.schema.js";
import {
  broadcastToSuppliers,
  sendSupplierChatMessage,
} from "../supplier-whatsapp.service.js";
import { Roles } from "../../../constants/roles.js";

const mockChat = {
  id: "11111111-1111-4111-8111-111111111111",
  companyId: "22222222-2222-4222-8222-222222222222",
  sessionId: "33333333-3333-4333-8333-333333333333",
  type: "DIRECT",
  remoteJid: "201012345678@s.whatsapp.net",
  isHidden: false,
};

const mockSession = {
  id: mockChat.sessionId,
  companyId: mockChat.companyId,
  status: "CONNECTED",
  assignedUsers: [],
  assignedTeams: [],
};

function makeAdminUser(showNameInMessages: boolean) {
  return {
    id: "44444444-4444-4444-8444-444444444444",
    name: "أحمد علي",
    companyId: mockChat.companyId,
    showNameInMessages,
    role: { name: Roles.ADMIN, permissions: [] },
  };
}

describe("Supplier WhatsApp sender name support", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.supplierChat.findUnique.mockResolvedValue(mockChat);
    prismaMock.supplierChat.findMany.mockResolvedValue([
      { ...mockChat, session: mockSession },
    ]);
    prismaMock.supplierChat.update.mockResolvedValue(mockChat);
    prismaMock.supplierWhatsAppSession.findUnique.mockResolvedValue(mockSession);
    prismaMock.supplierWhatsAppSession.findMany.mockResolvedValue([{ id: mockSession.id }]);
    prismaMock.supplier.findMany.mockResolvedValue([]);
    prismaMock.supplierChatReadState.upsert.mockResolvedValue({});
    uploadToS3Mock.mockResolvedValue("https://s3.example.com/image.jpg");
    prismaMock.supplierMessage.create.mockImplementation(async ({ data }: any) => ({
      id: "55555555-5555-4555-8555-555555555555",
      ...data,
      senderSupplier: null,
      sentByUser: {
        id: "44444444-4444-4444-8444-444444444444",
        name: "أحمد علي",
        profileImageUrl: null,
      },
      quotedMessage: null,
    }));
  });

  describe("schema validation", () => {
    it("parses boolean and string values for includeSenderName / showSenderName", () => {
      expect(sendMessageBodySchema.parse({ content: "hi", includeSenderName: true }).includeSenderName).toBe(true);
      expect(sendMessageBodySchema.parse({ content: "hi", includeSenderName: "true" }).includeSenderName).toBe(true);
      expect(sendMessageBodySchema.parse({ content: "hi", includeSenderName: "false" }).includeSenderName).toBe(false);
      expect(sendMessageBodySchema.parse({ content: "hi", showSenderName: "true" }).showSenderName).toBe(true);
      expect(sendMessageBodySchema.parse({ content: "hi", includeSenderName: "" }).includeSenderName).toBeUndefined();
      expect(broadcastBodySchema.parse({ content: "hi", showSenderName: false }).showSenderName).toBe(false);
    });
  });

  describe("sendSupplierChatMessage", () => {
    it("prepends employee name when user.showNameInMessages is true", async () => {
      await sendSupplierChatMessage(makeAdminUser(true), mockChat.id, {
        content: "مساء الخير",
      });

      expect(prismaMock.supplierMessage.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            content: "*أحمد علي:*\nمساء الخير",
          }),
        }),
      );
      expect(dispatchSupplierWaCommandMock).toHaveBeenCalledWith(
        "send-message",
        expect.objectContaining({
          content: "*أحمد علي:*\nمساء الخير",
        }),
      );
    });

    it("does not prepend employee name when user.showNameInMessages is false", async () => {
      await sendSupplierChatMessage(makeAdminUser(false), mockChat.id, {
        content: "مساء الخير",
      });

      expect(prismaMock.supplierMessage.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            content: "مساء الخير",
          }),
        }),
      );
    });

    it("respects explicit includeSenderName / showSenderName override", async () => {
      await sendSupplierChatMessage(makeAdminUser(true), mockChat.id, {
        content: "بدون اسم",
        includeSenderName: false,
      });

      expect(prismaMock.supplierMessage.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            content: "بدون اسم",
          }),
        }),
      );

      vi.clearAllMocks();
      prismaMock.supplierChat.findUnique.mockResolvedValue(mockChat);
      prismaMock.supplierWhatsAppSession.findUnique.mockResolvedValue(mockSession);
    prismaMock.supplierWhatsAppSession.findMany.mockResolvedValue([{ id: mockSession.id }]);
      prismaMock.supplier.findMany.mockResolvedValue([]);
      prismaMock.supplierChat.update.mockResolvedValue(mockChat);
      prismaMock.supplierChatReadState.upsert.mockResolvedValue({});
      prismaMock.supplierMessage.create.mockImplementation(async ({ data }: any) => ({
        id: "55555555-5555-4555-8555-555555555555",
        ...data,
        senderSupplier: null,
        sentByUser: { id: "44444444-4444-4444-8444-444444444444", name: "أحمد علي", profileImageUrl: null },
        quotedMessage: null,
      }));

      await sendSupplierChatMessage(makeAdminUser(false), mockChat.id, {
        content: "بالاسم",
        showSenderName: true,
      });

      expect(prismaMock.supplierMessage.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            content: "*أحمد علي:*\nبالاسم",
          }),
        }),
      );
    });

    it("formats image caption with employee name (even when caption is empty)", async () => {
      const fakeImage = {
        buffer: Buffer.from("img"),
        mimetype: "image/jpeg",
        originalname: "photo.jpg",
      } as Express.Multer.File;

      await sendSupplierChatMessage(makeAdminUser(true), mockChat.id, {}, [fakeImage]);

      expect(prismaMock.supplierMessage.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            type: "image",
            content: "*أحمد علي*",
          }),
        }),
      );
    });

    it("does not alter location JSON payload when showNameInMessages is true", async () => {
      await sendSupplierChatMessage(makeAdminUser(true), mockChat.id, {
        type: "location",
        lat: 30.0444,
        long: 31.2357,
      });

      expect(prismaMock.supplierMessage.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            type: "location",
            content: JSON.stringify({ lat: 30.0444, long: 31.2357 }),
          }),
        }),
      );
    });
  });

  describe("broadcastToSuppliers", () => {
    it("prepends employee name in supplier broadcast when enabled", async () => {
      await broadcastToSuppliers(makeAdminUser(true), {
        chatIds: [mockChat.id],
        content: "عرض جديد",
      });

      expect(prismaMock.supplierMessage.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            content: "*أحمد علي:*\nعرض جديد",
          }),
        }),
      );
    });
  });
});
