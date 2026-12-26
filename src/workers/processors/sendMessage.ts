import { prisma } from "../../lib/prisma.js";
import { Prisma, MessageDirection, MessageStatus, SenderType } from "../../../generated/prisma/index.js";
import { AppError } from "../../utils/appError.js";
import {
  sendTemplateMsg,
  sendTextMsg,
  sendMedia,
  type WhatsAppApiOptions,
} from "../../utils/whatsapp.js";
import {
  convertImageBuffer,
  convertVoiceBuffer,
} from "../../utils/convertFile.js";
import { uploadToS3 } from "../../utils/s3.js";
import path from "path";
import sharp from "sharp";
import { sendInstagramTextMessage } from "../../services/instagram/instagram.messaging.js";
import { resolveChatRequestId } from "../../api/requests/request.services.js";
import { WINDOW_CLOSED_MESSAGE } from "../../constants/whatsapp.js";

const CONVERSATION_WINDOW_ERROR_CODES = [131047, 131026];
const DOCUMENT_MIMETYPES = ["application/", "text/", "image/"];

/**
 * Meta already accepted the message (the customer will receive it) but we could
 * not save it. It must NOT be retried or stored as FAILED: either would make the
 * customer receive the same message twice.
 */
export class SentButNotSavedError extends AppError {
  public readonly sentButNotSaved = true;
  constructor(public readonly waMessageId: string, public readonly saveError: unknown) {
    super("تم إرسال الرسالة للعميل لكن فشل حفظها في النظام", 500);
  }
}

async function persistSentMessage<T>(waMessageId: string, save: () => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await save();
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
    }
  }
  console.error(`[sendMessage] Message ${waMessageId} was SENT to WhatsApp but could not be saved:`, lastErr);
  throw new SentButNotSavedError(waMessageId, lastErr);
}

export function formatOutgoingText(content: string, senderName?: string | null): string {
  if (!senderName?.trim()) return content;
  const trimmed = senderName.trim();
  if (content.startsWith(`*${trimmed}:*`) || content.startsWith(`[${trimmed}]:`)) {
    return content;
  }
  return `*${trimmed}:*\n${content}`;
}

export function formatOutgoingCaption(caption?: string | null, senderName?: string | null): string | undefined {
  if (!senderName?.trim()) return caption ?? undefined;
  const trimmed = senderName.trim();
  if (!caption?.trim()) {
    return `*${trimmed}*`;
  }
  if (caption.startsWith(`*${trimmed}:*`) || caption.startsWith(`[${trimmed}]:`)) {
    return caption;
  }
  return `*${trimmed}:*\n${caption}`;
}

function isConversationWindowError(err: any): boolean {
  const code =
    err?.response?.data?.error?.code ??
    err?.response?.data?.error?.error_subcode;
  return CONVERSATION_WINDOW_ERROR_CODES.includes(code);
}

function getWaMessageId(response: any): string {
  const id = response?.data?.messages?.[0]?.id;
  if (!id) throw new AppError("فشل في الحصول على معرف الرسالة من واتساب", 500);
  return id;
}

