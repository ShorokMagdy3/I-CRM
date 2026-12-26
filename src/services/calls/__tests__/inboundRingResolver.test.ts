import { describe, expect, it } from "vitest";
import {
  buildInboundCheckResponse,
  pickPushRingUserIds,
  pickRingTargets,
  resolveInboundRing,
} from "../inboundRingResolver.js";
import type {
  InboundAvailabilityCheck,
  InboundRingDb,
  InboundRingPlan,
  InboundRingUser,
} from "../inboundRingResolver.js";

/** موظف افتراضي، وبنغيّر اللي محتاجينه في كل اختبار */
function makeUser(over: Partial<InboundRingUser> & { id: string }): InboundRingUser {
  return {
    name: null,
    pbxExtension: null,
    isActive: true,
    availability: "ONLINE",
    role: { permissions: [] },
    ...over,
  };
}

/** قاعدة بيانات وهمية للقرار، عشان الاختبار ميشوفش prisma */
function makeDb(p: {
  selected?: string[];
  customer?: { id: string; name: string | null; phone: string | null } | null;
  assignedTo?: string | null;
  users?: Record<string, InboundRingUser>;
  calls?: string[];
}): InboundRingDb {
  const calls = p.calls ?? [];
  return {
    pbxConfig: {
      findUnique: async () => {
        calls.push("pbxConfig");
        return { inboundRingUserIds: p.selected ?? [] };
      },
    },
    customer: {
      findFirst: async () => {
        calls.push("customer");
        return p.customer ?? null;
      },
    },
    chat: {
      findFirst: async () => {
        calls.push("chat");
        return p.assignedTo ? { assignedTo: p.assignedTo } : null;
      },
    },
    user: {
      findUnique: async (args) => {
        calls.push("user");
        return p.users?.[args?.where?.id] ?? null;
      },
    },
  };
}

/** فحص إتاحة زي اللي في السايت: كل الموظفين متاحين إلا اللي بنحدده */
function availabilityExcept(unavailable: Record<string, "INACTIVE" | "OFFLINE" | "BUSY" | "IN_CALL">): InboundAvailabilityCheck {
  return async (user) => {
    if (!user) return "INACTIVE";
    return unavailable[user.id] ?? null;
  };
}

/** فحص الإتاحة بتاع الموبايل: المتاح = اللي عنده جهاز مسجل */
function pushAvailability(deviceUserIds: string[]): InboundAvailabilityCheck {
  const set = new Set(deviceUserIds);
  return async (user) => {
    if (!user || !user.isActive) return "INACTIVE";
    return set.has(user.id) ? null : "OFFLINE";
  };
}

const repA = makeUser({ id: "rep-a", name: "منى", pbxExtension: "101" });
const repB = makeUser({ id: "rep-b", name: "كريم", pbxExtension: "102" });
const repC = makeUser({ id: "rep-c", name: "سالي", pbxExtension: "103" });

