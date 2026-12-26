import { createHmac, timingSafeEqual } from 'node:crypto';
import express, { type Request } from 'express'
import { prisma } from '../../lib/prisma.js';
import { validate } from '../../middlewares/validate.js';
import { webhookVerifySchema } from './webhook.schema.js';
import env from '../../env.js';
import { AppError } from '../../utils/appError.js';
import { handleIncomingMsg, handleStatuses } from './webhook.services.js';
import { protect } from '../../middlewares/protectRoutes.js';
import { addIncomingMessageJob, addStatusUpdateJob } from '../../jobs/message.jobs.js';
import { connection as redisConnection } from '../../lib/redis.js';
import { receiveMessageProcessor } from '../../workers/processors/receiveMessage.js';
import { notifyCustomerMessagePush } from '../../services/fcm.service.js';
import { statusUpdateProcessor } from '../../workers/processors/statusUpdate.js';
import { emitToChatRooms } from '../../utils/chatSocket.js';
import { mapMetaTemplateStatus } from '../../utils/whatsappTemplate.js';
import {
  enqueueMicroBatchMessage,
  registerBatchFallback,
} from '../../workers/processors/batchReceiveMessage.js';
import { io } from '../../socket.js';
import instagramWebhookRoutes from './instagram.routes.js';
const router = express.Router()

// Bounded in-process queue fallback (used automatically if Redis/BullMQ is unavailable)
const IN_PROCESS_CONCURRENCY = 4;
const inProcessQueue: Array<{ message: any; name: string | null; metadata: any; attempt: number }> = [];
let activeInProcessWorkers = 0;

async function processFallbackItem(item: { message: any; name: string | null; metadata: any; attempt: number }) {
  try {
    const result = await receiveMessageProcessor(item.message);
    if (result && result.type === 'NEW_MESSAGE_INCOMING') {
      const { companyId, teamId, departmentId, chatId, assignedTo, customerName, message, unReadCount, windowStatus, lastCustomerMessageAt } =
        result.payload as any;
      const payload = { ...message, unReadCount, windowStatus, chatWindowStatus: windowStatus, lastCustomerMessageAt };
      const windowPayload = { chatId, windowStatus, lastCustomerMessageAt };
      if (assignedTo) {
        io.to(`user:${assignedTo}`).emit('newMessage', payload);
        io.to(`user:${assignedTo}`).emit('chatWindowStatusUpdated', windowPayload);
        io.to(`reviewers:user:${assignedTo}`).emit('newMessage', payload);
        io.to(`reviewers:user:${assignedTo}`).emit('chatWindowStatusUpdated', windowPayload);
      }
      if (teamId) {
        io.to(`team-leaders:${teamId}`).emit('newMessage', payload);
        io.to(`team-leaders:${teamId}`).emit('chatWindowStatusUpdated', windowPayload);
      }
      if (departmentId) {
        io.to(`department-heads:${departmentId}`).emit('newMessage', payload);
        io.to(`department-heads:${departmentId}`).emit('chatWindowStatusUpdated', windowPayload);
      }
      if (companyId) {
        io.to([`company-admins:${companyId}`, `official-chats:${companyId}`]).emit('newMessage', payload);
        io.to([`company-admins:${companyId}`, `official-chats:${companyId}`]).emit('chatWindowStatusUpdated', windowPayload);
      }
      io.to('admins').emit('newMessage', payload);
      io.to('admins').emit('chatWindowStatusUpdated', windowPayload);
      io.to('readonly').emit('newMessage', payload);
      io.to('readonly').emit('chatWindowStatusUpdated', windowPayload);

      void notifyCustomerMessagePush({
        companyId,
        assignedTo,
        teamId: teamId ?? null,
        departmentId: departmentId ?? null,
        chatId,
        messageId: message?.id,
        customerName: customerName ?? null,
        from: message?.from,
        content: message?.content,
        caption: message?.caption,
        type: message?.type,
        filesURL: (message as { filesURL?: string[] | null } | null | undefined)?.filesURL ?? null,
      });
    }
  } catch (err: any) {
    if (item.attempt < 4) {
      const delayMs = 500 * Math.pow(2, item.attempt);
      setTimeout(() => {
        inProcessQueue.push({ ...item, attempt: item.attempt + 1 });
        drainInProcessQueue();
      }, delayMs);
    } else {
      console.error('[Webhook Fallback Processing Failed after retries]:', err?.message || err);
    }
  }
}

