import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  generateMessageIDV2,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  proto,
  type CacheStore,
  type GroupMetadata,
  type WAMessage,
  type WASocket,
} from "@whiskeysockets/baileys";
import axios from "axios";
import { Boom } from "@hapi/boom";
import pino from "pino";
import QRCode from "qrcode";
import { prisma } from "../../lib/prisma.js";
import { uploadToS3 } from "../../utils/s3.js";
import { notifySupplierMessagePush } from "../fcm.service.js";
import { expandRolePermissions } from "../../lib/authCache.js";
import { Permissions } from "../../constants/permissions.js";
import { Roles } from "../../constants/roles.js";
import { extractAudioMetadata } from "../../utils/convertFile.js";
import { usePostgresAuthState } from "./authState.js";
import { publishSupplierWaEvent } from "./redisBridge.js";
import {
  buildMentionLookupMap,
  getSupplierDisplayName,
  serializeSupplierChat,
  serializeSupplierMessage,
} from "./serializer.js";

const logger = pino({ level: process.env.BAILEYS_LOG_LEVEL || "warn" });
const HISTORY_SYNC_DAYS = Math.max(1, Number(process.env.SUPPLIER_WA_HISTORY_DAYS || 30));
const HISTORY_SYNC_MS = HISTORY_SYNC_DAYS * 24 * 60 * 60 * 1000;
const PRIORITY_HISTORY_DAYS = 3;
const PRIORITY_HISTORY_MS = PRIORITY_HISTORY_DAYS * 24 * 60 * 60 * 1000;

interface ActiveSession {
  sessionId: string;
  companyId: string;
  sock: WASocket;
  flushNow: () => Promise<void>;
  clearState: () => Promise<void>;
  abortController: AbortController;
  reconnectAttempts: number;
  reconnectTimer?: NodeJS.Timeout;
  isDisconnecting?: boolean;
}

function extractMessageTimestampMs(ts: unknown): number | null {
  if (ts == null) return null;
  let raw: number;
  if (typeof ts === "number") {
    raw = ts;
  } else if (typeof ts === "bigint") {
    raw = Number(ts);
  } else if (typeof ts === "string") {
    raw = Number(ts);
  } else if (typeof ts === "object") {
    const obj = ts as { toNumber?: () => number; low?: number; high?: number };
    if (typeof obj.toNumber === "function") {
      raw = obj.toNumber();
    } else if (typeof obj.low === "number") {
      raw = obj.low >>> 0;
    } else {
      raw = Number(ts);
    }
  } else {
    raw = Number(ts);
  }
  if (!Number.isFinite(raw) || raw <= 0) return null;
  // WhatsApp timestamps are epoch seconds; guard against already-ms values
  return raw > 1e12 ? raw : raw * 1000;
}

function extractMessageTimestamp(ts: unknown): Date {
  const ms = extractMessageTimestampMs(ts);
  return ms ? new Date(ms) : new Date();
}

function extractPhoneFromJid(jid: string | null | undefined): string | null {
  if (!jid) return null;
  if (jid.endsWith("@g.us") || jid.endsWith("@broadcast") || jid.endsWith("@newsletter")) {
    return null;
  }
  if (jid.endsWith("@lid")) {
    return null;
  }
  const normalized = jidNormalizedUser(jid);
  const digits = normalized.split("@")[0]?.replace(/\D/g, "") ?? "";
  return digits.length >= 7 ? digits : null;
}

function normalizeToUserJid(phoneOrJid: string): string {
  if (phoneOrJid.includes("@")) {
    return jidNormalizedUser(phoneOrJid);
  }
  const digits = phoneOrJid.replace(/\D/g, "");
  return `${digits}@s.whatsapp.net`;
}

function mapWaAckToStatus(
  ack: number | null | undefined,
): "PENDING" | "SENT" | "DELIVERED" | "READ" | "FAILED" | null {
  switch (ack) {
    case 0:
      return "FAILED";
    case 1:
      return "PENDING";
    case 2:
      return "SENT";
    case 3:
      return "DELIVERED";
    case 4:
    case 5:
      return "READ";
    default:
      return null;
  }
}

