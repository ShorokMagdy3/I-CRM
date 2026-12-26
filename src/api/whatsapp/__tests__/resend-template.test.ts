import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ find: vi.fn(), update: vi.fn(), sendTemplate: vi.fn() }));
vi.mock("../../../lib/prisma.js", () => ({ prisma: { message: { findFirst: mocks.find, update: mocks.update } } }));
vi.mock("../../../utils/whatsapp.js", () => ({ sendTemplateMsg: mocks.sendTemplate }));
vi.mock("../../../socket.js", () => ({ io: { to: vi.fn() } }));
vi.mock("../../../utils/chatSocket.js", () => ({ emitToChatRooms: vi.fn() }));
vi.mock("../../../utils/s3.js", () => ({ uploadToS3: vi.fn() }));
vi.mock("../../../utils/convertFile.js", () => ({ convertImageBuffer: vi.fn(), convertVoiceBuffer: vi.fn() }));
vi.mock("../../../workers/processors/receiveMessage.js", () => ({ updateReactionsList: vi.fn() }));
vi.mock("../../../services/tiktok/tiktok.attribution.js", () => ({ getTikTokLeadStats: vi.fn() }));
import { resendChatMessage } from "../whats.servises.js";

const message = {
  id: "m1", direction: "OUTGOING", status: "FAILED", type: "template",
  templatePayload: { name: "welcome", language: "ar", components: [{ type: "body", parameters: [] }] },
  chat: { customer: { phone: "+2010", company: { phoneNumberId: "p1", whatsappToken: "secret" } } },
};
beforeEach(() => { vi.clearAllMocks(); mocks.update.mockResolvedValue({}); });

it("resends a failed template with its original values", async () => {
  mocks.find.mockResolvedValue(message);
  mocks.sendTemplate.mockResolvedValue({ data: { messages: [{ id: "w2" }] } });
  await resendChatMessage("c1", "m1", { id: "u1" });
  expect(mocks.sendTemplate).toHaveBeenCalledWith("welcome", "+2010", {
    phoneNumberId: "p1", whatsappToken: "secret", languageCode: "ar", components: message.templatePayload.components,
  });
  expect(mocks.update).toHaveBeenLastCalledWith(expect.objectContaining({ data: { status: "SENT", waMessageId: "w2" } }));
});

it("explains that templates sent before this change cannot be resent", async () => {
  mocks.find.mockResolvedValue({ ...message, templatePayload: null });
  await expect(resendChatMessage("c1", "m1", { id: "u1" })).rejects.toThrow("إرساله من جديد");
  expect(mocks.sendTemplate).not.toHaveBeenCalled();
});