describe("resolveInboundRing — القرار المشترك", () => {
  it("بيطابق الرقم بآخر ٩ أرقام ويجيب الإسناد", async () => {
    const plan = await resolveInboundRing({
      companyId: "c1",
      phone: "+966 55 123 4567",
      isUnavailable: availabilityExcept({}),
      db: makeDb({
        selected: [],
        customer: { id: "cust-1", name: "عميل", phone: "966551234567" },
        assignedTo: "rep-a",
        users: { "rep-a": repA },
      }),
    });

    expect(plan.customer?.id).toBe("cust-1");
    expect(plan.isNewCustomer).toBe(false);
    expect(plan.assignedUserId).toBe("rep-a");
    expect(plan.assignedUnavailable).toBeNull();
    expect(plan.restrictedToSelectedUsers).toBe(false);
  });

  it("بيسجّل سبب عدم إتاحة الموظف المُسنَد", async () => {
    const plan = await resolveInboundRing({
      companyId: "c1",
      phone: "0551234567",
      isUnavailable: availabilityExcept({ "rep-a": "BUSY" }),
      db: makeDb({
        customer: { id: "cust-1", name: "عميل", phone: null },
        assignedTo: "rep-a",
        users: { "rep-a": repA },
      }),
    });

    expect(plan.assignedUnavailable).toBe("BUSY");
    expect(pickRingTargets(plan)).toEqual({ kind: "GROUP" });
  });

  it("عميل جديد من غير سجل: مفيش إسناد ومفيش عميل", async () => {
    const plan = await resolveInboundRing({
      companyId: "c1",
      phone: "0500000000",
      isUnavailable: availabilityExcept({}),
      db: makeDb({ selected: ["rep-a"], customer: null }),
    });

    expect(plan.customer).toBeNull();
    expect(plan.isNewCustomer).toBe(true);
    expect(plan.assignedUserId).toBeNull();
    expect(plan.restrictedToSelectedUsers).toBe(true);
    expect(plan.selectedUserIds).toEqual(["rep-a"]);
  });

  it("عميل موجود من غير إسناد", async () => {
    const plan = await resolveInboundRing({
      companyId: "c1",
      phone: "0551234567",
      isUnavailable: availabilityExcept({}),
      db: makeDb({
        customer: { id: "cust-1", name: "عميل", phone: "966551234567" },
        assignedTo: null,
      }),
    });

    expect(plan.isNewCustomer).toBe(false);
    expect(plan.customer?.id).toBe("cust-1");
    expect(plan.assignedUserId).toBeNull();
    expect(plan.assignedUnavailable).toBeNull();
  });

  it("رقم فاضي مابيستعلامش عن عميل", async () => {
    const calls: string[] = [];
    const plan = await resolveInboundRing({
      companyId: "c1",
      phone: "---",
      isUnavailable: availabilityExcept({}),
      db: makeDb({ calls }),
    });

    expect(plan.isNewCustomer).toBe(true);
    expect(calls).toEqual(["pbxConfig"]);
  });

  it("إسناد لموظف مش موجود بيبقى زي INACTIVE وبيرجع للقائمة", async () => {
    const plan = await resolveInboundRing({
      companyId: "c1",
      phone: "0551234567",
      isUnavailable: availabilityExcept({}),
      db: makeDb({
        customer: { id: "cust-1", name: "عميل", phone: null },
        assignedTo: "rep-deleted",
        users: {},
      }),
    });

    expect(plan.assignedUserId).toBe("rep-deleted");
    expect(plan.assignedUser).toBeNull();
    expect(plan.assignedUnavailable).toBe("INACTIVE");
    expect(pickRingTargets(plan)).toEqual({ kind: "GROUP" });
  });
});

