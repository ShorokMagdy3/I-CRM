import { prisma } from "../../lib/prisma.js";
import { io } from "../../socket.js";
import { AppError } from "../../utils/appError.js";
import { Permissions } from "../../constants/permissions.js";
import { normalizePhoneNumber } from "../../utils/normalizePhone.js";
import { MessageDirection, MessageStatus, SenderType } from "../../../generated/prisma/index.js";
import { metaUrlToS3 } from "../../utils/s3.js";
import { getMediaUrl, isWhatsAppBsuid, type WhatsAppApiOptions } from "../../utils/whatsapp.js";
import { computeChatWindowStatus } from "../whatsapp/whats.servises.js";
import { attachIncomingMessageToRequest } from "../requests/request.services.js";
import { sendWelcomeMessageIfEnabled } from "../../services/welcome-message.service.js";

export interface WhatsAppSenderIdentity {
  phone: string | null;
  whatsappUserId: string | null;
  whatsappUsername: string | null;
  senderIdentifier: string;
}

export function getWhatsAppInteractiveReplyText(message: any): string {
  if (message?.type === "button") {
    return message.button?.text || message.button?.payload || "";
  }
  if (message?.type === "interactive") {
    return (
      message.interactive?.button_reply?.title ||
      message.interactive?.list_reply?.title ||
      message.interactive?.nfm_reply?.response_json ||
      ""
    );
  }
  return "";
}

export function extractWhatsAppSenderIdentity(message: any): WhatsAppSenderIdentity {
  const rawFrom = typeof message?.from === "string" ? message.from.trim() : "";
  const rawContactWaId = typeof message?.contactWaId === "string" ? message.contactWaId.trim() : "";
  const rawFromUserId = typeof message?.from_user_id === "string" ? message.from_user_id.trim() : "";
  const rawAttachedUserId = typeof message?.whatsappUserId === "string" ? message.whatsappUserId.trim() : "";
  const rawUsername = typeof message?.whatsappUsername === "string" ? message.whatsappUsername.trim() : "";

  const whatsappUserId =
    rawFromUserId ||
    rawAttachedUserId ||
    (isWhatsAppBsuid(rawFrom) ? rawFrom : null) ||
    (isWhatsAppBsuid(rawContactWaId) ? rawContactWaId : null) ||
    null;

  const candidatePhone =
    (!isWhatsAppBsuid(rawFrom) && rawFrom) ||
    (!isWhatsAppBsuid(rawContactWaId) && rawContactWaId) ||
    "";

  let phone: string | null = null;
  if (candidatePhone) {
    try {
      phone = normalizePhoneNumber(candidatePhone);
    } catch (err) {
      if (!whatsappUserId) {
        throw err;
      }
      console.warn(
        `[webhook] Could not normalize phone "${candidatePhone}", falling back to BSUID "${whatsappUserId}"`,
      );
    }
  }

  const senderIdentifier = phone || whatsappUserId || "";
  if (!senderIdentifier) {
    throw new AppError("لا يوجد رقم هاتف أو معرف واتساب (BSUID) للعميل", 400);
  }

  return {
    phone,
    whatsappUserId,
    whatsappUsername: rawUsername || null,
    senderIdentifier,
  };
}

