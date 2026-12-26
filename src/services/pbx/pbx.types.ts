export interface PbxCdrRecord {
  pbxCallId: string;
  caller: string;
  callee: string;
  startTime: Date;
  answerTime?: Date | null;
  endTime?: Date | null;
  durationSec: number;
  disposition: "ANSWERED" | "NO ANSWER" | "BUSY" | "FAILED";
  recordingFile?: string | null;
}

export type PbxExtensionPermission = "internal" | "local" | "national" | "international";

export type PbxExtensionStatus = "Idle" | "InUse" | "Unavailable" | "Busy" | "Ringing" | string;
export type PbxAutoRecord = "all" | "external" | "internal" | "off";

export interface PbxExtensionAccount {
  extension: string;
  accountType: string;
  fullname: string | null;
  status: PbxExtensionStatus;
  addr: string | null;
  autoRecord?: PbxAutoRecord | null;
}

export interface PbxActiveChannel {
  bridgeId: string | null;
  callerId1: string;
  callerId2: string;
  channel1: string;
  channel2: string | null;
  state: "RINGING" | "ANSWERED";
  bridgeTime: string | null;
  duration: string | null;
}

export interface CreatePbxExtensionInput {
  extension: string;
  secret: string;
  userPassword?: string;
  vmSecret?: string;
  fullname?: string;
  email?: string;
  permission?: PbxExtensionPermission;
  enableWebrtc?: boolean;
  maxContacts?: number;
}

export interface UpdatePbxExtensionInput {
  secret?: string;
  userPassword?: string;
  vmSecret?: string;
  fullname?: string;
  email?: string;
  permission?: PbxExtensionPermission;
  enableWebrtc?: boolean;
  maxContacts?: number;
  enCallbarging?: boolean;
  enableMonitor?: boolean;
  callbargingMonitor?: string;
  autoRecord?: PbxAutoRecord;
}

// واجهة واحدة لأي سنترال. باقي الكود بيتعامل معاها فقط.
export interface PbxClient {
  /** السنترال يرن على داخلي السيلز، ولما يرد يتصل بالعميل. */
  dial(extension: string, number: string): Promise<{ pbxCallId?: string }>;
  listCdr(from: Date, to: Date): Promise<PbxCdrRecord[]>;
  downloadRecording(file: string): Promise<{ data: Buffer; mime: string }>;
  /** Lists audio files currently available from UCM REC API without deleting them. */
  listRecordingFiles?(): Promise<string[]>;
  /** تسجيل دخول فقط، بدون أي تغيير على السنترال. */
  ping(): Promise<void>;
  listExtensions(): Promise<PbxExtensionAccount[]>;
  getExtension(extension: string): Promise<Record<string, any> | null>;
  createExtension(input: CreatePbxExtensionInput): Promise<{ extension: string; applied: boolean }>;
  updateExtension(
    extension: string,
    input: UpdatePbxExtensionInput,
    opts?: { apply?: boolean },
  ): Promise<{ extension: string; applied: boolean }>;
  applyChanges?(): Promise<void>;
  deleteExtension(extension: string): Promise<{ extension: string; applied: boolean }>;
  listActiveChannels?(): Promise<PbxActiveChannel[]>;
  /** Redirect a still-ringing inbound trunk call to a now-registered extension. */
  transferInboundCall?(channel: string, extension: string): Promise<void>;
  /** Transfer a ringing internal call from its caller channel to the callee extension. */
  transferInternalCall?(channel: string, extension: string): Promise<void>;
  /** إغلاق قناة بالاسم اللي رجع من listActiveChannels (بيسيب الرنين أو يقطع المكالمة). */
  hangupChannel?(channel: string): Promise<void>;
}
