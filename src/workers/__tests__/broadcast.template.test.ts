import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  chatFind: vi.fn(), templateFind: vi.fn(), messageCreate: vi.fn(), sendText: vi.fn(), sendTemplate: vi.fn(),
  ioTo: vi.fn(() => ({ emit: vi.fn() })),
}));
vi.mock("bullmq", () => ({ Worker: class { on() { return this; } } }));
vi.mock("../../lib/redis.js", () => ({ connection: {}, queuePrefix: "bull-test" }));
vi.mock("../../lib/prisma.js", () => ({ prisma: { chat: { findUnique: mocks.chatFind }, whatsAppTemplate: { findFirst: mocks.templateFind }, message: { create: mocks.messageCreate } } }));
vi.mock("../../utils/whatsapp.js", () => ({ sendTextMsg: mocks.sendText, sendTemplateMsg: mocks.sendTemplate }));
vi.mock("../../socket.js", () => ({ io: { to: mocks.ioTo } }));
vi.mock("../processors/sendMessage.js", () => ({ formatOutgoingText: (text: string, name: string) => `*${name}:*\n${text}` }));

import { processBroadcastJob } from "../brodcast.worker.js";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.chatFind.mockResolvedValue({
    id: "chat-1", assignedTo: "user-1", channel: "WHATSAPP", lastCustomerMessageAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
    customer: { companyId: "company-1", phone: "+201000000000", company: { phoneNumberId: "phone-1", whatsappToken: "company-secret" } },
  });
  mocks.templateFind.mockResolvedValue({ id: "template-1", name: "reminder", language: "en", status: "APPROVED", components: [{ type: "BODY", text: "Hello {{1}}" }] });
  mocks.sendTemplate.mockResolvedValue({ data: { messages: [{ id: "wamid.1" }] } });
  mocks.sendText.mockResolvedValue({ data: { messages: [{ id: "wamid.2" }] } });
  mocks.messageCreate.mockImplementation(async ({ data }: any) => data);
});

describe("broadcast conversation windows", () => {
  it("sends an approved template outside the 24 hour window", async () => {
    await processBroadcastJob({ data: { chatId: "chat-1", type: "text", content: "free text", templateId: "template-1", variables: ["Sara"], senderId: "user-1" } });
    expect(mocks.templateFind).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "template-1", companyId: "company-1", status: "APPROVED" } }));
    expect(mocks.sendTemplate).toHaveBeenCalledWith("reminder", "+201000000000", expect.objectContaining({ phoneNumberId: "phone-1", whatsappToken: "company-secret", languageCode: "en", components: [{ type: "body", parameters: [{ type: "text", text: "Sara" }] }] }));
    expect(mocks.messageCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ type: "template", content: "Hello Sara", templatePayload: expect.objectContaining({ name: "reminder", language: "en" }) }) }));
    expect(mocks.sendText).not.toHaveBeenCalled();
  });

  it.each([undefined, null, "", { not: "" }])("sends nothing outside the window when templateId is %j", async (templateId) => {
    await expect(processBroadcastJob({ data: { chatId: "chat-1", type: "text", content: "free text", templateId } })).rejects.toThrow("يجب اختيار قالب");
    expect(mocks.templateFind).not.toHaveBeenCalled();
    expect(mocks.sendTemplate).not.toHaveBeenCalled();
    expect(mocks.sendText).not.toHaveBeenCalled();
  });

  it("sends free text inside the window", async () => {
    mocks.chatFind.mockResolvedValueOnce({
      id: "chat-1", assignedTo: "user-1", channel: "WHATSAPP", lastCustomerMessageAt: new Date(),
      customer: { companyId: "company-1", phone: "+201000000000", company: { phoneNumberId: "phone-1", whatsappToken: "company-secret" } },
    });
    await processBroadcastJob({ data: { chatId: "chat-1", type: "text", content: "Hi" } });
    expect(mocks.sendText).toHaveBeenCalled();
    expect(mocks.templateFind).not.toHaveBeenCalled();
  });
});
