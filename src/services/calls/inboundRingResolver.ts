import { prisma } from "../../lib/prisma.js";

/**
 * قرار الرنين الوارد في مكان واحد.
 *
 * السايت (POST /calls/inbound/check) والموبايل (FCM watcher) لازم يرنوا عند نفس الناس،
 * فأي تعديل في القاعدة بيتعمل هنا بس.
 *
 * القاعدة (خيار أ):
 * - لو العميل مُسنَد لموظف متاح، يرن عنده هو فقط، حتى لو مش في قائمة الاستقبال العامة.
 * - لو الموظف المُسنَد مش متاح، أو مفيش إسناد، أو العميل جديد: القاعدة العامة،
 *   يعني قائمة الاستقبال المحددة لو موجودة، وإلا كل الموظفين المتاحين.
 *
 * الفرق الوحيد بين السايت والموبايل هو معنى "متاح": السايت بيقيسها بالسوكت وحالة
 * التواجد، والموبايل بجهاز مسجل (device token). عشان كده الفحص بيتبعت من الخارج.
 */

/** سبب عدم إتاحة الموظف. القيم دي بتظهر في رد /calls/inbound/check زي ما هي. */
export type InboundUnavailableReason = "INACTIVE" | "OFFLINE" | "BUSY" | "IN_CALL";

export type InboundRingUser = {
  id: string;
  name: string | null;
  pbxExtension: string | null;
  isActive: boolean;
  availability: "ONLINE" | "BUSY" | "OFFLINE";
  role: { permissions: string[] } | null;
};

/** الحقول اللي فحص الإتاحة محتاجها، وبنفس الشكل اللي بيرجع في assignedTo */
export const INBOUND_RING_USER_SELECT = {
  id: true,
  name: true,
  pbxExtension: true,
  isActive: true,
  availability: true,
  role: { select: { permissions: true } },
} as const;

export type InboundRingCustomer = { id: string; name: string | null; phone: string | null };

/** نتيجة القرار المشترك، من غير أي تفاصيل خاصة بالسايت أو بالموبايل */
export type InboundRingPlan = {
  /** العميل صاحب الرقم، أو null لو الرقم جديد/مش متسجل */
  customer: InboundRingCustomer | null;
  isNewCustomer: boolean;
  /** الموظف المُسنَد له شات العميل (لو فيه إسناد)، حتى لو مش موجود في جدول المستخدمين */
  assignedUserId: string | null;
  /** بيانات الموظف المُسنَد، أو null لو الإسناد لموظف مش موجود */
  assignedUser: InboundRingUser | null;
  /** سبب عدم إتاحة الموظف المُسنَد، أو null لو متاح */
  assignedUnavailable: InboundUnavailableReason | null;
  /** الشركة بتقصر الاستقبال على قائمة موظفين معينة */
  restrictedToSelectedUsers: boolean;
  selectedUserIds: string[];
};

/**
 * فحص إتاحة موظف. بيرجع null لو متاح، أو سبب عدم الإتاحة.
 * بياخد null عشان حالة الإسناد لموظف مش موجود تبقى زي INACTIVE.
 */
export type InboundAvailabilityCheck = (
  user: InboundRingUser | null,
) => Promise<InboundUnavailableReason | null>;

/** الجزء اللي بنستخدمه من prisma — بيخلي القرار قابل للاختبار من غير قاعدة بيانات */
export type InboundRingDb = {
  pbxConfig: {
    findUnique(args: {
      where: { companyId: string };
      select: { inboundRingUserIds: true };
    }): Promise<{ inboundRingUserIds: string[] } | null>;
  };
  customer: {
    findFirst(args: {
      where: { companyId: string; phone: { endsWith: string } } | { phone: { endsWith: string } };
      select: { id: true; name: true; phone: true };
    }): Promise<InboundRingCustomer | null>;
  };
  chat: {
    findFirst(args: {
      where: { customerId: string; assignedTo: { not: null } };
      orderBy: [{ lastActiveAt: "desc" }, { createdAt: "desc" }];
      select: { assignedTo: true };
    }): Promise<{ assignedTo: string | null } | null>;
  };
  user: {
    findUnique(args: {
      where: { id: string };
      select: typeof INBOUND_RING_USER_SELECT;
    }): Promise<InboundRingUser | null>;
  };
};

const defaultDb = prisma as unknown as InboundRingDb;

/** بيجمع كل الحقائق اللي القرار محتاجها: العميل، الإسناد، وإتاحة الموظف المُسنَد */
export async function resolveInboundRing(p: {
  companyId: string | null;
  phone: string;
  isUnavailable: InboundAvailabilityCheck;
  db?: InboundRingDb;
}): Promise<InboundRingPlan> {
  const db = p.db ?? defaultDb;

  const cfg = p.companyId
    ? await db.pbxConfig.findUnique({
        where: { companyId: p.companyId },
        select: { inboundRingUserIds: true },
      })
    : null;

  const selectedUserIds = cfg?.inboundRingUserIds ?? [];
  const restrictedToSelectedUsers = selectedUserIds.length > 0;

  const emptyPlan: InboundRingPlan = {
    customer: null,
    isNewCustomer: true,
    assignedUserId: null,
    assignedUser: null,
    assignedUnavailable: null,
    restrictedToSelectedUsers,
    selectedUserIds,
  };

  const digits = p.phone.replace(/\D/g, "").slice(-9);
  if (!digits) return emptyPlan;

  const customer = await db.customer.findFirst({
    where: p.companyId
      ? { companyId: p.companyId, phone: { endsWith: digits } }
      : { phone: { endsWith: digits } },
    select: { id: true, name: true, phone: true },
  });
  if (!customer) return emptyPlan;

  // آخر شات مُسنَد للعميل هو اللي بيحدد الموظف المسؤول
  const assignedChat = await db.chat.findFirst({
    where: { customerId: customer.id, assignedTo: { not: null } },
    orderBy: [{ lastActiveAt: "desc" }, { createdAt: "desc" }],
    select: { assignedTo: true },
  });
  if (!assignedChat?.assignedTo) {
    return { ...emptyPlan, customer, isNewCustomer: false };
  }

  const assignedUser = await db.user.findUnique({
    where: { id: assignedChat.assignedTo },
    select: INBOUND_RING_USER_SELECT,
  });
  const assignedUnavailable = await p.isUnavailable(assignedUser);

  return {
    customer,
    isNewCustomer: false,
    assignedUserId: assignedChat.assignedTo,
    assignedUser,
    assignedUnavailable,
    restrictedToSelectedUsers,
    selectedUserIds,
  };
}

