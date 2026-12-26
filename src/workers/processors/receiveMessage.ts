import { prisma } from "../../lib/prisma.js";
import { io } from "../../socket.js";
import { AppError } from "../../utils/appError.js";
import { Permissions } from "../../constants/permissions.js";
import { normalizePhoneNumber } from "../../utils/normalizePhone.js";
import {
  MessageDirection,
  MessageStatus,
  SenderType,
} from "../../../generated/prisma/index.js";
import { getMediaUrl, type WhatsAppApiOptions } from "../../utils/whatsapp.js";
import { metaUrlToS3 } from "../../utils/s3.js";
import {
  reportTikTokConversation,
  resolveTikTokEventTarget,
} from "../../services/tiktok/tiktok.events.js";
import {
  handleFacebookAttribution,
  resolveMessageEventTime,
} from "../../services/facebook/facebook.attribution.js";
import {
  hasTikTokTrackingToken,
  resolveIncomingMessageAttribution,
  stripInvisibleToken,
  type ResolvedAttribution,
} from "../../services/attribution/attribution.service.js";
import {
  extractWhatsAppSenderIdentity,
  findOrUpsertWhatsAppCustomer,
  getWhatsAppInteractiveReplyText,
  resolveCompanyFromMetadata,
} from "../../api/webhooks/webhook.services.js";
import { computeChatWindowStatus } from "../../api/whatsapp/whats.servises.js";
import { attachIncomingMessageToRequest } from "../../api/requests/request.services.js";
import { sendWelcomeMessageIfEnabled } from "../../services/welcome-message.service.js";

export interface MessageReactionItem {
  emoji: string;
  from: "customer" | "user";
  senderId?: string | null;
  senderName?: string | null;
  createdAt: string;
}

export function updateReactionsList(
  currentReactions: any,
  newReaction: {
    emoji: string;
    from: "customer" | "user";
    senderId?: string | null;
    senderName?: string | null;
  },
): MessageReactionItem[] {
  let list: MessageReactionItem[] = Array.isArray(currentReactions)
    ? [...currentReactions]
    : [];

  list = list.filter((r) => {
    if (newReaction.from === "customer") {
      return r.from !== "customer";
    }
    return !(r.from === "user" && r.senderId === newReaction.senderId);
  });

  if (newReaction.emoji && newReaction.emoji.trim() !== "") {
    list.push({
      emoji: newReaction.emoji.trim(),
      from: newReaction.from,
      senderId: newReaction.senderId || null,
      senderName: newReaction.senderName || null,
      createdAt: new Date().toISOString(),
    });
  }

  return list;
}

