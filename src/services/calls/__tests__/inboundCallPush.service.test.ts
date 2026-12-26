import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  pbxConfigFindMany: vi.fn(),
  pbxConfigFindUnique: vi.fn(),
  userFindMany: vi.fn(),
  customerFindFirst: vi.fn(),
  callCreate: vi.fn(),
  callFindUnique: vi.fn(),
  callUpdateMany: vi.fn(),
  listActiveChannels: vi.fn(),
  sendCallPushToUser: vi.fn(),
}));

vi.mock("../../../lib/prisma.js", () => ({
  prisma: {
    pbxConfig: {
      findMany: mocks.pbxConfigFindMany,
      findUnique: mocks.pbxConfigFindUnique,
    },
    user: { findMany: mocks.userFindMany },
    customer: { findFirst: mocks.customerFindFirst },
    chat: { findFirst: vi.fn().mockResolvedValue(null) },
    call: {
      create: mocks.callCreate,
      findUnique: mocks.callFindUnique,
      updateMany: mocks.callUpdateMany,
    },
  },
}));

vi.mock("../../pbx/index.js", () => ({
  getPbxClient: vi.fn(async () => ({
    listActiveChannels: mocks.listActiveChannels,
  })),
}));

vi.mock("../../fcm.service.js", () => ({
  sendCallPushToUser: mocks.sendCallPushToUser,
}));

import {
  pollIncomingCallsForPush,
  resetInboundCallPushStateForTests,
} from "../inboundCallPush.service.js";

const RINGING_CHANNEL = {
  bridgeId: "br-1",
  callerId1: "01012345678",
  callerId2: "103",
  channel1: "PJSIP/trunk_1-00000010",
  channel2: "PJSIP/103-00000011",
  state: "RINGING" as const,
  bridgeTime: null,
  duration: null,
};

describe("inboundCallPush.service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetInboundCallPushStateForTests();
    process.env.PBX_MODE = "ucm";

    mocks.pbxConfigFindMany.mockResolvedValue([
      { companyId: "comp-1", inboundRingUserIds: [] },
    ]);
    mocks.pbxConfigFindUnique.mockResolvedValue({ inboundRingUserIds: [] });
    mocks.userFindMany.mockResolvedValue([
      { id: "user-103", pbxExtension: "103" },
    ]);
    mocks.customerFindFirst.mockResolvedValue({ id: "customer-1", name: "أحمد علي" });
    mocks.callCreate.mockResolvedValue({ id: "call-row-1" });
    mocks.callUpdateMany.mockResolvedValue({ count: 1 });
    mocks.sendCallPushToUser.mockResolvedValue(undefined);
  });

  it("creates a ringing call row, pushes INCOMING_CALL once, and CALL_ENDED with the same key", async () => {
    mocks.listActiveChannels.mockResolvedValue([RINGING_CHANNEL]);

    await pollIncomingCallsForPush();

    expect(mocks.callCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          companyId: "comp-1",
          customerId: "customer-1",
          direction: "INBOUND",
          status: "RINGING",
          phone: "01012345678",
          extension: "103",
          userId: null,
        }),
        select: { id: true },
      }),
    );

    expect(mocks.sendCallPushToUser).toHaveBeenCalledTimes(1);
    expect(mocks.sendCallPushToUser).toHaveBeenCalledWith(
      "user-103",
      expect.objectContaining({
        event: "INCOMING_CALL",
        callKey: "call-row-1",
        callId: "call-row-1",
        phone: "01012345678",
        extension: "103",
        customerName: "أحمد علي",
        companyId: "comp-1",
      }),
    );

    // لسه بترن: مفيش push تاني
    mocks.callFindUnique.mockResolvedValue({ status: "RINGING" });
    await pollIncomingCallsForPush();
    expect(mocks.sendCallPushToUser).toHaveBeenCalledTimes(1);

    // الرنين خلص من غير رد: CALL_ENDED بنفس المفتاح + السجل يقفل NO_ANSWER
    mocks.listActiveChannels.mockResolvedValue([]);
    await pollIncomingCallsForPush();

    expect(mocks.sendCallPushToUser).toHaveBeenCalledTimes(2);
    expect(mocks.sendCallPushToUser).toHaveBeenLastCalledWith(
      "user-103",
      expect.objectContaining({
        event: "CALL_ENDED",
        callKey: "call-row-1",
        callId: "call-row-1",
        phone: "01012345678",
        extension: "103",
      }),
    );
    expect(mocks.callUpdateMany).toHaveBeenCalledWith({
      where: { id: "call-row-1", status: "RINGING" },
      data: { status: "NO_ANSWER", endedAt: expect.any(Date) },
    });
  });

  it("stops ringing on the other phones when one employee rejects the call", async () => {
    mocks.listActiveChannels.mockResolvedValue([RINGING_CHANNEL]);
    await pollIncomingCallsForPush();
    expect(mocks.sendCallPushToUser).toHaveBeenCalledTimes(1);

    // الموظف رفض من شاشة الرنين → POST /calls/{id}/end {status: BUSY}
    mocks.callFindUnique.mockResolvedValue({ status: "BUSY" });
    await pollIncomingCallsForPush();

    expect(mocks.sendCallPushToUser).toHaveBeenCalledTimes(2);
    expect(mocks.sendCallPushToUser).toHaveBeenLastCalledWith(
      "user-103",
      expect.objectContaining({ event: "CALL_ENDED", callKey: "call-row-1" }),
    );
    // السجل اتقفل بالفعل من الـ endpoint، فمش بنلمسه تاني
    expect(mocks.callUpdateMany).not.toHaveBeenCalled();
  });

  it("pushes an internal call to the called extension's employee, not the caller", async () => {
    mocks.userFindMany.mockResolvedValue([
      { id: "callee-103", name: "Callee", pbxExtension: "103", isActive: true },
    ]);
    mocks.listActiveChannels.mockResolvedValue([{
      bridgeId: "internal-1",
      callerId1: "101",
      callerId2: "103",
      channel1: "PJSIP/101-00000010",
      channel2: "PJSIP/103-00000011",
      state: "RINGING",
      bridgeTime: null,
      duration: null,
    }]);

    await pollIncomingCallsForPush();

    expect(mocks.callCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        direction: "INTERNAL",
        extension: "103",
        phone: "101",
        userId: null,
        calleeUserId: "callee-103",
      }),
    }));
    expect(mocks.sendCallPushToUser).toHaveBeenCalledWith("callee-103", expect.objectContaining({
      event: "INCOMING_CALL",
      callType: "INTERNAL",
      extension: "103",
      callerExtension: "101",
    }));
  });
});
