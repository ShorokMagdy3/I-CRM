import axios from "axios";
import {
  MessageDirection,
  MessageStatus,
  SenderType,
} from "../../../generated/prisma/index.js";
import { prisma } from "../../lib/prisma.js";
import { io } from "../../socket.js";
import { AppError } from "../../utils/appError.js";
import { Permissions, DEAL_STATUS } from "../../constants/permissions.js";
import {
  notifyAllAdmins,
  notifyCompanyManager,
} from "../notification.service.js";
import { computeChatWindowStatus } from "../../api/whatsapp/whats.servises.js";
import {
  attachIncomingMessageToRequest,
  resolveChatRequestId,
} from "../../api/requests/request.services.js";
import { notifyCustomerMessagePush } from "../fcm.service.js";
import { sendWelcomeMessageIfEnabled } from "../welcome-message.service.js";

const GRAPH_URL = "https://graph.facebook.com/v27.0";

type InstagramEvent = {
  sender?: { id?: string };
  recipient?: { id?: string };
  timestamp?: number | string;
  message?: {
    mid?: string;
    text?: string;
    is_echo?: boolean;
    is_deleted?: boolean;
    is_unsupported?: boolean;
    attachments?: Array<{
      type?: string;
      payload?: { url?: string };
    }>;
    referral?: {
      ad_id?: string | number;
      ads_context_data?: { ad_title?: string };
    };
  };
};

