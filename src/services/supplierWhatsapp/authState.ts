import {
  BufferJSON,
  initAuthCreds,
  proto,
  type AuthenticationCreds,
  type AuthenticationState,
  type SignalDataTypeMap,
} from "@whiskeysockets/baileys";
import { prisma } from "../../lib/prisma.js";

function serializeJson(value: unknown): any {
  return JSON.parse(JSON.stringify(value, BufferJSON.replacer));
}

function deserializeJson<T>(value: unknown): T {
  return JSON.parse(JSON.stringify(value), BufferJSON.reviver) as T;
}

/**
 * High-performance PostgreSQL-backed Baileys AuthState keyed by sessionId.
 * - Preloads all existing keys into an in-memory Map once on connect (0 DB reads during runtime).
 * - Writes update the in-memory Map immediately and flush to Postgres in coalesced batches
 *   so remote DB latency (e.g. Neon) never blocks WhatsApp group/message operations.
 */
export async function usePostgresAuthState(
  sessionId: string,
  store: "supplier" | "companyNumber" = "supplier",
): Promise<{
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
  flushNow: () => Promise<void>;
  clearState: () => Promise<void>;
}> {
  // Both auth tables share the same shape (sessionId, key, value).
  const authTable: any =
    store === "companyNumber" ? prisma.companyWaNumberAuth : prisma.supplierWhatsAppAuth;
  const cache = new Map<string, any>();

  // Preload all auth rows for this session in ONE query
  const existingRows = await authTable.findMany({
    where: { sessionId },
  });

  let creds: AuthenticationCreds = initAuthCreds();
  for (const row of existingRows) {
    if (row.key === "creds") {
      creds = deserializeJson<AuthenticationCreds>(row.value);
    } else if (row.key.startsWith("sender-key-memory-")) {
      // Do not reload stale sender-key-memory across restarts so Baileys cleanly
      // re-distributes group SenderKeys and prevents "Waiting for this message" on recipients.
      continue;
    } else {
      let parsed = deserializeJson<any>(row.value);
      if (row.key.startsWith("app-state-sync-key-") && parsed) {
        parsed = proto.Message.AppStateSyncKeyData.fromObject(parsed);
      }
      cache.set(row.key, parsed);
    }
  }

  // Pending writes/deletes coalesced and flushed in batches
  const pendingUpserts = new Map<string, unknown>();
  const pendingDeletes = new Set<string>();
  let flushTimer: NodeJS.Timeout | null = null;
  let flushPromise: Promise<void> = Promise.resolve();

  const flushToDb = async () => {
    flushTimer = null;
    if (pendingUpserts.size === 0 && pendingDeletes.size === 0) return;

    const upserts = Array.from(pendingUpserts.entries());
    const deletes = Array.from(pendingDeletes.values());
    pendingUpserts.clear();
    pendingDeletes.clear();

    flushPromise = flushPromise
      .then(async () => {
        const ops: any[] = [];
        if (deletes.length > 0) {
          ops.push(
            authTable.deleteMany({
              where: { sessionId, key: { in: deletes } },
            }),
          );
        }
        for (const [key, value] of upserts) {
          const serialized = serializeJson(value);
          ops.push(
            authTable.upsert({
              where: { sessionId_key: { sessionId, key } },
              create: { sessionId, key, value: serialized },
              update: { value: serialized },
            }),
          );
        }
        if (ops.length > 0) {
          await prisma.$transaction(ops);
        }
      })
      .catch((err) => {
        console.error(`[supplierWa] Auth flush error for session ${sessionId}:`, err?.message || err);
      });

    await flushPromise;
  };

  const scheduleFlush = () => {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      void flushToDb();
    }, 150);
  };

  const state: AuthenticationState = {
    creds,
    keys: {
      get: async <T extends keyof SignalDataTypeMap>(
        type: T,
        ids: string[],
      ): Promise<{ [id: string]: SignalDataTypeMap[T] }> => {
        const result: { [id: string]: SignalDataTypeMap[T] } = {};
        for (const id of ids) {
          const dbKey = `${type}-${id}`;
          const cachedVal = cache.get(dbKey);
          if (cachedVal !== null && cachedVal !== undefined) {
            result[id] = cachedVal;
          }
        }
        return result;
      },

      set: async (data) => {
        for (const category of Object.keys(data) as Array<keyof SignalDataTypeMap>) {
          const categoryData = data[category];
          if (!categoryData) continue;
          for (const id of Object.keys(categoryData)) {
            const value = categoryData[id];
            const dbKey = `${category}-${id}`;
            if (value) {
              cache.set(dbKey, value);
              pendingDeletes.delete(dbKey);
              pendingUpserts.set(dbKey, value);
            } else {
              cache.delete(dbKey);
              pendingUpserts.delete(dbKey);
              pendingDeletes.add(dbKey);
            }
          }
        }
        scheduleFlush();
      },
    },
  };

  return {
    state,
    saveCreds: async () => {
      pendingDeletes.delete("creds");
      pendingUpserts.set("creds", creds);
      scheduleFlush();
    },
    flushNow: async () => {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      await flushToDb();
    },
    clearState: async () => {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      pendingUpserts.clear();
      pendingDeletes.clear();
      cache.clear();
      await flushPromise.catch(() => {});
      await authTable.deleteMany({
        where: { sessionId },
      });
    },
  };
}
