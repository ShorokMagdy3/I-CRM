import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma, mockUploadRecording, mockPbx } = vi.hoisted(() => ({
  mockPrisma: {
    pbxConfig: { findMany: vi.fn() },
    call: { findMany: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
  },
  mockUploadRecording: vi.fn(),
  mockPbx: { listRecordingFiles: vi.fn(), downloadRecording: vi.fn() },
}));

vi.mock("../../../lib/prisma.js", () => ({ prisma: mockPrisma }));
vi.mock("../../../socket.js", () => ({
  io: { to: vi.fn().mockReturnThis(), emit: vi.fn(), in: vi.fn() },
}));
vi.mock("../recordings.js", () => ({
  recordingKey: (companyId: string, callId: string, ext: string) => `calls/${companyId}/${callId}.${ext}`,
  uploadRecording: mockUploadRecording,
}));
vi.mock("../../pbx/index.js", () => ({ getPbxClient: vi.fn(async () => mockPbx) }));

import { extractRecordingPath, runRecordingsSweep } from "../calls.service.js";

const HOUR = 60 * 60_000;

describe("extractRecordingPath", () => {
  it("strips trailing @ and semicolon delimiters from UCM recordfiles", () => {
    expect(extractRecordingPath("2026-12/auto-1796302545-102-0114611795.wav@")).toBe(
      "2026-12/auto-1796302545-102-0114611795.wav",
    );
    expect(extractRecordingPath("a.wav;b.wav")).toBe("a.wav");
    expect(extractRecordingPath("  @@  ")).toBeNull();
    expect(extractRecordingPath(null)).toBeNull();
  });
});

describe("runRecordingsSweep — retries recordings missed while the VPN/PBX was down", () => {
  const prevMode = process.env.PBX_MODE;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.PBX_MODE = "ucm";
    mockPrisma.pbxConfig.findMany.mockResolvedValue([{ companyId: "co-1" }]);
    mockPrisma.call.update.mockResolvedValue({ id: "x", userId: "u1", companyId: "co-1" });
    mockUploadRecording.mockResolvedValue(undefined);
  });

  afterEach(() => {
    process.env.PBX_MODE = prevMode;
  });

  it("pulls a PENDING recording of a call that ended a few minutes ago", async () => {
    const now = Date.now();
    const call = {
      id: "call-1", userId: "u1", companyId: "co-1", recordingStatus: "PENDING",
      startedAt: new Date(now - 10 * 60_000), endedAt: new Date(now - 5 * 60_000),
    };
    mockPrisma.call.findMany.mockResolvedValue([call]);
    mockPbx.listRecordingFiles.mockResolvedValue([]);
    mockPrisma.call.findUnique.mockResolvedValue({
      ...call, status: "COMPLETED", recordingKey: null, recordingFile: "auto-1-101-0100.wav",
      direction: "OUTBOUND", extension: "101", phone: "0100", answeredAt: null, durationSec: 30,
    });
    mockPbx.downloadRecording.mockResolvedValue({ data: Buffer.from("RIFF...."), mime: "audio/wav" });

    await runRecordingsSweep(now);

    expect(mockPbx.downloadRecording).toHaveBeenCalledWith("auto-1-101-0100.wav");
    expect(mockUploadRecording).toHaveBeenCalled();
    expect(mockPrisma.call.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "call-1" },
        data: expect.objectContaining({ recordingStatus: "READY" }),
      }),
    );
  });

  it("skips the whole company this round when the PBX is unreachable (no per-call timeouts)", async () => {
    const now = Date.now();
    mockPrisma.call.findMany.mockResolvedValue([
      { id: "call-2", userId: "u1", companyId: "co-1", recordingStatus: "PENDING",
        startedAt: new Date(now - 10 * 60_000), endedAt: new Date(now - 5 * 60_000) },
    ]);
    mockPbx.listRecordingFiles.mockRejectedValue(new Error("connect ETIMEDOUT"));

    await runRecordingsSweep(now);

    expect(mockPrisma.call.findUnique).not.toHaveBeenCalled();
    expect(mockPbx.downloadRecording).not.toHaveBeenCalled();
    expect(mockPrisma.call.update).not.toHaveBeenCalled();
  });

  it("marks a PENDING recording FAILED after the give-up period, but leaves NONE untouched", async () => {
    const now = Date.now();
    mockPrisma.call.findMany.mockResolvedValue([
      { id: "old-pending", userId: "u1", companyId: "co-1", recordingStatus: "PENDING",
        startedAt: new Date(now - 8 * HOUR), endedAt: new Date(now - 7 * HOUR) },
      { id: "old-none", userId: "u1", companyId: "co-1", recordingStatus: "NONE",
        startedAt: new Date(now - 8 * HOUR), endedAt: new Date(now - 7 * HOUR) },
    ]);

    await runRecordingsSweep(now);

    expect(mockPrisma.call.update).toHaveBeenCalledTimes(1);
    expect(mockPrisma.call.update).toHaveBeenCalledWith({
      where: { id: "old-pending" },
      data: { recordingStatus: "FAILED" },
    });
    expect(mockPbx.listRecordingFiles).not.toHaveBeenCalled();
  });

  it("leaves calls that just ended to the immediate pull", async () => {
    const now = Date.now();
    mockPrisma.call.findMany.mockResolvedValue([
      { id: "fresh", userId: "u1", companyId: "co-1", recordingStatus: "PENDING",
        startedAt: new Date(now - 40_000), endedAt: new Date(now - 10_000) },
    ]);

    await runRecordingsSweep(now);

    expect(mockPbx.listRecordingFiles).not.toHaveBeenCalled();
    expect(mockPrisma.call.findUnique).not.toHaveBeenCalled();
  });

  it("does nothing outside UCM mode", async () => {
    process.env.PBX_MODE = "mock";
    await runRecordingsSweep(Date.now());
    expect(mockPrisma.pbxConfig.findMany).not.toHaveBeenCalled();
  });
});