function drainInProcessQueue() {
  while (activeInProcessWorkers < IN_PROCESS_CONCURRENCY && inProcessQueue.length > 0) {
    const nextItem = inProcessQueue.shift()!;
    activeInProcessWorkers++;
    void processFallbackItem(nextItem).finally(() => {
      activeInProcessWorkers--;
      drainInProcessQueue();
    });
  }
}

// ioredis keeps commands in its offline queue forever when Redis drops mid-request; never
// let that hold Meta's webhook open (Meta would time out and redeliver). Duplicates are
// harmless: the receive processor de-duplicates by waMessageId.
const ENQUEUE_TIMEOUT_MS = 5_000;
function withEnqueueTimeout<T>(p: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Queue enqueue timed out")), ENQUEUE_TIMEOUT_MS);
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

async function enqueueSingleMessage(item: { message: any; name: string | null; metadata: any }): Promise<void> {
  if (process.env.NODE_ENV === 'test' || redisConnection.status === 'ready') {
    try {
      await withEnqueueTimeout(addIncomingMessageJob(item.message));
      return;
    } catch (queueErr) {
      console.error('[Webhook Queue Enqueue Error - using bounded fallback]:', queueErr);
    }
  }
  inProcessQueue.push({ ...item, attempt: 1 });
  drainInProcessQueue();
}

registerBatchFallback((msg) => {
  void enqueueSingleMessage({ message: msg, name: msg?.name ?? null, metadata: msg?.metadata ?? null });
});

async function enqueueIncomingMessage(item: { message: any; name: string | null; metadata: any }): Promise<void> {
  // Always persist directly to Redis BullMQ (or in-process fallback) before acknowledging Meta
  // so plain text messages are never lost in an in-memory micro-batch window on restart/deploy.
  await enqueueSingleMessage(item);
}

async function processStatusFallback(statusItem: any, attempt = 1): Promise<void> {
  try {
    const result = await statusUpdateProcessor(statusItem);
    if (result?.payload?.updates?.length) {
      for (const item of result.payload.updates) {
        emitToChatRooms(
          'messageStatusUpdate',
          {
            chatId: item.chatId,
            messageId: item.messageId,
            waMessageId: item.waMessageId,
            status: item.status,
          },
          result.payload.rooms,
        );
      }
    }
  } catch (err: any) {
    if (attempt < 5) {
      const delayMs = 1000 * Math.pow(2, attempt - 1);
      const timer = setTimeout(() => {
        void processStatusFallback(statusItem, attempt + 1);
      }, delayMs);
      timer.unref();
    } else {
      console.error('[Webhook Status Fallback Failed after retries]:', err?.message || err);
    }
  }
}

async function enqueueStatusUpdate(statusItem: any): Promise<void> {
  if (process.env.NODE_ENV === 'test' || redisConnection.status === 'ready') {
    try {
      await withEnqueueTimeout(addStatusUpdateJob(statusItem));
      return;
    } catch (queueErr) {
      console.error('[Webhook Status Queue Enqueue Error - using fallback]:', queueErr);
    }
  }
  void processStatusFallback(statusItem);
}

router.use('/instagram', instagramWebhookRoutes);

// GET /webhook
// verification handshake
router.get('/', validate({ query: webhookVerifySchema }), (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode && token && mode === 'subscribe' && token === env.VERIFY_TOKEN_WEBHOOK) {
    console.log("Webhook verified successfully ");
    res.status(200).send(challenge);
  } else {
    res.sendStatus(403);
  }
});

// POST /webhook
// When a user sends a WhatsApp message to your business number:
// Meta calls your /webhook endpoint.
// It sends you a payload with the message details.
let warnedMissingWebhookSecret = false;