describe("السايت — buildInboundCheckResponse", () => {
  it("المُسنَد متاح: يرن عنده هو بس حتى لو مش في قائمة الاستقبال", async () => {
    const plan = await resolveInboundRing({
      companyId: "c1",
      phone: "0551234567",
      isUnavailable: availabilityExcept({}),
      db: makeDb({
        selected: ["rep-b"],
        customer: { id: "cust-1", name: "عميل", phone: null },
        assignedTo: "rep-a",
        users: { "rep-a": repA },
      }),
    });

    const assigned = buildInboundCheckResponse({ plan, userId: "rep-a", userUnavailable: null });
    expect(assigned.shouldRing).toBe(true);
    expect(assigned.assignedToMe).toBe(true);
    expect(assigned.assignedToUnavailable).toBe(false);
    expect(assigned.fallbackToAll).toBe(false);
    expect(assigned.unavailableReason).toBeNull();
    expect(assigned.assignedTo).toEqual({ id: "rep-a", name: "منى", pbxExtension: "101" });

    // زميله في قائمة الاستقبال مابيرنش في الحالة دي
    const colleague = buildInboundCheckResponse({ plan, userId: "rep-b", userUnavailable: null });
    expect(colleague.shouldRing).toBe(false);
    expect(colleague.assignedToMe).toBe(false);
    expect(colleague.fallbackToAll).toBe(false);
    expect(colleague.restrictedToSelectedUsers).toBe(true);
    expect(colleague.assignedTo?.id).toBe("rep-a");
  });

  it("المُسنَد مش متاح: رجوع لقائمة الاستقبال المحددة", async () => {
    const plan = await resolveInboundRing({
      companyId: "c1",
      phone: "0551234567",
      isUnavailable: availabilityExcept({ "rep-a": "IN_CALL" }),
      db: makeDb({
        selected: ["rep-b"],
        customer: { id: "cust-1", name: "عميل", phone: null },
        assignedTo: "rep-a",
        users: { "rep-a": repA },
      }),
    });

    const inList = buildInboundCheckResponse({ plan, userId: "rep-b", userUnavailable: null });
    expect(inList.shouldRing).toBe(true);
    expect(inList.fallbackToAll).toBe(true);
    expect(inList.assignedToUnavailable).toBe(true);
    expect(inList.unavailableReason).toBe("IN_CALL");
    expect(inList.assignedToMe).toBe(false);

    const outOfList = buildInboundCheckResponse({ plan, userId: "rep-c", userUnavailable: null });
    expect(outOfList.shouldRing).toBe(false);
    expect(outOfList.fallbackToAll).toBe(true);
  });

  it("عميل جديد: القاعدة العامة وقائمة الاستقبال بتحكم", async () => {
    const plan = await resolveInboundRing({
      companyId: "c1",
      phone: "0500000000",
      isUnavailable: availabilityExcept({}),
      db: makeDb({ selected: ["rep-a"], customer: null }),
    });

    const inList = buildInboundCheckResponse({ plan, userId: "rep-a", userUnavailable: null });
    expect(inList.shouldRing).toBe(true);
    expect(inList.isNewCustomer).toBe(true);
    expect(inList.customer).toBeNull();
    expect(inList.assignedTo).toBeNull();
    expect(inList.fallbackToAll).toBe(false);

    const outOfList = buildInboundCheckResponse({ plan, userId: "rep-c", userUnavailable: null });
    expect(outOfList.shouldRing).toBe(false);
  });

  it("مفيش تقييد: كل الموظفين المتاحين يرنوا لو مفيش إسناد", async () => {
    const plan = await resolveInboundRing({
      companyId: "c1",
      phone: "0551234567",
      isUnavailable: availabilityExcept({}),
      db: makeDb({
        selected: [],
        customer: { id: "cust-1", name: "عميل", phone: null },
        assignedTo: null,
      }),
    });

    for (const userId of ["rep-a", "rep-b", "rep-c"]) {
      const res = buildInboundCheckResponse({ plan, userId, userUnavailable: null });
      expect(res.shouldRing).toBe(true);
      expect(res.restrictedToSelectedUsers).toBe(false);
    }
  });

  it("شكل الرد زي ما هو بالظبط", async () => {
    const plan: InboundRingPlan = {
      customer: null,
      isNewCustomer: true,
      assignedUserId: null,
      assignedUser: null,
      assignedUnavailable: null,
      restrictedToSelectedUsers: false,
      selectedUserIds: [],
    };

    const res = buildInboundCheckResponse({ plan, userId: "rep-a", userUnavailable: null });
    expect(Object.keys(res).sort()).toEqual(
      [
        "assignedTo",
        "assignedToMe",
        "assignedToUnavailable",
        "customer",
        "fallbackToAll",
        "isNewCustomer",
        "restrictedToSelectedUsers",
        "shouldRing",
        "unavailableReason",
      ].sort(),
    );
  });
});

