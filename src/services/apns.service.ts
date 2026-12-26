import crypto from "node:crypto";
import fs from "node:fs";
import http2 from "node:http2";

/**
 * Direct APNs client for iOS VoIP (PushKit) pushes.
 * FCM cannot deliver VoIP pushes, and only VoIP pushes wake a killed iOS app
 * to show the CallKit incoming-call screen.
 */

const APNS_HOST_PRODUCTION = "https://api.push.apple.com";
const APNS_HOST_SANDBOX = "https://api.sandbox.push.apple.com";
/** Apple accepts a provider JWT for up to 60 minutes; refresh well before that. */
const JWT_TTL_MS = 50 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;

/** APNs reasons that mean the token is dead and must be deleted. */
export const APNS_INVALID_TOKEN_REASONS = new Set([
  "BadDeviceToken",
  "Unregistered",
  "DeviceTokenNotForTopic",
  "ExpiredToken",
]);

interface ApnsConfig {
  keyId: string;
  teamId: string;
  bundleId: string;
  privateKey: string;
  host: string;
}

let cachedConfig: ApnsConfig | null | undefined;
let cachedJwt: { token: string; issuedAt: number } | null = null;
let session: http2.ClientHttp2Session | null = null;
let warnedUnconfigured = false;

function resolvePrivateKey(): string | null {
  const raw = process.env.APNS_PRIVATE_KEY?.trim();
  if (raw) {
    const pem = raw.includes("BEGIN PRIVATE KEY") ? raw : Buffer.from(raw, "base64").toString("utf8");
    return pem.replace(/\\n/g, "\n");
  }
  const filePath = process.env.APNS_PRIVATE_KEY_PATH?.trim();
  if (filePath && fs.existsSync(filePath)) {
    try {
      return fs.readFileSync(filePath, "utf8");
    } catch (err) {
      console.error(`[APNs] Failed to read APNS_PRIVATE_KEY_PATH (${filePath}):`, err);
    }
  }
  return null;
}

function getConfig(): ApnsConfig | null {
  if (cachedConfig !== undefined) return cachedConfig;

  const keyId = process.env.APNS_KEY_ID?.trim();
  const teamId = process.env.APNS_TEAM_ID?.trim();
  const bundleId = process.env.APNS_BUNDLE_ID?.trim();
  const privateKey = resolvePrivateKey();

  if (!keyId || !teamId || !bundleId || !privateKey) {
    cachedConfig = null;
    if (!warnedUnconfigured) {
      warnedUnconfigured = true;
      console.warn("[APNs] APNs credentials not configured; iOS VoIP call pushes are disabled.");
    }
    return null;
  }

  const production = (process.env.APNS_PRODUCTION ?? "").trim().toLowerCase() === "true";
  cachedConfig = {
    keyId,
    teamId,
    bundleId,
    privateKey,
    host: production ? APNS_HOST_PRODUCTION : APNS_HOST_SANDBOX,
  };
  return cachedConfig;
}

export function isApnsConfigured(): boolean {
  return getConfig() !== null;
}

export function resetApnsForTests() {
  cachedConfig = undefined;
  cachedJwt = null;
  warnedUnconfigured = false;
  session?.close();
  session = null;
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function providerJwt(config: ApnsConfig): string {
  const now = Date.now();
  if (cachedJwt && now - cachedJwt.issuedAt < JWT_TTL_MS) return cachedJwt.token;

  const header = base64url(JSON.stringify({ alg: "ES256", kid: config.keyId }));
  const claims = base64url(JSON.stringify({ iss: config.teamId, iat: Math.floor(now / 1000) }));
  const signature = crypto.sign("sha256", Buffer.from(`${header}.${claims}`), {
    key: config.privateKey,
    dsaEncoding: "ieee-p1363",
  });
  const token = `${header}.${claims}.${base64url(signature)}`;
  cachedJwt = { token, issuedAt: now };
  return token;
}

function getSession(host: string): http2.ClientHttp2Session {
  if (session && !session.closed && !session.destroyed) return session;
  const created = http2.connect(host);
  created.on("error", (err) => {
    console.error("[APNs] HTTP/2 session error:", err);
    created.destroy();
  });
  created.on("close", () => {
    if (session === created) session = null;
  });
  created.unref();
  session = created;
  return created;
}

export interface ApnsSendResult {
  success: boolean;
  status?: number;
  /** APNs reason (e.g. BadDeviceToken) or a transport error code. */
  reason?: string;
}

function sendOne(
  config: ApnsConfig,
  deviceToken: string,
  headers: Record<string, string>,
  body: string,
): Promise<ApnsSendResult> {
  return new Promise((resolve) => {
    let req: http2.ClientHttp2Stream;
    try {
      req = getSession(config.host).request({
        ":method": "POST",
        ":path": `/3/device/${deviceToken}`,
        authorization: `bearer ${providerJwt(config)}`,
        "content-type": "application/json",
        ...headers,
      });
    } catch (err) {
      resolve({ success: false, reason: (err as { code?: string }).code ?? "request-failed" });
      return;
    }

    let status = 0;
    let responseBody = "";
    req.setEncoding("utf8");
    req.setTimeout(REQUEST_TIMEOUT_MS, () => req.close(http2.constants.NGHTTP2_CANCEL));
    req.on("response", (h) => {
      status = Number(h[":status"] ?? 0);
    });
    req.on("data", (chunk: string) => {
      responseBody += chunk;
    });
    req.on("end", () => {
      if (status === 200) {
        resolve({ success: true, status });
        return;
      }
      let reason = "unknown";
      try {
        reason = (JSON.parse(responseBody) as { reason?: string }).reason ?? reason;
      } catch {
        /* empty or non-JSON body */
      }
      resolve({ success: false, status, reason });
    });
    req.on("error", (err) => {
      resolve({ success: false, reason: (err as { code?: string }).code ?? "stream-error" });
    });
    req.end(body);
  });
}

/**
 * Sends a VoIP push (apns-push-type: voip) to each PushKit token.
 * The iOS app MUST report a CallKit call for every VoIP push it receives,
 * so this is used only for INCOMING_CALL.
 * Returns null when APNs is not configured.
 */
export async function sendVoipPush(
  deviceTokens: string[],
  payload: Record<string, unknown>,
  ttlMs: number,
): Promise<Map<string, ApnsSendResult> | null> {
  const config = getConfig();
  if (!config) return null;

  const headers = {
    "apns-topic": `${config.bundleId}.voip`,
    "apns-push-type": "voip",
    "apns-priority": "10",
    "apns-expiration": String(Math.floor((Date.now() + ttlMs) / 1000)),
  };
  const body = JSON.stringify(payload);

  const results = new Map<string, ApnsSendResult>();
  await Promise.all(
    deviceTokens.map(async (token) => {
      results.set(token, await sendOne(config, token, headers, body));
    }),
  );
  return results;
}
