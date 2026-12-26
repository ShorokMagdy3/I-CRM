import { randomUUID } from "crypto";
import {
  MessageDirection,
  MessageStatus,
  SenderType,
} from "../../../generated/prisma/index.js";
import { prisma } from "../../lib/prisma.js";
import { io } from "../../socket.js";
import { Permissions } from "../../constants/permissions.js";
import {
  extractWhatsAppSenderIdentity,
  resolveCompanyFromMetadata,
} from "../../api/webhooks/webhook.services.js";
import { pickAgentAtomicallyForNewCustomer } from "../../api/requests/request.services.js";
import { computeChatWindowStatus } from "../../api/whatsapp/whats.servises.js";
import { sendWelcomeMessageIfEnabled } from "../../services/welcome-message.service.js";
import { notifyCustomerMessagePush } from "../../services/fcm.service.js";
import { parseFacebookReferral } from "../../services/facebook/facebook.referral.js";
import {
  companyHasActiveAttributionSignals,
  looksLikeAttributedMessage,
} from "../../services/attribution/attribution.service.js";

const BATCH_MAX_SIZE = 100;
const BATCH_FLUSH_DELAY_MS = 120;
const MAX_CONCURRENT_BATCHES = 3;

export interface BatchFallbackHandler {
  (message: any): void;
}

let fallbackHandler: BatchFallbackHandler | null = null;
const pendingMessages: any[] = [];
const readyBatches: any[][] = [];
let flushTimer: NodeJS.Timeout | null = null;
let activeBatchWorkers = 0;

export function registerBatchFallback(handler: BatchFallbackHandler) {
  fallbackHandler = handler;
}

export function canMicroBatchMessage(msg: any): boolean {
  if (!msg || msg.type !== "text") return false;
  if (msg.context?.id) return false;
  if (msg.referral) return false;
  if (parseFacebookReferral(msg)) return false;
  const body = msg.text?.body || "";
  if (looksLikeAttributedMessage(body)) return false;
  return true;
}

export function enqueueMicroBatchMessage(msg: any): boolean {
  if (!canMicroBatchMessage(msg)) return false;

  pendingMessages.push(msg);

  if (pendingMessages.length >= BATCH_MAX_SIZE) {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    const batch = pendingMessages.splice(0, BATCH_MAX_SIZE);
    readyBatches.push(batch);
    drainBatchWorkers();
  } else if (!flushTimer) {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      while (pendingMessages.length > 0) {
        readyBatches.push(pendingMessages.splice(0, BATCH_MAX_SIZE));
      }
      drainBatchWorkers();
    }, BATCH_FLUSH_DELAY_MS);
  }

  return true;
}

function drainBatchWorkers() {
  while (activeBatchWorkers < MAX_CONCURRENT_BATCHES && readyBatches.length > 0) {
    const batch = readyBatches.shift()!;
    activeBatchWorkers++;
    void processMessageBatch(batch)
      .catch((err) => {
        console.error("[BatchReceiveMessage Error - falling back to single]:", err?.message || err);
        if (fallbackHandler) {
          for (const msg of batch) {
            fallbackHandler(msg);
          }
        }
      })
      .finally(() => {
        activeBatchWorkers--;
        drainBatchWorkers();
      });
  }
}

