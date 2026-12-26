import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  proto,
  type AnyMessageContent,
  type WAMessage,
  type WASocket,
} from "@whiskeysockets/baileys";
import axios from "axios";
import { Boom } from "@hapi/boom";
import pino from "pino";
import QRCode from "qrcode";
import {
  MessageDirection,
  MessageStatus,
  SenderType,
} from "../../../generated/prisma/index.js";
import { prisma } from "../../lib/prisma.js";
import { uploadToS3 } from "../../utils/s3.js";
import { notifyCustomerMessagePush } from "../fcm.service.js";
import { usePostgresAuthState } from "../supplierWhatsapp/authState.js";
import { WELCOME_GAP_MS, buildWelcomeText, findLinkedNumberForUser } from "./welcome.js";
import {
  publishSupplierWaEvent,
  type CompanyNumberChatTargets,
} from "../supplierWhatsapp/redisBridge.js";

const logger = pino({ level: process.env.BAILEYS_LOG_LEVEL || "warn" });

const MEDIA_TYPES = new Set(["image", "video", "audio", "document", "sticker"]);
const STATUS_RANK: Record<string, number> = {
  FAILED: 0,
  PENDING: 1,
  SENT: 2,
  DELIVERED: 3,
  READ: 4,
};

interface ActiveNumberSession {
  sessionId: string;
  companyId: string;
  sock: WASocket;
  flushNow: () => Promise<void>;
  clearState: () => Promise<void>;
  isDisconnecting?: boolean;
  reconnectTimer?: NodeJS.Timeout;
  reconnectAttempts: number;
}

export interface NumberSendFile {
  originalname: string;
  mimetype: string;
  /** base64 */
  buffer: string;
}

export interface NumberSendMessageInput {
  chatId: string;
  user: { id: string; name?: string | null; email?: string | null };
  type?: string;
  content?: string;
  caption?: string;
  files?: NumberSendFile[];
  replyToMessageId?: string;
}

export interface NumberMarkReadInput {
  keys: Array<{ remoteJid: string; id: string }>;
}

export function numberStatusRoom(companyId: string): string {
  return `company-admins:${companyId}`;
}

// QR codes and pairing codes link a device to the company's WhatsApp number,
// so they only go to people who may manage the company numbers.
export function numberQrRoom(companyId: string): string {
  return `company-wa-numbers-admins:${companyId}`;
}