function unwrapMessageContent(msg: WAMessage) {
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

export class SupplierWhatsAppSessionManager {
  private sessions = new Map<string, ActiveSession>();
  private cachedWaVersion: [number, number, number] | null = null;
  // Keeps recently sent raw proto.IMessage payloads so Baileys can answer WhatsApp
  // retry receipts immediately (fixes "Waiting for this message" on recipient phones).
  private sentMessageStore = new Map<string, proto.IMessage>();
  // Caches GroupMetadata per group JID (5 min TTL) so Baileys doesn't stall re-fetching on sends.
  private groupMetaCache = new Map<string, { meta: GroupMetadata; expiresAt: number }>();

  private cacheGroupMeta(jid: string, meta: GroupMetadata) {
    this.groupMetaCache.set(jid, { meta, expiresAt: Date.now() + 5 * 60 * 1000 });
  }

  private getCachedGroupMeta(jid: string): GroupMetadata | undefined {
    const entry = this.groupMetaCache.get(jid);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.groupMetaCache.delete(jid);
      return undefined;
    }
    return entry.meta;
  }

  private rememberSentMessage(waMessageId: string | null | undefined, message: proto.IMessage | null | undefined) {
    if (!waMessageId || !message) return;
    if (this.sentMessageStore.size >= 2000) {
      const oldestKey = this.sentMessageStore.keys().next().value;
      if (oldestKey) this.sentMessageStore.delete(oldestKey);
    }
    this.sentMessageStore.set(waMessageId, message);
  }

  private createRetryCounterCache(): CacheStore {
    const store = new Map<string, unknown>();
    return {
      get: <T>(key: string) => store.get(key) as T | undefined,
      set: <T>(key: string, value: T) => {
        if (store.size >= 5000) {
          const oldest = store.keys().next().value;
          if (oldest) store.delete(oldest);
        }
        store.set(key, value);
      },
      del: (key: string) => {
        store.delete(key);
      },
      flushAll: () => {
        store.clear();
      },
    };
  }

  private async getWaVersion(): Promise<[number, number, number] | undefined> {
    if (this.cachedWaVersion) return this.cachedWaVersion;
    try {
      const latest = await Promise.race([
        fetchLatestBaileysVersion(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("WA version fetch timeout")), 4000),
        ),
      ]);
      this.cachedWaVersion = latest.version;
      return latest.version;
    } catch {
      return undefined;
    }
  }

  public getActiveSession(sessionId: string): ActiveSession | null {
    return this.sessions.get(sessionId) ?? null;
  }

  private isSessionCancelled(sessionId: string, expected?: ActiveSession | null): boolean {
    const current = this.sessions.get(sessionId);
    if (!current || current.isDisconnecting || current.abortController.signal.aborted) {
      return true;
    }
    if (expected && current !== expected) {
      return true;
    }
    return false;
  }

  public getSocket(sessionId: string): WASocket | null {
    return this.sessions.get(sessionId)?.sock ?? null;
  }

  /**
   * Restores all previously active sessions across all companies on worker startup.
   */
  public async restoreAllSessions(): Promise<void> {
    const activeSessions = await prisma.supplierWhatsAppSession.findMany({
      where: {
        isActive: true,
        status: { in: ["CONNECTED", "CONNECTING"] },
      },
      select: { id: true, companyId: true, label: true },
    });

    console.log(`[supplierWa] Restoring ${activeSessions.length} active session(s)...`);

    for (const row of activeSessions) {
      try {
        await this.connectSession(row.id);
      } catch (err) {
        console.error(`[supplierWa] Failed to restore session ${row.id} (${row.label}):`, err);
      }
    }
  }

  /**
   * connectSession() itself failed (e.g. a DB error before the socket was created), so no
   * "close" event will ever schedule the next attempt: without this the session stays stuck
   * in CONNECTING until the worker restarts.
   */
  private retryReconnectAfterFailure(sessionId: string, attempt: number): void {
    const delayMs = Math.min(30_000, 2000 * Math.pow(2, Math.min(attempt - 1, 4)));
    const timer = setTimeout(async () => {
      try {
        const row = await prisma.supplierWhatsAppSession.findUnique({
          where: { id: sessionId },
          select: { status: true, isActive: true },
        });
        // Disconnected by the user, or already connected again: nothing to do.
        if (!row || row.isActive === false || row.status === "DISCONNECTED" || row.status === "CONNECTED") return;
        await this.connectSession(sessionId);
      } catch (err) {
        console.error(`[supplierWa] Reconnect retry ${attempt} failed for session ${sessionId}:`, err);
        this.retryReconnectAfterFailure(sessionId, attempt + 1);
      }
    }, delayMs);
    timer.unref?.();
  }

  public async connectSession(
    sessionId: string,
    options?: { pairingPhone?: string; fresh?: boolean },
  ): Promise<{
    sessionId: string;
    status: string;
    pairingCode?: string;
    qr?: string;
    qrDataUrl?: string;
  }> {
    const dbSession = await prisma.supplierWhatsAppSession.findUnique({
      where: { id: sessionId },
      select: { id: true, companyId: true, status: true, isActive: true },
    });
    if (!dbSession) {
      throw new Error("جلسة واتساب غير موجودة");
    }
    const { companyId } = dbSession;

    const existing = this.sessions.get(sessionId);
    if (existing) {
      if (existing.reconnectTimer) {
        clearTimeout(existing.reconnectTimer);
      }
      try {
        existing.isDisconnecting = true;
        existing.abortController.abort();
        existing.sock.end(undefined);
      } catch {
        // ignore close errors
      }
      this.sessions.delete(sessionId);
    }

    // Clear stale/revoked auth when explicitly requesting a fresh link
    let authHandle = await usePostgresAuthState(sessionId);
    if (options?.fresh && (!authHandle.state.creds.registered || dbSession.status !== "CONNECTED")) {
      await authHandle.clearState();
      authHandle = await usePostgresAuthState(sessionId);
    }
    const { state, saveCreds, flushNow, clearState } = authHandle;

    await prisma.supplierWhatsAppSession.update({
      where: { id: sessionId },
      data: { status: "CONNECTING", lastError: null, isActive: true },
    });

    await publishSupplierWaEvent({
      event: "supplierWa:status",
      room: `suppliers-admin:${companyId}`,
      companyId,
      payload: { companyId, sessionId, status: "CONNECTING", lastError: null },
    });

    const version = await this.getWaVersion();

    const msgRetryCounterCache = this.createRetryCounterCache();
    const userDevicesCache = this.createRetryCounterCache();

    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger as any),
      },
      logger: logger as any,
      printQRInTerminal: false,
      // WhatsApp requires a standard OS/Browser tuple for Pairing Codes to succeed
      browser: Browsers.ubuntu("Chrome"),
      msgRetryCounterCache,
      userDevicesCache,
      retryRequestDelayMs: 250,
      maxMsgRetryCount: 5,
      enableRecentMessageCache: true,
      enableAutoSessionRecreation: true,
      cachedGroupMetadata: async (jid) => this.getCachedGroupMeta(jid),
      // Required by Baileys to handle recipient Signal retry receipts (prevents "Waiting for this message")
      getMessage: async (key) => {
        if (!key.id) return undefined;
        const cached = this.sentMessageStore.get(key.id);
        if (cached) return cached;
        const row = await prisma.supplierMessage.findUnique({
          where: { companyId_waMessageId: { companyId, waMessageId: key.id } },
          select: { content: true },
        });
        if (row?.content) {
          return proto.Message.fromObject({ conversation: row.content });
        }
        return undefined;
      },
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => true,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
    });

    const sessionRecord: ActiveSession = {
      sessionId,
      companyId,
      sock,
      flushNow,
      clearState,
      abortController: new AbortController(),
      // Keep counting across automatic reconnects so the backoff actually grows
      // (2s, 4s, ... 30s); a manual connect (fresh) starts over.
      reconnectAttempts: options?.fresh ? 0 : (existing?.reconnectAttempts ?? 0),
    };
    this.sessions.set(sessionId, sessionRecord);

    sock.ev.on("creds.update", saveCreds);

    let resolveInitial: ((val: {
      sessionId: string;
      status: string;
      pairingCode?: string;
      qr?: string;
      qrDataUrl?: string;
    }) => void) | null = null;

    const initialReadyPromise = new Promise<{
      sessionId: string;
      status: string;
      pairingCode?: string;
      qr?: string;
      qrDataUrl?: string;
    }>((resolve) => {
      resolveInitial = resolve;
      setTimeout(() => {
        if (resolveInitial) {
          const fn = resolveInitial;
          resolveInitial = null;
          fn({ sessionId, status: "CONNECTING" });
        }
      }, 15_000);
    });

    let pairingRequested = false;

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        if (options?.pairingPhone && !pairingRequested && !sock.authState.creds.registered) {
          pairingRequested = true;
          try {
            const cleanPhone = options.pairingPhone.replace(/\D/g, "");
            const pairingCode = await sock.requestPairingCode(cleanPhone);

            await prisma.supplierWhatsAppSession.update({
              where: { id: sessionId },
              data: { status: "QR_READY", lastError: null },
            });

            await publishSupplierWaEvent({
              event: "supplierWa:qr",
              room: `suppliers-admin:${companyId}`,
              companyId,
              payload: { companyId, sessionId, pairingCode },
            });

            await publishSupplierWaEvent({
              event: "supplierWa:status",
              room: `suppliers-admin:${companyId}`,
              companyId,
              payload: { companyId, sessionId, status: "QR_READY", lastError: null },
            });

            if (resolveInitial) {
              const fn = resolveInitial;
              resolveInitial = null;
              fn({ sessionId, status: "QR_READY", pairingCode });
            }
            return;
          } catch (err: any) {
            console.error(`[supplierWa] Pairing code error for session ${sessionId}:`, err?.message || err);
          }
        }

        let qrDataUrl: string | undefined;
        try {
          qrDataUrl = await QRCode.toDataURL(qr);
        } catch {
          // ignore
        }

        await prisma.supplierWhatsAppSession.update({
          where: { id: sessionId },
          data: { status: "QR_READY", lastError: null },
        });

        await publishSupplierWaEvent({
          event: "supplierWa:qr",
          room: `suppliers-admin:${companyId}`,
          companyId,
          payload: { companyId, sessionId, qr, ...(qrDataUrl ? { qrDataUrl } : {}) },
        });

        await publishSupplierWaEvent({
          event: "supplierWa:status",
          room: `suppliers-admin:${companyId}`,
          companyId,
          payload: { companyId, sessionId, status: "QR_READY", lastError: null },
        });

        if (resolveInitial) {
          const fn = resolveInitial;
          resolveInitial = null;
          fn({ sessionId, status: "QR_READY", qr, ...(qrDataUrl ? { qrDataUrl } : {}) });
        }
      }

      if (connection === "open") {
        sessionRecord.reconnectAttempts = 0;
        const meJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;
        const mePhone = extractPhoneFromJid(meJid);
        const now = new Date();

        await prisma.supplierWhatsAppSession.update({
          where: { id: sessionId },
          data: {
            status: "CONNECTED",
            jid: meJid,
            phoneNumber: mePhone,
            connectedAt: now,
            lastError: null,
          },
        });

        await publishSupplierWaEvent({
          event: "supplierWa:status",
          room: `suppliers-admin:${companyId}`,
          companyId,
          payload: {
            companyId,
            sessionId,
            status: "CONNECTED",
            phoneNumber: mePhone,
            connectedAt: now.toISOString(),
            lastError: null,
          },
        });

        if (resolveInitial) {
          const fn = resolveInitial;
          resolveInitial = null;
          fn({ sessionId, status: "CONNECTED" });
        }
      }

      if (connection === "close") {
        if (sessionRecord.isDisconnecting) return;

        const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
        const reasonMsg =
          (lastDisconnect?.error as Error)?.message || `Connection closed (${statusCode ?? "unknown"})`;
        const isLoggedOut =
          statusCode === DisconnectReason.loggedOut ||
          statusCode === DisconnectReason.badSession ||
          statusCode === 401;

        if (isLoggedOut) {
          console.warn(`[supplierWa] Session ${sessionId} logged out. Clearing auth.`);
          sessionRecord.isDisconnecting = true;
          sessionRecord.abortController.abort();
          this.sessions.delete(sessionId);
          await clearState();

          await prisma.supplierWhatsAppSession.update({
            where: { id: sessionId },
            data: {
              status: "DISCONNECTED",
              phoneNumber: null,
              jid: null,
              lastError: reasonMsg,
            },
          }).catch(() => {});

          await publishSupplierWaEvent({
            event: "supplierWa:status",
            room: `suppliers-admin:${companyId}`,
            companyId,
            payload: {
              companyId,
              sessionId,
              status: "DISCONNECTED",
              phoneNumber: null,
              lastError: reasonMsg,
            },
          });

          if (resolveInitial) {
            const fn = resolveInitial;
            resolveInitial = null;
            fn({ sessionId, status: "DISCONNECTED" });
          }
          return;
        }

        // If another instance (e.g. production) replaced this connection with 440,
        // stop auto-reconnecting in non-production environments so local dev yields to production!
        if (
          statusCode === DisconnectReason.connectionReplaced &&
          process.env.NODE_ENV !== "production"
        ) {
          console.warn(
            `[supplierWa] Session ${sessionId} replaced by another worker (440). Stopping local auto-reconnect so production stays connected.`,
          );
          sessionRecord.isDisconnecting = true;
          sessionRecord.abortController.abort();
          this.sessions.delete(sessionId);
          return;
        }

        const attempt = sessionRecord.reconnectAttempts + 1;
        sessionRecord.reconnectAttempts = attempt;
        const delayMs = Math.min(30_000, 2000 * Math.pow(2, Math.min(attempt - 1, 4)));

        await prisma.supplierWhatsAppSession.update({
          where: { id: sessionId },
          data: { status: "CONNECTING", lastError: reasonMsg },
        }).catch(() => {});

        await publishSupplierWaEvent({
          event: "supplierWa:status",
          room: `suppliers-admin:${companyId}`,
          companyId,
          payload: {
            companyId,
            sessionId,
            status: "CONNECTING",
            lastError: reasonMsg,
          },
        });

        console.log(`[supplierWa] Reconnecting session ${sessionId} in ${delayMs}ms (attempt ${attempt})`);
        sessionRecord.reconnectTimer = setTimeout(() => {
          void this.connectSession(sessionId).catch((err) => {
            console.error(`[supplierWa] Reconnect failed for session ${sessionId}:`, err);
            this.retryReconnectAfterFailure(sessionId, attempt + 1);
          });
        }, delayMs);
      }
    });

    // Two-stage fast history sync (just like WhatsApp Web):
    // Stage 1 (instant): top 30 newest chats + newest messages (last 3 days / top 100)
    // Stage 2 (background): remaining chats, contacts (with Business verifiedName), and older messages up to 30 days
    sock.ev.on("messaging-history.set", async ({ chats, contacts, messages }) => {
      try {
        if (this.isSessionCancelled(sessionId, sessionRecord)) return;
        const cutoffMs = Date.now() - HISTORY_SYNC_MS;
        const priorityCutoffMs = Date.now() - PRIORITY_HISTORY_MS;

        const upsertHistoryChatBatch = async (batch: typeof chats) => {
          let count = 0;
          await Promise.all(
            batch.map(async (waChat) => {
              try {
                const remoteJid = waChat.id!;
                const isGroup = remoteJid.endsWith("@g.us");
                const convTsMs = extractMessageTimestampMs(waChat.conversationTimestamp);
                const convDate = convTsMs ? new Date(convTsMs) : null;
                const unread =
                  typeof waChat.unreadCount === "number" && waChat.unreadCount > 0
                    ? waChat.unreadCount
                    : 0;

                if (isGroup) {
                  const existing = await prisma.supplierChat.findUnique({
                    where: { sessionId_remoteJid: { sessionId, remoteJid } },
                    select: { id: true, lastMessageAt: true },
                  });
                  if (existing) {
                    const shouldAdvance =
                      convDate &&
                      (!existing.lastMessageAt || convDate.getTime() > existing.lastMessageAt.getTime());
                    if (shouldAdvance || waChat.name) {
                      await prisma.supplierChat.update({
                        where: { id: existing.id },
                        data: {
                          ...(waChat.name ? { subject: waChat.name } : {}),
                          ...(shouldAdvance ? { lastMessageAt: convDate } : {}),
                          ...(unread > 0 ? { unreadCount: unread } : {}),
                        },
                      });
                    }
                  } else {
                    await prisma.supplierChat.create({
                      data: {
                        companyId,
                        sessionId,
                        type: "GROUP",
                        remoteJid,
                        subject: waChat.name || "مجموعة موردين",
                        lastMessageAt: convDate,
                        unreadCount: unread,
                      },
                    });
                  }
                  count++;
                } else {
                  const supplier = await this.findOrCreateSupplierByJid(companyId, remoteJid, {
                    pushName: waChat.name ?? null,
                    sock,
                  });
                  const normalizedJid = supplier?.jid || remoteJid;
                  const existing = await prisma.supplierChat.findUnique({
                    where: { sessionId_remoteJid: { sessionId, remoteJid: normalizedJid } },
                    select: { id: true, lastMessageAt: true },
                  });
                  if (existing) {
                    const shouldAdvance =
                      convDate &&
                      (!existing.lastMessageAt || convDate.getTime() > existing.lastMessageAt.getTime());
                    if (shouldAdvance) {
                      await prisma.supplierChat.update({
                        where: { id: existing.id },
                        data: {
                          lastMessageAt: convDate,
                          ...(unread > 0 ? { unreadCount: unread } : {}),
                        },
                      });
                    }
                  } else if (convDate && convDate.getTime() >= cutoffMs) {
                    await prisma.supplierChat.create({
                      data: {
                        companyId,
                        sessionId,
                        type: "DIRECT",
                        remoteJid: normalizedJid,
                        supplierId: supplier?.id ?? null,
                        lastMessageAt: convDate,
                        unreadCount: unread,
                      },
                    });
                  }
                  count++;
                }
              } catch {
                // ignore unique conflicts during concurrent history batches
              }
            }),
          );
          return count;
        };

        const importMessageBatches = async (list: WAMessage[], notifyAfterFirstBatch: boolean) => {
          let count = 0;
          const MSG_BATCH = 10;
          for (let i = 0; i < list.length; i += MSG_BATCH) {
            if (this.isSessionCancelled(sessionId, sessionRecord)) return count;
            const batch = list.slice(i, i + MSG_BATCH);

            // Bulk duplicate check in ONE query so reconnects skip already-imported messages instantly
            const batchIds = batch
              .map((m) => m.key?.id)
              .filter((id): id is string => Boolean(id));
            const existingRows =
              batchIds.length > 0
                ? await prisma.supplierMessage.findMany({
                    where: { companyId, waMessageId: { in: batchIds } },
                    select: { waMessageId: true },
                  })
                : [];
            const existingSet = new Set(
              existingRows.map((r) => r.waMessageId).filter((id): id is string => Boolean(id)),
            );
            const newMessages = batch.filter((m) => !m.key?.id || !existingSet.has(m.key.id));
            if (newMessages.length === 0) continue;

            await Promise.all(
              newMessages.map(async (msg) => {
                try {
                  await this.handleIncomingMessage(sessionId, companyId, sock, msg, {
                    isHistorySync: true,
                  });
                  count++;
                } catch (err) {
                  console.error(`[supplierWa] History message import error:`, err);
                }
              }),
            );

            if (
              notifyAfterFirstBatch &&
              i === 0 &&
              count > 0 &&
              !this.isSessionCancelled(sessionId, sessionRecord)
            ) {
              await publishSupplierWaEvent({
                event: "supplierWa:historySynced",
                room: `supplier-session:${sessionId}`,
                companyId,
                payload: {
                  companyId,
                  sessionId,
                  importedMessages: count,
                  syncedChats: syncedChatsCount,
                  isFinal: false,
                },
              });
            }
          }
          return count;
        };

        // --- STAGE 1: Top 30 newest chats FIRST (sorted by conversationTimestamp DESC) ---
        let syncedChatsCount = 0;
        const validChats = (chats ?? [])
          .filter(
            (c) =>
              c.id &&
              c.id !== "status@broadcast" &&
              !c.id.endsWith("@broadcast") &&
              !c.id.endsWith("@newsletter"),
          )
          .sort(
            (a, b) =>
              (extractMessageTimestampMs(b.conversationTimestamp) ?? 0) -
              (extractMessageTimestampMs(a.conversationTimestamp) ?? 0),
          );

        const topChats = validChats.slice(0, 30);
        const remainingChats = validChats.slice(30);

        for (let i = 0; i < topChats.length; i += 10) {
          if (this.isSessionCancelled(sessionId, sessionRecord)) return;
          syncedChatsCount += await upsertHistoryChatBatch(topChats.slice(i, i + 10));
        }

        if (syncedChatsCount > 0 && !this.isSessionCancelled(sessionId, sessionRecord)) {
          await publishSupplierWaEvent({
            event: "supplierWa:historySynced",
            room: `supplier-session:${sessionId}`,
            companyId,
            payload: {
              companyId,
              sessionId,
              importedMessages: 0,
              syncedChats: syncedChatsCount,
              isFinal: false,
            },
          });
        }

        // --- STAGE 1B: Priority recent messages (last 3 days or top 100 newest) ---
        const recentMessages = (messages ?? [])
          .filter((m) => {
            const tsMs = extractMessageTimestampMs(m.messageTimestamp);
            return tsMs !== null && tsMs >= cutoffMs;
          })
          .sort(
            (a, b) =>
              (extractMessageTimestampMs(b.messageTimestamp) ?? 0) -
              (extractMessageTimestampMs(a.messageTimestamp) ?? 0),
          );

        const priorityMessages: WAMessage[] = [];
        const olderMessages: WAMessage[] = [];
        for (let i = 0; i < recentMessages.length; i++) {
          const msg = recentMessages[i]!;
          const tsMs = extractMessageTimestampMs(msg.messageTimestamp) ?? 0;
          if (i < 100 || tsMs >= priorityCutoffMs) {
            priorityMessages.push(msg);
          } else {
            olderMessages.push(msg);
          }
        }

        console.log(
          `[supplierWa] History sync: ${priorityMessages.length} priority + ${olderMessages.length} older message(s) (last ${HISTORY_SYNC_DAYS} days) for session ${sessionId}...`,
        );

        let importedCount = await importMessageBatches(priorityMessages, true);

        // --- STAGE 2 (Background): Remaining chats, contacts (including Business verifiedName), & older messages ---
        for (let i = 0; i < remainingChats.length; i += 15) {
          if (this.isSessionCancelled(sessionId, sessionRecord)) return;
          syncedChatsCount += await upsertHistoryChatBatch(remainingChats.slice(i, i + 15));
        }

        if (contacts && contacts.length > 0) {
          const CONTACT_BATCH = 25;
          for (let i = 0; i < contacts.length; i += CONTACT_BATCH) {
            if (this.isSessionCancelled(sessionId, sessionRecord)) return;
            const batch = contacts.slice(i, i + CONTACT_BATCH);
            await Promise.all(
              batch.map((c) =>
                this.syncPhonebookContact(companyId, {
                  jid: c.id,
                  lid: (c as any).lid ?? null,
                  phonebookName: c.name ?? null,
                  pushName: c.notify || c.verifiedName || null,
                }),
              ),
            );
          }
        }

        if (olderMessages.length > 0 && !this.isSessionCancelled(sessionId, sessionRecord)) {
          importedCount += await importMessageBatches(olderMessages, false);
        }

        if (!this.isSessionCancelled(sessionId, sessionRecord)) {
          console.log(
            `[supplierWa] History sync finished (${importedCount} messages, ${syncedChatsCount} chats) for session ${sessionId}`,
          );
          await publishSupplierWaEvent({
            event: "supplierWa:historySynced",
            room: `supplier-session:${sessionId}`,
            companyId,
            payload: {
              companyId,
              sessionId,
              importedMessages: importedCount,
              syncedChats: syncedChatsCount,
              isFinal: true,
            },
          });
        }
      } catch (err) {
        console.error(`[supplierWa] History sync failed for session ${sessionId}:`, err);
      }
    });

    sock.ev.on("contacts.upsert", async (contacts) => {
      for (const c of contacts) {
        await this.syncPhonebookContact(companyId, {
          jid: c.id,
          lid: (c as any).lid ?? null,
          phonebookName: c.name ?? null,
          pushName: c.notify || c.verifiedName || null,
        });
      }
    });

    sock.ev.on("contacts.update", async (contacts) => {
      for (const c of contacts) {
        if (c.id) {
          await this.syncPhonebookContact(companyId, {
            jid: c.id,
            lid: (c as any).lid ?? null,
            phonebookName: c.name ?? null,
            pushName: c.notify || c.verifiedName || null,
          });
        }
      }
    });

    sock.ev.on("lid-mapping.update", async (mapping) => {
      if (!mapping?.pn || !mapping?.lid || this.isSessionCancelled(sessionId, sessionRecord)) return;
      try {
        await this.handleLidMappingUpdate(companyId, mapping.pn, mapping.lid);
      } catch (err) {
        console.error(`[supplierWa] Failed handling lid-mapping.update:`, err);
      }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify" && type !== "append") return;
      for (const msg of messages) {
        try {
          await this.handleIncomingMessage(sessionId, companyId, sock, msg);
        } catch (err) {
          console.error(`[supplierWa] Error handling message for session ${sessionId}:`, err);
        }
      }
    });

    sock.ev.on("messages.update", async (updates) => {
      for (const upd of updates) {
        try {
          const waId = upd.key?.id;
          const mappedStatus = mapWaAckToStatus(upd.update?.status);
          if (!waId || !mappedStatus) continue;

          const existingMsg = await prisma.supplierMessage.findUnique({
            where: { companyId_waMessageId: { companyId, waMessageId: waId } },
            select: { id: true, chatId: true, status: true, chat: { select: { sessionId: true } } },
          });
          if (!existingMsg || existingMsg.status === mappedStatus) continue;

          await prisma.supplierMessage.update({
            where: { id: existingMsg.id },
            data: { status: mappedStatus },
          });

          const targetSessionId = existingMsg.chat?.sessionId ?? sessionId;
          await publishSupplierWaEvent({
            event: "supplierWa:messageStatus",
            room: `supplier-session:${targetSessionId}`,
            companyId,
            payload: {
              companyId,
              sessionId: targetSessionId,
              chatId: existingMsg.chatId,
              messageId: existingMsg.id,
              status: mappedStatus,
            },
          });
        } catch (err) {
          console.error(`[supplierWa] Error updating message status:`, err);
        }
      }
    });

    sock.ev.on("groups.upsert", async (groups) => {
      for (const meta of groups) {
        await this.upsertGroupMetadata(sessionId, companyId, meta);
      }
    });

    sock.ev.on("groups.update", async (updates) => {
      for (const upd of updates) {
        if (!upd.id) continue;
        try {
          const meta = await sock.groupMetadata(upd.id);
          await this.upsertGroupMetadata(sessionId, companyId, meta);
        } catch {
          const chat = await prisma.supplierChat.findUnique({
            where: { sessionId_remoteJid: { sessionId, remoteJid: upd.id } },
          });
          if (chat) {
            const updated = await prisma.supplierChat.update({
              where: { id: chat.id },
              data: {
                ...(upd.subject !== undefined ? { subject: upd.subject } : {}),
                ...(upd.desc !== undefined ? { description: upd.desc } : {}),
              },
              include: {
                session: { select: { id: true, label: true } },
                participants: { include: { supplier: true } },
              },
            });
            await publishSupplierWaEvent({
              event: "supplierWa:groupUpdated",
              room: `supplier-session:${sessionId}`,
              companyId,
              payload: {
                companyId,
                sessionId,
                chatId: updated.id,
                chat: serializeSupplierChat(updated, false),
              },
            });
          }
        }
      }
    });

    sock.ev.on("group-participants.update", async (event) => {
      try {
        const meta = await sock.groupMetadata(event.id);
        await this.upsertGroupMetadata(sessionId, companyId, meta);
      } catch (err) {
        console.error(`[supplierWa] Failed to refresh group participants for ${event.id}:`, err);
      }
    });

    sock.ev.on("presence.update", async ({ id: remoteJid, presences }) => {
      if (!remoteJid || !presences || this.isSessionCancelled(sessionId, sessionRecord)) return;
      try {
        const chat = await prisma.supplierChat.findUnique({
          where: { sessionId_remoteJid: { sessionId, remoteJid } },
          select: { id: true, type: true, isHidden: true },
        });
        if (!chat || chat.isHidden) return;

        for (const [participantJid, info] of Object.entries(presences)) {
          const presence = info?.lastKnownPresence;
          if (!presence) continue;

          let participantName: string | null = null;
          if (chat.type === "GROUP" && participantJid) {
            const phone = extractPhoneFromJid(participantJid);
            const supplier = phone
              ? await prisma.supplier.findUnique({
                  where: { companyId_phone: { companyId, phone } },
                  select: { id: true, name: true, pushName: true },
                })
              : await prisma.supplier.findFirst({
                  where: { companyId, OR: [{ jid: participantJid }, { lid: participantJid }] },
                  select: { id: true, name: true, pushName: true },
                });
            participantName = getSupplierDisplayName(supplier);
          }

          await publishSupplierWaEvent({
            event: "supplierWa:presence",
            room: `supplier-session:${sessionId}`,
            companyId,
            payload: {
              companyId,
              sessionId,
              chatId: chat.id,
              presence,
              ...(participantName ? { participantName } : {}),
            },
          });
        }
      } catch {
        // non-fatal presence error
      }
    });

    return await initialReadyPromise;
  }

  public async disconnectSession(sessionId: string): Promise<{ sessionId: string; status: "DISCONNECTED" }> {
    const dbSession = await prisma.supplierWhatsAppSession.findUnique({
      where: { id: sessionId },
      select: { id: true, companyId: true },
    });

    const active = this.sessions.get(sessionId);
    const companyId = active?.companyId ?? dbSession?.companyId;

    // 1. Immediately signal cancellation and detach the active session so any in-flight
    //    group sync / history sync aborts right away instead of continuing in the background.
    if (active) {
      active.isDisconnecting = true;
      active.abortController.abort();
      if (active.reconnectTimer) {
        clearTimeout(active.reconnectTimer);
      }
      this.sessions.delete(sessionId);
    }

    // 2. Mark DISCONNECTED in DB and broadcast immediately so chats close right away
    //    even if sock.logout() takes a few seconds.
    if (dbSession) {
      await prisma.supplierWhatsAppSession.update({
        where: { id: sessionId },
        data: { status: "DISCONNECTED", phoneNumber: null, jid: null, lastError: null },
      });
    }

    if (companyId) {
      await publishSupplierWaEvent({
        event: "supplierWa:status",
        room: `suppliers-admin:${companyId}`,
        companyId,
        payload: {
          companyId,
          sessionId,
          status: "DISCONNECTED",
          phoneNumber: null,
          lastError: null,
        },
      });
    }

    // 3. Best-effort logout with a short timeout so an active sync never blocks disconnect
    if (active) {
      try {
        await Promise.race([
          active.sock.logout(),
          new Promise<void>((resolve) => setTimeout(resolve, 4000)),
        ]);
      } catch {
        // ignore logout errors
      }
      try {
        active.sock.end(undefined);
      } catch {
        // ignore close errors
      }
      await active.clearState();
    } else {
      await prisma.supplierWhatsAppAuth.deleteMany({ where: { sessionId } });
    }

    return { sessionId, status: "DISCONNECTED" };
  }

  private async syncPhonebookContact(
    companyId: string,
    contact: {
      jid: string;
      lid?: string | null;
      phonebookName?: string | null;
      pushName?: string | null;
    },
  ): Promise<void> {
    const phone = extractPhoneFromJid(contact.jid);
    if (!phone) return;

    const cleanPhonebookName = contact.phonebookName?.trim() || null;
    const cleanPushName = contact.pushName?.trim() || null;
    const lid = this.normalizeLid(contact.lid);
    const normalizedJid = `${phone}@s.whatsapp.net`;

    try {
      const existing = await prisma.supplier.findUnique({
        where: { companyId_phone: { companyId, phone } },
      });

      if (existing) {
        const updateData: Record<string, any> = {};
        if (lid && existing.lid !== lid) updateData.lid = lid;
        if (cleanPushName && existing.pushName !== cleanPushName) {
          updateData.pushName = cleanPushName;
        }
        // Populate name from linked phone's address book unless manually overridden in CRM
        if (cleanPhonebookName && !existing.isRegistered && existing.name !== cleanPhonebookName) {
          updateData.name = cleanPhonebookName;
        }
        if (Object.keys(updateData).length > 0) {
          await prisma.supplier.update({
            where: { id: existing.id },
            data: updateData,
          });
        }
        if (lid) {
          await this.mergeLidSupplierIntoCanonical(companyId, existing.id, normalizedJid, lid);
        }
      } else if (cleanPhonebookName || cleanPushName) {
        const created = await prisma.supplier.create({
          data: {
            companyId,
            phone,
            jid: normalizedJid,
            lid,
            name: cleanPhonebookName,
            pushName: cleanPushName,
            isRegistered: false,
          },
        });
        if (lid) {
          await this.mergeLidSupplierIntoCanonical(companyId, created.id, normalizedJid, lid);
        }
      }
    } catch {
      // ignore race conditions / unique conflicts
    }
  }

  private async downloadAvatarToS3(
    sock: WASocket,
    jid: string,
    filePrefix: string,
  ): Promise<string | null> {
    try {
      const waUrl = await Promise.race([
        sock.profilePictureUrl(jid, "image"),
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 4000)),
      ]);
      if (!waUrl) return null;

      const resp = await axios.get<ArrayBuffer>(waUrl, {
        responseType: "arraybuffer",
        timeout: 8000,
      });
      const buffer = Buffer.from(resp.data);
      if (buffer.length === 0) return null;

      const contentType =
        (resp.headers["content-type"] as string | undefined)?.split(";")[0]?.trim() ||
        "image/jpeg";
      const ext = contentType.split("/")[1] || "jpg";
      return await uploadToS3(buffer, `${filePrefix}.${ext}`, contentType);
    } catch {
      return null;
    }
  }

  private async refreshChatAvatar(
    sock: WASocket,
    chatId: string,
    remoteJid: string,
    supplierId?: string | null,
  ): Promise<void> {
    const s3Url = await this.downloadAvatarToS3(sock, remoteJid, `supplier-chat-avatar-${chatId}`);
    if (!s3Url) return;
    try {
      await prisma.supplierChat.update({
        where: { id: chatId },
        data: { avatarUrl: s3Url },
      });
      if (supplierId) {
        await prisma.supplier.update({
          where: { id: supplierId },
          data: { avatarUrl: s3Url },
        });
      }
    } catch {
      // ignore
    }
  }

  private async refreshSupplierAvatar(
    sock: WASocket,
    supplierId: string,
    jid: string,
  ): Promise<void> {
    const s3Url = await this.downloadAvatarToS3(sock, jid, `supplier-avatar-${supplierId}`);
    if (!s3Url) return;
    try {
      await prisma.supplier.update({
        where: { id: supplierId },
        data: { avatarUrl: s3Url },
      });
    } catch {
      // ignore
    }
  }

  private normalizeLid(lid: string | null | undefined): string | null {
    if (!lid || !lid.includes("@lid")) return null;
    try {
      const normalized = jidNormalizedUser(lid.trim());
      return normalized.endsWith("@lid") ? normalized : null;
    } catch {
      return null;
    }
  }

  private async resolvePnFromLid(
    sock: WASocket | null | undefined,
    lid: string,
  ): Promise<string | null> {
    if (!sock || !lid.endsWith("@lid")) return null;
    try {
      const lidMapping = (sock as any).signalRepository?.lidMapping;
      if (lidMapping && typeof lidMapping.getPNForLID === "function") {
        const pn = await lidMapping.getPNForLID(lid);
        if (pn && !pn.endsWith("@lid")) {
          return jidNormalizedUser(pn);
        }
      }
    } catch {
      // ignore lookup errors
    }
    return null;
  }

  private async resolveLidFromPn(
    sock: WASocket | null | undefined,
    pnJid: string,
  ): Promise<string | null> {
    if (!sock || !pnJid || pnJid.endsWith("@g.us") || pnJid.endsWith("@lid")) return null;
    try {
      const lidMapping = (sock as any).signalRepository?.lidMapping;
      if (lidMapping && typeof lidMapping.getLIDForPN === "function") {
        const lid = await lidMapping.getLIDForPN(jidNormalizedUser(pnJid));
        return this.normalizeLid(lid);
      }
    } catch {
      // ignore lookup errors
    }
    return null;
  }

  /**
   * When a supplier's real phone JID and LID become linked, merge any synthetic
   * `lid_...` supplier record and any `@lid`-keyed direct chat into the canonical
   * phone-based supplier & chat so outgoing and incoming messages always stay unified.
   */
  private async mergeLidSupplierIntoCanonical(
    companyId: string,
    canonicalSupplierId: string,
    canonicalJid: string,
    rawLid: string,
  ): Promise<void> {
    const lid = this.normalizeLid(rawLid);
    if (!lid) return;
    const lidKey = lid.split("@")[0] || lid;

    try {
      // 1. Merge any direct chats keyed by the @lid JID into the canonical @s.whatsapp.net chat
      const lidChats = await prisma.supplierChat.findMany({
        where: { companyId, type: "DIRECT", remoteJid: lid },
      });

      for (const lidChat of lidChats) {
        const canonicalChat = await prisma.supplierChat.findUnique({
          where: {
            sessionId_remoteJid: { sessionId: lidChat.sessionId, remoteJid: canonicalJid },
          },
        });

        if (canonicalChat) {
          await prisma.supplierMessage.updateMany({
            where: { chatId: lidChat.id },
            data: { chatId: canonicalChat.id },
          });

          const newestLastMessageAt =
            lidChat.lastMessageAt &&
            (!canonicalChat.lastMessageAt ||
              lidChat.lastMessageAt.getTime() > canonicalChat.lastMessageAt.getTime())
              ? lidChat.lastMessageAt
              : canonicalChat.lastMessageAt;

          await prisma.supplierChat.update({
            where: { id: canonicalChat.id },
            data: {
              supplierId: canonicalSupplierId,
              lastMessageAt: newestLastMessageAt,
              unreadCount: canonicalChat.unreadCount + lidChat.unreadCount,
            },
          });

          await prisma.supplierChat.delete({ where: { id: lidChat.id } }).catch(() => {});
        } else {
          await prisma.supplierChat.update({
            where: { id: lidChat.id },
            data: {
              remoteJid: canonicalJid,
              supplierId: canonicalSupplierId,
            },
          });
        }
      }

      // 2. Merge any synthetic `lid_...` supplier rows into the canonical supplier
      const duplicateSuppliers = await prisma.supplier.findMany({
        where: {
          companyId,
          id: { not: canonicalSupplierId },
          OR: [{ lid }, { jid: lid }, { phone: `lid_${lidKey}` }],
        },
      });

      for (const dup of duplicateSuppliers) {
        await prisma.supplierMessage.updateMany({
          where: { senderSupplierId: dup.id },
          data: { senderSupplierId: canonicalSupplierId },
        });
        await prisma.supplierChat.updateMany({
          where: { supplierId: dup.id },
          data: { supplierId: canonicalSupplierId },
        });

        const dupParticipants = await prisma.supplierChatParticipant.findMany({
          where: { supplierId: dup.id },
        });
        for (const dp of dupParticipants) {
          const existsInGroup = await prisma.supplierChatParticipant.findUnique({
            where: { chatId_supplierId: { chatId: dp.chatId, supplierId: canonicalSupplierId } },
          });
          if (existsInGroup) {
            await prisma.supplierChatParticipant.delete({ where: { id: dp.id } }).catch(() => {});
          } else {
            await prisma.supplierChatParticipant.update({
              where: { id: dp.id },
              data: { supplierId: canonicalSupplierId },
            });
          }
        }

        const canonical = await prisma.supplier.findUnique({
          where: { id: canonicalSupplierId },
          select: { pushName: true, avatarUrl: true, lid: true },
        });
        const patch: Record<string, any> = {};
        if (canonical && !canonical.lid) patch.lid = lid;
        if (canonical && !canonical.pushName && dup.pushName) patch.pushName = dup.pushName;
        if (canonical && !canonical.avatarUrl && dup.avatarUrl) patch.avatarUrl = dup.avatarUrl;
        if (Object.keys(patch).length > 0) {
          await prisma.supplier.update({ where: { id: canonicalSupplierId }, data: patch });
        }

        await prisma.supplier.delete({ where: { id: dup.id } }).catch(() => {});
      }
    } catch (err) {
      console.error(`[supplierWa] Failed merging LID ${lid} into ${canonicalJid}:`, err);
    }
  }

  private async handleLidMappingUpdate(
    companyId: string,
    rawPn: string,
    rawLid: string,
  ): Promise<void> {
    const phone = extractPhoneFromJid(rawPn);
    const lid = this.normalizeLid(rawLid);
    if (!phone || !lid) return;

    const normalizedJid = `${phone}@s.whatsapp.net`;
    const lidKey = lid.split("@")[0] || lid;

    const existingByPhone = await prisma.supplier.findUnique({
      where: { companyId_phone: { companyId, phone } },
    });

    if (existingByPhone) {
      if (existingByPhone.lid !== lid) {
        await prisma.supplier.update({
          where: { id: existingByPhone.id },
          data: { lid },
        });
      }
      await this.mergeLidSupplierIntoCanonical(companyId, existingByPhone.id, normalizedJid, lid);
      return;
    }

    // If a synthetic lid_... supplier already exists, upgrade it in place to the real phone & JID
    const existingByLid = await prisma.supplier.findFirst({
      where: {
        companyId,
        OR: [{ lid }, { jid: lid }, { phone: `lid_${lidKey}` }],
      },
    });
    if (existingByLid) {
      await prisma.supplier.update({
        where: { id: existingByLid.id },
        data: { phone, jid: normalizedJid, lid },
      });
      await this.mergeLidSupplierIntoCanonical(companyId, existingByLid.id, normalizedJid, lid);
    }
  }

  private async findOrCreateSupplierByJid(
    companyId: string,
    primaryJid: string,
    options?: { altJid?: string | null; pushName?: string | null; sock?: WASocket | null },
  ) {
    let lidCandidate = primaryJid.includes("@lid")
      ? this.normalizeLid(primaryJid)
      : options?.altJid?.includes("@lid")
        ? this.normalizeLid(options.altJid)
        : null;

    let phoneJid = !primaryJid.includes("@lid")
      ? primaryJid
      : options?.altJid && !options.altJid.includes("@lid")
        ? options.altJid
        : null;

    // In Baileys v7, incoming messages frequently arrive with an @lid remoteJid and no altJid.
    // Query Baileys' internal LID -> PN mapping store so registered suppliers are always matched!
    if (!phoneJid && lidCandidate && options?.sock) {
      phoneJid = await this.resolvePnFromLid(options.sock, lidCandidate);
    }

    const phone = extractPhoneFromJid(phoneJid);

    if (phone) {
      const normalizedJid = `${phone}@s.whatsapp.net`;
      const existing = await prisma.supplier.findUnique({
        where: { companyId_phone: { companyId, phone } },
      });

      if (!lidCandidate && options?.sock && !existing?.lid) {
        lidCandidate = await this.resolveLidFromPn(options.sock, normalizedJid);
      }

      if (existing) {
        const updateData: Record<string, any> = {};
        if (lidCandidate && existing.lid !== lidCandidate) updateData.lid = lidCandidate;
        if (options?.pushName && existing.pushName !== options.pushName) {
          updateData.pushName = options.pushName;
        }
        const supplier =
          Object.keys(updateData).length > 0
            ? await prisma.supplier.update({ where: { id: existing.id }, data: updateData })
            : existing;

        if (lidCandidate) {
          await this.mergeLidSupplierIntoCanonical(companyId, supplier.id, normalizedJid, lidCandidate);
        }
        return supplier;
      }

      const created = await prisma.supplier.create({
        data: {
          companyId,
          phone,
          jid: normalizedJid,
          lid: lidCandidate,
          pushName: options?.pushName ?? null,
          isRegistered: false,
        },
      });
      if (lidCandidate) {
        await this.mergeLidSupplierIntoCanonical(companyId, created.id, normalizedJid, lidCandidate);
      }
      return created;
    }

    if (lidCandidate) {
      const byLid = await prisma.supplier.findFirst({
        where: { companyId, lid: lidCandidate },
      });
      if (byLid) {
        if (options?.pushName && byLid.pushName !== options.pushName) {
          return prisma.supplier.update({
            where: { id: byLid.id },
            data: { pushName: options.pushName },
          });
        }
        return byLid;
      }

      const lidKey = lidCandidate.split("@")[0] || lidCandidate;
      return prisma.supplier.upsert({
        where: { companyId_jid: { companyId, jid: lidCandidate } },
        create: {
          companyId,
          phone: `lid_${lidKey}`,
          jid: lidCandidate,
          lid: lidCandidate,
          pushName: options?.pushName ?? null,
          isRegistered: false,
        },
        update: {
          ...(options?.pushName ? { pushName: options.pushName } : {}),
        },
      });
    }

    return null;
  }

  private async handleIncomingMessage(
    sessionId: string,
    companyId: string,
    sock: WASocket,
    msg: WAMessage,
    options?: { isHistorySync?: boolean },
  ): Promise<void> {
    if (this.isSessionCancelled(sessionId)) return;
    const remoteJid = msg.key?.remoteJid;
    if (!remoteJid) return;
    if (
      remoteJid === "status@broadcast" ||
      remoteJid.endsWith("@broadcast") ||
      remoteJid.endsWith("@newsletter")
    ) {
      return;
    }

    const content = unwrapMessageContent(msg);
    if (!content) return;

    if (content.protocolMessage) {
      const protocol = content.protocolMessage;
      const targetWaId = protocol.key?.id;

      // 1. Incoming "Delete for Everyone" (REVOKE)
      if (
        protocol.type === proto.Message.ProtocolMessage.Type.REVOKE &&
        targetWaId
      ) {
        const targetMsg = await prisma.supplierMessage.findUnique({
          where: { companyId_waMessageId: { companyId, waMessageId: targetWaId } },
          select: { id: true, chatId: true, isDeleted: true, chat: { select: { sessionId: true } } },
        });
        if (!targetMsg || targetMsg.isDeleted) return;

        const deletedAt = new Date();
        await prisma.supplierMessage.update({
          where: { id: targetMsg.id },
          data: {
            isDeleted: true,
            deletedAt,
            content: null,
            mediaUrl: null,
            mediaMimeType: null,
            mediaFileName: null,
            reactions: [],
          },
        });

        const targetSessionId = targetMsg.chat?.sessionId ?? sessionId;
        if (!this.isSessionCancelled(targetSessionId)) {
          await publishSupplierWaEvent({
            event: "supplierWa:messageDeleted",
            room: `supplier-session:${targetSessionId}`,
            companyId,
            payload: {
              companyId,
              sessionId: targetSessionId,
              chatId: targetMsg.chatId,
              messageId: targetMsg.id,
              deletedAt: deletedAt.toISOString(),
            },
          });
        }
        return;
      }

      // 2. Incoming Message Edit (MESSAGE_EDIT)
      if (
        protocol.type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT &&
        targetWaId &&
        protocol.editedMessage
      ) {
        const edited = protocol.editedMessage;
        const newContent =
          edited.conversation ??
          edited.extendedTextMessage?.text ??
          edited.imageMessage?.caption ??
          edited.videoMessage?.caption ??
          edited.documentMessage?.caption ??
          null;
        if (newContent == null) return;

        const targetMsg = await prisma.supplierMessage.findUnique({
          where: { companyId_waMessageId: { companyId, waMessageId: targetWaId } },
          select: { id: true, chatId: true, isDeleted: true, chat: { select: { sessionId: true } } },
        });
        if (!targetMsg || targetMsg.isDeleted) return;

        const editedAt = new Date();
        await prisma.supplierMessage.update({
          where: { id: targetMsg.id },
          data: {
            content: newContent,
            isEdited: true,
            editedAt,
          },
        });

        const targetSessionId = targetMsg.chat?.sessionId ?? sessionId;
        if (!this.isSessionCancelled(targetSessionId)) {
          const companySuppliers = await prisma.supplier.findMany({
            where: { companyId },
            select: { id: true, name: true, phone: true, jid: true, lid: true },
          });
          const mentionMap = buildMentionLookupMap(companySuppliers);
          const maskedContent =
            serializeSupplierMessage(
              {
                id: targetMsg.id,
                chatId: targetMsg.chatId,
                direction: "INCOMING",
                status: "DELIVERED",
                type: "text",
                content: newContent,
                createdAt: editedAt,
              },
              false,
              mentionMap,
            ).content ?? newContent;

          await publishSupplierWaEvent({
            event: "supplierWa:messageEdited",
            room: `supplier-session:${targetSessionId}`,
            companyId,
            payload: {
              companyId,
              sessionId: targetSessionId,
              chatId: targetMsg.chatId,
              messageId: targetMsg.id,
              content: maskedContent,
              isEdited: true,
              editedAt: editedAt.toISOString(),
            },
          });
        }
        return;
      }

      return;
    }

    if (content.senderKeyDistributionMessage && Object.keys(content).length === 1) {
      return;
    }

    // Handle incoming WhatsApp emoji reactions on existing messages
    if (content.reactionMessage) {
      const targetWaId = content.reactionMessage.key?.id;
      const emoji = content.reactionMessage.text ?? "";
      if (!targetWaId) return;

      const targetMsg = await prisma.supplierMessage.findUnique({
        where: { companyId_waMessageId: { companyId, waMessageId: targetWaId } },
        select: { id: true, chatId: true, reactions: true, chat: { select: { sessionId: true } } },
      });
      if (!targetMsg) return;

      const isGroupReact = remoteJid.endsWith("@g.us");
      const isFromMeReact = Boolean(msg.key?.fromMe);
      const keyAnyReact = msg.key as any;
      const actorRawJid = isGroupReact ? (keyAnyReact?.participant || remoteJid) : remoteJid;
      const actorAltJid = isGroupReact
        ? (keyAnyReact?.participantAlt ?? null)
        : (keyAnyReact?.remoteJidAlt ?? null);

      let actorId = "self";
      let actorName = "موظف";
      const actorType = isFromMeReact ? "USER" : "SUPPLIER";

      if (!isFromMeReact) {
        const actorSupplier = await this.findOrCreateSupplierByJid(companyId, actorRawJid, {
          altJid: actorAltJid,
          pushName: msg.pushName ?? null,
          sock,
        });
        if (actorSupplier) {
          actorId = actorSupplier.id;
          actorName = getSupplierDisplayName(actorSupplier);
        }
      }

      const currentList: any[] = Array.isArray(targetMsg.reactions)
        ? (targetMsg.reactions as any[])
        : [];
      const filtered = currentList.filter(
        (r) => !(r.actorType === actorType && r.actorId === actorId),
      );
      if (emoji) {
        filtered.push({
          emoji,
          actorType,
          actorId,
          actorName,
          createdAt: new Date().toISOString(),
        });
      }

      await prisma.supplierMessage.update({
        where: { id: targetMsg.id },
        data: { reactions: filtered },
      });

      const targetSessionId = targetMsg.chat?.sessionId ?? sessionId;
      await publishSupplierWaEvent({
        event: "supplierWa:messageReaction",
        room: `supplier-session:${targetSessionId}`,
        companyId,
        payload: {
          companyId,
          sessionId: targetSessionId,
          chatId: targetMsg.chatId,
          messageId: targetMsg.id,
          reactions: filtered,
        },
      });
      return;
    }

    const waMessageId = msg.key?.id ?? null;
    if (waMessageId) {
      // Skip echoed outgoing messages we just sent from the CRM
      if (msg.key?.fromMe && this.sentMessageStore.has(waMessageId)) {
        return;
      }
      const duplicate = await prisma.supplierMessage.findUnique({
        where: { companyId_waMessageId: { companyId, waMessageId } },
        select: { id: true },
      });
      if (duplicate) return;
    }

    const isGroup = remoteJid.endsWith("@g.us");
    const isFromMe = Boolean(msg.key?.fromMe);
    const direction = isFromMe ? "OUTGOING" : "INCOMING";

    const keyAny = msg.key as any;
    const senderRawJid = isGroup ? (keyAny?.participant || remoteJid) : remoteJid;
    const senderAltJid = isGroup
      ? (keyAny?.participantAlt ?? null)
      : (keyAny?.remoteJidAlt ?? null);

    let senderSupplier = null;
    if (!isFromMe) {
      senderSupplier = await this.findOrCreateSupplierByJid(companyId, senderRawJid, {
        altJid: senderAltJid,
        pushName: msg.pushName ?? null,
        sock,
      });
    }

    const directSupplier = !isGroup
      ? (senderSupplier ??
          (await this.findOrCreateSupplierByJid(companyId, remoteJid, {
            altJid: keyAny?.remoteJidAlt ?? null,
            sock,
          })))
      : null;

    // WhatsApp often delivers live messages with an @lid remoteJid while the existing chat
    // is keyed by the normalized phone JID (@s.whatsapp.net). Resolve the canonical JID first
    // so findUnique/upsert never fails with P2002 on (sessionId, remoteJid).
    const canonicalRemoteJid = !isGroup && directSupplier?.jid ? directSupplier.jid : remoteJid;

    let chat = await prisma.supplierChat.findUnique({
      where: { sessionId_remoteJid: { sessionId, remoteJid: canonicalRemoteJid } },
      include: {
        session: { select: { id: true, label: true } },
        supplier: true,
        participants: { include: { supplier: true } },
      },
    });

    if (!chat && canonicalRemoteJid !== remoteJid) {
      chat = await prisma.supplierChat.findUnique({
        where: { sessionId_remoteJid: { sessionId, remoteJid } },
        include: {
          session: { select: { id: true, label: true } },
          supplier: true,
          participants: { include: { supplier: true } },
        },
      });
    }

    if (!chat) {
      if (isGroup) {
        try {
          const meta = await sock.groupMetadata(remoteJid);
          await this.upsertGroupMetadata(sessionId, companyId, meta);
          chat = await prisma.supplierChat.findUnique({
            where: { sessionId_remoteJid: { sessionId, remoteJid } },
            include: {
              session: { select: { id: true, label: true } },
              supplier: true,
              participants: { include: { supplier: true } },
            },
          });
        } catch {
          chat = await prisma.supplierChat.upsert({
            where: { sessionId_remoteJid: { sessionId, remoteJid } },
            create: {
              companyId,
              sessionId,
              type: "GROUP",
              remoteJid,
              subject: "مجموعة موردين",
            },
            update: {},
            include: {
              session: { select: { id: true, label: true } },
              supplier: true,
              participants: { include: { supplier: true } },
            },
          });
        }
      } else {
        chat = await prisma.supplierChat.upsert({
          where: { sessionId_remoteJid: { sessionId, remoteJid: canonicalRemoteJid } },
          create: {
            companyId,
            sessionId,
            type: "DIRECT",
            remoteJid: canonicalRemoteJid,
            supplierId: directSupplier?.id ?? null,
          },
          update: {
            ...(directSupplier?.id ? { supplierId: directSupplier.id } : {}),
          },
          include: {
            session: { select: { id: true, label: true } },
            supplier: true,
            participants: { include: { supplier: true } },
          },
        });
      }
    }

    if (!chat) return;

    let msgType = "text";
    let textBody: string | null = null;
    let mediaUrl: string | null = null;
    let mediaMimeType: string | null = null;
    let mediaFileName: string | null = null;

    if (content.conversation) {
      textBody = content.conversation;
    } else if (content.extendedTextMessage?.text) {
      textBody = content.extendedTextMessage.text;
    } else if (content.imageMessage) {
      msgType = "image";
      textBody = content.imageMessage.caption ?? null;
      mediaMimeType = content.imageMessage.mimetype || "image/jpeg";
      mediaFileName = `supplier-image-${Date.now()}.jpg`;
    } else if (content.videoMessage) {
      msgType = "video";
      textBody = content.videoMessage.caption ?? null;
      mediaMimeType = content.videoMessage.mimetype || "video/mp4";
      mediaFileName = `supplier-video-${Date.now()}.mp4`;
    } else if (content.audioMessage) {
      msgType = "audio";
      mediaMimeType = content.audioMessage.mimetype || "audio/ogg";
      mediaFileName = `supplier-audio-${Date.now()}.ogg`;
    } else if (content.documentMessage) {
      msgType = "document";
      textBody = content.documentMessage.caption ?? null;
      mediaMimeType = content.documentMessage.mimetype || "application/octet-stream";
      mediaFileName = content.documentMessage.fileName || `supplier-doc-${Date.now()}`;
    } else if (content.stickerMessage) {
      msgType = "sticker";
      mediaMimeType = content.stickerMessage.mimetype || "image/webp";
      mediaFileName = `supplier-sticker-${Date.now()}.webp`;
    } else if (content.locationMessage) {
      msgType = "location";
      textBody = JSON.stringify({
        lat: content.locationMessage.degreesLatitude ?? null,
        long: content.locationMessage.degreesLongitude ?? null,
        name: content.locationMessage.name ?? null,
        address: content.locationMessage.address ?? null,
      });
    } else if (content.contactMessage) {
      msgType = "contacts";
      textBody = JSON.stringify([
        {
          name: content.contactMessage.displayName || "جهة اتصال",
          vcard: content.contactMessage.vcard ?? null,
        },
      ]);
    } else if (content.contactsArrayMessage) {
      msgType = "contacts";
      textBody = JSON.stringify(
        (content.contactsArrayMessage.contacts ?? []).map((c) => ({
          name: c.displayName || "جهة اتصال",
          vcard: c.vcard ?? null,
        })),
      );
    } else if (
      content.pollCreationMessage ||
      content.pollCreationMessageV2 ||
      content.pollCreationMessageV3
    ) {
      const pollMsg =
        content.pollCreationMessage ??
        content.pollCreationMessageV2 ??
        content.pollCreationMessageV3;
      msgType = "poll";
      textBody = JSON.stringify({
        name: pollMsg?.name || "استطلاع",
        options: (pollMsg?.options ?? [])
          .map((o) => o.optionName || "")
          .filter(Boolean),
        selectableOptionsCount: pollMsg?.selectableOptionsCount ?? 0,
      });
    } else {
      return;
    }

    // Cache incoming message proto so replies/quotes to it work natively on WhatsApp
    if (waMessageId && msg.message) {
      this.rememberSentMessage(waMessageId, msg.message);
    }

    const isHistorySync = Boolean(options?.isHistorySync);
    const hasDownloadableMedia =
      msgType !== "text" &&
      msgType !== "location" &&
      msgType !== "contacts" &&
      msgType !== "poll" &&
      Boolean(mediaMimeType) &&
      Boolean(mediaFileName);

    // During live messages, download media before saving; during history sync, save the
    // message immediately with its real timestamp and upload media in the background so
    // history sync finishes in seconds instead of blocking on every image/video.
    if (hasDownloadableMedia && !isHistorySync && mediaMimeType && mediaFileName) {
      try {
        const buffer = (await downloadMediaMessage(
          msg,
          "buffer",
          {},
          {
            logger: logger as any,
            reuploadRequest: sock.updateMediaMessage,
          },
        )) as Buffer;
        if (buffer && buffer.length > 0) {
          mediaUrl = await uploadToS3(buffer, mediaFileName, mediaMimeType);
        }
      } catch (err) {
        console.error(`[supplierWa] Failed to download/upload media for session ${sessionId}:`, err);
      }
    }

    const contextInfo =
      content.extendedTextMessage?.contextInfo ||
      content.imageMessage?.contextInfo ||
      content.videoMessage?.contextInfo ||
      content.documentMessage?.contextInfo ||
      content.audioMessage?.contextInfo;

    let quotedMessageId: string | null = null;
    if (contextInfo?.stanzaId) {
      const quoted = await prisma.supplierMessage.findUnique({
        where: {
          companyId_waMessageId: { companyId, waMessageId: contextInfo.stanzaId },
        },
        select: { id: true },
      });
      quotedMessageId = quoted?.id ?? null;
    }

    const messageTimestamp = extractMessageTimestamp(msg.messageTimestamp);

    let savedMessage;
    try {
      savedMessage = await prisma.supplierMessage.create({
        data: {
          companyId,
          chatId: chat.id,
          waMessageId,
          direction,
          status: isFromMe ? "SENT" : "DELIVERED",
          senderSupplierId: senderSupplier?.id ?? null,
          type: msgType,
          content: textBody,
          mediaUrl,
          mediaMimeType,
          mediaFileName,
          quotedMessageId,
          createdAt: messageTimestamp,
        },
        include: {
          senderSupplier: true,
          sentByUser: { select: { id: true, name: true, profileImageUrl: true } },
          quotedMessage: {
            include: {
              senderSupplier: true,
              sentByUser: { select: { id: true, name: true, profileImageUrl: true } },
            },
          },
        },
      });
    } catch (err: any) {
      if (err?.code === "P2002") {
        // Race condition: message was already saved by sendMessage or another event
        return;
      }
      throw err;
    }

    const shouldAdvanceLastMessageAt =
      !chat.lastMessageAt || messageTimestamp.getTime() >= chat.lastMessageAt.getTime();

    const updatedChat = await prisma.supplierChat.update({
      where: { id: chat.id },
      data: {
        ...(shouldAdvanceLastMessageAt ? { lastMessageAt: messageTimestamp } : {}),
        ...(!isFromMe && !isHistorySync ? { unreadCount: { increment: 1 }, isArchived: false } : {}),
      },
    });

    if (hasDownloadableMedia && isHistorySync && mediaMimeType && mediaFileName) {
      const targetMsgId = savedMessage.id;
      const mime = mediaMimeType;
      const fileName = mediaFileName;
      void (async () => {
        if (this.isSessionCancelled(sessionId)) return;
        try {
          const buffer = (await Promise.race([
            downloadMediaMessage(
              msg,
              "buffer",
              {},
              {
                logger: logger as any,
                reuploadRequest: sock.updateMediaMessage,
              },
            ),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 10_000)),
          ])) as Buffer | null;
          if (!buffer || buffer.length === 0 || this.isSessionCancelled(sessionId)) return;
          const uploadedUrl = await uploadToS3(buffer, fileName, mime);
          await prisma.supplierMessage.update({
            where: { id: targetMsgId },
            data: { mediaUrl: uploadedUrl },
          });
        } catch {
          // non-fatal background history media upload
        }
      })();
    }

    if (!chat.avatarUrl) {
      void this.refreshChatAvatar(sock, chat.id, chat.remoteJid, chat.supplierId);
    }
    if (senderSupplier && !senderSupplier.avatarUrl && senderSupplier.jid) {
      void this.refreshSupplierAvatar(sock, senderSupplier.id, senderSupplier.jid);
    }

    if (isHistorySync) {
      return;
    }

    const companySuppliers = await prisma.supplier.findMany({
      where: { companyId },
      select: { id: true, name: true, phone: true, jid: true, lid: true },
    });
    const mentionMap = buildMentionLookupMap(companySuppliers);

    const maskedMessage = serializeSupplierMessage(savedMessage, false, mentionMap);

    if (!updatedChat.isHidden && !this.isSessionCancelled(sessionId)) {
      await publishSupplierWaEvent({
        event: "supplierWa:newMessage",
        room: `supplier-session:${sessionId}`,
        companyId,
        payload: {
          companyId,
          sessionId,
          chatId: chat.id,
          message: maskedMessage,
          unreadCount: updatedChat.unreadCount,
        },
      });

      if (!isFromMe) {
        const sessionAccess = await prisma.supplierWhatsAppSession.findUnique({
          where: { id: sessionId },
          select: {
            assignedUsers: { select: { userId: true } },
            assignedTeams: { select: { teamId: true } },
          },
        });

        const directUserIds = new Set(
          sessionAccess?.assignedUsers.map((a) => a.userId) ?? [],
        );
        const assignedTeamIds =
          sessionAccess?.assignedTeams.map((a) => a.teamId) ?? [];

        const companyUsers = await prisma.user.findMany({
          where: {
            isActive: true,
            OR: [
              { companyId },
              { department: { companyId } },
              { team: { department: { companyId } } },
            ],
          },
          select: {
            id: true,
            teamId: true,
            ledTeam: { select: { id: true } },
            role: { select: { name: true, permissions: true } },
          },
        });

        const recipientIds = companyUsers
          .filter((u) => {
            const roleName = u.role?.name;
            const perms = expandRolePermissions(u.role?.permissions);

            const canManageAll =
              roleName === Roles.ADMIN ||
              roleName === Roles.MANAGER ||
              perms.includes(Permissions.MANAGE_SUPPLIER_WHATSAPP);
            const canReadSupplierChats =
              canManageAll || perms.includes(Permissions.READ_SUPPLIER_CHATS);

            if (!canReadSupplierChats) return false;
            if (canManageAll) return true;
            if (directUserIds.has(u.id)) return true;

            const userTeamIds = [u.teamId, u.ledTeam?.id].filter(
              Boolean,
            ) as string[];
            return userTeamIds.some((teamId) =>
              assignedTeamIds.includes(teamId),
            );
          })
          .map((u) => u.id);

        const readStates = recipientIds.length
          ? await prisma.supplierChatReadState.findMany({
              where: { chatId: chat.id, userId: { in: recipientIds } },
              select: { userId: true, isMuted: true, mutedUntil: true },
            })
          : [];

        const nowMs = Date.now();
        const mutedIds = new Set(
          readStates
            .filter(
              (r) =>
                r.isMuted && (!r.mutedUntil || r.mutedUntil.getTime() > nowMs),
            )
            .map((r) => r.userId),
        );

        notifySupplierMessagePush(
          recipientIds.filter((id) => !mutedIds.has(id)),
          {
            chatId: chat.id,
            messageId: savedMessage.id,
            supplierName: senderSupplier?.name ?? null,
            content: savedMessage.content,
            type: savedMessage.type,
          },
        );
      }
    }
  }

  public async upsertGroupMetadata(
    sessionId: string,
    companyId: string,
    meta: GroupMetadata,
    options?: { silent?: boolean; sessionPhone?: string | null; skipCache?: boolean },
  ) {
    if (this.isSessionCancelled(sessionId)) return null;
    const remoteJid = meta.id;
    // Only cache complete group metadata (groupCreate returns incomplete addressingMode/LIDs)
    if (!options?.skipCache && (meta as any).addressingMode) {
      this.cacheGroupMeta(remoteJid, meta);
    }
    const chat = await prisma.supplierChat.upsert({
      where: { sessionId_remoteJid: { sessionId, remoteJid } },
      create: {
        companyId,
        sessionId,
        type: "GROUP",
        remoteJid,
        subject: meta.subject || "مجموعة موردين",
        description: meta.desc ?? null,
      },
      update: {
        subject: meta.subject || "مجموعة موردين",
        description: meta.desc ?? null,
      },
    });

    const sessionPhone =
      options?.sessionPhone !== undefined
        ? options.sessionPhone
        : (
            await prisma.supplierWhatsAppSession.findUnique({
              where: { id: sessionId },
              select: { phoneNumber: true },
            })
          )?.phoneNumber ?? null;

    // 1. Parse all participants in memory (zero DB calls in loop)
    interface ParsedParticipant {
      phone: string;
      jid: string;
      lid: string | null;
      isAdmin: boolean;
    }

    const sockForLid = this.getSocket(sessionId);
    const sessionLid = this.normalizeLid((sockForLid?.user as any)?.lid);

    const parsedMap = new Map<string, ParsedParticipant>();
    for (const p of meta.participants ?? []) {
      const pAny = p as any;
      const pJid: string = p.id;
      const pAlt: string | null = pAny.phoneNumber || pAny.jid || null;

      const lidCandidate = pJid.includes("@lid")
        ? this.normalizeLid(pJid)
        : pAlt?.includes("@lid")
          ? this.normalizeLid(pAlt)
          : null;
      const phoneJid = !pJid.includes("@lid")
        ? pJid
        : pAlt && !pAlt.includes("@lid")
          ? pAlt
          : null;

      if (sessionLid && lidCandidate && lidCandidate === sessionLid) {
        continue;
      }

      let phone = extractPhoneFromJid(phoneJid);
      if (!phone && lidCandidate) {
        const resolvedPn = await this.resolvePnFromLid(sockForLid, lidCandidate);
        phone = extractPhoneFromJid(resolvedPn);
      }
      if (!phone && lidCandidate) {
        const existingByLid = await prisma.supplier.findFirst({
          where: { companyId, lid: lidCandidate },
          select: { phone: true },
        });
        if (existingByLid && !existingByLid.phone.startsWith("lid_")) {
          phone = existingByLid.phone;
        }
      }
      if (sessionPhone && phone === sessionPhone) {
        continue;
      }

      const isAdmin = p.admin === "admin" || p.admin === "superadmin";
      if (phone) {
        parsedMap.set(phone, {
          phone,
          jid: `${phone}@s.whatsapp.net`,
          lid: lidCandidate,
          isAdmin,
        });
      } else if (lidCandidate) {
        const lidKey = lidCandidate.split("@")[0] || lidCandidate;
        const syntheticPhone = `lid_${lidKey}`;
        parsedMap.set(syntheticPhone, {
          phone: syntheticPhone,
          jid: lidCandidate,
          lid: lidCandidate,
          isAdmin,
        });
      }
    }

    const parsedList = Array.from(parsedMap.values());
    const phones = parsedList.map((x) => x.phone);

    // 2. Bulk-create any missing suppliers in ONE query
    if (parsedList.length > 0) {
      await prisma.supplier.createMany({
        data: parsedList.map((x) => ({
          companyId,
          phone: x.phone,
          jid: x.jid,
          lid: x.lid,
          isRegistered: false,
        })),
        skipDuplicates: true,
      });
    }

    // 3. Fetch all matching supplier IDs in ONE query
    const suppliers =
      phones.length > 0
        ? await prisma.supplier.findMany({
            where: { companyId, phone: { in: phones } },
            select: { id: true, phone: true },
          })
        : [];

    const phoneToId = new Map(suppliers.map((s) => [s.phone, s.id]));
    const activeSupplierIds: string[] = [];
    const adminSupplierIds: string[] = [];
    const participantRows: Array<{ chatId: string; supplierId: string; isAdmin: boolean }> = [];

    for (const p of parsedList) {
      const supplierId = phoneToId.get(p.phone);
      if (!supplierId) continue;
      activeSupplierIds.push(supplierId);
      if (p.isAdmin) adminSupplierIds.push(supplierId);
      participantRows.push({
        chatId: chat.id,
        supplierId,
        isAdmin: p.isAdmin,
      });
    }

    // 4. Bulk sync participants in ONE transaction (1 round-trip to Postgres)
    const txOps: any[] = [
      prisma.supplierChatParticipant.deleteMany({
        where: {
          chatId: chat.id,
          supplierId: { notIn: activeSupplierIds },
        },
      }),
    ];

    if (participantRows.length > 0) {
      txOps.push(
        prisma.supplierChatParticipant.createMany({
          data: participantRows,
          skipDuplicates: true,
        }),
      );
      if (adminSupplierIds.length > 0) {
        txOps.push(
          prisma.supplierChatParticipant.updateMany({
            where: { chatId: chat.id, supplierId: { in: adminSupplierIds } },
            data: { isAdmin: true },
          }),
        );
      }
      txOps.push(
        prisma.supplierChatParticipant.updateMany({
          where: { chatId: chat.id, supplierId: { notIn: adminSupplierIds } },
          data: { isAdmin: false },
        }),
      );
    }

    await prisma.$transaction(txOps);

    if (!chat.avatarUrl && !this.isSessionCancelled(sessionId)) {
      const sockForAvatar = this.getSocket(sessionId);
      if (sockForAvatar) {
        void this.refreshChatAvatar(sockForAvatar, chat.id, remoteJid);
      }
    }

    if (options?.silent || this.isSessionCancelled(sessionId)) {
      return chat;
    }

    const fullChat = await prisma.supplierChat.findUnique({
      where: { id: chat.id },
      include: {
        session: { select: { id: true, label: true } },
        participants: { include: { supplier: true } },
        _count: { select: { participants: true } },
      },
    });

    if (fullChat && !fullChat.isHidden) {
      await publishSupplierWaEvent({
        event: "supplierWa:groupUpdated",
        room: `supplier-session:${sessionId}`,
        companyId,
        payload: {
          companyId,
          sessionId,
          chatId: fullChat.id,
          chat: serializeSupplierChat(fullChat, false),
        },
      });
    }

    return fullChat;
  }

  public async syncGroups(sessionId: string): Promise<{ syncedCount: number; aborted?: boolean }> {
    const active = this.getActiveSession(sessionId);
    if (!active || this.isSessionCancelled(sessionId, active)) {
      return { syncedCount: 0, aborted: true };
    }

    const dbSession = await prisma.supplierWhatsAppSession.findUnique({
      where: { id: sessionId },
      select: { phoneNumber: true },
    });

    if (this.isSessionCancelled(sessionId, active)) {
      return { syncedCount: 0, aborted: true };
    }

    // Abort immediately if the session disconnects while waiting for WhatsApp to return the groups list
    const abortSignal = active.abortController.signal;
    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<null>((resolve) => {
      if (abortSignal.aborted) {
        resolve(null);
        return;
      }
      onAbort = () => resolve(null);
      abortSignal.addEventListener("abort", onAbort, { once: true });
    });

    let groupsMap: Record<string, GroupMetadata> | null;
    try {
      groupsMap = await Promise.race([
        active.sock.groupFetchAllParticipating(),
        abortPromise,
      ]);
    } catch (err) {
      if (this.isSessionCancelled(sessionId, active)) {
        console.log(`[supplierWa] Group sync aborted during fetch for session ${sessionId}`);
        return { syncedCount: 0, aborted: true };
      }
      throw err;
    } finally {
      if (onAbort) {
        abortSignal.removeEventListener("abort", onAbort);
      }
    }

    if (!groupsMap || this.isSessionCancelled(sessionId, active)) {
      console.log(`[supplierWa] Group sync aborted before processing for session ${sessionId}`);
      return { syncedCount: 0, aborted: true };
    }

    const groups = Object.values(groupsMap);
    console.log(`[supplierWa] Syncing ${groups.length} group(s) for session ${sessionId}...`);

    // Process in parallel batches of 5 for fast syncing over remote Postgres (Neon)
    const BATCH_SIZE = 5;
    let syncedCount = 0;
    for (let i = 0; i < groups.length; i += BATCH_SIZE) {
      if (this.isSessionCancelled(sessionId, active)) {
        console.log(
          `[supplierWa] Group sync stopped after ${syncedCount}/${groups.length} group(s) for session ${sessionId} (disconnected)`,
        );
        return { syncedCount, aborted: true };
      }

      const batch = groups.slice(i, i + BATCH_SIZE);
      await Promise.all(
        batch.map(async (meta) => {
          if (this.isSessionCancelled(sessionId, active)) return;
          try {
            await this.upsertGroupMetadata(sessionId, active.companyId, meta, {
              silent: true,
              sessionPhone: dbSession?.phoneNumber ?? null,
            });
            if (!this.isSessionCancelled(sessionId, active)) {
              syncedCount++;
            }
          } catch (err: any) {
            if (!this.isSessionCancelled(sessionId, active)) {
              console.error(`[supplierWa] Failed syncing group ${meta.id}:`, err?.message || err);
            }
          }
        }),
      );
    }

    console.log(`[supplierWa] Finished syncing ${syncedCount}/${groups.length} group(s) for session ${sessionId}`);
    return { syncedCount };
  }

  public async checkWhatsApp(
    sessionId: string,
    phone: string,
  ): Promise<{ exists: boolean; jid: string | null }> {
    const sock = this.getSocket(sessionId);
    if (!sock) {
      throw new Error("جلسة واتساب الموردين غير متصلة حالياً");
    }
    const cleanPhone = phone.replace(/\D/g, "");
    const results = await sock.onWhatsApp(cleanPhone);
    const first = results?.[0];
    return {
      exists: Boolean(first?.exists),
      jid: first?.jid ? jidNormalizedUser(first.jid) : null,
    };
  }

  public async sendMessage(
    sessionId: string,
    params: {
      companyId: string;
      messageId: string;
      chatId: string;
      remoteJid: string;
      type: string;
      content?: string | null;
      mediaUrl?: string | null;
      mediaMimeType?: string | null;
      mediaFileName?: string | null;
      lat?: number | null;
      long?: number | null;
      contacts?: Array<{ name: string; phone: string }> | null;
      mentions?: string[] | null;
      quotedContext?: {
        waMessageId: string;
        direction: "INCOMING" | "OUTGOING";
        content?: string | null;
        participantJid?: string | null;
      } | null;
    },
  ): Promise<{ waMessageId: string | null }> {
    const sock = this.getSocket(sessionId);
    if (!sock) {
      await prisma.supplierMessage.update({
        where: { id: params.messageId },
        data: { status: "FAILED" },
      });
      await publishSupplierWaEvent({
        event: "supplierWa:messageStatus",
        room: `supplier-session:${sessionId}`,
        companyId: params.companyId,
        payload: {
          companyId: params.companyId,
          sessionId,
          chatId: params.chatId,
          messageId: params.messageId,
          status: "FAILED",
        },
      });
      throw new Error("جلسة واتساب الموردين غير متصلة حالياً");
    }

    try {
      let waPayload: any;
      if (params.type === "sticker" && params.mediaUrl) {
        waPayload = {
          sticker: { url: params.mediaUrl },
        };
      } else if (params.type === "image" && params.mediaUrl) {
        waPayload = {
          image: { url: params.mediaUrl },
          caption: params.content || undefined,
        };
      } else if (params.type === "video" && params.mediaUrl) {
        waPayload = {
          video: { url: params.mediaUrl },
          caption: params.content || undefined,
        };
      } else if (params.type === "audio" && params.mediaUrl) {
        const isOggOpus = Boolean(params.mediaMimeType?.toLowerCase().includes("ogg"));
        if (isOggOpus) {
          try {
            const resp = await axios.get<ArrayBuffer>(params.mediaUrl, {
              responseType: "arraybuffer",
              timeout: 15_000,
            });
            const audioBuffer = Buffer.from(resp.data);
            const { seconds, waveform } = await extractAudioMetadata(audioBuffer);
            waPayload = {
              audio: audioBuffer,
              mimetype: "audio/ogg; codecs=opus",
              ptt: true,
              seconds,
              waveform,
            };
          } catch (err) {
            console.error("[supplierWa] Failed preparing audio buffer/waveform, falling back to URL:", err);
            waPayload = {
              audio: { url: params.mediaUrl },
              mimetype: "audio/ogg; codecs=opus",
              ptt: true,
            };
          }
        } else {
          waPayload = {
            audio: { url: params.mediaUrl },
            mimetype: params.mediaMimeType || "audio/mpeg",
            ptt: false,
          };
        }
      } else if (params.type === "document" && params.mediaUrl) {
        waPayload = {
          document: { url: params.mediaUrl },
          mimetype: params.mediaMimeType || "application/octet-stream",
          fileName: params.mediaFileName || "file",
          caption: params.content || undefined,
        };
      } else if (params.type === "location" && params.lat != null && params.long != null) {
        waPayload = {
          location: {
            degreesLatitude: Number(params.lat),
            degreesLongitude: Number(params.long),
          },
        };
      } else if (params.type === "contacts" && params.contacts && params.contacts.length > 0) {
        const vcards = params.contacts.map((c) => {
          const digits = c.phone.replace(/\D/g, "");
          const safeName = c.name.replace(/[\r\n]/g, " ");
          return {
            vcard: [
              "BEGIN:VCARD",
              "VERSION:3.0",
              `FN:${safeName}`,
              `TEL;type=CELL;type=VOICE;waid=${digits}:+${digits}`,
              "END:VCARD",
            ].join("\n"),
          };
        });
        waPayload = {
          contacts: {
            displayName:
              params.contacts.length === 1
                ? params.contacts[0]!.name
                : `${params.contacts.length} جهات اتصال`,
            contacts: vcards,
          },
        };
      } else {
        waPayload = { text: params.content || "" };
      }

      if (params.mentions && params.mentions.length > 0) {
        waPayload.mentions = params.mentions;
      }

      // Build native WhatsApp quoted stanza if replying to an earlier message
      let quotedMsg: WAMessage | undefined;
      if (params.quotedContext?.waMessageId) {
        const isGroup = params.remoteJid.endsWith("@g.us");
        const cachedQuotedProto = this.sentMessageStore.get(params.quotedContext.waMessageId);
        quotedMsg = {
          key: {
            remoteJid: params.remoteJid,
            id: params.quotedContext.waMessageId,
            fromMe: params.quotedContext.direction === "OUTGOING",
            ...(isGroup &&
            params.quotedContext.direction === "INCOMING" &&
            params.quotedContext.participantJid
              ? { participant: params.quotedContext.participantJid }
              : {}),
          },
          message:
            cachedQuotedProto ??
            proto.Message.fromObject({ conversation: params.quotedContext.content || "" }),
        };
      }

      // Pre-generate messageId and cache payload BEFORE sending so instant Signal retry receipts
      // from first-time recipients never miss getMessage()
      const preGeneratedId = generateMessageIDV2(sock.user?.id);
      if (params.type === "text") {
        this.rememberSentMessage(
          preGeneratedId,
          proto.Message.fromObject({ conversation: params.content || "" }),
        );
      }

      const sent = await sock.sendMessage(params.remoteJid, waPayload, {
        messageId: preGeneratedId,
        ...(quotedMsg ? { quoted: quotedMsg } : {}),
      });
      const waMessageId = sent?.key?.id ?? preGeneratedId;
      this.rememberSentMessage(waMessageId, sent?.message);

      // Proactively cache the recipient's LID right after sending so their reply (which often
      // arrives as @lid in Baileys v7) immediately resolves to this registered supplier & chat.
      if (!params.remoteJid.endsWith("@g.us")) {
        void this.resolveLidFromPn(sock, params.remoteJid)
          .then((lid) => {
            if (lid) {
              return this.handleLidMappingUpdate(params.companyId, params.remoteJid, lid);
            }
          })
          .catch(() => {});
      }

      await prisma.supplierMessage.update({
        where: { id: params.messageId },
        data: {
          waMessageId,
          status: "SENT",
        },
      });

      await publishSupplierWaEvent({
        event: "supplierWa:messageStatus",
        room: `supplier-session:${sessionId}`,
        companyId: params.companyId,
        payload: {
          companyId: params.companyId,
          sessionId,
          chatId: params.chatId,
          messageId: params.messageId,
          status: "SENT",
        },
      });

      return { waMessageId };
    } catch (err) {
      await prisma.supplierMessage.update({
        where: { id: params.messageId },
        data: { status: "FAILED" },
      });
      await publishSupplierWaEvent({
        event: "supplierWa:messageStatus",
        room: `supplier-session:${sessionId}`,
        companyId: params.companyId,
        payload: {
          companyId: params.companyId,
          sessionId,
          chatId: params.chatId,
          messageId: params.messageId,
          status: "FAILED",
        },
      });
      throw err;
    }
  }

  public async reactToMessage(
    sessionId: string,
    params: {
      remoteJid: string;
      targetWaMessageId: string;
      targetFromMe: boolean;
      targetParticipantJid?: string | null;
      emoji: string;
    },
  ): Promise<{ ok: true }> {
    const sock = this.getSocket(sessionId);
    if (!sock) {
      throw new Error("جلسة واتساب الموردين غير متصلة حالياً");
    }

    const isGroup = params.remoteJid.endsWith("@g.us");
    await sock.sendMessage(params.remoteJid, {
      react: {
        text: params.emoji,
        key: {
          remoteJid: params.remoteJid,
          id: params.targetWaMessageId,
          fromMe: params.targetFromMe,
          ...(isGroup && !params.targetFromMe && params.targetParticipantJid
            ? { participant: params.targetParticipantJid }
            : {}),
        },
      },
    });

    return { ok: true };
  }

  public async deleteMessage(
    sessionId: string,
    params: {
      remoteJid: string;
      targetWaMessageId: string;
      targetFromMe: boolean;
      targetParticipantJid?: string | null;
    },
  ): Promise<{ ok: true }> {
    const sock = this.getSocket(sessionId);
    if (!sock) {
      throw new Error("جلسة واتساب الموردين غير متصلة حالياً");
    }

    const isGroup = params.remoteJid.endsWith("@g.us");
    await sock.sendMessage(params.remoteJid, {
      delete: {
        remoteJid: params.remoteJid,
        id: params.targetWaMessageId,
        fromMe: params.targetFromMe,
        ...(isGroup && !params.targetFromMe && params.targetParticipantJid
          ? { participant: params.targetParticipantJid }
          : {}),
      },
    });

    return { ok: true };
  }

  public async editMessage(
    sessionId: string,
    params: {
      remoteJid: string;
      targetWaMessageId: string;
      newContent: string;
    },
  ): Promise<{ ok: true }> {
    const sock = this.getSocket(sessionId);
    if (!sock) {
      throw new Error("جلسة واتساب الموردين غير متصلة حالياً");
    }

    await sock.sendMessage(params.remoteJid, {
      text: params.newContent,
      edit: {
        remoteJid: params.remoteJid,
        id: params.targetWaMessageId,
        fromMe: true,
      },
    });

    this.rememberSentMessage(
      params.targetWaMessageId,
      proto.Message.fromObject({ conversation: params.newContent }),
    );

    return { ok: true };
  }

  public async markRead(
    sessionId: string,
    params: {
      remoteJid: string;
      keys: Array<{ id: string; participant?: string | null }>;
    },
  ): Promise<{ ok: true }> {
    const sock = this.getSocket(sessionId);
    if (!sock || params.keys.length === 0) {
      return { ok: true };
    }

    const isGroup = params.remoteJid.endsWith("@g.us");
    await sock.readMessages(
      params.keys.map((k) => ({
        remoteJid: params.remoteJid,
        id: k.id,
        fromMe: false,
        ...(isGroup && k.participant ? { participant: k.participant } : {}),
      })),
    );
    return { ok: true };
  }

  public async sendPresence(
    sessionId: string,
    params: {
      remoteJid: string;
      state: "composing" | "recording" | "paused";
    },
  ): Promise<{ ok: true }> {
    const sock = this.getSocket(sessionId);
    if (!sock) {
      return { ok: true };
    }

    await sock.sendPresenceUpdate(params.state, params.remoteJid);
    return { ok: true };
  }

  public async createGroup(
    sessionId: string,
    params: {
      companyId: string;
      subject: string;
      description?: string | null;
      participantJids: string[];
    },
  ): Promise<{
    chatId: string;
    results: Array<{ jid: string; status: string }>;
    inviteUrl?: string | null;
  }> {
    const active = this.getActiveSession(sessionId);
    if (!active) {
      throw new Error("جلسة واتساب الموردين غير متصلة حالياً");
    }

    const normalizedJids = params.participantJids.map(normalizeToUserJid);
    const createdMeta = await active.sock.groupCreate(params.subject, normalizedJids);

    // Update description in background if provided so HTTP response returns immediately
    if (params.description?.trim()) {
      const desc = params.description.trim();
      createdMeta.desc = desc;
      void active.sock.groupUpdateDescription(createdMeta.id, desc).catch(() => {});
    }

    // IMPORTANT: Baileys' groupCreate XML parser (extractGroupMetadata) includes <participant error="403">
    // nodes in createdMeta.participants even when WhatsApp rejected them due to privacy settings!
    // Always fetch live groupMetadata to get the TRUE list of participants who actually joined.
    let liveMeta = createdMeta;
    try {
      liveMeta = await active.sock.groupMetadata(createdMeta.id);
      if (params.description?.trim() && !liveMeta.desc) {
        liveMeta.desc = params.description.trim();
      }
    } catch {
      // fallback to createdMeta if live fetch fails
    }

    // Determine which requested participants actually made it into the group vs were blocked by privacy (403)
    const actualPhones = new Set<string>();
    const actualLids = new Set<string>();
    for (const p of liveMeta.participants ?? []) {
      const pAny = p as any;
      const pJid: string = p.id || "";
      const pAlt: string | null = pAny.phoneNumber || pAny.jid || null;

      const lid = this.normalizeLid(pJid) ?? this.normalizeLid(pAlt);
      if (lid) actualLids.add(lid);

      let phone = extractPhoneFromJid(pJid) ?? extractPhoneFromJid(pAlt);
      if (!phone && lid) {
        const resolvedPn = await this.resolvePnFromLid(active.sock, lid);
        phone = extractPhoneFromJid(resolvedPn);
      }
      if (phone) actualPhones.add(phone);
    }

    const results: Array<{ jid: string; status: string }> = [];
    for (const reqJid of normalizedJids) {
      const reqPhone = extractPhoneFromJid(reqJid);
      let wasAdded = Boolean(reqPhone && actualPhones.has(reqPhone));
      if (!wasAdded && reqJid.includes("@lid")) {
        const reqLid = this.normalizeLid(reqJid);
        if (reqLid && actualLids.has(reqLid)) wasAdded = true;
      }
      if (!wasAdded && reqPhone) {
        const reqLid = await this.resolveLidFromPn(active.sock, reqJid);
        if (reqLid && actualLids.has(reqLid)) wasAdded = true;
      }
      results.push({
        jid: reqJid,
        status: wasAdded ? "200" : "403",
      });
    }

    const hasPrivacyBlock = results.some((r) => r.status !== "200");
    let inviteUrl: string | null = null;
    if (hasPrivacyBlock) {
      try {
        const code = await active.sock.groupInviteCode(liveMeta.id);
        if (code) inviteUrl = `https://chat.whatsapp.com/${code}`;
      } catch {
        // non-fatal
      }
    }

    const fullChat = await this.upsertGroupMetadata(sessionId, active.companyId, liveMeta, {
      skipCache: true,
    });

    return {
      chatId: fullChat!.id,
      results,
      ...(inviteUrl ? { inviteUrl } : {}),
    };
  }

  public async updateGroup(
    sessionId: string,
    params: {
      companyId: string;
      chatId: string;
      remoteJid: string;
      subject?: string;
      description?: string;
    },
  ): Promise<{ ok: true }> {
    const active = this.getActiveSession(sessionId);
    if (!active) {
      throw new Error("جلسة واتساب الموردين غير متصلة حالياً");
    }

    if (params.subject !== undefined) {
      await active.sock.groupUpdateSubject(params.remoteJid, params.subject);
    }
    if (params.description !== undefined) {
      await active.sock.groupUpdateDescription(params.remoteJid, params.description);
    }

    const meta = await active.sock.groupMetadata(params.remoteJid);
    await this.upsertGroupMetadata(sessionId, active.companyId, meta);
    return { ok: true };
  }

  public async updateGroupParticipants(
    sessionId: string,
    params: {
      companyId: string;
      chatId: string;
      remoteJid: string;
      action: "add" | "remove";
      participantJids: string[];
    },
  ): Promise<{
    results: Array<{ jid: string; status: string }>;
    inviteUrl?: string | null;
  }> {
    const active = this.getActiveSession(sessionId);
    if (!active) {
      throw new Error("جلسة واتساب الموردين غير متصلة حالياً");
    }

    const normalizedJids = params.participantJids.map(normalizeToUserJid);
    const responses = await active.sock.groupParticipantsUpdate(
      params.remoteJid,
      normalizedJids,
      params.action,
    );

    const results: Array<{ jid: string; status: string }> = [];
    for (const r of responses ?? []) {
      let resolvedJid = r.jid ? jidNormalizedUser(r.jid) : "";
      if (resolvedJid.endsWith("@lid")) {
        const pn = await this.resolvePnFromLid(active.sock, resolvedJid);
        if (pn) resolvedJid = pn;
      }
      results.push({
        jid: resolvedJid,
        status: String(r.status),
      });
    }

    const hasPrivacyBlock = results.some((r) => r.status === "403");
    let inviteUrl: string | null = null;
    if (hasPrivacyBlock) {
      try {
        const code = await active.sock.groupInviteCode(params.remoteJid);
        if (code) inviteUrl = `https://chat.whatsapp.com/${code}`;
      } catch {
        // non-fatal
      }
    }

    const meta = await active.sock.groupMetadata(params.remoteJid);
    await this.upsertGroupMetadata(sessionId, active.companyId, meta);

    return { results, ...(inviteUrl ? { inviteUrl } : {}) };
  }

  public async updateGroupAvatar(
    sessionId: string,
    params: {
      companyId: string;
      chatId: string;
      remoteJid: string;
      avatarUrl: string;
    },
  ): Promise<{ avatarUrl: string }> {
    const active = this.getActiveSession(sessionId);
    if (!active) {
      throw new Error("جلسة واتساب الموردين غير متصلة حالياً");
    }

    await active.sock.updateProfilePicture(params.remoteJid, { url: params.avatarUrl });

    const updated = await prisma.supplierChat.update({
      where: { id: params.chatId },
      data: { avatarUrl: params.avatarUrl },
      include: {
        session: { select: { id: true, label: true } },
        participants: { include: { supplier: true } },
        _count: { select: { participants: true } },
      },
    });

    await publishSupplierWaEvent({
      event: "supplierWa:groupUpdated",
      room: `supplier-session:${sessionId}`,
      companyId: params.companyId,
      payload: {
        companyId: params.companyId,
        sessionId,
        chatId: updated.id,
        chat: serializeSupplierChat(updated, false),
      },
    });

    return { avatarUrl: params.avatarUrl };
  }

  public async getGroupInviteLink(
    sessionId: string,
    params: { remoteJid: string },
  ): Promise<{ inviteUrl: string | null }> {
    const active = this.getActiveSession(sessionId);
    if (!active) {
      throw new Error("جلسة واتساب الموردين غير متصلة حالياً");
    }

    const code = await active.sock.groupInviteCode(params.remoteJid);
    return { inviteUrl: code ? `https://chat.whatsapp.com/${code}` : null };
  }

  public async revokeGroupInviteLink(
    sessionId: string,
    params: { remoteJid: string },
  ): Promise<{ inviteUrl: string | null }> {
    const active = this.getActiveSession(sessionId);
    if (!active) {
      throw new Error("جلسة واتساب الموردين غير متصلة حالياً");
    }

    const code = await active.sock.groupRevokeInvite(params.remoteJid);
    return { inviteUrl: code ? `https://chat.whatsapp.com/${code}` : null };
  }

  public async leaveGroup(
    sessionId: string,
    params: { companyId: string; chatId: string; remoteJid: string },
  ): Promise<{ ok: true }> {
    const active = this.getActiveSession(sessionId);
    if (!active) {
      throw new Error("جلسة واتساب الموردين غير متصلة حالياً");
    }

    await active.sock.groupLeave(params.remoteJid);

    const updated = await prisma.supplierChat.update({
      where: { id: params.chatId },
      data: { isHidden: true, isPinned: false, pinnedAt: null },
      include: {
        session: { select: { id: true, label: true } },
        _count: { select: { participants: true } },
      },
    });

    await publishSupplierWaEvent({
      event: "supplierWa:chatUpdated",
      room: `supplier-session:${sessionId}`,
      companyId: params.companyId,
      payload: {
        companyId: params.companyId,
        sessionId,
        chat: serializeSupplierChat(updated, false),
      },
    });

    return { ok: true };
  }

  public async shutdownAll(): Promise<void> {
    for (const [sessionId, session] of this.sessions.entries()) {
      session.isDisconnecting = true;
      session.abortController.abort();
      if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
      try {
        await session.flushNow();
      } catch {
        // ignore
      }
      try {
        session.sock.end(undefined);
      } catch {
        // ignore
      }
      this.sessions.delete(sessionId);
    }
  }
}

export const supplierWaSessionManager = new SupplierWhatsAppSessionManager();