export async function receiveMessageProcessor(messages: any) {
  if (messages.type === "reaction") {
    const targetWaId = messages.reaction?.message_id;
    const emoji = messages.reaction?.emoji ?? "";

    if (!targetWaId) {
      console.warn("[receiveMessage] Reaction missing target message_id");
      return;
    }

    const targetMsg = await prisma.message.findUnique({
      where: { waMessageId: targetWaId },
      include: {
        chat: {
          select: { id: true, assignedTo: true },
        },
      },
    });

    if (!targetMsg) {
      console.log(
        `[receiveMessage] Target message for reaction not found: ${targetWaId}`,
      );
      return;
    }

    const updatedReactions = updateReactionsList(targetMsg.reactions, {
      emoji,
      from: "customer",
    });

    await prisma.message.update({
      where: { id: targetMsg.id },
      data: {
        reactions: updatedReactions as any,
      },
    });

    await prisma.chat
      .update({
        where: { id: targetMsg.chatId },
        data: {
          lastActiveAt: new Date(),
        },
      })
      .catch(() => {});

    const payload = {
      chatId: targetMsg.chatId,
      messageId: targetMsg.id,
      waMessageId: targetMsg.waMessageId,
      reactions: updatedReactions,
    };

    if (targetMsg.chat?.assignedTo) {
      io.to(`user:${targetMsg.chat.assignedTo}`).emit(
        "messageReaction",
        payload,
      );
    }
    io.to("admins").emit("messageReaction", payload);
    io.to("readonly").emit("messageReaction", payload);

    return {
      type: "MESSAGE_REACTION",
      payload,
    };
  }

  const identity = extractWhatsAppSenderIdentity(messages);
  const phone = identity.senderIdentifier;
  const waMessageId = messages.id;
  const customizedPhone = identity.phone;

  const exists = await prisma.message.findUnique({
    where: { waMessageId },
  });
  if (exists) {
    if (exists.chatId) {
      await prisma.chat.update({
        where: { id: exists.chatId },
        data: {
          lastCustomerMessageAt: new Date(),
          lastActiveAt: new Date(),
        },
      }).catch(() => {});
    }
    return;
  }

  const meta = messages.metadata;
  const targetCompany = await resolveCompanyFromMetadata(meta);

  if (!targetCompany) {
    throw new AppError("لا توجد شركة مطابقة لرقم الواتساب المستقبل", 400);
  }

  const { customer, isNewCustomer } = await findOrUpsertWhatsAppCustomer({
    companyId: targetCompany.id,
    phone: identity.phone,
    whatsappUserId: identity.whatsappUserId,
    whatsappUsername: identity.whatsappUsername,
    name: messages.name,
  });

  const effectiveCompanyId = targetCompany?.id || customer.companyId;

  // Trigger Facebook/Instagram, Tracking Links, Custom Rules & TikTok Attribution
  let attributionData: any = null;
  let resolvedAttribution: ResolvedAttribution | null = null;
  let fbAttribution: any = null;
  try {
    fbAttribution = await handleFacebookAttribution(messages, {
      customer,
      company: targetCompany,
    });
  } catch (err) {
    console.error("[Facebook Attribution Check Error]:", err);
  }

  const rawText = messages.type === "text" ? messages.text?.body || "" : "";
  let cleanedTextBody = rawText;

  try {
    resolvedAttribution = await resolveIncomingMessageAttribution({
      companyId: effectiveCompanyId,
      customerId: customer.id,
      isNewCustomer,
      rawText,
      fbAttribution,
    });

    cleanedTextBody = resolvedAttribution?.cleanedText ?? stripInvisibleToken(rawText);

    if (resolvedAttribution) {
      attributionData = {
        channel: resolvedAttribution.channel,
        attributionType: resolvedAttribution.attributionType,
        campaignId: resolvedAttribution.campaignId,
        campaignName: resolvedAttribution.campaignName,
        adId: resolvedAttribution.adId,
        tiktokUsername: resolvedAttribution.tiktokUsername,
      };
    }

    // Only messages that come from TikTok are reported. Ordinary messages from a returning
    // TikTok customer resolve with isFreshAttribution=false and are not new conversations.
    const isTikTokMessage =
      hasTikTokTrackingToken(rawText) ||
      (resolvedAttribution?.channel === "TIKTOK" && resolvedAttribution.isFreshAttribution);
    const tiktokTarget = resolveTikTokEventTarget(targetCompany);
    if (!fbAttribution && isTikTokMessage && customizedPhone && tiktokTarget) {
      void reportTikTokConversation({
        ...tiktokTarget,
        eventTime: resolveMessageEventTime(messages),
        phone: customizedPhone,
        ttclid: resolvedAttribution?.ttclid ?? null,
        eventId: waMessageId ? `tk_${waMessageId}` : undefined,
        messageId: waMessageId || undefined,
        waId: customizedPhone,
        imAccountId: targetCompany.phoneNumber ?? undefined,
        // Raw text on purpose: trimming or cleaning it breaks TikTok's hidden tracking ID
        messageText: rawText || undefined,
        companyId: effectiveCompanyId,
        customerId: customer.id,
        properties: {
          content_name: "TikTok Ad Inbound",
          campaign_id: resolvedAttribution?.campaignId ?? undefined,
          ad_id: resolvedAttribution?.adId ?? undefined,
        },
      });
    }
  } catch (err) {
    console.error("[Attribution Resolution Error]:", err);
  }

  let chat = isNewCustomer
    ? null
    : await prisma.chat.findFirst({
        where: { customerId: customer.id, channel: "WHATSAPP" },
        orderBy: { createdAt: "asc" },
        include: { user: true },
      });

  if (!chat) {
    const company = targetCompany || (effectiveCompanyId
      ? await prisma.company.findUnique({ where: { id: effectiveCompanyId } })
      : null);

    let assignedUserId = company?.managerId ?? null;
    if (!assignedUserId) {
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
        select: { id: true },
      });
      assignedUserId = fallbackUser?.id ?? null;
    }

    if (!assignedUserId) {
      throw new Error("لم يتم العثور على مستخدمين لتعيين المحادثة");
    }

    chat = await prisma.chat.create({
      data: {
        customerId: customer.id,
        userId: assignedUserId,
        isArchived: false,
        lastCustomerMessageAt: new Date(),
        lastActiveAt: new Date(),
      },
      include: {
        user: true,
      },
    });
  } else {
    chat = await prisma.chat.update({
      where: { id: chat.id },
      data: {
        lastCustomerMessageAt: new Date(),
        lastActiveAt: new Date(),
        ...(chat.isArchived ? { isArchived: false } : {}),
      },
      include: {
        user: true,
      },
    });
  }

  // Types the inbox cannot render (e.g. "unsupported" for polls/view-once, "order") are
  // still a customer message: store a visible note instead of dropping it silently.
  let unsupportedNote: string | null = null;
  if (!["audio", "document", "image", "video", "location", "contacts", "text", "sticker", "button", "interactive"].includes(messages.type)) {
    console.warn(`[receiveMessage] Unknown message type: ${messages.type}`, JSON.stringify(messages));
    if (["system", "request_welcome"].includes(messages.type)) {
      return;
    }
    unsupportedNote = `⚠️ أرسل العميل رسالة من نوع غير مدعوم (${messages.type || "unknown"})، افتح واتساب على الهاتف لعرضها.`;
  }

  const companyOptions: WhatsAppApiOptions = {
    ...(targetCompany?.phoneNumberId ? { phoneNumberId: targetCompany.phoneNumberId } : {}),
    ...(targetCompany?.whatsappToken ? { whatsappToken: targetCompany.whatsappToken } : {}),
  };

  // Every media type now goes through the same path: download from Meta,
  // upload to whichever storage provider is configured (Supabase/AWS),
  // and store the resulting public URL. No local-disk fallback anymore.
  async function uploadMedia(mediaId: string, type: string): Promise<string> {
    if (!mediaId) return "";
    try {
      const metaUrl = await getMediaUrl(mediaId, companyOptions);
      if (!metaUrl) return "";
      return await metaUrlToS3(metaUrl, type, companyOptions.whatsappToken);
    } catch (uploadErr) {
      console.error(
        `[receiveMessage] Error uploading ${type} media (${mediaId}):`,
        uploadErr,
      );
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
    const content = await uploadMedia(messages.audio?.id, "audio");
    message = await createMessage(
      chat.id,
      phone,
      chat?.user?.email,
      content,
      messages.type,
      waMessageId,
      undefined,
      undefined,
      replyToId,
    );
  } else if (messages.type === "document") {
    const caption = messages.document?.caption || null;
    const url = await uploadMedia(messages.document?.id, "document");
    message = await createMessage(
      chat.id,
      phone,
      chat?.user?.email,
      messages.document?.caption || "",
      messages.type,
      waMessageId,
      caption,
      [url],
      replyToId,
    );
  } else if (messages.type === "image") {
    const caption = messages.image?.caption || null;
    const content = await uploadMedia(messages.image?.id, "image");
    message = await createMessage(
      chat.id,
      phone,
      chat?.user?.email,
      content,
      messages.type,
      waMessageId,
      caption,
      undefined,
      replyToId,
    );
  } else if (messages.type === "video") {
    const caption = messages.video?.caption || null;
    const content = await uploadMedia(messages.video?.id, "video");
    message = await createMessage(
      chat.id,
      phone,
      chat?.user?.email,
      content,
      messages.type,
      waMessageId,
      caption,
      undefined,
      replyToId,
    );
  } else if (messages.type === "location") {
    message = await createMessage(
      chat.id,
      phone,
      chat?.user?.email,
      JSON.stringify(
        messages.location?.latitude + "," + messages.location?.longitude,
      ),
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
    message = await createMessage(
      chat.id,
      phone,
      chat?.user?.email,
      cleanedTextBody,
      messages.type,
      waMessageId,
      undefined,
      undefined,
      replyToId,
    );
  } else if (messages.type === "button") {
    message = await createMessage(
      chat.id,
      phone,
      chat?.user?.email,
      getWhatsAppInteractiveReplyText(messages),
      "text",
      waMessageId,
      undefined,
      undefined,
      replyToId,
    );
  } else if (messages.type === "interactive") {
    const interactiveBody = getWhatsAppInteractiveReplyText(messages);
    message = await createMessage(
      chat.id,
      phone,
      chat?.user?.email,
      interactiveBody,
      "text",
      waMessageId,
      undefined,
      undefined,
      replyToId,
    );
  } else if (messages.type === "sticker") {
    const content = await uploadMedia(messages.sticker?.id, "sticker");
    message = await createMessage(
      chat.id,
      phone,
      chat?.user?.email,
      content,
      messages.type,
      waMessageId,
      undefined,
      content ? [content] : undefined,
      replyToId,
    );
  } else if (unsupportedNote) {
    message = await createMessage(
      chat.id,
      phone,
      chat?.user?.email,
      unsupportedNote,
      "text",
      waMessageId,
      undefined,
      undefined,
      replyToId,
    );
  } else {
    console.warn(`[receiveMessage] Unknown message type: ${messages.type}`, JSON.stringify(messages));
    return;
  }

  // Attach to Request AFTER persisting the message so a request-routing error/timeout can NEVER drop a customer message
  let request: { id: string; assignedToId: string | null; teamId: string | null; isNewRequest: boolean } | null = null;
  try {
    request = await attachIncomingMessageToRequest({
      companyId: effectiveCompanyId,
      customerId: customer.id,
      chatId: chat.id,
      customerName: customer.name,
      isNewCustomer,
      source: resolvedAttribution?.channel || "WHATSAPP",
      sourceCampaignId: resolvedAttribution?.campaignId ?? null,
      sourceCampaignName: resolvedAttribution?.campaignName ?? null,
      sourceAdId: resolvedAttribution?.adId ?? null,
      sourceAttributionType: resolvedAttribution?.attributionType ?? null,
      isFreshAttribution: Boolean(resolvedAttribution?.isFreshAttribution),
    });

    if (request?.id && message?.id) {
      await prisma.message
        .update({
          where: { id: message.id },
          data: { requestId: request.id },
        })
        .catch(() => {});
      message = { ...message, requestId: request.id };
    }

    if (request.assignedToId && chat.assignedTo !== request.assignedToId) {
      chat = {
        ...chat,
        assignedTo: request.assignedToId,
        userId: request.assignedToId,
        isArchived: false,
      };
    } else if (!request.assignedToId && chat.assignedTo !== null) {
      chat = await prisma.chat.update({
        where: { id: chat.id },
        data: { assignedTo: null },
        include: { user: true },
      });
    }

    if (request.isNewRequest) {
      await sendWelcomeMessageIfEnabled({
        company: targetCompany,
        chat,
        customer,
        requestId: request.id,
      });
    }
  } catch (reqErr: any) {
    console.error(
      `[receiveMessage] attachIncomingMessageToRequest failed (message ${message?.id} / ${waMessageId} was ALREADY saved):`,
      reqErr?.message || reqErr,
    );
  }

  const unReadCount = isNewCustomer
    ? 1
    : await prisma.message.count({
        where: {
          chatId: chat.id,
          isRead: false,
          direction: MessageDirection.INCOMING,
        },
      });

  const windowStatus = computeChatWindowStatus(chat);

  return {
    type: "NEW_MESSAGE_INCOMING",
    payload: {
      companyId: targetCompany.id,
      teamId: request?.teamId ?? null,
      departmentId: (chat as any)?.user?.departmentId ?? null,
      chatId: chat.id,
      customerId: customer.id,
      customerName: customer.name,
      assignedTo: chat.assignedTo,
      message,
      unReadCount,
      attribution: attributionData,
      windowStatus,
      chatWindowStatus: windowStatus,
      lastCustomerMessageAt: chat.lastCustomerMessageAt,
    },
  };
}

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
  requestId?: string,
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
      ...(requestId ? { requestId } : {}),
      ...(caption && { caption }),
      ...(filesURL && { filesURL }),
      ...(replyToId && { replyToId }),
    },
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

  return {
    ...message,
    replyTo: (message as any).replyTo
      ? {
          ...(message as any).replyTo,
          senderName:
            (message as any).replyTo.senderName ||
            (message as any).replyTo.sender?.name ||
            ((message as any).replyTo.direction === "OUTGOING" ? "أنا" : "العميل"),
        }
      : null,
  };
}