describe("الموبايل — pickPushRingUserIds", () => {
  it("المُسنَد عنده جهاز: هو بس اللي بيوصله push", async () => {
    const plan = await resolveInboundRing({
      companyId: "c1",
      phone: "0551234567",
      isUnavailable: pushAvailability(["rep-a", "rep-b"]),
      db: makeDb({
        selected: ["rep-b"],
        customer: { id: "cust-1", name: "عميل", phone: null },
        assignedTo: "rep-a",
        users: { "rep-a": repA },
      }),
    });

    expect(pickPushRingUserIds({ plan, deviceUserIds: ["rep-a", "rep-b", "rep-c"] })).toEqual(["rep-a"]);
  });

  it("المُسنَد من غير جهاز: رجوع لقائمة الاستقبال (بس اللي عندهم أجهزة)", async () => {
    const plan = await resolveInboundRing({
      companyId: "c1",
      phone: "0551234567",
      isUnavailable: pushAvailability(["rep-b", "rep-c"]),
      db: makeDb({
        selected: ["rep-a", "rep-b"],
        customer: { id: "cust-1", name: "عميل", phone: null },
        assignedTo: "rep-a",
        users: { "rep-a": repA },
      }),
    });

    // rep-a مش متاح للـ push، وrep-c مش في القائمة
    expect(plan.assignedUnavailable).toBe("OFFLINE");
    expect(pickPushRingUserIds({ plan, deviceUserIds: ["rep-b", "rep-c"] })).toEqual(["rep-b"]);
  });

  it("مفيش عميل أو مفيش إسناد: كل اللي عندهم أجهزة", async () => {
    const newCustomer = await resolveInboundRing({
      companyId: "c1",
      phone: "0500000000",
      isUnavailable: pushAvailability(["rep-a"]),
      db: makeDb({ selected: [], customer: null }),
    });

    expect(pickPushRingUserIds({ plan: newCustomer, deviceUserIds: ["rep-a", "rep-b"] })).toEqual([
      "rep-a",
      "rep-b",
    ]);

    const noAssignment = await resolveInboundRing({
      companyId: "c1",
      phone: "0551234567",
      isUnavailable: pushAvailability(["rep-a"]),
      db: makeDb({
        selected: [],
        customer: { id: "cust-1", name: "عميل", phone: null },
        assignedTo: null,
      }),
    });

    expect(pickPushRingUserIds({ plan: noAssignment, deviceUserIds: ["rep-a"] })).toEqual(["rep-a"]);
  });

  it("قائمة الاستقبال المحددة بتحكم لما مفيش إسناد متاح", async () => {
    const plan = await resolveInboundRing({
      companyId: "c1",
      phone: "0500000000",
      isUnavailable: pushAvailability(["rep-c"]),
      db: makeDb({ selected: ["rep-a"], customer: null }),
    });

    // rep-a في القائمة بس من غير جهاز → محدش يرن
    expect(pickPushRingUserIds({ plan, deviceUserIds: ["rep-c"] })).toEqual([]);
  });
});

describe("السايت والموبايل على نفس القرار", () => {
  it("نفس الإسناد بيدي نفس النتيجة على المسارين", async () => {
    const users = { "rep-a": repA };

    // الحالة ١: المُسنَد متاح على السايت وعنده جهاز
    const both = await resolveInboundRing({
      companyId: "c1",
      phone: "0551234567",
      isUnavailable: availabilityExcept({}),
      db: makeDb({
        selected: [],
        customer: { id: "cust-1", name: "عميل", phone: null },
        assignedTo: "rep-a",
        users,
      }),
    });
    expect(buildInboundCheckResponse({ plan: both, userId: "rep-a", userUnavailable: null }).shouldRing).toBe(true);
    expect(buildInboundCheckResponse({ plan: both, userId: "rep-b", userUnavailable: null }).shouldRing).toBe(false);
    expect(pickPushRingUserIds({ plan: both, deviceUserIds: ["rep-a", "rep-b"] })).toEqual(["rep-a"]);

    // الحالة ٢: المُسنَد مش متاح على المسارين
    const fallback = await resolveInboundRing({
      companyId: "c1",
      phone: "0551234567",
      isUnavailable: pushAvailability(["rep-b"]),
      db: makeDb({
        selected: [],
        customer: { id: "cust-1", name: "عميل", phone: null },
        assignedTo: "rep-a",
        users,
      }),
    });
    expect(buildInboundCheckResponse({ plan: fallback, userId: "rep-b", userUnavailable: null }).shouldRing).toBe(true);
    expect(buildInboundCheckResponse({ plan: fallback, userId: "rep-a", userUnavailable: "OFFLINE" }).shouldRing).toBe(false);
    // نفس مجموعة الأجهزة اللي الفحص استخدمها: rep-a من غير جهاز
    expect(pickPushRingUserIds({ plan: fallback, deviceUserIds: ["rep-b"] })).toEqual(["rep-b"]);
  });
});