async function processMessageBatch(rawMessages: any[]) {
  const now = new Date();

  type ParsedItem = {
    raw: any;
    waMessageId: string;
    phone: string | null;
    whatsappUserId: string | null;
    whatsappUsername: string | null;
    senderIdentifier: string;
    name: string | null;
    body: string;
    company: any;
  };

  const byCompany = new Map<string, { company: any; items: ParsedItem[] }>();
  const fallbackItems: any[] = [];

  for (const raw of rawMessages) {
    try {
      const identity = extractWhatsAppSenderIdentity(raw);
      const waMessageId = raw.id ? String(raw.id) : "";
      if (!waMessageId || !identity.phone) {
        fallbackItems.push(raw);
        continue;
      }

      const company = await resolveCompanyFromMetadata(raw.metadata);
      if (!company) {
        fallbackItems.push(raw);
        continue;
      }

      let group = byCompany.get(company.id);
      if (!group) {
        group = { company, items: [] };
        byCompany.set(company.id, group);
      }
      group.items.push({
        raw,
        waMessageId,
        phone: identity.phone,
        whatsappUserId: identity.whatsappUserId,
        whatsappUsername: identity.whatsappUsername,
        senderIdentifier: identity.senderIdentifier,
        name: raw.name ?? null,
        body: raw.text?.body ?? "",
        company,
      });
    } catch {
      fallbackItems.push(raw);
    }
  }

  for (const { company, items } of byCompany.values()) {
    // If company has active custom attribution rules or recent tracking link clicks,
    // route through single processor so attribution runs accurately.
    if (await companyHasActiveAttributionSignals(company.id).catch(() => false)) {
      for (const item of items) {
        fallbackItems.push(item.raw);
      }
      continue;
    }

    // Deduplicate within the same batch by waMessageId and phone
    const seenWaIds = new Set<string>();
    const seenPhones = new Set<string>();
    const uniqueItems: ParsedItem[] = [];

    for (const item of items) {
      if (seenWaIds.has(item.waMessageId)) continue;
      seenWaIds.add(item.waMessageId);

      // If two messages from the same phone arrive in the same 120ms batch,
      // process the first in bulk and route the second through single processor
      if (item.phone && seenPhones.has(item.phone)) {
        fallbackItems.push(item.raw);
        continue;
      }
      if (item.phone) seenPhones.add(item.phone);
      uniqueItems.push(item);
    }

    if (uniqueItems.length === 0) continue;

    const waIds = uniqueItems.map((i) => i.waMessageId);
    const phones = uniqueItems.map((i) => i.phone!).filter(Boolean);

    // Round-trip 1: Check existing messages & existing customers in 1 parallel DB call
    const [existingMessages, existingCustomers] = await Promise.all([
      prisma.message.findMany({
        where: { waMessageId: { in: waIds } },
        select: { waMessageId: true },
      }),
      prisma.customer.findMany({
        where: { companyId: company.id, phone: { in: phones } },
        select: { id: true, phone: true },
      }),
    ]);

    const existingWaSet = new Set(existingMessages.map((m) => m.waMessageId));
    const existingPhoneSet = new Set(existingCustomers.map((c) => c.phone));

    const brandNewItems: ParsedItem[] = [];
    for (const item of uniqueItems) {
      if (existingWaSet.has(item.waMessageId)) {
        continue; // Already processed
      }
      if (item.phone && existingPhoneSet.has(item.phone)) {
        // Returning customer: route to standard processor for sticky routing & existing chat update
        fallbackItems.push(item.raw);
        continue;
      }
      brandNewItems.push(item);
    }

    if (brandNewItems.length === 0) continue;

    // Resolve fallback chat owner once per company if managerId is missing
    let defaultChatOwnerId: string | null = company.managerId ?? null;
    if (!defaultChatOwnerId) {
      const fb = await prisma.user.findFirst({
        where: {
          companyId: company.id,
          role: { permissions: { has: Permissions.READ_WRITE_WHATSAPP } },
        },
        select: { id: true },
      });
      defaultChatOwnerId = fb?.id ?? null;
    }

    const customerRows: any[] = [];
    const chatRows: any[] = [];
    const dealRows: any[] = [];
    const requestRows: any[] = [];
    const messageRows: any[] = [];
    const assignmentRows: any[] = [];
    const socketEvents: Array<{
      companyId: string;
      customerId: string;
      customerName: string;
      chatId: string;
      requestId: string;
      deal: any;
      request: any;
      message: any;
      assignedTo: string | null;
      teamId: string | null;
      departmentId: string | null;
    }> = [];

    for (const item of brandNewItems) {
      const picked = await pickAgentAtomicallyForNewCustomer(company.id);
      const chatOwnerId = picked?.id || defaultChatOwnerId;
      if (!chatOwnerId) {
        fallbackItems.push(item.raw);
        continue;
      }

      const customerId = randomUUID();
      const chatId = randomUUID();
      const requestId = randomUUID();
      const messageId = randomUUID();
      const dealId = picked ? randomUUID() : null;

      const displayName =
        item.name?.trim() ||
        (item.whatsappUsername ? `@${item.whatsappUsername}` : "عميل جديد");

      customerRows.push({
        id: customerId,
        phone: item.phone,
        whatsappUserId: item.whatsappUserId,
        whatsappUsername: item.whatsappUsername,
        name: displayName,
        companyId: company.id,
      });

      chatRows.push({
        id: chatId,
        customerId,
        userId: chatOwnerId,
        assignedTo: picked?.id ?? null,
        assignedAt: picked ? now : null,
        isArchived: false,
        lastCustomerMessageAt: now,
        lastActiveAt: now,
      });

      let dealRow: any = null;
      if (picked && dealId) {
        dealRow = {
          id: dealId,
          title: `صفقة: ${displayName}`,
          customerId,
          companyId: company.id,
          assignedToId: picked.id,
          teamId: picked.teamId,
          status: "IN_PROGRESS",
        };
        dealRows.push(dealRow);
      }

      const reqRow = {
        id: requestId,
        companyId: company.id,
        customerId,
        dealId,
        chatId,
        teamId: picked?.teamId ?? null,
        assignedToId: picked?.id ?? null,
        status: picked ? "ASSIGNED" : "NEW",
        source: "WHATSAPP",
        isManualPool: false,
        assignedAt: picked ? now : null,
        activeKey: customerId,
        lastMessageAt: now,
      };
      requestRows.push(reqRow);

      if (picked) {
        assignmentRows.push({
          requestId,
          userId: picked.id,
          action: "AUTO_ASSIGNED",
        });
      }

      const msgRow = {
        id: messageId,
        chatId,
        from: item.senderIdentifier,
        to: picked?.email || company.manager?.email || "",
        content: item.body,
        direction: MessageDirection.INCOMING,
        senderType: SenderType.CUSTOMER,
        status: MessageStatus.DELIVERED,
        type: "text",
        waMessageId: item.waMessageId,
        requestId,
        isRead: false,
        createdAt: now,
        timestamp: now,
      };
      messageRows.push(msgRow);

      socketEvents.push({
        companyId: company.id,
        customerId,
        customerName: displayName,
        chatId,
        requestId,
        deal: dealRow,
        request: reqRow,
        message: msgRow,
        assignedTo: picked?.id ?? null,
        teamId: picked?.teamId ?? null,
        departmentId: picked?.departmentId ?? null,
      });
    }

    if (customerRows.length === 0) continue;

    // Round-trip 2: Bulk insert customers
    await prisma.customer.createMany({
      data: customerRows,
      skipDuplicates: true,
    });

    // Round-trip 3: Bulk insert chats & deals in parallel
    await Promise.all([
      prisma.chat.createMany({ data: chatRows, skipDuplicates: true }),
      dealRows.length > 0
        ? prisma.deal.createMany({ data: dealRows, skipDuplicates: true })
        : Promise.resolve(),
    ]);

    // Round-trip 4: Bulk insert requests
    await prisma.request.createMany({
      data: requestRows,
      skipDuplicates: true,
    });

    // Round-trip 5: Bulk insert messages & request assignments in parallel
    await Promise.all([
      prisma.message.createMany({ data: messageRows, skipDuplicates: true }),
      assignmentRows.length > 0
        ? prisma.requestAssignment.createMany({ data: assignmentRows })
        : Promise.resolve(),
    ]);

    // Emit real-time Socket.IO events (non-blocking, in-memory)
    const windowStatus = computeChatWindowStatus({ lastCustomerMessageAt: now });
    for (const ev of socketEvents) {
      const socketReq = {
        ...ev.request,
        deal: ev.deal,
        customer: { id: ev.customerId, name: ev.customerName, deals: ev.deal ? [ev.deal] : [] },
      };
      io.to(`company:${ev.companyId}`).emit("requestCreated", socketReq);

      if (ev.assignedTo) {
        const assignPayload = { request: socketReq, assignedToId: ev.assignedTo };
        io.to(`user:${ev.assignedTo}`).emit("requestAssigned", assignPayload);
        io.to(`company:${ev.companyId}`).emit("requestUpdated", assignPayload);

        const chatAssignedPayload = {
          chatId: ev.chatId,
          requestId: ev.requestId,
          assignedToId: ev.assignedTo,
          customerId: ev.customerId,
          teamId: ev.teamId,
          departmentId: ev.departmentId,
        };
        io.to(`user:${ev.assignedTo}`).emit("chatAssigned", chatAssignedPayload);
        io.to(`reviewers:user:${ev.assignedTo}`).emit("chatAssigned", chatAssignedPayload);
        if (ev.teamId) io.to(`team-leaders:${ev.teamId}`).emit("chatAssigned", chatAssignedPayload);
        if (ev.departmentId) io.to(`department-heads:${ev.departmentId}`).emit("chatAssigned", chatAssignedPayload);
        io.to(`company:${ev.companyId}`).emit("chatAssigned", chatAssignedPayload);
        io.to("admins").emit("chatAssigned", chatAssignedPayload);
        io.to("readonly").emit("chatAssigned", chatAssignedPayload);
      }

      const msgPayload = {
        ...ev.message,
        replyTo: null,
        unReadCount: 1,
        windowStatus,
        chatWindowStatus: windowStatus,
        lastCustomerMessageAt: now,
      };
      const windowPayload = {
        chatId: ev.chatId,
        windowStatus,
        lastCustomerMessageAt: now,
      };

      if (ev.assignedTo) {
        io.to(`user:${ev.assignedTo}`).emit("newMessage", msgPayload);
        io.to(`user:${ev.assignedTo}`).emit("chatWindowStatusUpdated", windowPayload);
        io.to(`reviewers:user:${ev.assignedTo}`).emit("newMessage", msgPayload);
        io.to(`reviewers:user:${ev.assignedTo}`).emit("chatWindowStatusUpdated", windowPayload);
      }
      void notifyCustomerMessagePush({
        companyId: ev.companyId,
        assignedTo: ev.assignedTo,
        teamId: ev.teamId,
        departmentId: ev.departmentId,
        chatId: ev.chatId,
        messageId: ev.message?.id,
        customerName: ev.customerName,
        from: ev.message.from,
        content: ev.message.content,
        caption: ev.message.caption,
        type: ev.message.type,
        filesURL: (ev.message as { filesURL?: string[] | null }).filesURL ?? null,
      });
      if (ev.teamId) {
        io.to(`team-leaders:${ev.teamId}`).emit("newMessage", msgPayload);
        io.to(`team-leaders:${ev.teamId}`).emit("chatWindowStatusUpdated", windowPayload);
      }
      if (ev.departmentId) {
        io.to(`department-heads:${ev.departmentId}`).emit("newMessage", msgPayload);
        io.to(`department-heads:${ev.departmentId}`).emit("chatWindowStatusUpdated", windowPayload);
      }
      io.to([`company-admins:${ev.companyId}`, `official-chats:${ev.companyId}`]).emit("newMessage", msgPayload);
      io.to([`company-admins:${ev.companyId}`, `official-chats:${ev.companyId}`]).emit("chatWindowStatusUpdated", windowPayload);
      io.to("admins").emit("newMessage", msgPayload);
      io.to("admins").emit("chatWindowStatusUpdated", windowPayload);
      io.to("readonly").emit("newMessage", msgPayload);
      io.to("readonly").emit("chatWindowStatusUpdated", windowPayload);

      if (company.welcomeMessageEnabled) {
        void sendWelcomeMessageIfEnabled({
          company,
          chat: { id: ev.chatId, channel: "WHATSAPP", assignedTo: ev.assignedTo },
          customer: {
            id: ev.customerId,
            phone: ev.message.from,
            whatsappUserId: null,
          },
          requestId: ev.requestId,
        }).catch(() => {});
      }
    }
  }

  // Route any returning customers or non-batchable messages to standard single processor
  if (fallbackHandler && fallbackItems.length > 0) {
    for (const raw of fallbackItems) {
      fallbackHandler(raw);
    }
  }
}