function extractPhoneFromJid(jid: string | null | undefined): string | null {
  if (!jid || !jid.endsWith("@s.whatsapp.net")) return null;
  const digits = jidNormalizedUser(jid).split("@")[0]?.replace(/\D/g, "") ?? "";
  return digits.length >= 7 ? digits : null;
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function isIgnoredJid(jid: string): boolean {
  return (
    jid.endsWith("@g.us") ||
    jid.endsWith("@broadcast") ||
    jid.endsWith("@newsletter") ||
    jid === "status@broadcast"
  );
}

function mapWaAckToStatus(ack: number | null | undefined): MessageStatus | null {
  switch (ack) {
    case 0:
      return MessageStatus.FAILED;
    case 1:
      return MessageStatus.PENDING;
    case 2:
      return MessageStatus.SENT;
    case 3:
      return MessageStatus.DELIVERED;
    case 4:
    case 5:
      return MessageStatus.READ;
    default:
      return null;
  }
}

function toDate(ts: unknown): Date {
  if (typeof ts === "number") return new Date(ts * 1000);
  if (ts && typeof (ts as any).toNumber === "function") {
    return new Date((ts as any).toNumber() * 1000);
  }
  if (ts && typeof (ts as any).low === "number") {
    return new Date((ts as any).low * 1000);
  }
  return new Date();
}

function unwrapMessageContent(msg: WAMessage): proto.IMessage | null {
  let content = msg.message;
  if (!content) return null;
  if (content.ephemeralMessage?.message) content = content.ephemeralMessage.message;
  if (content.viewOnceMessage?.message) content = content.viewOnceMessage.message;
  if (content.viewOnceMessageV2?.message) content = content.viewOnceMessageV2.message;
  if (content.documentWithCaptionMessage?.message) {
    content = content.documentWithCaptionMessage.message;
  }
  return content;
}

interface ParsedContent {
  type: string;
  text: string | null;
  caption: string | null;
  mimetype: string | null;
  fileName: string | null;
}

export function parseWaContent(content: proto.IMessage): ParsedContent | null {
  if (content.conversation) {
    return { type: "text", text: content.conversation, caption: null, mimetype: null, fileName: null };
  }
  if (content.extendedTextMessage?.text) {
    return {
      type: "text",
      text: content.extendedTextMessage.text,
      caption: null,
      mimetype: null,
      fileName: null,
    };
  }
  if (content.imageMessage) {
    return {
      type: "image",
      text: null,
      caption: content.imageMessage.caption ?? null,
      mimetype: content.imageMessage.mimetype ?? "image/jpeg",
      fileName: null,
    };
  }
  if (content.videoMessage) {
    return {
      type: "video",
      text: null,
      caption: content.videoMessage.caption ?? null,
      mimetype: content.videoMessage.mimetype ?? "video/mp4",
      fileName: null,
    };
  }
  if (content.audioMessage) {
    return {
      type: "audio",
      text: null,
      caption: null,
      mimetype: content.audioMessage.mimetype ?? "audio/ogg",
      fileName: null,
    };
  }
  if (content.documentMessage) {
    return {
      type: "document",
      text: null,
      caption: content.documentMessage.caption ?? null,
      mimetype: content.documentMessage.mimetype ?? "application/octet-stream",
      fileName: content.documentMessage.fileName ?? null,
    };
  }
  if (content.stickerMessage) {
    return {
      type: "sticker",
      text: null,
      caption: null,
      mimetype: content.stickerMessage.mimetype ?? "image/webp",
      fileName: null,
    };
  }
  if (content.locationMessage) {
    const { degreesLatitude, degreesLongitude } = content.locationMessage;
    return {
      type: "location",
      text: JSON.stringify(`${degreesLatitude},${degreesLongitude}`),
      caption: null,
      mimetype: null,
      fileName: null,
    };
  }
  return null;
}

function inferTypeFromMime(mime: string): string {
  if (mime === "image/webp") return "sticker";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return "document";
}

function buildOutgoingContent(
  type: string,
  file: { buffer: Buffer; mimetype: string; fileName: string } | null,
  text: string | undefined,
  caption: string | undefined,
): AnyMessageContent {
  if (!file) {
    return { text: text ?? "" };
  }
  switch (type) {
    case "image":
      return { image: file.buffer, mimetype: file.mimetype, ...(caption ? { caption } : {}) };
    case "video":
      return { video: file.buffer, mimetype: file.mimetype, ...(caption ? { caption } : {}) };
    case "audio":
      return { audio: file.buffer, mimetype: file.mimetype, ptt: file.mimetype.includes("ogg") };
    case "sticker":
      return { sticker: file.buffer };
    default:
      return {
        document: file.buffer,
        mimetype: file.mimetype,
        fileName: file.fileName,
        ...(caption ? { caption } : {}),
      };
  }
}

/**
 * Extra QR-linked company numbers. Employees use them to keep talking to customers that
 * first reached the company's official number; each message lands in the customer's chat
 * (shown on the company-numbers screen) and follows the chat's assignee. Messages from
 * people who are not already customers with a chat are ignored: leads only come through
 * the official number.
 */
export class CompanyWaNumberSessionManager {
  /** Per number: messages go out in the order they were saved, across jobs. */
  private sendChains = new Map<string, Promise<unknown>>();
  private welcomeRunning = new Set<string>();
  private welcomeRerun = new Set<string>();
  private welcomeLastSentAt = new Map<string, number>();
  private sessions = new Map<string, ActiveNumberSession>();
  private cachedWaVersion: [number, number, number] | null = null;

  private async getWaVersion(): Promise<[number, number, number] | undefined> {
    if (this.cachedWaVersion) return this.cachedWaVersion;
    try {
      const { version } = await fetchLatestBaileysVersion();
      this.cachedWaVersion = version as [number, number, number];
      return this.cachedWaVersion;
    } catch {
      return undefined;
    }
  }

  private async publishStatus(
    companyId: string,
    sessionId: string,
    status: string,
    extra?: { phoneNumber?: string | null; lastError?: string | null; connectedAt?: string | null },
  ) {
    await publishSupplierWaEvent({
      event: "companyNumber:status",
      room: numberStatusRoom(companyId),
      companyId,
      payload: { companyId, sessionId, status, ...extra },
    });
  }

  private async publishChatEvent(
    companyId: string,
    socketEvent:
      | "companyNumber:newMessage"
      | "companyNumber:messageStatusUpdate"
      | "companyNumber:messageEdited"
      | "companyNumber:messageDeleted",
    targets: CompanyNumberChatTargets,
    data: Record<string, unknown>,
  ) {
    await publishSupplierWaEvent({
      event: "companyNumber:chatEvent",
      room: numberStatusRoom(companyId),
      companyId,
      payload: { socketEvent, targets, data },
    });
  }

  public async restoreAllSessions(): Promise<void> {
    const rows = await prisma.companyWaNumber.findMany({
      where: { isActive: true, status: { in: ["CONNECTED", "CONNECTING"] } },
      select: { id: true, label: true },
    });
    console.log(`[companyWaNumber] Restoring ${rows.length} active session(s)...`);
    for (const row of rows) {
      try {
        await this.connectSession(row.id);
      } catch (err) {
        console.error(`[companyWaNumber] Failed to restore session ${row.id} (${row.label}):`, err);
      }
    }
  }

  private scheduleReconnect(session: ActiveNumberSession) {
    const attempt = session.reconnectAttempts + 1;
    session.reconnectAttempts = attempt;
    const delayMs = Math.min(30_000, 2000 * Math.pow(2, Math.min(attempt - 1, 4)));
    console.log(`[companyWaNumber] Reconnecting session ${session.sessionId} in ${delayMs}ms (attempt ${attempt})`);
    session.reconnectTimer = setTimeout(() => {
      void this.connectSession(session.sessionId).catch((err) => {
        console.error(`[companyWaNumber] Reconnect failed for session ${session.sessionId}:`, err);
      });
    }, delayMs);
  }

  public async connectSession(
    sessionId: string,
    options?: { pairingPhone?: string; fresh?: boolean },
  ): Promise<{ sessionId: string; status: string; pairingCode?: string; qr?: string; qrDataUrl?: string }> {
    const dbSession = await prisma.companyWaNumber.findUnique({
      where: { id: sessionId },
      select: { id: true, companyId: true, status: true },
    });
    if (!dbSession) {
      throw new Error("رقم الشركة غير موجود");
    }
    const { companyId } = dbSession;

    const existing = this.sessions.get(sessionId);
    if (existing) {
      if (existing.reconnectTimer) clearTimeout(existing.reconnectTimer);
      existing.isDisconnecting = true;
      try {
        existing.sock.end(undefined);
      } catch {
        // ignore close errors
      }
      this.sessions.delete(sessionId);
    }

    let authHandle = await usePostgresAuthState(sessionId, "companyNumber");
    if (options?.fresh && (!authHandle.state.creds.registered || dbSession.status !== "CONNECTED")) {
      await authHandle.clearState();
      authHandle = await usePostgresAuthState(sessionId, "companyNumber");
    }
    const { state, saveCreds, flushNow, clearState } = authHandle;

    await prisma.companyWaNumber.update({
      where: { id: sessionId },
      data: { status: "CONNECTING", lastError: null, isActive: true },
    });
    await this.publishStatus(companyId, sessionId, "CONNECTING", { lastError: null });

    const version = await this.getWaVersion();
    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger as any),
      },
      logger: logger as any,
      printQRInTerminal: false,
      browser: Browsers.ubuntu("Chrome"),
      getMessage: async (key) => {
        if (!key.id) return undefined;
        const row = await prisma.message.findUnique({
          where: { waMessageId: key.id },
          select: { content: true, type: true },
        });
        if (row?.content && row.type === "text") {
          return proto.Message.fromObject({ conversation: row.content });
        }
        return undefined;
      },
      // Old chats on the phone are pulled once, when the number is linked (see importHistory).
      syncFullHistory: true,
      shouldSyncHistoryMessage: () => true,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
    });

    const record: ActiveNumberSession = {
      sessionId,
      companyId,
      sock,
      flushNow,
      clearState,
      reconnectAttempts: options?.fresh ? 0 : (existing?.reconnectAttempts ?? 0),
    };
    this.sessions.set(sessionId, record);

    sock.ev.on("creds.update", saveCreds);

    type InitialResult = { sessionId: string; status: string; pairingCode?: string; qr?: string; qrDataUrl?: string };
    let resolveInitial: ((val: InitialResult) => void) | null = null;
    const initialReady = new Promise<InitialResult>((resolve) => {
      resolveInitial = resolve;
      setTimeout(() => finishInitial({ sessionId, status: "CONNECTING" }), 15_000);
    });
    const finishInitial = (val: InitialResult) => {
      if (!resolveInitial) return;
      const fn = resolveInitial;
      resolveInitial = null;
      fn(val);
    };

    let pairingRequested = false;

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        if (options?.pairingPhone && !pairingRequested && !sock.authState.creds.registered) {
          pairingRequested = true;
          try {
            const pairingCode = await sock.requestPairingCode(options.pairingPhone.replace(/\D/g, ""));
            await prisma.companyWaNumber.update({
              where: { id: sessionId },
              data: { status: "QR_READY", lastError: null },
            });
            await publishSupplierWaEvent({
              event: "companyNumber:qr",
              room: numberQrRoom(companyId),
              companyId,
              payload: { companyId, sessionId, pairingCode },
            });
            await this.publishStatus(companyId, sessionId, "QR_READY", { lastError: null });
            finishInitial({ sessionId, status: "QR_READY", pairingCode });
            return;
          } catch (err: any) {
            console.error(`[companyWaNumber] Pairing code error for session ${sessionId}:`, err?.message || err);
          }
        }

        let qrDataUrl: string | undefined;
        try {
          qrDataUrl = await QRCode.toDataURL(qr);
        } catch {
          // ignore
        }
        await prisma.companyWaNumber.update({
          where: { id: sessionId },
          data: { status: "QR_READY", lastError: null },
        });
        await publishSupplierWaEvent({
          event: "companyNumber:qr",
          room: numberQrRoom(companyId),
          companyId,
          payload: { companyId, sessionId, qr, ...(qrDataUrl ? { qrDataUrl } : {}) },
        });
        await this.publishStatus(companyId, sessionId, "QR_READY", { lastError: null });
        finishInitial({ sessionId, status: "QR_READY", qr, ...(qrDataUrl ? { qrDataUrl } : {}) });
      }

      if (connection === "open") {
        record.reconnectAttempts = 0;
        const meJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;
        const mePhone = extractPhoneFromJid(meJid);
        const now = new Date();
        await prisma.companyWaNumber.update({
          where: { id: sessionId },
          data: { status: "CONNECTED", jid: meJid, phoneNumber: mePhone, connectedAt: now, lastError: null },
        });
        await this.publishStatus(companyId, sessionId, "CONNECTED", {
          phoneNumber: mePhone,
          connectedAt: now.toISOString(),
          lastError: null,
        });
        finishInitial({ sessionId, status: "CONNECTED" });
        // Welcomes queued while the number was offline go out now.
        this.triggerWelcomes(sessionId);
      }

      if (connection === "close") {
        if (record.isDisconnecting) return;
        const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
        const reasonMsg =
          (lastDisconnect?.error as Error)?.message || `Connection closed (${statusCode ?? "unknown"})`;
        const isLoggedOut =
          statusCode === DisconnectReason.loggedOut ||
          statusCode === DisconnectReason.badSession ||
          statusCode === 401;

        if (isLoggedOut) {
          console.warn(`[companyWaNumber] Session ${sessionId} logged out. Clearing auth.`);
          record.isDisconnecting = true;
          this.sessions.delete(sessionId);
          await clearState();
          await prisma.companyWaNumber
            .update({
              where: { id: sessionId },
              data: { status: "DISCONNECTED", phoneNumber: null, jid: null, lastError: reasonMsg },
            })
            .catch(() => {});
          await this.publishStatus(companyId, sessionId, "DISCONNECTED", {
            phoneNumber: null,
            lastError: reasonMsg,
          });
          finishInitial({ sessionId, status: "DISCONNECTED" });
          return;
        }

        // Another worker (e.g. production) took over this connection: let it keep it.
        if (statusCode === DisconnectReason.connectionReplaced && process.env.NODE_ENV !== "production") {
          console.warn(`[companyWaNumber] Session ${sessionId} replaced by another worker (440). Not reconnecting.`);
          record.isDisconnecting = true;
          this.sessions.delete(sessionId);
          return;
        }

        await prisma.companyWaNumber
          .update({ where: { id: sessionId }, data: { status: "CONNECTING", lastError: reasonMsg } })
          .catch(() => {});
        await this.publishStatus(companyId, sessionId, "CONNECTING", { lastError: reasonMsg });
        this.scheduleReconnect(record);
      }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify" && type !== "append") return;
      for (const msg of messages) {
        try {
          await this.handleMessage(record, msg);
        } catch (err) {
          console.error(`[companyWaNumber] Failed to handle message on session ${sessionId}:`, err);
        }
      }
    });

    sock.ev.on("messaging-history.set", async ({ messages, contacts }) => {
      try {
        await this.importHistory(record, messages, contacts as any);
      } catch (err) {
        console.error(`[companyWaNumber] History import failed on session ${sessionId}:`, err);
      }
    });

    sock.ev.on("messages.update", async (updates) => {
      for (const { key, update } of updates) {
        try {
          if (!key.id || !key.fromMe) continue;
          const status = mapWaAckToStatus(update.status as number | undefined);
          if (!status) continue;
          await this.applyStatus(record, key.id, status);
        } catch (err) {
          console.error(`[companyWaNumber] Failed to update message status on session ${sessionId}:`, err);
        }
      }
    });

    return initialReady;
  }

  public async disconnectSession(sessionId: string): Promise<{ sessionId: string; status: "DISCONNECTED" }> {
    const dbSession = await prisma.companyWaNumber.findUnique({
      where: { id: sessionId },
      select: { companyId: true },
    });
    const active = this.sessions.get(sessionId);
    if (active) {
      active.isDisconnecting = true;
      if (active.reconnectTimer) clearTimeout(active.reconnectTimer);
      try {
        await active.sock.logout();
      } catch {
        try {
          active.sock.end(undefined);
        } catch {
          // ignore
        }
      }
      await active.clearState().catch(() => {});
      this.sessions.delete(sessionId);
    } else {
      const handle = await usePostgresAuthState(sessionId, "companyNumber");
      await handle.clearState().catch(() => {});
    }

    if (dbSession) {
      await prisma.companyWaNumber
        .update({
          where: { id: sessionId },
          data: { status: "DISCONNECTED", phoneNumber: null, jid: null, isActive: false },
        })
        .catch(() => {});
      await this.publishStatus(dbSession.companyId, sessionId, "DISCONNECTED", { phoneNumber: null });
    }
    return { sessionId, status: "DISCONNECTED" };
  }

  private async resolveCustomerPhone(sock: WASocket, msg: WAMessage): Promise<string | null> {
    const remoteJid = msg.key.remoteJid ?? "";
    const direct = extractPhoneFromJid(remoteJid);
    if (direct) return direct;

    const key = msg.key as any;
    for (const alt of [key.remoteJidAlt, key.senderPn]) {
      const phone = extractPhoneFromJid(typeof alt === "string" ? jidNormalizedUser(alt) : null);
      if (phone) return phone;
    }

    if (remoteJid.endsWith("@lid")) {
      try {
        const lidMapping = (sock as any).signalRepository?.lidMapping;
        if (lidMapping && typeof lidMapping.getPNForLID === "function") {
          const pn = await lidMapping.getPNForLID(jidNormalizedUser(remoteJid));
          return extractPhoneFromJid(pn ? jidNormalizedUser(pn) : null);
        }
      } catch {
        // ignore lookup errors
      }
    }
    return null;
  }

  private async findCustomerChat(companyId: string, phone: string) {
    const customer = await prisma.customer.findUnique({
      where: { companyId_phone: { companyId, phone } },
      select: { id: true, name: true },
    });
    if (!customer) return null;
    return prisma.chat.findFirst({
      where: { customerId: customer.id, channel: "WHATSAPP" },
      select: {
        id: true,
        assignedTo: true,
        user: { select: { teamId: true, departmentId: true } },
        customer: { select: { id: true, name: true, phone: true } },
      },
    });
  }

  private async handleMessage(session: ActiveNumberSession, msg: WAMessage) {
    const { sessionId, companyId, sock } = session;
    const remoteJid = msg.key.remoteJid;
    const waMessageId = msg.key.id;
    if (!remoteJid || !waMessageId || isIgnoredJid(remoteJid)) return;

    const content = unwrapMessageContent(msg);
    if (!content) return;
    const parsed = parseWaContent(content);
    if (!parsed) return;

    const alreadyStored = await prisma.message.findUnique({
      where: { waMessageId },
      select: { id: true },
    });
    if (alreadyStored) return;

    const phone = await this.resolveCustomerPhone(sock, msg);
    if (!phone) return;

    // Only existing customers are handled here; new leads come through the official number.
    const chat = await this.findCustomerChat(companyId, phone);
    if (!chat) return;

    const fromMe = Boolean(msg.key.fromMe);
    const sessionPhone = extractPhoneFromJid(sock.user?.id ? jidNormalizedUser(sock.user.id) : null) ?? "";

    let messageContent = parsed.text;
    if (MEDIA_TYPES.has(parsed.type)) {
      try {
        const buffer = (await downloadMediaMessage(
          msg,
          "buffer",
          {},
          { logger: logger as any, reuploadRequest: sock.updateMediaMessage },
        )) as Buffer;
        const ext = (parsed.mimetype?.split("/")[1] ?? "bin").split(";")[0];
        messageContent = await uploadToS3(
          buffer,
          parsed.fileName || `${waMessageId}.${ext}`,
          parsed.mimetype || "application/octet-stream",
        );
      } catch (err: any) {
        console.error(`[companyWaNumber] Media download failed for ${waMessageId}:`, err?.message || err);
        messageContent = null;
      }
    }

    const timestamp = toDate(msg.messageTimestamp);
    const message = await prisma.message.create({
      data: {
        chatId: chat.id,
        waMessageId,
        direction: fromMe ? MessageDirection.OUTGOING : MessageDirection.INCOMING,
        senderType: fromMe ? SenderType.USER : SenderType.CUSTOMER,
        status: fromMe ? MessageStatus.SENT : MessageStatus.DELIVERED,
        from: fromMe ? sessionPhone : phone,
        to: fromMe ? phone : sessionPhone,
        type: parsed.type,
        content: messageContent,
        ...(parsed.caption ? { caption: parsed.caption } : {}),
        timestamp,
        waNumberId: sessionId,
        waRemoteJid: remoteJid,
      },
    });

    // Does not touch lastCustomerMessageAt: that tracks the official number's 24h window.
    await prisma.chat.update({ where: { id: chat.id }, data: { lastActiveAt: new Date() } });

    const unReadCount = fromMe
      ? undefined
      : await prisma.message.count({
          where: {
            chatId: chat.id,
            direction: MessageDirection.INCOMING,
            isRead: false,
          },
        });

    await this.publishChatEvent(
      companyId,
      "companyNumber:newMessage",
      {
        assignedTo: chat.assignedTo,
        teamId: chat.user?.teamId ?? null,
        departmentId: chat.user?.departmentId ?? null,
        companyId,
      },
      {
        ...message,
        ...(unReadCount !== undefined ? { unReadCount } : {}),
        customerName: chat.customer?.name ?? null,
      } as unknown as Record<string, unknown>,
    );

    if (!fromMe) {
      void notifyCustomerMessagePush({
        companyId,
        assignedTo: chat.assignedTo,
        teamId: chat.user?.teamId ?? null,
        departmentId: chat.user?.departmentId ?? null,
        chatId: chat.id,
        messageId: message.id,
        customerName: chat.customer?.name ?? null,
        from: phone,
        content: message.content,
        caption: message.caption,
        type: message.type,
        filesURL: MEDIA_TYPES.has(parsed.type) && message.content ? [message.content] : null,
        pushType: "COMPANY_NUMBER_MESSAGE",
      });
    }
  }

  /**
   * Old chats WhatsApp sends when the number is linked. Customers' messages go into their CRM
   * chat (read, no notifications); everyone else's into read-only history chats. Groups are skipped.
   * Old media is not downloaded: the message keeps its type and caption only.
   */
  public async importHistory(
    session: ActiveNumberSession,
    messages: WAMessage[],
    contacts: Array<{ id?: string | null; lid?: string | null; name?: string | null; notify?: string | null; verifiedName?: string | null }> = [],
  ): Promise<{ customerMessages: number; historyMessages: number }> {
    const { sessionId, companyId, sock } = session;
    const names = new Map<string, string>();
    for (const c of contacts) {
      const name = c.name || c.notify || c.verifiedName;
      if (!name) continue;
      if (c.id) names.set(jidNormalizedUser(c.id), name);
      if (c.lid) names.set(jidNormalizedUser(c.lid), name);
    }

    const byJid = new Map<string, WAMessage[]>();
    for (const msg of messages) {
      const jid = msg.key?.remoteJid;
      if (!jid || !msg.key.id || isIgnoredJid(jid)) continue;
      const normalized = jidNormalizedUser(jid);
      const list = byJid.get(normalized) ?? [];
      list.push(msg);
      byJid.set(normalized, list);
    }

    const sessionPhone = extractPhoneFromJid(sock.user?.id ? jidNormalizedUser(sock.user.id) : null) ?? "";
    let customerMessages = 0;
    let historyMessages = 0;

    for (const [jid, list] of byJid) {
      const rows = list
        .map((msg) => {
          const content = unwrapMessageContent(msg);
          const parsed = content ? parseWaContent(content) : null;
          if (!parsed) return null;
          return {
            msg,
            waMessageId: msg.key.id!,
            fromMe: Boolean(msg.key.fromMe),
            type: parsed.type,
            content: MEDIA_TYPES.has(parsed.type) ? null : parsed.text,
            caption: parsed.caption ?? null,
            timestamp: toDate(msg.messageTimestamp),
          };
        })
        .filter((r): r is NonNullable<typeof r> => r !== null);
      if (!rows.length) continue;

      const phone = await this.resolveCustomerPhone(sock, rows[0]!.msg);
      const chat = phone ? await this.findCustomerChat(companyId, phone) : null;

      if (chat && phone) {
        for (const batch of chunk(rows, 500)) {
          const result = await prisma.message.createMany({
            data: batch.map((r) => ({
              chatId: chat.id,
              waMessageId: r.waMessageId,
              direction: r.fromMe ? MessageDirection.OUTGOING : MessageDirection.INCOMING,
              senderType: r.fromMe ? SenderType.USER : SenderType.CUSTOMER,
              status: r.fromMe
                ? (mapWaAckToStatus((r.msg as any).status as number | undefined) ?? MessageStatus.SENT)
                : MessageStatus.READ,
              from: r.fromMe ? sessionPhone : phone,
              to: r.fromMe ? phone : sessionPhone,
              type: r.type,
              content: r.content,
              caption: r.caption,
              // Old messages: already read, no unread badge
              isRead: true,
              timestamp: r.timestamp,
              createdAt: r.timestamp,
              waNumberId: sessionId,
              waRemoteJid: r.msg.key.remoteJid!,
            })),
            skipDuplicates: true,
          });
          customerMessages += result.count;
        }
        continue;
      }

      const lastMessageAt = rows.reduce((max, r) => (r.timestamp > max ? r.timestamp : max), rows[0]!.timestamp);
      const pushName = list.find((m) => !m.key.fromMe && m.pushName)?.pushName ?? null;
      const name = names.get(jid) ?? pushName;
      const existing = await prisma.companyWaHistoryChat.findUnique({
        where: { numberId_jid: { numberId: sessionId, jid } },
        select: { id: true, lastMessageAt: true },
      });
      const historyChat = existing
        ? await prisma.companyWaHistoryChat.update({
            where: { id: existing.id },
            data: {
              ...(name ? { name } : {}),
              ...(phone ? { phone } : {}),
              ...(!existing.lastMessageAt || lastMessageAt > existing.lastMessageAt ? { lastMessageAt } : {}),
            },
            select: { id: true },
          })
        : await prisma.companyWaHistoryChat.create({
            data: { numberId: sessionId, jid, phone, name, lastMessageAt },
            select: { id: true },
          });

      for (const batch of chunk(rows, 500)) {
        const result = await prisma.companyWaHistoryMessage.createMany({
          data: batch.map((r) => ({
            chatId: historyChat.id,
            waMessageId: r.waMessageId,
            fromMe: r.fromMe,
            type: r.type,
            content: r.content,
            caption: r.caption,
            timestamp: r.timestamp,
          })),
          skipDuplicates: true,
        });
        historyMessages += result.count;
      }
    }

    if (customerMessages || historyMessages) {
      console.log(
        `[companyWaNumber] History imported on ${sessionId}: ${customerMessages} customer messages, ${historyMessages} other messages`,
      );
    }
    return { customerMessages, historyMessages };
  }

  private async applyStatus(session: ActiveNumberSession, waMessageId: string, status: MessageStatus) {
    const message = await prisma.message.findFirst({
      where: { waMessageId, waNumberId: session.sessionId },
      select: {
        id: true,
        chatId: true,
        status: true,
        senderId: true,
        chat: {
          select: { assignedTo: true, user: { select: { teamId: true, departmentId: true } } },
        },
      },
    });
    if (!message) return;
    if (message.status && (STATUS_RANK[message.status] ?? 0) >= (STATUS_RANK[status] ?? 0)) return;

    await prisma.message.update({ where: { id: message.id }, data: { status } });
    await this.publishChatEvent(
      session.companyId,
      "companyNumber:messageStatusUpdate",
      {
        assignedTo: message.chat.assignedTo,
        senderId: message.senderId,
        teamId: message.chat.user?.teamId ?? null,
        departmentId: message.chat.user?.departmentId ?? null,
        companyId: session.companyId,
      },
      { chatId: message.chatId, messageId: message.id, waMessageId, status },
    );
  }

  private getConnectedSession(sessionId: string): ActiveNumberSession {
    const session = this.sessions.get(sessionId);
    if (!session || !session.sock.user) {
      throw new Error("رقم الشركة غير متصل حالياً، يرجى ربطه أولاً");
    }
    return session;
  }

  /** The customer JID on this number: the one they last wrote from (may be a LID), else their phone. */
  private async resolveCustomerJid(chatId: string, numberId: string, phone: string): Promise<string> {
    const lastIncoming = await prisma.message.findFirst({
      where: { chatId, waNumberId: numberId, waRemoteJid: { not: null } },
      orderBy: { createdAt: "desc" },
      select: { waRemoteJid: true },
    });
    return lastIncoming?.waRemoteJid ?? `${phone}@s.whatsapp.net`;
  }

  /**
   * Reply context. A parent on this number is quoted as is; a parent from WhatsApp Business (or
   * another number) is not on this phone, so the customer sees its text as the quote.
   */
  private buildQuoted(
    parent: {
      id?: string;
      waMessageId: string | null;
      waNumberId: string | null;
      direction: MessageDirection;
      content: string | null;
      waRemoteJid: string | null;
      type?: string | null;
      caption?: string | null;
    } | null,
    numberId: string,
    jid: string,
  ): WAMessage | undefined {
    if (!parent) return undefined;
    const sameNumber = parent.waNumberId === numberId;
    const id = parent.waMessageId ?? parent.id;
    if (!id || (sameNumber && !parent.waMessageId)) return undefined;
    const text =
      !parent.type || parent.type === "text"
        ? (parent.content ?? "")
        : parent.caption || `[${parent.type}]`;
    return {
      key: {
        remoteJid: sameNumber ? (parent.waRemoteJid ?? jid) : jid,
        id,
        fromMe: parent.direction === MessageDirection.OUTGOING,
      },
      message: { conversation: text },
    };
  }

  private async getNumberCompany(numberId: string) {
    const number = await prisma.companyWaNumber.findUnique({
      where: { id: numberId },
      select: { companyId: true, phoneNumber: true },
    });
    if (!number) throw new Error("رقم الشركة غير موجود");
    return number;
  }

  /**
   * Sends text or files from this number. When WhatsApp refuses the send (e.g. the number
   * dropped), the message is saved as FAILED, like on the official number, so it shows in
   * the chat with a resend button.
   */
  public async sendMessage(sessionId: string, data: NumberSendMessageInput) {
    const number = await this.getNumberCompany(sessionId);
    const companyId = number.companyId;
    const chat = await prisma.chat.findUnique({
      where: { id: data.chatId },
      select: {
        id: true,
        assignedTo: true,
        user: { select: { teamId: true, departmentId: true } },
        customer: { select: { phone: true, companyId: true } },
      },
    });
    if (!chat?.customer?.phone) {
      throw new Error("المحادثة أو رقم العميل غير موجود");
    }
    if (chat.customer.companyId !== companyId) {
      throw new Error("هذا الرقم لا يتبع شركة هذه المحادثة");
    }
    if (!data.files?.length && !data.content) {
      throw new Error("محتوى الرسالة مطلوب");
    }

    const jid = await this.resolveCustomerJid(chat.id, sessionId, chat.customer.phone);

    let quoted: WAMessage | undefined;
    let replyToId: string | null = null;
    if (data.replyToMessageId) {
      const parent = await prisma.message.findFirst({
        where: {
          chatId: chat.id,
          OR: [{ id: data.replyToMessageId }, { waMessageId: data.replyToMessageId }],
        },
        select: {
          id: true,
          waMessageId: true,
          waNumberId: true,
          direction: true,
          content: true,
          waRemoteJid: true,
          type: true,
          caption: true,
        },
      });
      if (parent) {
        replyToId = parent.id;
        quoted = this.buildQuoted(parent, sessionId, jid);
      }
    }

    const active = this.sessions.get(sessionId);
    const sock = active?.sock.user ? active.sock : null;
    const sessionPhone =
      extractPhoneFromJid(sock?.user?.id ? jidNormalizedUser(sock.user.id) : null) ?? number.phoneNumber ?? "";
    const files = data.files?.length ? data.files : [null];
    const created: any[] = [];

    for (const file of files) {
      const buffer = file ? Buffer.from(file.buffer, "base64") : null;
      const type = file ? (data.type && data.type !== "text" ? data.type : inferTypeFromMime(file.mimetype)) : "text";
      // Upload first: a FAILED file message keeps its URL so it can be resent.
      const storedContent =
        buffer && file ? await uploadToS3(buffer, file.originalname, file.mimetype) : (data.content ?? "");

      let waMessageId: string | null = null;
      let failed = false;
      try {
        if (!sock) throw new Error("رقم الشركة غير متصل حالياً");
        const payload = buildOutgoingContent(
          type,
          buffer && file ? { buffer, mimetype: file.mimetype, fileName: file.originalname } : null,
          data.content,
          data.caption,
        );
        const sent = await sock.sendMessage(jid, payload, quoted ? { quoted } : undefined);
        waMessageId = sent?.key?.id ?? null;
        if (!waMessageId) throw new Error("لم يتم الحصول على معرف الرسالة من واتساب");
      } catch (err: any) {
        console.error(`[companyWaNumber] Send failed on number ${sessionId}:`, err?.message || err);
        failed = true;
      }

      const message = await prisma.message.create({
        data: {
          chatId: chat.id,
          waMessageId,
          direction: MessageDirection.OUTGOING,
          senderType: SenderType.USER,
          status: failed ? MessageStatus.FAILED : MessageStatus.SENT,
          from: sessionPhone,
          to: chat.customer.phone,
          type,
          content: storedContent,
          ...(data.caption && file ? { caption: data.caption } : {}),
          senderId: data.user.id,
          senderName: data.user.name ?? null,
          replyToId,
          waNumberId: sessionId,
          waRemoteJid: jid,
        },
        include: {
          sender: { select: { id: true, name: true, email: true, profileImageUrl: true } },
          replyTo: true,
        },
      });
      created.push(message);
      // Like the official number: stop at the first failure, the rest is not sent.
      if (failed) break;
    }

    await prisma.chat.update({ where: { id: chat.id }, data: { lastActiveAt: new Date() } });

    const targets: CompanyNumberChatTargets = {
      assignedTo: chat.assignedTo,
      senderId: data.user.id,
      teamId: chat.user?.teamId ?? null,
      departmentId: chat.user?.departmentId ?? null,
      companyId,
    };
    for (const message of created) {
      await this.publishChatEvent(companyId, "companyNumber:newMessage", targets, message);
    }

    return { message: created[created.length - 1], messages: created };
  }

  /**
   * Resends a FAILED (or stuck PENDING) outgoing message from this number, which is the
   * number of the chat's current assignee. Status goes PENDING, then SENT or FAILED again.
   */
  public async resendMessage(sessionId: string, data: { messageId: string }) {
    const number = await this.getNumberCompany(sessionId);
    const message = await prisma.message.findUnique({
      where: { id: data.messageId },
      include: {
        replyTo: {
          select: {
            id: true,
            waMessageId: true,
            waNumberId: true,
            direction: true,
            content: true,
            waRemoteJid: true,
            type: true,
            caption: true,
          },
        },
        chat: {
          select: {
            id: true,
            assignedTo: true,
            user: { select: { teamId: true, departmentId: true } },
            customer: { select: { phone: true, companyId: true } },
          },
        },
      },
    });
    if (!message?.chat?.customer?.phone) throw new Error("الرسالة غير موجودة");
    if (message.chat.customer.companyId !== number.companyId) {
      throw new Error("هذا الرقم لا يتبع شركة هذه المحادثة");
    }
    if (message.direction !== MessageDirection.OUTGOING) {
      throw new Error("لا يمكن إعادة إرسال إلا الرسائل الصادرة");
    }
    if (message.status !== MessageStatus.FAILED && message.status !== MessageStatus.PENDING) {
      throw new Error("يمكن فقط إعادة إرسال الرسائل التي فشل إرسالها");
    }

    const chat = message.chat;
    const targets: CompanyNumberChatTargets = {
      assignedTo: chat.assignedTo,
      senderId: message.senderId,
      teamId: chat.user?.teamId ?? null,
      departmentId: chat.user?.departmentId ?? null,
      companyId: number.companyId,
    };
    const emitStatus = (status: MessageStatus, waMessageId: string | null) =>
      this.publishChatEvent(number.companyId, "companyNumber:messageStatusUpdate", targets, {
        chatId: chat.id,
        messageId: message.id,
        waMessageId,
        status,
      });

    await prisma.message.update({ where: { id: message.id }, data: { status: MessageStatus.PENDING } });
    await emitStatus(MessageStatus.PENDING, message.waMessageId);

    try {
      const session = this.getConnectedSession(sessionId);
      const jid = await this.resolveCustomerJid(chat.id, sessionId, chat.customer.phone!);
      const quoted = this.buildQuoted(message.replyTo, sessionId, jid);

      let file: { buffer: Buffer; mimetype: string; fileName: string } | null = null;
      if (MEDIA_TYPES.has(message.type)) {
        if (!message.content) throw new Error("ملف الرسالة غير موجود");
        const res = await axios.get<ArrayBuffer>(message.content, { responseType: "arraybuffer" });
        const mimetype = String(res.headers["content-type"] || "application/octet-stream").split(";")[0]!;
        const fileName = decodeURIComponent(message.content.split("/").pop() || "file");
        file = { buffer: Buffer.from(res.data), mimetype, fileName };
      }

      const payload = buildOutgoingContent(
        message.type,
        file,
        message.content ?? undefined,
        message.caption ?? undefined,
      );
      const sent = await session.sock.sendMessage(jid, payload, quoted ? { quoted } : undefined);
      const waMessageId = sent?.key?.id ?? null;
      if (!waMessageId) throw new Error("لم يتم الحصول على معرف الرسالة من واتساب");

      const updated = await prisma.message.update({
        where: { id: message.id },
        data: { status: MessageStatus.SENT, waMessageId, waNumberId: sessionId, waRemoteJid: jid },
        include: {
          sender: { select: { id: true, name: true, email: true, profileImageUrl: true } },
          replyTo: true,
        },
      });
      await emitStatus(MessageStatus.SENT, waMessageId);
      return { message: updated };
    } catch (err: any) {
      console.error(`[companyWaNumber] Resend failed for message ${message.id}:`, err?.message || err);
      await prisma.message.update({ where: { id: message.id }, data: { status: MessageStatus.FAILED } });
      await emitStatus(MessageStatus.FAILED, message.waMessageId);
      throw new Error(err?.message || "فشل في إعادة إرسال الرسالة");
    }
  }

  /**
   * Sends messages the API already saved as PENDING (see sendChatMessage), one after the other.
   * Like the official number, the batch stops at the first failure: the rest become FAILED.
   */
  public sendPendingMessages(numberId: string, data: { messageIds: string[] }) {
    const previous = this.sendChains.get(numberId) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(() => this.sendPendingBatch(numberId, data.messageIds ?? []));
    this.sendChains.set(numberId, run);
    void run
      .catch(() => {})
      .finally(() => {
        if (this.sendChains.get(numberId) === run) this.sendChains.delete(numberId);
      });
    return run;
  }

  private async sendPendingBatch(numberId: string, messageIds: string[]) {
    let sent = 0;
    for (let i = 0; i < messageIds.length; i++) {
      try {
        await this.resendMessage(numberId, { messageId: messageIds[i]! });
        sent++;
      } catch {
        // resendMessage marks its own send failure FAILED; anything left PENDING fails with it.
        await this.failPendingMessages(numberId, messageIds.slice(i));
        break;
      }
    }
    return { sent, total: messageIds.length };
  }

  private async failPendingMessages(numberId: string, messageIds: string[]) {
    if (!messageIds.length) return;
    const pending = await prisma.message.findMany({
      where: { id: { in: messageIds }, status: MessageStatus.PENDING },
      select: {
        id: true,
        chatId: true,
        senderId: true,
        chat: {
          select: {
            assignedTo: true,
            user: { select: { teamId: true, departmentId: true } },
            customer: { select: { companyId: true } },
          },
        },
      },
    });
    if (!pending.length) return;
    await prisma.message.updateMany({
      where: { id: { in: pending.map((m) => m.id) }, status: MessageStatus.PENDING },
      data: { status: MessageStatus.FAILED },
    });
    for (const m of pending) {
      const companyId = m.chat.customer.companyId;
      await this.publishChatEvent(
        companyId,
        "companyNumber:messageStatusUpdate",
        {
          assignedTo: m.chat.assignedTo,
          senderId: m.senderId,
          teamId: m.chat.user?.teamId ?? null,
          departmentId: m.chat.user?.departmentId ?? null,
          companyId,
        },
        { chatId: m.chatId, messageId: m.id, waMessageId: null, status: MessageStatus.FAILED },
      );
    }
  }

  /** Loads an outgoing message sent from this number, with the rooms its chat events go to. */
  private async loadSentMessage(numberId: string, messageId: string) {
    const message = await prisma.message.findUnique({
      where: { id: messageId },
      select: {
        id: true,
        chatId: true,
        senderId: true,
        waMessageId: true,
        waNumberId: true,
        waRemoteJid: true,
        chat: {
          select: {
            assignedTo: true,
            user: { select: { teamId: true, departmentId: true } },
            customer: { select: { companyId: true } },
          },
        },
      },
    });
    if (!message || message.waNumberId !== numberId || !message.waMessageId || !message.waRemoteJid) {
      throw new Error("الرسالة غير موجودة على هذا الرقم");
    }
    const companyId = message.chat.customer.companyId;
    const targets: CompanyNumberChatTargets = {
      assignedTo: message.chat.assignedTo,
      senderId: message.senderId,
      teamId: message.chat.user?.teamId ?? null,
      departmentId: message.chat.user?.departmentId ?? null,
      companyId,
    };
    const key = { remoteJid: message.waRemoteJid, id: message.waMessageId, fromMe: true };
    return { message, companyId, targets, key };
  }

  /** Edits a sent text message on WhatsApp (the customer sees "edited") and in the CRM. */
  public async editMessage(sessionId: string, data: { messageId: string; content: string }) {
    const session = this.getConnectedSession(sessionId);
    const { message, companyId, targets, key } = await this.loadSentMessage(sessionId, data.messageId);

    await session.sock.sendMessage(key.remoteJid, { text: data.content, edit: key });

    const editedAt = new Date();
    const updated = await prisma.message.update({
      where: { id: message.id },
      data: { content: data.content, isEdited: true, editedAt },
    });
    await this.publishChatEvent(companyId, "companyNumber:messageEdited", targets, {
      chatId: message.chatId,
      messageId: message.id,
      content: data.content,
      isEdited: true,
      editedAt: editedAt.toISOString(),
    });
    return { message: updated };
  }

  /**
   * Deletes a sent message for the customer ("This message was deleted"). The CRM keeps the
   * text and marks it deleted.
   */
  public async deleteMessage(sessionId: string, data: { messageId: string; deletedById: string }) {
    const session = this.getConnectedSession(sessionId);
    const { message, companyId, targets, key } = await this.loadSentMessage(sessionId, data.messageId);

    await session.sock.sendMessage(key.remoteJid, { delete: key });

    const deletedAt = new Date();
    const updated = await prisma.message.update({
      where: { id: message.id },
      data: { isDeleted: true, deletedAt, deletedById: data.deletedById },
    });
    await this.publishChatEvent(companyId, "companyNumber:messageDeleted", targets, {
      chatId: message.chatId,
      messageId: message.id,
      isDeleted: true,
      deletedAt: deletedAt.toISOString(),
      deletedById: data.deletedById,
    });
    return { message: updated };
  }

  public async markRead(sessionId: string, data: NumberMarkReadInput) {
    const session = this.getConnectedSession(sessionId);
    if (!data.keys?.length) return { read: 0 };
    await session.sock.readMessages(
      data.keys.map((k) => ({ remoteJid: k.remoteJid, id: k.id, fromMe: false })),
    );
    return { read: data.keys.length };
  }

  /**
   * Sends this number's pending welcome messages one by one, at least WELCOME_GAP_MS apart.
   * Runs in the background; while the number is offline they stay PENDING until it connects.
   */
  public triggerWelcomes(numberId: string): { queued: true } {
    if (this.welcomeRunning.has(numberId)) {
      this.welcomeRerun.add(numberId);
      return { queued: true };
    }
    this.welcomeRunning.add(numberId);
    void this.runWelcomes(numberId)
      .catch((err) => console.error(`[companyWaNumber] Welcomes failed on number ${numberId}:`, err?.message || err))
      .finally(() => {
        this.welcomeRunning.delete(numberId);
        if (this.welcomeRerun.delete(numberId)) this.triggerWelcomes(numberId);
      });
    return { queued: true };
  }

  private async runWelcomes(numberId: string): Promise<void> {
    for (;;) {
      if (!this.sessions.get(numberId)?.sock.user) return;
      const welcome = await prisma.companyWaWelcome.findFirst({
        where: { numberId, status: "PENDING" },
        orderBy: { createdAt: "asc" },
      });
      if (!welcome) return;

      const wait = (this.welcomeLastSentAt.get(numberId) ?? 0) + WELCOME_GAP_MS - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      if (!this.sessions.get(numberId)?.sock.user) return;

      const sent = await this.sendWelcome(welcome);
      if (sent) this.welcomeLastSentAt.set(numberId, Date.now());
    }
  }

  /** Returns true when something was sent to WhatsApp (so the next one waits the gap). */
  private async sendWelcome(welcome: { id: string; chatId: string; numberId: string; assigneeId: string }) {
    const finish = (data: Record<string, unknown>) =>
      prisma.companyWaWelcome.update({ where: { id: welcome.id }, data });
    try {
      const chat = await prisma.chat.findUnique({
        where: { id: welcome.chatId },
        select: { assignedTo: true, customer: { select: { name: true } } },
      });
      if (!chat || chat.assignedTo !== welcome.assigneeId) {
        await finish({ status: "SKIPPED", error: "reassigned" });
        return false;
      }
      const linked = await findLinkedNumberForUser(welcome.assigneeId);
      if (linked?.id !== welcome.numberId) {
        await finish({ status: "SKIPPED", error: "assignee no longer linked to this number" });
        return false;
      }
      const onNumber = await prisma.message.findFirst({
        where: { chatId: welcome.chatId, waNumberId: welcome.numberId },
        select: { id: true },
      });
      if (onNumber) {
        await finish({ status: "SKIPPED", error: "chat already on this number" });
        return false;
      }

      const [assignee, number] = await Promise.all([
        prisma.user.findUnique({ where: { id: welcome.assigneeId }, select: { id: true, name: true } }),
        prisma.companyWaNumber.findUnique({
          where: { id: welcome.numberId },
          select: { company: { select: { name: true } } },
        }),
      ]);
      const content = buildWelcomeText({
        customerName: chat.customer?.name,
        companyName: number?.company?.name,
      });
      const result = await this.sendMessage(welcome.numberId, {
        chatId: welcome.chatId,
        user: { id: welcome.assigneeId, name: assignee?.name ?? null },
        content,
      });
      const failed = result.message?.status === "FAILED";
      await finish({
        status: failed ? "FAILED" : "SENT",
        messageId: result.message?.id ?? null,
        ...(failed ? { error: "WhatsApp refused the message" } : { sentAt: new Date() }),
      });
      return true;
    } catch (err: any) {
      await finish({ status: "FAILED", error: String(err?.message || err).slice(0, 500) }).catch(() => {});
      return false;
    }
  }

  public async shutdownAll(): Promise<void> {
    for (const session of this.sessions.values()) {
      session.isDisconnecting = true;
      if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
      await session.flushNow().catch(() => {});
      try {
        session.sock.end(undefined);
      } catch {
        // ignore
      }
    }
    this.sessions.clear();
  }
}

export const companyWaNumberManager = new CompanyWaNumberSessionManager();