export async function findOrUpsertWhatsAppCustomer(input: {
  companyId: string;
  phone: string | null;
  whatsappUserId: string | null;
  whatsappUsername: string | null;
  name?: string | null;
}) {
  const { companyId, phone, whatsappUserId, whatsappUsername, name } = input;

  let customer = whatsappUserId
    ? await prisma.customer.findUnique({
        where: { companyId_whatsappUserId: { companyId, whatsappUserId } },
      })
    : null;

  if (!customer && phone) {
    customer = await prisma.customer.findUnique({
      where: { companyId_phone: { companyId, phone } },
    });
  }

  const isNewCustomer = !customer;
  const fallbackDisplayName =
    name?.trim() || (whatsappUsername ? `@${whatsappUsername}` : "عميل جديد");

  if (!customer) {
    customer = await prisma.customer.create({
      data: {
        phone,
        whatsappUserId,
        whatsappUsername,
        name: fallbackDisplayName,
        companyId,
      },
    });
  } else {
    const updateData: any = {};
    if (!customer.companyId && companyId) {
      updateData.companyId = companyId;
    }
    if (whatsappUserId && !customer.whatsappUserId) {
      updateData.whatsappUserId = whatsappUserId;
    }
    if (phone && !customer.phone) {
      updateData.phone = phone;
    }
    if (whatsappUsername && customer.whatsappUsername !== whatsappUsername) {
      updateData.whatsappUsername = whatsappUsername;
    }
    if (
      name &&
      (!customer.name ||
        customer.name === "عميل جديد" ||
        customer.name === "غير معروف" ||
        (customer.whatsappUsername && customer.name === `@${customer.whatsappUsername}`))
    ) {
      updateData.name = name;
    } else if (
      !name &&
      whatsappUsername &&
      (!customer.name || customer.name === "عميل جديد" || customer.name === "غير معروف")
    ) {
      updateData.name = `@${whatsappUsername}`;
    }

    if (Object.keys(updateData).length > 0) {
      customer = await prisma.customer.update({
        where: { id: customer.id },
        data: updateData,
      });
    }
  }

  return { customer, isNewCustomer };
}

const COMPANY_META_CACHE_TTL_MS = 3_000;
const companyMetaCache = new Map<string, { expiresAt: number; company: any }>();

export const resolveCompanyFromMetadata = async (metadata?: any) => {
  const phoneNumberId = metadata?.phone_number_id ? String(metadata.phone_number_id).trim() : undefined;
  const displayPhone = metadata?.display_phone_number ? String(metadata.display_phone_number).trim() : undefined;
  const displayPhoneDigits = displayPhone ? displayPhone.replace(/\D/g, "") : undefined;
  const cacheKey = `${phoneNumberId || ""}|${displayPhoneDigits || displayPhone || ""}`;

  if (process.env.NODE_ENV !== "test") {
    const cached = companyMetaCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.company;
    }
  }

  let matched: any = null;
  if (phoneNumberId || displayPhone) {
    matched = await prisma.company.findFirst({
      where: {
        OR: [
          phoneNumberId ? { phoneNumberId } : undefined,
          displayPhone ? { phoneNumber: displayPhone } : undefined,
          displayPhoneDigits ? { phoneNumber: displayPhoneDigits } : undefined,
          displayPhoneDigits ? { phoneNumber: `+${displayPhoneDigits}` } : undefined,
        ].filter(Boolean) as any,
      },
      include: { manager: true },
    });
  } else {
    const companies = await prisma.company.findMany({
      include: { manager: true },
      orderBy: { createdAt: "asc" },
      take: 2,
    });
    matched = companies.length === 1 ? companies[0] : null;
  }

  if (process.env.NODE_ENV !== "test" && matched) {
    companyMetaCache.set(cacheKey, {
      expiresAt: Date.now() + COMPANY_META_CACHE_TTL_MS,
      company: matched,
    });
  }
  return matched;
};