async function verifyWhatsAppWebhookSignature(req: Request, entry: any[]): Promise<boolean> {
  const phoneNumberIds = new Set<string>();
  const wabaIds = new Set<string>();
  for (const item of entry) {
    if (typeof item?.id === 'string' && item.id) wabaIds.add(item.id);
    for (const change of item?.changes || []) {
      const pid = change?.value?.metadata?.phone_number_id;
      if (typeof pid === 'string' && pid) phoneNumberIds.add(pid);
    }
  }

  const envSecret = env.META_APP_SECRET?.trim() || null;

  // Every company the payload names must accept the signature: the payload chooses which
  // companies it touches, so it must never choose which secret verifies it.
  let companies: Array<{ metaAppSecret: string | null }> = [];
  if (phoneNumberIds.size > 0 || wabaIds.size > 0) {
    companies = await prisma.company.findMany({
      where: {
        OR: [
          ...(phoneNumberIds.size > 0 ? [{ phoneNumberId: { in: Array.from(phoneNumberIds) } }] : []),
          ...(wabaIds.size > 0 ? [{ whatsappBusinessAccountId: { in: Array.from(wabaIds) } }] : []),
        ],
      },
      select: { metaAppSecret: true },
    });
  }

  const secrets = new Set<string>();
  if (companies.length === 0) {
    if (envSecret) secrets.add(envSecret);
  } else {
    for (const company of companies) {
      const secret = company.metaAppSecret?.trim() || envSecret;
      if (secret) secrets.add(secret);
    }
  }

  if (secrets.size === 0) {
    if (env.NODE_ENV === 'production' && !warnedMissingWebhookSecret) {
      warnedMissingWebhookSecret = true;
      console.warn('[WhatsApp Webhook] META_APP_SECRET / company.metaAppSecret not configured; skipping signature check.');
    }
    return true;
  }

  const signature = req.get('x-hub-signature-256');
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
  if (!signature?.startsWith('sha256=') || !rawBody) {
    return false;
  }

  const received = Buffer.from(signature.slice('sha256='.length), 'hex');
  const isValid = Array.from(secrets).every((secret) => {
    const expected = createHmac('sha256', secret).update(rawBody).digest();
    return received.length === expected.length && timingSafeEqual(received, expected);
  });
  if (!isValid) {
    console.warn('[WhatsApp Webhook] Signature verification failed (401)', {
      phoneNumberIds: Array.from(phoneNumberIds),
      wabaIds: Array.from(wabaIds),
    });
  }
  return isValid;
}

