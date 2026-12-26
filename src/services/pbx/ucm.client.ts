import axios, { type AxiosInstance } from "axios";
import { parsePbxDate } from "../../utils/pbxDate.js";
import https from "node:https";
import crypto from "node:crypto";
import type {
  CreatePbxExtensionInput,
  PbxActiveChannel,
  PbxClient,
  PbxCdrRecord,
  PbxExtensionAccount,
  UpdatePbxExtensionInput,
} from "./pbx.types.js";

export interface UcmOptions { host: string; port: number; user: string; password: string; verifyTls: boolean }

/**
 * محوّل Grandstream UCM63xx (HTTPS API، بورت 8089).
 * مؤكّد من وثائق Grandstream: challenge ثم login بـ MD5(challenge+password) ثم cookie،
 * والجلسة بتنتهي بعد 5 دقايق خمول. أوامر dialOutbound / cdrapi / recapi / Hangup مذكورة في الوثائق.
 *
 * VERIFY: أسماء حقول dialOutbound وشكل استعلام cdrapi/recapi لازم تتجرب على
 * Extension تجريبي قبل الاعتماد (الوثيقة اللي قرأتها ما وصلتش لجدول حقولها).
 * كل التخمينات متجمّعة في FIELDS وفي دالتي listCdr/downloadRecording.
 */
const FIELDS = {
  dialAction: "dialOutbound",
  dialCaller: "caller",    // VERIFY
  dialNumber: "outbound",  // VERIFY
  // من وثيقة Grandstream نفسها (قسم Hangup)، مش تخمين:
  hangupAction: "Hangup",
  hangupChannel: "channel",
  transferInboundAction: "transferNumberInbound",
  transferInboundChannel: "channel",
  transferInboundCallee: "callee",
  transferInternalAction: "callTransfer",
  transferInternalChannel: "channel",
  transferInternalExtension: "extension",
};

export class UcmClient implements PbxClient {
  private http: AxiosInstance;
  private cookie: string | null = null;
  private cookieAt = 0;

  constructor(private o: UcmOptions) {
    this.http = axios.create({
      baseURL: `https://${o.host}:${o.port}`,
      timeout: 15000,
      httpsAgent: new https.Agent({ rejectUnauthorized: o.verifyTls }),
      headers: { "Content-Type": "application/json;charset=UTF-8", Connection: "close" },
    });
  }

  private ucmError(action: string, data: any): Error {
    const resp = data?.response;
    const msg = typeof resp === "string" ? resp : typeof resp?.error_msg === "string" ? resp.error_msg : "";
    const detail = msg ? ` (${msg})` : "";
    return new Error(`UCM ${action} failed (status ${data?.status})${detail}`);
  }

  private async login(): Promise<string> {
    const ch = await this.http.post("/api", { request: { action: "challenge", user: this.o.user, version: "1.0" } });
    if (ch.data?.status !== 0) throw this.ucmError("challenge", ch.data);
    const token = crypto.createHash("md5").update(ch.data.response.challenge + this.o.password).digest("hex");
    const lg = await this.http.post("/api", { request: { action: "login", user: this.o.user, token } });
    if (lg.data?.status !== 0) throw this.ucmError("login", lg.data);
    this.cookie = lg.data.response.cookie;
    this.cookieAt = Date.now();
    return this.cookie!;
  }

  private async session(): Promise<string> {
    if (!this.cookie || Date.now() - this.cookieAt > 4 * 60_000) await this.login();
    return this.cookie!;
  }

  private async call(
    action: string,
    params: Record<string, unknown> = {},
    retry = true,
    timeoutMs?: number,
  ): Promise<any> {
    const cookie = await this.session();
    const r = await this.http.post(
      "/api",
      { request: { action, cookie, ...params } },
      timeoutMs ? { timeout: timeoutMs } : undefined,
    );
    if ((r.data?.status === -6 || r.data?.status === -8) && retry) {
      this.cookie = null;
      return this.call(action, params, false, timeoutMs);
    }
    if (r.data?.status !== 0) {
      throw this.ucmError(action, r.data);
    }
    this.cookieAt = Date.now();
    return r.data.response;
  }

  async ping() { await this.login(); }

  async dial(extension: string, number: string) {
    const res = await this.call(FIELDS.dialAction, { [FIELDS.dialCaller]: extension, [FIELDS.dialNumber]: number });
    return { pbxCallId: res?.callid ?? res?.session ?? undefined };
  }

