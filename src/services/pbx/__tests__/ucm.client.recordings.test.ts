import { beforeEach, describe, expect, it, vi } from "vitest";

const { http } = vi.hoisted(() => ({ http: { get: vi.fn(), post: vi.fn() } }));
vi.mock("axios", () => ({ default: { create: () => http } }));

import { UcmClient } from "../ucm.client.js";

function loginOk(cookie = "c1") {
  http.post
    .mockResolvedValueOnce({ data: { status: 0, response: { challenge: "abc" } } })
    .mockResolvedValueOnce({ data: { status: 0, response: { cookie } } });
}

const client = () => new UcmClient({ host: "ucm", port: 8089, user: "api", password: "p", verifyTls: false });
const jsonBuf = (o: unknown) => Buffer.from(JSON.stringify(o));

describe("UcmClient recordings / CDR — session expiry and error bodies", () => {
  beforeEach(() => {
    http.get.mockReset();
    http.post.mockReset();
  });

  it("downloadRecording re-logs in once when the session expired (-6) and returns the audio", async () => {
    loginOk("old");
    loginOk("new");
    http.get
      .mockResolvedValueOnce({ data: jsonBuf({ status: -6 }), headers: { "content-type": "application/json" } })
      .mockResolvedValueOnce({ data: Buffer.from("RIFF0000WAVE"), headers: { "content-type": "audio/x-wav" } });

    const res = await client().downloadRecording("a.wav");

    expect(res.data.toString()).toBe("RIFF0000WAVE");
    expect(res.mime).toBe("audio/x-wav");
    expect(http.get).toHaveBeenCalledTimes(2);
    expect(http.get.mock.calls[1]![1].headers.Cookie).toBe("session-identify=new");
  });

  it("downloadRecording never returns an error body as audio", async () => {
    loginOk();
    http.get.mockResolvedValueOnce({ data: jsonBuf({ status: -37 }), headers: { "content-type": "text/html" } });
    await expect(client().downloadRecording("a.wav")).rejects.toThrow(/recapi/);
  });

  it("downloadRecording rejects an HTML page and empty files", async () => {
    loginOk();
    const c = client();
    http.get.mockResolvedValueOnce({ data: Buffer.from("<html>login</html>"), headers: {} });
    await expect(c.downloadRecording("a.wav")).rejects.toThrow(/page instead of audio/);

    http.get.mockResolvedValueOnce({ data: Buffer.alloc(0), headers: {} });
    await expect(c.downloadRecording("a.wav")).rejects.toThrow(/empty/);
  });

  it("downloadRecording accepts audio sent with a wrong content-type", async () => {
    loginOk();
    http.get.mockResolvedValueOnce({ data: Buffer.from("RIFF0000WAVE"), headers: { "content-type": "text/html" } });
    const res = await client().downloadRecording("a.wav");
    expect(res.mime).toBe("audio/wav");
  });

  it("listCdr throws on an error body instead of returning no calls (sync cursor must not advance)", async () => {
    loginOk();
    http.get.mockResolvedValueOnce({ data: { status: -37 } });
    await expect(client().listCdr(new Date(), new Date())).rejects.toThrow(/cdrapi/);
  });

  it("listCdr re-logs in on an expired session and still returns rows", async () => {
    loginOk("old");
    loginOk("new");
    http.get
      .mockResolvedValueOnce({ data: { status: -8 } })
      .mockResolvedValueOnce({ data: { cdr_root: [{ session: "s1", src: "101", dst: "0100", disposition: "ANSWERED" }] } });

    const rows = await client().listCdr(new Date(), new Date());
    expect(rows).toHaveLength(1);
    expect(rows[0]!.pbxCallId).toBe("s1");
  });

  it("listCdr still returns [] for a genuine empty result", async () => {
    loginOk();
    http.get.mockResolvedValueOnce({ data: { cdr_root: [] } });
    await expect(client().listCdr(new Date(), new Date())).resolves.toEqual([]);
  });

  it("listRecordingFiles re-logs in on an expired session", async () => {
    loginOk("old");
    loginOk("new");
    http.get
      .mockResolvedValueOnce({ data: JSON.stringify({ status: -6 }) })
      .mockResolvedValueOnce({ data: "name,size\nauto-1-101-0100.wav,123\n" });

    await expect(client().listRecordingFiles()).resolves.toEqual(["auto-1-101-0100.wav"]);
  });
});