async function processMediaFile(
  f: any,
  type: string,
  phone: string,
  caption?: string,
  options?: WhatsAppApiOptions,
): Promise<{ url: string; response: any }> {
  const buffer = Buffer.from(f.buffer, "base64");
  let uploadBuffer: Buffer;
  let mimeType: string;

  if (type === "audio") {
    if (!f.mimetype.startsWith("audio/"))
      throw new AppError("ملف صوت غير صالح", 400);
    uploadBuffer = await convertVoiceBuffer(buffer);
    mimeType = "audio/ogg";
  } else if (type === "image") {
    if (!f.mimetype.startsWith("image/"))
      throw new AppError("ملف صورة غير صالح", 400);
    const converted = await convertImageBuffer(buffer);
    uploadBuffer = converted.buffer;
    mimeType = converted.mimeType;
  } else if (type === "sticker") {
    if (!f.mimetype.startsWith("image/"))
      throw new AppError("ملف الملصق (Sticker) يجب أن يكون صورة صالحة", 400);
    try {
      uploadBuffer = await sharp(buffer)
        .resize(512, 512, {
          fit: "contain",
          background: { r: 0, g: 0, b: 0, alpha: 0 },
        })
        .webp({ quality: 80 })
        .toBuffer();
    } catch {
      // keep original webp buffer if animated or sharp fails
      uploadBuffer = buffer;
    }
    mimeType = "image/webp";
  } else if (type === "video") {
    if (!f.mimetype.startsWith("video/"))
      throw new AppError("ملف فيديو غير صالح", 400);
    uploadBuffer = buffer;
    mimeType = f.mimetype;
  } else if (type === "document") {
    const valid = DOCUMENT_MIMETYPES.some((prefix) =>
      f.mimetype.startsWith(prefix),
    );
    if (!valid) throw new AppError("ملف مستند غير صالح", 400);
    uploadBuffer = buffer;
    mimeType = f.mimetype;
  } else {
    throw new AppError("نوع الملف غير مدعوم", 400);
  }

  const fileName =
    type === "audio"
      ? `${f.originalname.replace(/\.[^.]+$/, "") || "voice"}.ogg`
      : type === "sticker"
        ? `${f.originalname.replace(/\.[^.]+$/, "") || "sticker"}.webp`
        : f.originalname;

  const url = await uploadToS3(uploadBuffer, fileName, mimeType);

  const response = await sendMedia(url, type, phone, caption, undefined, undefined, undefined, options);

  return { url, response };
}

async function sendViaWhatsApp(
  data: any,
  chat: any,
  options?: WhatsAppApiOptions,
): Promise<{
  response: any;
  messageContent: string;
  filesURL?: string[];
  waMessageId: string;
}> {
  const phone = chat.customer.phone;

  if (data.type === "text") {
    if (!data.content) throw new AppError("محتوى الرسالة مطلوب للنص", 400);
    const response = await sendTextMsg(phone, data.content, options);
    return {
      response,
      messageContent: data.content,
      waMessageId: getWaMessageId(response),
    };
  }

  if (data.type === "audio") {
    const file = data.files?.[0];
    if (!file) throw new AppError("ملف الصوت مطلوب", 400);
    const { url, response } = await processMediaFile(
      file,
      "audio",
      phone,
      data.caption,
      options,
    );
    return {
      response,
      messageContent: url,
      filesURL: [url],
      waMessageId: getWaMessageId(response),
    };
  }

  if (data.type === "location") {
    const response = await sendMedia(
      undefined,
      data.type,
      phone,
      undefined,
      data.lat,
      data.long,
      undefined,
      options,
    );
    return {
      response,
      messageContent: JSON.stringify(data.lat + "," + data.long),
      waMessageId: getWaMessageId(response),
    };
  }

  if (data.type === "contacts") {
    const response = await sendMedia(
      undefined,
      data.type,
      phone,
      undefined,
      data.lat,
      data.long,
      data.contacts,
      options,
    );
    return {
      response,
      messageContent: JSON.stringify(data.contacts),
      waMessageId: getWaMessageId(response),
    };
  }

  if (data.type === "template") {
    const templateName = data.templateName || data.content || "hello_world";
    const languageCode = data.languageCode || "en_US";
    const templateOptions: WhatsAppApiOptions = {
      ...options,
      languageCode,
      components: data.templateComponents ?? [],
    };
    const response = await sendTemplateMsg(templateName, phone, templateOptions);
    return {
      response,
      messageContent: data.renderedTemplateText ?? `Template:${templateName}`,
      waMessageId: getWaMessageId(response),
    };
  }

  throw new AppError("نوع الرسالة غير مدعوم", 400);
}