async function handleInstagramMessage(
  accountId: string,
  event: InstagramEvent,
): Promise<void> {
  const incoming = event.message;
  const senderId = event.sender?.id;
  const messageId = incoming?.mid;
  if (!incoming || incoming.is_echo || incoming.is_deleted) return;
  if (!senderId || !messageId) {
    console.warn("[Instagram] Ignoring message without sender or message id");
    return;
  }
  const attachments = incoming.attachments ?? [];
  const attachmentUrls = attachments
    .map((attachment) => attachment.payload?.url)
    .filter((url): url is string => !!url);
  const content = incoming.text ?? attachmentUrls[0] ?? (attachments.length ? "مرفق" : "");
  if (!content && !incoming.is_unsupported) {
    console.warn(`[Instagram] Ignoring unsupported empty message ${messageId}`);
    return;
  }

  const exists = await prisma.message.findUnique({
    where: { externalMessageId: messageId },
    select: { id: true },
  });
  if (exists) return;

  const company = await prisma.company.findUnique({
    where: { instagramAccountId: accountId },
  });
  if (!company) {
    console.warn(`[Instagram] No company configured for account ${accountId}`);
    return;
  }

  const customer = await prisma.customer.upsert({
    where: {
      companyId_instagramScopedUserId: {
        companyId: company.id,
        instagramScopedUserId: senderId,
      },
    },
    create: {
      companyId: company.id,
      instagramScopedUserId: senderId,
      name: "عميل Instagram",
    },
    update: {},
  });

  const referral = incoming.referral;
  const adId = referral?.ad_id ? String(referral.ad_id) : null;
  if (adId) {
    await prisma.customerAttribution.upsert({
      where: { customerId: customer.id },
      create: {
        customerId: customer.id,
        channel: "INSTAGRAM",
        attributionType: "DETERMINISTIC",
        adId,
        adHeadline: referral?.ads_context_data?.ad_title ?? null,
        rawPrefilledMsg: incoming.text ?? null,
      },
      update: {
        channel: "INSTAGRAM",
        attributionType: "DETERMINISTIC",
        adId,
        adHeadline: referral?.ads_context_data?.ad_title ?? null,
        rawPrefilledMsg: incoming.text ?? null,
      },
    });
  } else {
    await prisma.customerAttribution.upsert({
      where: { customerId: customer.id },
      create: {
        customerId: customer.id,
        channel: "INSTAGRAM",
        attributionType: "UNATTRIBUTED",
      },
      update: {},
    });
  }

  // حدث Meta لـ Ads That Click to Instagram Direct:
  // الدوكس بيطلب ig_sid + instagram_business_account_id، ومفيش ctwa_clid في مسار Instagram.
  if (adId) {
    const referralTimestamp = Number(event.timestamp);
    void import("../facebook/facebook.events.js")
      .then(({ sendInstagramLeadEvent }) =>
        sendInstagramLeadEvent({
          companyId: company.id,
          customerId: customer.id,
          igSid: senderId,
          mid: messageId,
          eventTime: Number.isFinite(referralTimestamp) ? new Date(referralTimestamp) : new Date(),
          company,
        }),
      )
      .catch((err) => console.error("[Meta CAPI][Instagram] failed:", err?.message || err));
  }

  const timestamp = event.timestamp === undefined ? NaN : Number(event.timestamp);
  const customerMessageAt = Number.isFinite(timestamp)
    ? new Date(timestamp)
    : new Date();
  let chat = await prisma.chat.findFirst({
    where: { customerId: customer.id, channel: "INSTAGRAM" },
  });
  const now = new Date();
  if (!chat) {
    const fallbackUser = await prisma.user.findFirst({
      where: {
        role: { permissions: { has: Permissions.READ_WRITE_WHATSAPP } },
      },
      orderBy: { chats: { _count: "asc" } },
    });
    const assignedUserId = company.managerId || fallbackUser?.id;
    if (!assignedUserId) {
      throw new AppError("لم يتم العثور على مستخدمين لتعيين محادثة Instagram", 404);
    }

    chat = await prisma.chat.create({
      data: {
        customerId: customer.id,
        userId: assignedUserId,
        assignedTo: assignedUserId,
        channel: "INSTAGRAM",
        lastCustomerMessageAt: customerMessageAt,
        lastActiveAt: now,
      },
    });
  } else {
    chat = await prisma.chat.update({
      where: { id: chat.id },
      data: {
        lastCustomerMessageAt: customerMessageAt,
        lastActiveAt: now,
        ...(chat.isArchived ? { isArchived: false } : {}),
      },
    });
  }

  const activeDeal = await prisma.deal.findFirst({
    where: {
      customerId: customer.id,
      companyId: company.id,
      status: {
        in: [
          DEAL_STATUS.NEW,
          DEAL_STATUS.IN_PROGRESS,
          DEAL_STATUS.PENDING_APPROVAL,
          DEAL_STATUS.PENDING_CONFIRMATION,
          DEAL_STATUS.CONFIRMED,
          DEAL_STATUS.PENDING_LOSS_APPROVAL,
        ],
      },
    },
  });
  if (!activeDeal) {
    const deal = await prisma.deal.create({
      data: {
        title: `صفقة جديدة - ${customer.name || "عميل Instagram"}`,
        customerId: customer.id,
        companyId: company.id,
        status: DEAL_STATUS.NEW,
      },
    });
    await notifyAllAdmins({
      title: "عميل جديد في النظام",
      message: `تواصل عميل جديد عبر Instagram وهو متاح في لوحة التحكم.`,
      type: "NEW_CUSTOMER",
      link: `/deals/${deal.id}`,
    });
    await notifyCompanyManager(company.id, {
      title: "عميل جديد بانتظار التوزيع",
      message: `وصل عميل جديد عبر Instagram وهو متاح الآن في لوحة التحكم.`,
      type: "NEW_CUSTOMER",
      link: `/deals/${deal.id}`,
    });
  }

  const request = await attachIncomingMessageToRequest({
    companyId: company.id,
    customerId: customer.id,
    chatId: chat.id,
    customerName: customer.name,
    source: "INSTAGRAM",
  });
  if (request.assignedToId && request.assignedToId !== chat.assignedTo) {
    chat = await prisma.chat.update({
      where: { id: chat.id },
      data: {
        assignedTo: request.assignedToId,
        userId: request.assignedToId,
        isArchived: false,
      },
    });
  }

  const attachmentType = attachments[0]?.type;
  const message = await prisma.message.create({
    data: {
      chatId: chat.id,
      from: senderId,
      to: event.recipient?.id ?? accountId,
      content: incoming.is_unsupported ? "رسالة غير مدعومة" : content,
      direction: MessageDirection.INCOMING,
      senderType: SenderType.CUSTOMER,
      status: MessageStatus.DELIVERED,
      type: incoming.text
        ? "text"
        : attachmentType === "file"
          ? "document"
          : attachmentType ?? "unsupported",
      externalMessageId: messageId,
      requestId: request.id,
      ...(Number.isFinite(timestamp) ? { timestamp: new Date(timestamp) } : {}),
      ...(attachmentUrls.length ? { filesURL: attachmentUrls } : {}),
    },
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
  const windowPayload = {
    chatId: chat.id,
    windowStatus,
    lastCustomerMessageAt: chat.lastCustomerMessageAt,
  };
  if (chat.assignedTo) {
    io.to(`user:${chat.assignedTo}`).emit("newMessage", payload);
    io.to(`user:${chat.assignedTo}`).emit("chatWindowStatusUpdated", windowPayload);
  }
  io.to(`company-admins:${company.id}`).emit("newMessage", payload);
  io.to(`company-admins:${company.id}`).emit("chatWindowStatusUpdated", windowPayload);
  io.to("admins").emit("newMessage", payload);
  io.to("admins").emit("chatWindowStatusUpdated", windowPayload);
  io.to("readonly").emit("newMessage", payload);
  io.to("readonly").emit("chatWindowStatusUpdated", windowPayload);

  // رسالة عميل جاية من إنستجرام: نفس push رسالة العميل، بنفس id اللي في حدث السوكت
  void notifyCustomerMessagePush({
    companyId: company.id,
    assignedTo: chat.assignedTo ?? null,
    teamId: (request as any).teamId ?? null,
    chatId: chat.id,
    messageId: message.id,
    customerName: customer.name ?? null,
    from: senderId,
    content: message.content,
    type: message.type,
  });

  if (request.isNewRequest) {
    await sendWelcomeMessageIfEnabled({
      company,
      chat,
      customer,
      requestId: request.id,
    });
  }
}

export async function handleInstagramWebhook(payload: any): Promise<void> {
  if (payload?.object !== "instagram" || !Array.isArray(payload.entry)) {
    console.warn("[Instagram] Ignoring invalid webhook object");
    return;
  }
  for (const entry of payload.entry) {
    const accountId = entry?.id ? String(entry.id) : "";
    if (!accountId || !Array.isArray(entry.messaging)) continue;
    for (const event of entry.messaging as InstagramEvent[]) {
      await handleInstagramMessage(accountId, event);
    }
  }
}

export async function sendInstagramTextMessage(opts: {
  chat: {
    id: string;
    channel: string;
    assignedTo: string | null;
    customer: {
      instagramScopedUserId: string | null;
      company: {
        instagramAccountId: string | null;
        instagramAccessToken: string | null;
      };
    };
  };
  user: { id: string; email: string; name?: string | null };
  content: string;
}) {
  const { chat, user, content } = opts;
  const { company } = chat.customer;
  const recipientId = chat.customer.instagramScopedUserId;
  if (!company.instagramAccountId || !company.instagramAccessToken || !recipientId) {
    throw new AppError("إعدادات Instagram أو معرف العميل غير مكتملة", 400);
  }
  if (!content.trim()) {
    throw new AppError("محتوى الرسالة مطلوب", 400);
  }

  const { data } = await axios.post(
    `${GRAPH_URL}/me/messages`,
    {
      recipient: { id: recipientId },
      message: { text: content },
    },
    {
      params: { access_token: company.instagramAccessToken },
      timeout: 10000,
    },
  );
  const externalMessageId = data?.message_id;
  if (!externalMessageId) {
    throw new AppError("لم يُرجع Instagram معرف الرسالة المرسلة", 502);
  }

  const activeRequestId = await resolveChatRequestId(chat.id);

  const message = await prisma.message.create({
    data: {
      chatId: chat.id,
      from: user.email,
      to: recipientId,
      content,
      direction: MessageDirection.OUTGOING,
      senderType: SenderType.USER,
      status: MessageStatus.SENT,
      type: "text",
      externalMessageId,
      senderId: user.id,
      senderName: user.name ?? null,
      ...(activeRequestId ? { requestId: activeRequestId } : {}),
    },
    include: {
      sender: {
        select: { id: true, name: true, email: true, profileImageUrl: true },
      },
    },
  });

  return {
    type: "NEW_MESSAGE_OUTGOING",
    payload: {
      assignedTo: chat.assignedTo,
      message: {
        ...message,
        senderName: message.senderName || message.sender?.name || user.email,
      },
    },
  };
}
