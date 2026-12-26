import axios from "axios";
import {
  MessageDirection,
  MessageStatus,
  SenderType,
} from "../../generated/prisma/index.js";
import { prisma } from "../lib/prisma.js";
import { io } from "../socket.js";
import { sendTextMsg, type WhatsAppApiOptions } from "../utils/whatsapp.js";
import {
  AUTO_REPLY_SENDER_NAME,
  DEFAULT_WELCOME_MESSAGE,
} from "../constants/welcomeMessage.js";

const GRAPH_URL = "https://graph.facebook.com/v27.0";

export { AUTO_REPLY_SENDER_NAME, DEFAULT_WELCOME_MESSAGE };

export interface WelcomeMessageCompanyInput {
  id: string;
  phoneNumber?: string | null;
  phoneNumberId?: string | null;
  whatsappToken?: string | null;
  instagramAccountId?: string | null;
  instagramAccessToken?: string | null;
  welcomeMessageEnabled?: boolean | null;
  welcomeMessageText?: string | null;
}

export interface SendWelcomeMessageInput {
  company: WelcomeMessageCompanyInput;
  chat: {
    id: string;
    channel?: "WHATSAPP" | "INSTAGRAM" | string | null;
    assignedTo?: string | null;
  };
  customer: {
    id: string;
    phone?: string | null;
    whatsappUserId?: string | null;
    instagramScopedUserId?: string | null;
  };
  requestId?: string | null;
}

function emitWelcomeMessage(assignedTo: string | null | undefined, message: any) {
  if (assignedTo) {
    io.to(`user:${assignedTo}`).emit("newMessage", message);
  }
  io.to("admins").emit("newMessage", message);
  io.to("readonly").emit("newMessage", message);
}

export async function sendWelcomeMessageIfEnabled(
  input: SendWelcomeMessageInput,
) {
  try {
    let company = input.company;

    if (company.welcomeMessageEnabled === undefined) {
      const dbCompany = await prisma.company.findUnique({
        where: { id: company.id },
        select: {
          id: true,
          phoneNumber: true,
          phoneNumberId: true,
          whatsappToken: true,
          instagramAccountId: true,
          instagramAccessToken: true,
          welcomeMessageEnabled: true,
          welcomeMessageText: true,
        },
      });
      if (!dbCompany) return null;
      company = dbCompany;
    }

    if (!company.welcomeMessageEnabled) {
      return null;
    }

    const text = company.welcomeMessageText?.trim();
    if (!text) {
      return null;
    }

    const channel = input.chat.channel ?? "WHATSAPP";

    if (channel === "INSTAGRAM") {
      const recipientId = input.customer.instagramScopedUserId;
      if (
        !recipientId ||
        !company.instagramAccountId ||
        !company.instagramAccessToken
      ) {
        console.warn(
          `[WelcomeMessage] Skipping Instagram welcome message for company ${company.id}: missing credentials or recipient`,
        );
        return null;
      }

      const { data } = await axios.post(
        `${GRAPH_URL}/me/messages`,
        {
          recipient: { id: recipientId },
          message: { text },
        },
        {
          params: { access_token: company.instagramAccessToken },
          timeout: 10000,
        },
      );

      const externalMessageId = data?.message_id ?? null;

      const saved = await prisma.message.create({
        data: {
          chatId: input.chat.id,
          from: company.instagramAccountId,
          to: recipientId,
          content: text,
          direction: MessageDirection.OUTGOING,
          senderType: SenderType.SYSTEM,
          status: MessageStatus.SENT,
          type: "text",
          ...(externalMessageId ? { externalMessageId } : {}),
          senderName: AUTO_REPLY_SENDER_NAME,
          ...(input.requestId ? { requestId: input.requestId } : {}),
        },
      });

      emitWelcomeMessage(input.chat.assignedTo, saved);
      return saved;
    }

    // Default: WHATSAPP
    const recipient = input.customer.phone || input.customer.whatsappUserId;
    if (!recipient) {
      console.warn(
        `[WelcomeMessage] Skipping WhatsApp welcome message for customer ${input.customer.id}: missing phone/BSUID`,
      );
      return null;
    }

    const companyOptions: WhatsAppApiOptions = {
      ...(company.phoneNumberId ? { phoneNumberId: company.phoneNumberId } : {}),
      ...(company.whatsappToken ? { whatsappToken: company.whatsappToken } : {}),
    };

    const response = await sendTextMsg(recipient, text, companyOptions);
    const waMessageId = response?.data?.messages?.[0]?.id ?? null;

    const saved = await prisma.message.create({
      data: {
        chatId: input.chat.id,
        from: company.phoneNumber || "system",
        to: recipient,
        content: text,
        direction: MessageDirection.OUTGOING,
        senderType: SenderType.SYSTEM,
        status: MessageStatus.SENT,
        type: "text",
        ...(waMessageId ? { waMessageId } : {}),
        senderName: AUTO_REPLY_SENDER_NAME,
        ...(input.requestId ? { requestId: input.requestId } : {}),
      },
    });

    emitWelcomeMessage(input.chat.assignedTo, saved);
    return saved;
  } catch (err: any) {
    console.error(
      "[WelcomeMessage] Failed to send automatic welcome message:",
      err?.response?.data || err?.message || err,
    );
    return null;
  }
}
