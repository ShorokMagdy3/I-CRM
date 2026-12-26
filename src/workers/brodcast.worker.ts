import { Worker } from "bullmq";
import { connection, queuePrefix } from "../lib/redis.js";
import { sendTextMsg, sendTemplateMsg } from "../utils/whatsapp.js";
import { prisma } from "../lib/prisma.js";
import { io } from "../socket.js";
import { AppError } from "../utils/appError.js";
import { formatOutgoingText } from "./processors/sendMessage.js";
import { buildTemplateMessage, templateParamsSchema, type TemplatePayload } from "../utils/whatsappTemplate.js";
import { resolveChatRequestId } from "../api/requests/request.services.js";

export async function processBroadcastJob(job: any) {
    const {
      chatId,
      from,
      type,
      content,
      assignedTo,
      senderId,
      senderName,
      includeSenderName,
      templateId,
    } = job.data;
    const chat = await prisma.chat.findUnique({
      where: { id: chatId },
      include: { customer: { include: { company: true } } },
    });
    if (!chat) throw new AppError("هذه المحادثة غير موجودة", 404);

    const phone = chat.customer.phone || chat.customer.whatsappUserId;
    if (chat.channel !== "WHATSAPP" || !phone) {
      throw new AppError("البث متاح لمحادثات واتساب فقط", 400);
    }
    const company = chat.customer.company;
    const whatsappOptions: { phoneNumberId?: string; whatsappToken?: string; languageCode?: string; components?: any[] } = {};
    if (company?.phoneNumberId) whatsappOptions.phoneNumberId = company.phoneNumberId;
    if (company?.whatsappToken) whatsappOptions.whatsappToken = company.whatsappToken;

    const windowOpen = !!chat.lastCustomerMessageAt && Date.now() - new Date(chat.lastCustomerMessageAt).getTime() < 24 * 60 * 60 * 1000;
    let messageType = "text";
    let textToSend =
      includeSenderName && senderName
        ? formatOutgoingText(content, senderName)
        : content;

    let response;
    let templatePayload: TemplatePayload | undefined;
    if (windowOpen) {
      if (type !== "text") throw new AppError("البث يدعم الرسائل النصية داخل نافذة 24 ساعة", 400);
      response = await sendTextMsg(phone, textToSend, whatsappOptions);
    } else {
      // Never guess a template: the sender must have chosen one explicitly.
      if (typeof templateId !== "string" || !templateId) {
        throw new AppError("يجب اختيار قالب واتساب لإرسال البث خارج نافذة 24 ساعة", 400);
      }
      const template = await prisma.whatsAppTemplate.findFirst({
        where: { id: templateId, companyId: chat.customer.companyId, status: "APPROVED" },
      });
      if (!template) throw new AppError("لا يوجد قالب واتساب معتمد لإرسال البث خارج نافذة 24 ساعة", 400);
      if (!chat.customer.company?.phoneNumberId || !chat.customer.company?.whatsappToken) throw new AppError("يجب إعداد رقم واتساب ورمز الوصول للشركة", 400);
      const built = buildTemplateMessage(template, templateParamsSchema.parse(job.data));
      templatePayload = built.payload;
      textToSend = built.renderedText;
      messageType = "template";
      whatsappOptions.languageCode = template.language;
      whatsappOptions.components = templatePayload.components;
      response = await sendTemplateMsg(template.name, phone, whatsappOptions);
    }

    const waId = response?.data?.messages?.[0]?.id;
    if (!waId) throw new AppError("فشل في الحصول على معرف الرسالة من واتساب", 500);

    const activeRequestId = await resolveChatRequestId(chatId);

    const createdMessage = await prisma.message.create({
      data: {
        chatId,
        from,
        to: phone,
        content: textToSend,
        type: messageType,
        waMessageId: waId,
        direction: "OUTGOING",
        status: "SENT",
        senderId: senderId ?? null,
        senderName: senderName ?? null,
        ...(activeRequestId ? { requestId: activeRequestId } : {}),
        ...(templatePayload ? { templatePayload: { ...templatePayload } } : {}),
      },
      include: {
        sender: {
          select: {
            id: true,
            name: true,
            email: true,
            profileImageUrl: true,
          },
        },
      },
    });

    const message = {
      ...createdMessage,
      senderName:
        createdMessage.senderName ||
        createdMessage.sender?.name ||
        from ||
        null,
    };

    const chatAssignee = chat.assignedTo ?? assignedTo;
    if (chatAssignee) {
      io.to(`user:${chatAssignee}`).emit("newMessage", message);
    }
    io.to("admins").emit("newMessage", message);

    return {
      type: "NEW_MESSAGE_OUTGOING",
      payload: {
        message,
        assignedTo: chatAssignee,
      },
    };
}

const broadcastWorker = new Worker(
  "broadcast",
  processBroadcastJob,
  {
    connection,
    prefix: queuePrefix,
    concurrency: 3,
  },
);

broadcastWorker.on("failed", (job, error) => {
  console.error(
    `[broadcast] Job ${job?.id ?? "unknown"} failed:`,
    error.message,
  );
});