export async function sendMessageProcessor(data: any) {
  const chat = await prisma.chat.findUnique({
    where: { id: data.chatId },
    include: {
      user: true,
      customer: {
        include: { company: true },
      },
    },
  });
  if (!chat) {
    throw new AppError("هذه المحادثة غير موجودة", 404);
  }

  if (chat.channel === "INSTAGRAM") {
    if (data.type !== "text" || data.files?.length) {
      throw new AppError("إرسال المرفقات عبر Instagram غير مدعوم حاليًا", 400);
    }
    if (!data.user?.id || !data.user?.email) {
      throw new AppError("بيانات المستخدم غير مكتملة لإرسال الرسالة", 401);
    }
    return sendInstagramTextMessage({
      chat,
      user: data.user,
      content: data.includeSenderName
        ? formatOutgoingText(data.content ?? "", data.user?.name)
        : data.content ?? "",
    });
  }

  const customerRecipient = chat.customer.phone || chat.customer.whatsappUserId;
  if (!customerRecipient) {
    throw new AppError("رقم هاتف العميل أو معرف واتساب غير موجود لمحادثة واتساب", 400);
  }

  const activeChat = {
    ...chat,
    customer: { ...chat.customer, phone: customerRecipient },
  };

  let replyToId: string | null = null;
  let replyToWaMessageId: string | null = null;

  if (data.replyToMessageId) {
    let parentMsg = await prisma.message.findFirst({
      where: {
        chatId: data.chatId,
        OR: [
          { id: data.replyToMessageId },
          { waMessageId: data.replyToMessageId },
        ],
      },
      select: { id: true, waMessageId: true, waNumberId: true },
    });

    // Fallback search across chat messages if chatId was mismatched
    if (!parentMsg) {
      parentMsg = await prisma.message.findFirst({
        where: {
          OR: [
            { id: data.replyToMessageId },
            { waMessageId: data.replyToMessageId },
          ],
        },
        select: { id: true, waMessageId: true, waNumberId: true },
      });
    }

    if (parentMsg) {
      replyToId = parentMsg.id;
      // The official API cannot quote a message that went through a company QR number
      replyToWaMessageId = parentMsg.waNumberId ? null : parentMsg.waMessageId;
    } else if (typeof data.replyToMessageId === "string" && data.replyToMessageId.startsWith("wamid.")) {
      replyToWaMessageId = data.replyToMessageId;
    }

    console.log(`[sendMessage] replyTo lookup result: replyToMessageId=${data.replyToMessageId} -> replyToId=${replyToId}, replyToWaMessageId=${replyToWaMessageId}`);
  }

  const companyOptions: WhatsAppApiOptions = {};
  if (activeChat.customer?.company?.phoneNumberId) {
    companyOptions.phoneNumberId = activeChat.customer.company.phoneNumberId;
  }
  if (activeChat.customer?.company?.whatsappToken) {
    companyOptions.whatsappToken = activeChat.customer.company.whatsappToken;
  }
  if (replyToWaMessageId) {
    companyOptions.contextMessageId = replyToWaMessageId;
  }

  const multiFileTypes = ["image", "video", "document", "sticker"];

  const effectiveCaption = data.includeSenderName
    ? formatOutgoingCaption(data.caption, data.user?.name)
    : data.caption;
  const effectiveContent =
    data.includeSenderName && data.type === "text"
      ? formatOutgoingText(data.content, data.user?.name)
      : data.content;

  const activeRequestId = await resolveChatRequestId(data.chatId);
  const templatePayload: Prisma.InputJsonObject | undefined =
    data.type === "template"
      ? {
          name: data.templateName || data.content || "hello_world",
          language: data.languageCode || "en_US",
          components: data.templateComponents ?? [],
        }
      : undefined;

  // Messages already accepted by Meta in this job (multi-file sends can fail halfway).
  const createdMessages: any[] = [];

  async function attemptSend(): Promise<{ message: any; messages: any[] }> {
    if (multiFileTypes.includes(data.type) && data.files?.length) {
      for (const f of data.files) {
        const { url, response } = await processMediaFile(
          f,
          data.type,
          activeChat.customer.phone,
          effectiveCaption,
          companyOptions,
        );
        const waId = getWaMessageId(response);
        const saved = await persistSentMessage(waId, () =>
          createMessageAndEmit(
            data.chatId,
            data.user?.email,
            activeChat.customer.phone,
            url,
            data.type,
            waId,
            effectiveCaption,
            activeChat.assignedTo,
            [url],
            data.user?.id,
            data.user?.name,
            replyToId,
            activeRequestId,
          ),
        );
        createdMessages.push(saved);
      }
      return { message: createdMessages[createdMessages.length - 1], messages: createdMessages };
    }

    const payloadToSend = {
      ...data,
      content: effectiveContent,
      caption: effectiveCaption,
    };
    const result = await sendViaWhatsApp(payloadToSend, activeChat, companyOptions);
    const message = await persistSentMessage(result.waMessageId, () =>
      createMessageAndEmit(
        data.chatId,
        data.user?.email,
        activeChat.customer.phone,
        result.messageContent,
        data.type,
        result.waMessageId,
        effectiveCaption,
        activeChat.assignedTo,
        result.filesURL,
        data.user?.id,
        data.user?.name,
        replyToId,
        activeRequestId,
        templatePayload,
      ),
    );
    createdMessages.push(message);
    return { message, messages: [message] };
  }

  const roomTargets = {
    assignedTo: activeChat.assignedTo ?? null,
    senderId: data.user?.id ?? null,
    teamId: activeChat.user?.teamId ?? null,
    departmentId: activeChat.user?.departmentId ?? null,
    companyId: activeChat.customer?.companyId ?? null,
  };

  try {
    const { message, messages } = await attemptSend();
    return {
      type: "NEW_MESSAGE_OUTGOING",
      payload: {
        message,
        messages,
        ...roomTargets,
      },
    };
  } catch (err: any) {
    console.error(
      "[sendMessage] WhatsApp API error:",
      err?.response?.data || err?.message || err,
    );

    if (err instanceof SentButNotSavedError) {
      // Do not record it as FAILED (the agent would press Resend) and do not retry.
      throw err;
    }

    if (isConversationWindowError(err)) {
      console.log(
        "[sendMessage] Conversation window closed for chatId:",
        data.chatId,
      );

      await prisma.chat
        .update({
          where: { id: data.chatId },
          data: {
            lastCustomerMessageAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
          },
        })
        .catch(() => {});

      throw new AppError(WINDOW_CLOSED_MESSAGE, 400);
    }

    // Persist as FAILED message so it appears in the chat and user can click Resend
    try {
      const failedMsg = await prisma.message.create({
        data: {
          chatId: data.chatId,
          from: data.user?.email || "",
          to: activeChat.customer.phone,
          content: effectiveContent || "",
          direction: MessageDirection.OUTGOING,
          senderType: SenderType.USER,
          status: MessageStatus.FAILED,
          type: data.type || "text",
          caption: effectiveCaption,
          senderId: data.user?.id ?? null,
          senderName: data.user?.name ?? null,
          replyToId: replyToId ?? null,
          ...(activeRequestId ? { requestId: activeRequestId } : {}),
          ...(templatePayload ? { templatePayload } : {}),
        },
        include: {
          sender: {
            select: { id: true, name: true, email: true, profileImageUrl: true },
          },
          replyTo: true,
        },
      });

      return {
        type: "NEW_MESSAGE_OUTGOING",
        payload: {
          message: failedMsg,
          // Files sent before the failure were saved too: emit them so the UI shows them.
          messages: [...createdMessages, failedMsg],
          ...roomTargets,
        },
      };
    } catch (saveErr) {
      console.error("[sendMessage] Failed to save failed message record:", saveErr);
    }

    throw err;
  }
}

async function createMessageAndEmit(
  chatId: string,
  from: string,
  to: string,
  content: string,
  type: string,
  waMessageId: string,
  caption?: string,
  assignedTo?: string | null,
  filesURL?: string[],
  senderId?: string | null,
  senderName?: string | null,
  replyToId?: string | null,
  requestId?: string | null,
  templatePayload?: Prisma.InputJsonObject,
) {
  const message = await prisma.message.create({
    data: {
      chatId,
      from,
      to,
      content,
      direction: MessageDirection.OUTGOING,
      senderType: SenderType.USER,
      status: MessageStatus.SENT,
      type,
      ...(caption && { caption }),
      waMessageId,
      filesURL: filesURL ?? Prisma.DbNull,
      senderId: senderId ?? null,
      senderName: senderName ?? null,
      replyToId: replyToId ?? null,
      ...(requestId ? { requestId } : {}),
      ...(templatePayload ? { templatePayload } : {}),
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
      replyTo: {
        select: {
          id: true,
          content: true,
          caption: true,
          type: true,
          senderType: true,
          senderName: true,
          direction: true,
          filesURL: true,
          createdAt: true,
        },
      },
    },
  });

  return {
    ...message,
    senderName: message.senderName || message.sender?.name || from || null,
  };
}