  /**
   * cdrapi/recapi answer an expired session or an error with HTTP 200 and a JSON body
   * like {"status": -6}. Returns that body when the response is such an error, else null.
   */
  private static errorBody(raw: unknown): { status: number } | null {
    let data: any = raw;
    if (Buffer.isBuffer(raw) || raw instanceof ArrayBuffer) {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      if (buf[0] !== 0x7b /* "{" */) return null; // audio (RIFF/ID3/...) never starts with "{"
      data = buf.toString("utf8");
    }
    if (typeof data === "string") {
      const trimmed = data.trim();
      if (!trimmed.startsWith("{")) return null;
      try { data = JSON.parse(trimmed); } catch { return null; }
    }
    if (data && typeof data === "object" && typeof data.status === "number" && data.status !== 0) {
      return data;
    }
    return null;
  }

  private static isSessionError(body: { status: number } | null): boolean {
    return body?.status === -6 || body?.status === -8;
  }

  async listCdr(from: Date, to: Date, retry = true): Promise<PbxCdrRecord[]> {
    // VERIFY: CDR API القديم GET /cdrapi?format=json&startTime=..&endTime=..
    const cookie = await this.session();
    const fmt = (d: Date) => d.toISOString().slice(0, 19);
    const r = await this.http.get("/cdrapi", {
      params: { format: "json", startTime: fmt(from), endTime: fmt(to) },
      headers: { Cookie: `session-identify=${cookie}` },
    });
    // An error must throw, not look like "no calls": the sync would otherwise move its
    // cursor past this window and those calls (and their recordings) would be skipped.
    const err = UcmClient.errorBody(r.data);
    if (err) {
      if (UcmClient.isSessionError(err) && retry) {
        this.cookie = null;
        return this.listCdr(from, to, false);
      }
      throw this.ucmError("cdrapi", err);
    }
    if (typeof r.data === "string" && r.data.trim() && !r.data.trim().startsWith("{")) {
      throw new Error("UCM cdrapi returned a non-JSON response");
    }
    const rows: any[] = r.data?.cdr_root ?? [];
    return rows.map((x) => ({
      pbxCallId: String(x.session ?? x.uniqueid ?? ""),
      caller: String(x.src ?? x.caller_num ?? ""),
      callee: String(x.dst ?? x.callee_num ?? ""),
      startTime: parsePbxDate(x.start) ?? new Date(),
      answerTime: parsePbxDate(x.answer),
      endTime: parsePbxDate(x.end),
      durationSec: Number(x.billsec ?? 0),
      disposition: (String(x.disposition ?? "").toUpperCase() as any) || "FAILED",
      recordingFile: x.recordfiles || null,
    }));
  }