/** مين المفروض يرن: الموظف المُسنَد لوحده، ولا قائمة الاستقبال العامة */
export type InboundRingTargets =
  | { kind: "ASSIGNED"; assignedUserId: string }
  | { kind: "GROUP" };

export function pickRingTargets(plan: InboundRingPlan): InboundRingTargets {
  // خيار أ: الإسناد بيكسب طالما الموظف المُسنَد متاح
  if (plan.assignedUser && plan.assignedUnavailable === null) {
    return { kind: "ASSIGNED", assignedUserId: plan.assignedUser.id };
  }
  return { kind: "GROUP" };
}

/** القاعدة العامة: متاح، ومش محتاج يبقى في القائمة المحددة لو مفيش تقييد */
function allowedByGeneralRule(plan: InboundRingPlan, userId: string, userUnavailable: InboundUnavailableReason | null): boolean {
  if (userUnavailable !== null) return false;
  return !plan.restrictedToSelectedUsers || plan.selectedUserIds.includes(userId);
}

export type InboundCheckResponse = {
  shouldRing: boolean;
  isNewCustomer: boolean;
  assignedToMe: boolean;
  assignedToUnavailable: boolean;
  unavailableReason: InboundUnavailableReason | null;
  fallbackToAll: boolean;
  restrictedToSelectedUsers: boolean;
  customer: InboundRingCustomer | null;
  // في الحالة النادرة اللي فيها الإسناد لموظف مش موجود، بيرجع { id } بس زي الأول
  assignedTo: { id: string; name?: string | null; pbxExtension?: string | null } | null;
};

/**
 * رد /calls/inbound/check لموظف واحد (السايت)، مبني على نفس القرار المشترك.
 * شكل الرد ثابت ومتحافظ عليه زي ما هو.
 */
export function buildInboundCheckResponse(p: {
  plan: InboundRingPlan;
  userId: string;
  /** إتاحة الموظف صاحب الطلب نفسه */
  userUnavailable: InboundUnavailableReason | null;
}): InboundCheckResponse {
  const { plan } = p;
  const allowedGeneral = allowedByGeneralRule(plan, p.userId, p.userUnavailable);

  // مفيش عميل أو مفيش إسناد: القاعدة العامة
  if (!plan.assignedUserId) {
    return {
      shouldRing: allowedGeneral,
      isNewCustomer: plan.isNewCustomer,
      assignedToMe: false,
      assignedToUnavailable: false,
      unavailableReason: null,
      fallbackToAll: false,
      restrictedToSelectedUsers: plan.restrictedToSelectedUsers,
      customer: plan.customer,
      assignedTo: null,
    };
  }

  const assignedTo = plan.assignedUser
    ? {
        id: plan.assignedUser.id,
        name: plan.assignedUser.name,
        pbxExtension: plan.assignedUser.pbxExtension,
      }
    : null;

  const targets = pickRingTargets(plan);

  // خيار أ: الموظف المُسنَد متاح، فمحدش يرن غيره
  if (targets.kind === "ASSIGNED") {
    const assignedToMe = targets.assignedUserId === p.userId;
    return {
      shouldRing: assignedToMe && p.userUnavailable === null,
      isNewCustomer: false,
      assignedToMe,
      assignedToUnavailable: false,
      unavailableReason: null,
      fallbackToAll: false,
      restrictedToSelectedUsers: plan.restrictedToSelectedUsers,
      customer: plan.customer,
      assignedTo: assignedTo ?? { id: targets.assignedUserId },
    };
  }

  // المُسنَد مش متاح: رجوع لقائمة الاستقبال، وfallbackToAll بتقول للموبايل/الشاشة إن ده رجوع
  return {
    shouldRing: allowedGeneral,
    isNewCustomer: false,
    assignedToMe: plan.assignedUserId === p.userId,
    assignedToUnavailable: true,
    unavailableReason: plan.assignedUnavailable,
    fallbackToAll: true,
    restrictedToSelectedUsers: plan.restrictedToSelectedUsers,
    customer: plan.customer,
    assignedTo: assignedTo ?? { id: plan.assignedUserId },
  };
}

/**
 * مين المفروض يوصله push الرنين (الموبايل)، من نفس القرار.
 * deviceUserIds = الموظفين المتاحين للـ push (عندهم جهاز مسجل)، وبكده
 * الإسناد لموظف من غير جهاز بيترجع لقائمة الاستقبال زي السايت بالظبط.
 */
export function pickPushRingUserIds(p: {
  plan: InboundRingPlan;
  deviceUserIds: string[];
}): string[] {
  const available = new Set(p.deviceUserIds);
  const targets = pickRingTargets(p.plan);

  if (targets.kind === "ASSIGNED") {
    return [targets.assignedUserId];
  }

  if (p.plan.restrictedToSelectedUsers) {
    return Array.from(new Set(p.plan.selectedUserIds.filter((id) => available.has(id))));
  }

  return Array.from(available);
}
