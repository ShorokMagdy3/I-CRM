import { describe, expect, it, vi } from "vitest";
import { UcmClient } from "../ucm.client.js";

describe("UcmClient", () => {
  it("uses the documented transfer actions for ringing inbound and internal calls", async () => {
    const client = new UcmClient({ host: "10.8.0.2", port: 8089, user: "crm", password: "secret", verifyTls: false });
    const post = vi
      .fn()
      .mockResolvedValueOnce({ data: { status: 0, response: { challenge: "abc" } } })
      .mockResolvedValueOnce({ data: { status: 0, response: { cookie: "sid-1" } } })
      .mockResolvedValue({ data: { status: 0, response: {} } });
    (client as any).http = { post, get: vi.fn() };

    await client.transferInboundCall("PJSIP/trunk-0001", "104");
    await client.transferInternalCall("PJSIP/103-0002", "104");

    expect(post.mock.calls[2]![1].request).toMatchObject({
      action: "transferNumberInbound",
      channel: "PJSIP/trunk-0001",
      callee: "104",
      cookie: "sid-1",
    });
    expect(post.mock.calls[3]![1].request).toMatchObject({
      action: "callTransfer",
      channel: "PJSIP/103-0002",
      extension: "104",
      cookie: "sid-1",
    });
  });

  it("lists recording filenames from the UCM monitor directory without changing or deleting them", async () => {
    const client = new UcmClient({
      host: "10.8.0.2",
      port: 8089,
      user: "crm",
      password: "secret",
      verifyTls: false,
    });
    const post = vi
      .fn()
      .mockResolvedValueOnce({ data: { status: 0, response: { challenge: "abc" } } })
      .mockResolvedValueOnce({ data: { status: 0, response: { cookie: "sid-1" } } });
    const get = vi.fn().mockResolvedValueOnce({
      data: "auto-1765558800-101-102.wav,auto-1765558860-103-01012345678.wav",
    });
    (client as any).http = { post, get };

    await expect(client.listRecordingFiles()).resolves.toEqual([
      "auto-1765558800-101-102.wav",
      "auto-1765558860-103-01012345678.wav",
    ]);
    expect(get).toHaveBeenCalledWith("/recapi", expect.objectContaining({
      params: { filedir: "monitor" },
      responseType: "text",
    }));
  });

  it("unwraps nested getSIPAccount response.extension and exposes UCM details without overwriting", async () => {
    const client = new UcmClient({
      host: "10.8.0.2",
      port: 8089,
      user: "crm",
      password: "secret",
      verifyTls: false,
    });

    const post = vi
      .fn()
      .mockResolvedValueOnce({ data: { status: 0, response: { challenge: "abc" } } })
      .mockResolvedValueOnce({ data: { status: 0, response: { cookie: "sid-1" } } })
      .mockResolvedValueOnce({
        data: {
          status: 0,
          response: {
            cti_feature_privilege: { callbarge: "yes" },
            extension: {
              extension: "103",
              account_type: "SIP(WebRTC)",
              fullname: "Sales 103",
              email: "sales103@co.com",
              permission: "local",
              enable_webrtc: "yes",
              max_contacts: "3",
              call_waiting: "yes",
              out_of_service: "no",
              dnd: "no",
              status: "Idle",
              addr: "192.168.1.20:5060",
            },
          },
        },
      });

    (client as any).http = { post, get: vi.fn() };

    const details = await client.getExtension("103");
    expect(details).toMatchObject({
      extension: "103",
      accountType: "SIP(WebRTC)",
      fullname: "Sales 103",
      email: "sales103@co.com",
      permission: "local",
      enableWebrtc: true,
      maxContacts: 3,
      callWaiting: true,
      outOfService: false,
      dnd: false,
      status: "Idle",
      idle: true,
      inUse: false,
      addr: "192.168.1.20:5060",
      ctiFeaturePrivilege: { callbarge: "yes" },
    });
  });

  it("includes UCM response.error_msg in thrown errors and preserves status -47", async () => {
    const client = new UcmClient({
      host: "10.8.0.2",
      port: 8089,
      user: "crm",
      password: "secret",
      verifyTls: false,
    });

    const post = vi
      .fn()
      .mockResolvedValueOnce({ data: { status: 0, response: { challenge: "abc" } } })
      .mockResolvedValueOnce({ data: { status: 0, response: { cookie: "sid-1" } } })
      .mockResolvedValueOnce({
        data: { status: -47, response: { error_msg: "No permission" } },
      });

    (client as any).http = { post, get: vi.fn() };

    await expect(client.getExtension("103")).rejects.toThrow("UCM getSIPAccount failed (status -47) (No permission)");
  });

  it("queries listBridgedChannels and listUnBridgedChannels for active calls", async () => {
    const client = new UcmClient({
      host: "10.8.0.2",
      port: 8089,
      user: "crm",
      password: "secret",
      verifyTls: false,
    });

    const post = vi
      .fn()
      .mockResolvedValueOnce({ data: { status: 0, response: { challenge: "abc" } } })
      .mockResolvedValueOnce({ data: { status: 0, response: { cookie: "sid-1" } } })
      .mockResolvedValueOnce({
        data: {
          status: 0,
          response: {
            channel: [
              {
                bridge_id: "br-1",
                callerid1: "103",
                callerid2: "0595061774",
                channel1: "PJSIP/103-000001",
                channel2: "PJSIP/trunk-000002",
                duration: "00:01:12",
              },
            ],
          },
        },
      })
      .mockResolvedValueOnce({
        data: {
          status: 0,
          response: {
            channel: [
              {
                uniqueid: "unb-1",
                callerid1: "0555141577",
                callerid2: "104",
                channel1: "PJSIP/trunk-000003",
                channel2: "PJSIP/104-000004",
              },
            ],
          },
        },
      });

    (client as any).http = { post, get: vi.fn() };

    const active = await client.listActiveChannels();
    expect(active).toEqual([
      {
        bridgeId: "br-1",
        callerId1: "103",
        callerId2: "0595061774",
        channel1: "PJSIP/103-000001",
        channel2: "PJSIP/trunk-000002",
        state: "ANSWERED",
        bridgeTime: null,
        duration: "00:01:12",
      },
      {
        bridgeId: "unb-1",
        callerId1: "0555141577",
        callerId2: "104",
        channel1: "PJSIP/trunk-000003",
        channel2: "PJSIP/104-000004",
        state: "RINGING",
        bridgeTime: null,
        duration: null,
      },
    ]);
  });
});