  async downloadRecording(file: string, retry = true): Promise<{ data: Buffer; mime: string }> {
    // VERIFY: REC API GET /recapi?filedir=monitor&filename=..
    const cookie = await this.session();
    const r = await this.http.get("/recapi", {
      params: { filedir: "monitor", filename: file },
      headers: { Cookie: `session-identify=${cookie}` },
      responseType: "arraybuffer",
      timeout: 120_000,
    });
    const data = Buffer.from(r.data);
    const mime = String(r.headers["content-type"] || "audio/wav");
    // Never store an error page as the recording (it would be marked READY but unplayable).
    const err = UcmClient.errorBody(data);
    if (err) {
      if (UcmClient.isSessionError(err) && retry) {
        this.cookie = null;
        return this.downloadRecording(file, false);
      }
      throw this.ucmError(`recapi ${file}`, err);
    }
    if (!data.length) throw new Error(`UCM recapi returned an empty file for ${file}`);
    // Judge by content, not the header (some firmwares send audio with a wrong content-type).
    if (data[0] === 0x3c /* "<" => HTML/XML page */) {
      throw new Error(`UCM recapi returned a page instead of audio for ${file}`);
    }
    return { data, mime: /^audio\//i.test(mime) ? mime : "audio/wav" };
  }

  async listRecordingFiles(retry = true): Promise<string[]> {
    // REC API returns a CSV directory listing when filedir is set without filename.
    const cookie = await this.session();
    const r = await this.http.get("/recapi", {
      params: { filedir: "monitor" },
      headers: { Cookie: `session-identify=${cookie}` },
      responseType: "text",
      timeout: 15_000,
    });
    const body = typeof r.data === "string" ? r.data : Buffer.from(r.data ?? "").toString("utf8");
    const err = UcmClient.errorBody(body);
    if (err) {
      if (UcmClient.isSessionError(err) && retry) {
        this.cookie = null;
        return this.listRecordingFiles(false);
      }
      throw this.ucmError("recapi list", err);
    }
    const names = new Set<string>();
    for (const match of body.matchAll(/[A-Za-z0-9_.-]+\.(?:wav|mp3|ogg|m4a|webm)/gi)) {
      names.add(match[0]);
    }
    return [...names];
  }

  private normalizeStatus(raw: unknown): string {
    const s = String(raw ?? "Unavailable").trim();
    if (s.toLowerCase() === "in use" || s.toLowerCase() === "inuse") return "InUse";
    return s || "Unavailable";
  }

  async listExtensions(): Promise<PbxExtensionAccount[]> {
    const results: PbxExtensionAccount[] = [];
    let page = 1;
    let totalPages = 1;

    do {
      const res = await this.call("listAccount", {
        item_num: "100",
        // listAccount does not support auto_record in its options list; read it
        // through getSIPAccount when extension details are requested.
        options: "extension,account_type,fullname,status,addr",
        page: String(page),
        sidx: "extension",
        sord: "asc",
      });
      const rows: any[] = Array.isArray(res?.account) ? res.account : [];
      for (const item of rows) {
        results.push({
          extension: String(item.extension ?? ""),
          accountType: String(item.account_type ?? "SIP"),
          fullname: item.fullname ? String(item.fullname) : null,
          status: this.normalizeStatus(item.status),
          addr: item.addr && item.addr !== "-" ? String(item.addr) : null,
          autoRecord: item.auto_record == null ? null : String(item.auto_record).toLowerCase() as any,
        });
      }
      totalPages = Math.max(1, Number(res?.total_page ?? 1));
      page++;
    } while (page <= totalPages && page <= 50);

    return results;
  }

  async getExtension(extension: string): Promise<Record<string, any> | null> {
    try {
      const res = await this.call("getSIPAccount", { extension });
      if (!res) return null;
      const raw = res.extension && typeof res.extension === "object" ? res.extension : res;
      const status = this.normalizeStatus(raw.status);
      return {
        ...raw,
        extension: String(raw.extension ?? extension),
        accountType: String(raw.account_type ?? (raw.enable_webrtc === "yes" ? "SIP(WebRTC)" : "SIP")),
        fullname: raw.fullname ?? null,
        email: raw.email ?? null,
        status,
        idle: status.toLowerCase() === "idle",
        inUse: ["inuse", "busy", "ringing"].includes(status.toLowerCase()),
        addr: raw.addr && raw.addr !== "-" ? String(raw.addr) : null,
        permission: raw.permission ?? null,
        enableWebrtc: raw.enable_webrtc === "yes",
        maxContacts: raw.max_contacts != null ? Number(raw.max_contacts) : null,
        callerId: raw.callerid ?? null,
        outOfService: raw.out_of_service === "yes",
        callWaiting: raw.call_waiting === "yes",
        dnd: raw.dnd === "yes",
        autoRecord: raw.auto_record == null ? null : String(raw.auto_record).toLowerCase(),
        ...(res.cti_feature_privilege ? { ctiFeaturePrivilege: res.cti_feature_privilege } : {}),
      };
    } catch (e: any) {
      const msg = String(e?.message || "");
      if (msg.includes("status -") && !msg.includes("status -47")) return null;
      throw e;
    }
  }

  private buildExtensionFields(input: Partial<UpdatePbxExtensionInput>): Record<string, unknown> {
    return {
      ...(input.secret !== undefined ? { secret: input.secret } : {}),
      ...(input.userPassword !== undefined ? { user_password: input.userPassword } : {}),
      ...(input.vmSecret !== undefined ? { vmsecret: input.vmSecret } : {}),
      ...(input.fullname !== undefined ? { fullname: input.fullname } : {}),
      ...(input.email !== undefined ? { email: input.email } : {}),
      ...(input.permission !== undefined ? { permission: input.permission } : {}),
      ...(input.enableWebrtc !== undefined
        ? { enable_webrtc: input.enableWebrtc ? "yes" : "no" }
        : {}),
      ...(input.maxContacts !== undefined ? { max_contacts: String(input.maxContacts) } : {}),
      ...(input.enCallbarging !== undefined ? { en_callbarging: input.enCallbarging ? "yes" : "no" } : {}),
      ...(input.enableMonitor !== undefined ? { enable_monitor: input.enableMonitor ? "yes" : "no" } : {}),
      ...(input.callbargingMonitor !== undefined ? { callbarging_monitor: input.callbargingMonitor } : {}),
      ...(input.autoRecord !== undefined ? { auto_record: input.autoRecord } : {}),
    };
  }

  async createExtension(input: CreatePbxExtensionInput): Promise<{ extension: string; applied: boolean }> {
    await this.call("addSIPAccountAndUser", {
      extension: input.extension,
      secret: input.secret,
      user_password: input.userPassword ?? input.secret,
      ...(input.vmSecret ? { vmsecret: input.vmSecret } : {}),
      ...(input.fullname ? { fullname: input.fullname } : {}),
      ...(input.email ? { email: input.email } : {}),
      enable_webrtc: input.enableWebrtc === false ? "no" : "yes",
      max_contacts: String(input.maxContacts ?? 10),
      permission: input.permission ?? "local",
      language: "en",
    });
    await this.call("applyChanges");
    return { extension: input.extension, applied: true };
  }

  async applyChanges(): Promise<void> {
    await this.call("applyChanges", {}, true, 45_000);
  }

  async updateExtension(
    extension: string,
    input: UpdatePbxExtensionInput,
    opts?: { apply?: boolean },
  ): Promise<{ extension: string; applied: boolean }> {
    const fields = this.buildExtensionFields(input);
    const shouldApply = opts?.apply !== false;
    if (Object.keys(fields).length > 0) {
      await this.call("updateSIPAccount", { extension, ...fields });
      if (shouldApply) await this.applyChanges();
    }
    return { extension, applied: shouldApply };
  }

  async deleteExtension(extension: string): Promise<{ extension: string; applied: boolean }> {
    await this.call("deleteUser", { user_name: extension });
    await this.call("applyChanges");
    return { extension, applied: true };
  }

  private mapChannelRows(rows: unknown, state: "RINGING" | "ANSWERED"): PbxActiveChannel[] {
    if (!Array.isArray(rows)) return [];
    return rows.map((ch: any) => ({
      bridgeId: ch?.bridge_id ? String(ch.bridge_id) : ch?.uniqueid ? String(ch.uniqueid) : null,
      callerId1: String(ch?.callerid1 ?? ch?.caller_id1 ?? ch?.callerid ?? ch?.src ?? ""),
      callerId2: String(ch?.callerid2 ?? ch?.caller_id2 ?? ch?.connectednum ?? ch?.dst ?? ""),
      channel1: String(ch?.channel1 ?? ch?.channel ?? ""),
      channel2: ch?.channel2 ? String(ch.channel2) : null,
      state,
      bridgeTime: ch?.bridge_time ? String(ch.bridge_time) : ch?.start ? String(ch.start) : null,
      duration: ch?.duration ? String(ch.duration) : null,
    }));
  }

  async listActiveChannels(): Promise<PbxActiveChannel[]> {
    await this.session();
    const [bridgedRes, unbridgedRes] = await Promise.allSettled([
      this.call("listBridgedChannels"),
      this.call("listUnBridgedChannels"),
    ]);

    if (bridgedRes.status === "rejected" && unbridgedRes.status === "rejected") {
      throw bridgedRes.reason;
    }

    const out: PbxActiveChannel[] = [];
    if (bridgedRes.status === "fulfilled") {
      out.push(...this.mapChannelRows(bridgedRes.value?.channel, "ANSWERED"));
    }
    if (unbridgedRes.status === "fulfilled") {
      out.push(...this.mapChannelRows(unbridgedRes.value?.channel, "RINGING"));
    }
    return out;
  }

  /**
   * إغلاق قناة مفتوحة على السنترال (رنين أو مكالمة شغالة).
   *
   * الأمر الرسمي "Hangup" وبياخد اسم القناة زي ما هو راجع من listBridgedChannels /
   * listUnBridgedChannels (شكله: PJSIP/4000-00000084).
   * مرجع: Grandstream IPPBX HTTPS API، قسم Hangup. الرد الناجح: status = 0.
   * الوثيقة بتستثني أوامر التحكم في المكالمات من applyChanges، فمش بننده applyChanges هنا.
   */
  async hangupChannel(channel: string): Promise<void> {
    const name = channel.trim();
    if (!name) throw new Error("Hangup: اسم القناة فاضي");
    await this.call(FIELDS.hangupAction, { [FIELDS.hangupChannel]: name });
  }

  async transferInboundCall(channel: string, extension: string): Promise<void> {
    const name = channel.trim();
    if (!name || !extension.trim()) throw new Error("UCM transferNumberInbound requires channel and callee");
    await this.call(FIELDS.transferInboundAction, {
      [FIELDS.transferInboundChannel]: name,
      [FIELDS.transferInboundCallee]: extension.trim(),
    });
  }

  async transferInternalCall(channel: string, extension: string): Promise<void> {
    const name = channel.trim();
    if (!name || !extension.trim()) throw new Error("UCM callTransfer requires channel and extension");
    await this.call(FIELDS.transferInternalAction, {
      [FIELDS.transferInternalChannel]: name,
      [FIELDS.transferInternalExtension]: extension.trim(),
    });
  }
}