router.post('/', async (req, res, next) => {
  try {
    const { entry } = req.body || {};

    if (!entry || entry.length === 0) {
      console.log('Invalid request to webhook: missing entry')
      return next(new AppError('طلب غير صالح من webhook من META: بيانات مفقودة', 400));
    }

    const isValidSig = await verifyWhatsAppWebhookSignature(req, entry);
    if (!isValidSig) {
      return res.sendStatus(401);
    }

    const changes = entry[0]?.changes;
    if (!changes || changes.length === 0) {
      console.log('Invalid request to webhook: missing changes')
      return next(new AppError('طلب غير صالح من webhook من META: تغييرات مفقودة', 400));
    }

    const value = changes[0]?.value;
    if (!value) {
      console.log('Invalid request to webhook: missing value')
      return next(new AppError('طلب غير صالح من webhook من META: قيمة مفقودة', 400));
    }

    const allStatuses: any[] = [];
    const templateUpdates: Array<{ item: any; wabaId: string | null }> = [];
    const allMessages: Array<{ message: any; name: string | null; metadata: any; contact: any }> = [];

    for (const entryItem of entry) {
      const entryWabaId = entryItem?.id ? String(entryItem.id) : null;
      for (const change of entryItem?.changes || []) {
        const changeValue = change?.value;
        if (!changeValue) continue;
        const contacts: any[] = Array.isArray(changeValue?.contacts) ? changeValue.contacts : [];
        const changeMetadata = changeValue?.metadata ?? null;

        if (Array.isArray(changeValue.statuses)) {
          allStatuses.push(...changeValue.statuses);
        }
        if (change?.field === 'message_template_status_update' || Array.isArray(changeValue.message_template_status_update)) {
          const updates = Array.isArray(changeValue.message_template_status_update)
            ? changeValue.message_template_status_update
            : [changeValue];
          for (const upd of updates) {
            templateUpdates.push({ item: upd, wabaId: entryWabaId });
          }
        }
        if (Array.isArray(changeValue.messages)) {
          for (const msg of changeValue.messages) {
            const matchedContact =
              contacts.find(
                (c) =>
                  (msg?.from_user_id && c?.user_id === msg.from_user_id) ||
                  (msg?.from && c?.wa_id === msg.from),
              ) ?? contacts[0] ?? null;
            const contactName = matchedContact?.profile?.name ?? null;
            allMessages.push({
              message: msg,
              name: contactName,
              metadata: changeMetadata,
              contact: matchedContact,
            });
          }
        }
      }
    }

    for (const statusItem of allStatuses) {
      await enqueueStatusUpdate(statusItem);
    }
    if (templateUpdates.length) {
      const { prisma } = await import('../../lib/prisma.js');
      for (const { item, wabaId } of templateUpdates) {
        const rawMetaTemplateId = item.message_template_id ?? item.id;
        const metaTemplateId =
          rawMetaTemplateId !== undefined && rawMetaTemplateId !== null && String(rawMetaTemplateId).trim() !== ''
            ? String(rawMetaTemplateId).trim()
            : null;
        const templateName =
          typeof item.message_template_name === 'string' && item.message_template_name.trim()
            ? item.message_template_name.trim()
            : null;
        const templateLanguage =
          typeof item.message_template_language === 'string' && item.message_template_language.trim()
            ? item.message_template_language.trim()
            : null;
        const event = String(item.event ?? item.status ?? '').toUpperCase();
        const status = mapMetaTemplateStatus(event);
        if (!status || (!metaTemplateId && !templateName)) {
          console.warn('[WhatsApp Webhook] Skipping template status update (missing id/name or unsupported event)', {
            metaTemplateId,
            templateName,
            event,
          });
          continue;
        }

        const updateData: Record<string, any> = {
          status: status as any,
          rejectedReason: status === 'REJECTED' ? (item.reason ?? item.rejected_reason ?? null) : null,
        };

        let updatedCount = 0;
        if (metaTemplateId) {
          const result = await prisma.whatsAppTemplate.updateMany({
            where: { metaTemplateId },
            data: updateData,
          });
          updatedCount = result?.count ?? 0;
        }

        // Names repeat across companies and languages, so the fallback needs all three to match.
        if (updatedCount === 0 && templateName && templateLanguage && wabaId) {
          const companies = await prisma.company.findMany({
            where: { whatsappBusinessAccountId: wabaId },
            select: { id: true },
          });
          if (companies.length > 0) {
            const fallbackResult = await prisma.whatsAppTemplate.updateMany({
              where: {
                name: templateName,
                language: templateLanguage,
                companyId: { in: companies.map((company) => company.id) },
              },
              data: {
                ...updateData,
                ...(metaTemplateId ? { metaTemplateId } : {}),
              },
            });
            updatedCount = fallbackResult?.count ?? 0;
          }
        }

        console.log('[WhatsApp Webhook] Template status update processed', {
          wabaId,
          metaTemplateId,
          templateName,
          templateLanguage,
          status,
          updatedCount,
        });
      }
    }
    if (allMessages.length > 0) {
      for (const item of allMessages) {
        item.message.name = item.name;
        item.message.metadata = item.metadata;
        const bsuid = item.message.from_user_id || item.contact?.user_id || null;
        if (bsuid) {
          item.message.whatsappUserId = bsuid;
        }
        if (item.contact?.profile?.username) {
          item.message.whatsappUsername = item.contact.profile.username;
        }
        if (item.contact?.wa_id && !item.message.contactWaId) {
          item.message.contactWaId = item.contact.wa_id;
        }
        console.log('[WhatsApp Webhook] Incoming message received', {
          wamid: item.message.id,
          from: item.message.from || bsuid,
          type: item.message.type,
          phoneNumberId: item.metadata?.phone_number_id ?? null,
        });
      }

      // Durably enqueue all messages into Redis BEFORE acknowledging Meta with 200
      await Promise.allSettled(allMessages.map((item) => enqueueIncomingMessage(item)));

      return res.sendStatus(200);
    }

    return res.sendStatus(200);
  } catch (err: any) {
    console.error("[Webhook POST Error]", err?.message || err);
    return res.sendStatus(200);
  }
});

export default router;
