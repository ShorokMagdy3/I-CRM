import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ chatFind: vi.fn(), create: vi.fn(), sendTemplate: vi.fn() }));
vi.mock("../../lib/prisma.js", () => ({ prisma: { chat: { findUnique: mocks.chatFind }, message: { create: mocks.create } } }));
vi.mock("../../utils/whatsapp.js", () => ({ sendTemplateMsg: mocks.sendTemplate, sendTextMsg: vi.fn(), sendMedia: vi.fn() }));
vi.mock("../../utils/s3.js", () => ({ uploadToS3: vi.fn() }));
vi.mock("../../utils/convertFile.js", () => ({ convertImageBuffer: vi.fn(), convertVoiceBuffer: vi.fn() }));
vi.mock("../../services/instagram/instagram.messaging.js", () => ({ sendInstagramTextMessage: vi.fn() }));
vi.mock("../../api/requests/request.services.js", () => ({ resolveChatRequestId: vi.fn(async () => null) }));
import { sendMessageProcessor } from "../processors/sendMessage.js";

const components = [{ type: "body", parameters: [{ type: "text", text: "Sara" }] }];
const job = { chatId: "c1", type: "template", templateName: "welcome", languageCode: "ar", templateComponents: components, content: "Hi Sara", renderedTemplateText: "Hi Sara", user: { id: "u1", email: "a@b.c" } };
const templatePayload = { name: "welcome", language: "ar", components };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.chatFind.mockResolvedValue({ id: "c1", channel: "WHATSAPP", customer: { phone: "+2010", company: {} } });
  mocks.create.mockImplementation(async ({ data }: any) => data);
});

it.each([["sent", "SENT"], ["failed", "FAILED"]])("stores the payload of a %s template for resending", async (_label, status) => {
  if (status === "SENT") mocks.sendTemplate.mockResolvedValue({ data: { messages: [{ id: "w1" }] } });
  else mocks.sendTemplate.mockRejectedValue(new Error("boom"));
  await sendMessageProcessor(job);
  expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status, content: "Hi Sara", templatePayload }) }));
});