export const handleIncomingMsg = async (messages: any, name: string, metadata?: any) => {
  if (messages.type === "reaction") {
    return;
  }

  const identity = extractWhatsAppSenderIdentity(messages);
  const waMessageId = messages.id;

  if (waMessageId) {
    const existing = await prisma.message.findUnique({
      where: { waMessageId },
      select: { id: true, chatId: true },
    });
    if (existing) {
      if (existing.chatId) {
        await prisma.chat
          .update({
            where: { id: existing.chatId },
            data: {
              lastCustomerMessageAt: new Date(),
              lastActiveAt: new Date(),
            },
          })
          .catch(() => {});
      }
      return;
    }
  }

  const meta = metadata || messages.metadata;
  const targetCompany = await resolveCompanyFromMetadata(meta);

  if (!targetCompany) {
    throw new AppError("لا توجد شركة مطابقة لرقم الواتساب المستقبل", 400);
  }

  const { customer } = await findOrUpsertWhatsAppCustomer({
    companyId: targetCompany.id,
    phone: identity.phone,
    whatsappUserId: identity.whatsappUserId,
    whatsappUsername: identity.whatsappUsername,
    name,
  });

  const phone = identity.senderIdentifier;

  const effectiveCompanyId = targetCompany.id;

  let chat = await prisma.chat.findFirst({
    where: { customerId: customer.id, channel: "WHATSAPP" },
    orderBy: { createdAt: "asc" },
    include: { user: true },
  });

  const now = new Date();

  if (!chat) {
    const company = targetCompany || (effectiveCompanyId
      ? await prisma.company.findUnique({ where: { id: effectiveCompanyId } })
      : null);

    const fallbackUser = await prisma.user.findFirst({
      where: {
        companyId: effectiveCompanyId,
        role: {
          permissions: { has: Permissions.READ_WRITE_WHATSAPP },
        },
      },
      orderBy: {
        chats: { _count: "asc" },
      },
    });

    const assignedUserId = company?.managerId || fallbackUser?.id;

    if (!assignedUserId) {
      throw new AppError("لم يتم العثور على مستخدمين لتعيين هذه المحادثة", 404);
    }

    chat = await prisma.chat.create({
      data: {
        customerId: customer.id,
        userId: assignedUserId,
        isArchived: false,
        lastCustomerMessageAt: now,
        lastActiveAt: now,
      },
      include: {
        user: true,
      },
    });
  } else {
    chat = await prisma.chat.update({
      where: { id: chat.id },
      data: {
        lastCustomerMessageAt: now,
        lastActiveAt: now,
        ...(chat.isArchived ? { isArchived: false } : {}),
      },
      include: {
        user: true,
      },
    });
  }

  const companyOptions: WhatsAppApiOptions = {
    ...(targetCompany?.phoneNumberId ? { phoneNumberId: targetCompany.phoneNumberId } : {}),
    ...(targetCompany?.whatsappToken ? { whatsappToken: targetCompany.whatsappToken } : {}),
  };

  async function uploadIncomingMedia(mediaId: string | undefined, type: string): Promise<string> {
    if (!mediaId) return "";
    try {
      const mediaUrl = await getMediaUrl(mediaId, companyOptions);
      if (!mediaUrl) return "";
      return await metaUrlToS3(mediaUrl, type, companyOptions.whatsappToken);
    } catch (uploadErr) {
      console.error(`[webhook] Error uploading ${type} media (${mediaId}):`, uploadErr);
      return "";
    }
  }

  let replyToId: string | null = null;
  if (messages.context?.id) {
    const parentMsg = await prisma.message.findUnique({
      where: { waMessageId: messages.context.id },
      select: { id: true },
    });
    if (parentMsg) {
      replyToId = parentMsg.id;
    }
  }

  let message;
  if (messages.type === "audio") {
    const s3Url = await uploadIncomingMedia(messages.audio?.id, "audio");
    message = await createMessage(chat.id, phone, chat?.user?.email, s3Url, messages.type, waMessageId, undefined, undefined, replyToId);
  } else if (messages.type === "document") {
    const caption = messages.document?.caption || null;
    const s3Url = await uploadIncomingMedia(messages.document?.id, "document");
    message = await createMessage(chat.id, phone, chat?.user?.email, caption || s3Url, messages.type, waMessageId, caption, s3Url ? [s3Url] : undefined, replyToId);
  } else if (messages.type === "image") {
    const caption = messages.image?.caption || null;
    const s3Url = await uploadIncomingMedia(messages.image?.id, "image");
    message = await createMessage(chat.id, phone, chat?.user?.email, s3Url, messages.type, waMessageId, caption, undefined, replyToId);
  } else if (messages.type === "video") {
    const caption = messages.video?.caption || null;
    const s3Url = await uploadIncomingMedia(messages.video?.id, "video");
    message = await createMessage(chat.id, phone, chat?.user?.email, s3Url, messages.type, waMessageId, caption, undefined, replyToId);
  } else if (messages.type === "location") {
    message = await createMessage(
      chat.id,
      phone,
      chat?.user?.email,
      JSON.stringify(messages.location?.latitude + "," + messages.location?.longitude),
      messages.type,
      waMessageId,
      undefined,
      undefined,
      replyToId,
    );
  } else if (messages.type === "contacts") {
    message = await createMessage(
      chat.id,
      phone,
      chat?.user?.email,
      JSON.stringify(messages.contacts),
      messages.type,
      waMessageId,
      undefined,
      undefined,
      replyToId,
    );
  } else if (messages.type === "text") {
    console.log("text", messages.text?.body);
    message = await createMessage(chat.id, phone, chat?.user?.email, messages.text?.body, messages.type, waMessageId, undefined, undefined, replyToId);
  } else if (messages.type === "button") {
    const buttonBody = getWhatsAppInteractiveReplyText(messages);
    message = await createMessage(chat.id, phone, chat?.user?.email, buttonBody, "text", waMessageId, undefined, undefined, replyToId);
  } else if (messages.type === "interactive") {
    const interactiveBody = getWhatsAppInteractiveReplyText(messages);
    message = await createMessage(chat.id, phone, chat?.user?.email, interactiveBody, "text", waMessageId, undefined, undefined, replyToId);
  } else if (messages.type === "sticker") {
    const s3Url = await uploadIncomingMedia(messages.sticker?.id, "sticker");
    message = await createMessage(chat.id, phone, chat?.user?.email, s3Url, messages.type, waMessageId, undefined, s3Url ? [s3Url] : undefined, replyToId);
  }

  if (!message) return;
  const request = await attachIncomingMessageToRequest({
    companyId: effectiveCompanyId,
    customerId: customer.id,
    chatId: chat.id,
    customerName: customer.name,
  });
  const updatedMessage = await prisma.message.update({
    where: { id: message.id },
    data: { requestId: request.id },
    include: {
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
          reactions: true,
          sender: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      },
    },
  });
  message = {
    ...updatedMessage,
    replyTo: (updatedMessage as any).replyTo
      ? {
          ...(updatedMessage as any).replyTo,
          senderName:
            (updatedMessage as any).replyTo.senderName ||
            (updatedMessage as any).replyTo.sender?.name ||
            ((updatedMessage as any).replyTo.direction === "OUTGOING" ? "أنا" : "العميل"),
        }
      : null,
  };
  chat = await prisma.chat.update({
    where: { id: chat.id },
    data: {
      assignedTo: request.assignedToId,
      ...(request.assignedToId ? { userId: request.assignedToId, isArchived: false } : {}),
    },
    include: { user: true },
  });

  const unReadCount = await prisma.message.count({
    where: {
      chatId: chat.id,
      isRead: false,
      direction: MessageDirection.INCOMING,
    },
  });

  const windowStatus = computeChatWindowStatus(chat);
  const payload = {
    ...message,
    unReadCount,
    windowStatus,
    chatWindowStatus: windowStatus,
    lastCustomerMessageAt: chat.lastCustomerMessageAt,
  };

  if (chat.assignedTo) {
    io.to(`user:${chat.assignedTo}`).emit("newMessage", payload);
  }
  io.to([`company-admins:${targetCompany.id}`, `official-chats:${targetCompany.id}`]).emit("newMessage", payload);
  io.to("admins").emit("newMessage", payload);
  io.to("readonly").emit("newMessage", payload);

  const windowPayload = {
    chatId: chat.id,
    windowStatus,
    lastCustomerMessageAt: chat.lastCustomerMessageAt,
  };
  if (chat.assignedTo) {
    io.to(`user:${chat.assignedTo}`).emit("chatWindowStatusUpdated", windowPayload);
  }
  io.to([`company-admins:${targetCompany.id}`, `official-chats:${targetCompany.id}`]).emit("chatWindowStatusUpdated", windowPayload);
  io.to("admins").emit("chatWindowStatusUpdated", windowPayload);
  io.to("readonly").emit("chatWindowStatusUpdated", windowPayload);

  if (request.isNewRequest) {
    await sendWelcomeMessageIfEnabled({
      company: targetCompany,
      chat,
      customer,
      requestId: request.id,
    });
  }

  console.log(JSON.stringify(messages, null, 2));
};

export const handleStatuses = async (statuses: any) => {};

async function createMessage(
  chatId: string,
  from: string,
  to: string,
  content: string,
  type: string,
  waMessageId: string,
  caption?: string | null,
  filesURL?: string[],
  replyToId?: string | null,
) {
  const message = await prisma.message.create({
    data: {
      chatId,
      from,
      to,
      content,
      direction: MessageDirection.INCOMING,
      senderType: SenderType.CUSTOMER,
      status: MessageStatus.DELIVERED,
      type,
      waMessageId,
      ...(caption ? { caption } : {}),
      ...(filesURL ? { filesURL } : {}),
      ...(replyToId ? { replyToId } : {}),
    },
  });

  return message;
}
