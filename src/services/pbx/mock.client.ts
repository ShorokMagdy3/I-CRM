import type {
  CreatePbxExtensionInput,
  PbxClient,
  PbxCdrRecord,
  PbxExtensionAccount,
  UpdatePbxExtensionInput,
} from "./pbx.types.js";

// سنترال وهمي للتجربة بدون لمس أي سنترال حقيقي.
const store: PbxCdrRecord[] = [];
const extStore = new Map<string, PbxExtensionAccount & { permission?: string; enableWebrtc?: boolean; maxContacts?: number; email?: string }>([
  ["1001", { extension: "1001", accountType: "SIP(WebRTC)", fullname: "Mock Agent 1", status: "Idle", addr: "127.0.0.1:5060", permission: "local", enableWebrtc: true, maxContacts: 3 }],
  ["1002", { extension: "1002", accountType: "SIP(WebRTC)", fullname: "Mock Agent 2", status: "InUse", addr: "127.0.0.1:5061", permission: "local", enableWebrtc: true, maxContacts: 3 }],
  ["1003", { extension: "1003", accountType: "SIP(WebRTC)", fullname: null, status: "Unavailable", addr: null, permission: "local", enableWebrtc: true, maxContacts: 3 }],
]);

function silentWav(sec = 1): Buffer {
  const rate = 8000, n = rate * sec, h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + n, 4); h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate, 28); h.writeUInt16LE(1, 32);
  h.writeUInt16LE(8, 34); h.write("data", 36); h.writeUInt32LE(n, 40);
  return Buffer.concat([h, Buffer.alloc(n, 128)]);
}

export class MockPbxClient implements PbxClient {
  async ping() {}

  async dial(extension: string, number: string) {
    const id = `mock-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
    const start = new Date();
    const answered = Math.random() > 0.3;
    store.push({
      pbxCallId: id, caller: extension, callee: number, startTime: start,
      answerTime: answered ? new Date(start.getTime() + 2000) : null,
      endTime: new Date(start.getTime() + (answered ? 8000 : 4000)),
      durationSec: answered ? 6 : 0,
      disposition: answered ? "ANSWERED" : "NO ANSWER",
      recordingFile: answered ? `${id}.wav` : null,
    });
    return { pbxCallId: id };
  }

  async listCdr(from: Date, to: Date) {
    const now = Date.now();
    return store.filter((r) => r.startTime >= from && r.startTime <= to && (r.endTime?.getTime() ?? 0) <= now);
  }

  async downloadRecording() { return { data: silentWav(), mime: "audio/wav" }; }

  async listExtensions(): Promise<PbxExtensionAccount[]> {
    return Array.from(extStore.values())
      .map(({ permission: _p, enableWebrtc: _w, maxContacts: _m, email: _e, ...rest }) => rest)
      .sort((a, b) => a.extension.localeCompare(b.extension, undefined, { numeric: true }));
  }

  async getExtension(extension: string): Promise<Record<string, any> | null> {
    return extStore.get(extension) ?? null;
  }

  async createExtension(input: CreatePbxExtensionInput) {
    if (extStore.has(input.extension)) {
      throw new Error(`الرقم الداخلي ${input.extension} موجود بالفعل على السنترال`);
    }
    extStore.set(input.extension, {
      extension: input.extension,
      accountType: input.enableWebrtc === false ? "SIP" : "SIP(WebRTC)",
      fullname: input.fullname ?? null,
      status: "Unavailable",
      addr: null,
      permission: input.permission ?? "local",
      enableWebrtc: input.enableWebrtc !== false,
      maxContacts: input.maxContacts ?? 3,
      ...(input.email !== undefined ? { email: input.email } : {}),
    });
    return { extension: input.extension, applied: true };
  }

  async updateExtension(extension: string, input: UpdatePbxExtensionInput, opts?: { apply?: boolean }) {
    const cur = extStore.get(extension);
    if (!cur) throw new Error(`الرقم الداخلي ${extension} غير موجود`);
    extStore.set(extension, {
      ...cur,
      ...(input.fullname !== undefined ? { fullname: input.fullname } : {}),
      ...(input.email !== undefined ? { email: input.email } : {}),
      ...(input.permission !== undefined ? { permission: input.permission } : {}),
      ...(input.enableWebrtc !== undefined
        ? { enableWebrtc: input.enableWebrtc, accountType: input.enableWebrtc ? "SIP(WebRTC)" : "SIP" }
        : {}),
      ...(input.maxContacts !== undefined ? { maxContacts: input.maxContacts } : {}),
      ...(input.enCallbarging !== undefined ? { en_callbarging: input.enCallbarging ? "yes" : "no" } : {}),
      ...(input.enableMonitor !== undefined ? { enable_monitor: input.enableMonitor ? "yes" : "no" } : {}),
      ...(input.callbargingMonitor !== undefined ? { callbarging_monitor: input.callbargingMonitor } : {}),
      ...(input.autoRecord !== undefined ? { autoRecord: input.autoRecord } : {}),
    });
    return { extension, applied: opts?.apply !== false };
  }

  async deleteExtension(extension: string) {
    if (!extStore.delete(extension)) {
      throw new Error(`الرقم الداخلي ${extension} غير موجود`);
    }
    return { extension, applied: true };
  }

  async listActiveChannels() {
    return [];
  }

  async hangupChannel() {}
}
