import { prisma } from "../../lib/prisma.js";
import { Roles } from "../../constants/roles.js";
import { Permissions, type Permission } from "../../constants/permissions.js";
import { expandRolePermissions } from "../../lib/authCache.js";
import { userScope } from "../../utils/scope.js";

// من يشوف/يسمع أي مكالمة؟ كل ده مبني على نظام الأدوار والصلاحيات الموجود عندكم.
//  - السيلز: مكالماته هو بس.
//  - من معه LISTEN_CALL_RECORDINGS (تيم ليدر / رئيس قسم / دور مخصص): مكالمات الناس اللي في نطاقه (userScope).
//  - المدير (MANAGER): كل مكالمات شركته. الأدمن: الكل.
export const isAdmin = (u: any) => u.role?.name === Roles.ADMIN;
export const isManager = (u: any) => u.role?.name === Roles.MANAGER;
export const companyOf = (u: any): string | null => u.companyId || u.managedCompany?.id || null;
export const hasPerm = (u: any, p: Permission) => expandRolePermissions(u.role?.permissions).includes(p);

export const canManagePbx = (u: any) => isAdmin(u) || isManager(u) || hasPerm(u, Permissions.MANAGE_PBX);
export const canManageInboundCalls = (u: any) =>
  isAdmin(u) || isManager(u) || hasPerm(u, Permissions.MANAGE_INBOUND_CALLS);
export const canListen = (u: any) => isAdmin(u) || isManager(u) || hasPerm(u, Permissions.LISTEN_CALL_RECORDINGS);

export function callsWhere(u: any, q: { companyId?: string; userId?: string; customerId?: string }) {
  const where: any = {};
  if (isAdmin(u)) { if (q.companyId) where.companyId = q.companyId; }
  else where.companyId = companyOf(u);
  if (q.customerId) where.customerId = q.customerId;

  if (isAdmin(u) || isManager(u)) {
    if (q.userId) where.userId = q.userId;
  } else if (canListen(u)) {
    where.AND = [{ OR: [{ userId: u.id }, { calleeUserId: u.id }, { user: userScope(u) }] }, ...(q.userId ? [{ userId: q.userId }] : [])];
  } else {
    // الكالي في المكالمة الداخلية لازم يشوف المكالمات اللي جاتله، مش اللي عملها بس
    where.OR = [{ userId: u.id }, { calleeUserId: u.id }];
  }
  return where;
}

export async function canCallCustomer(u: any, customerId: string): Promise<boolean> {
  if (isAdmin(u) || isManager(u) || hasPerm(u, Permissions.READ_ALL_CHATS)) return true;
  const assigned = await prisma.chat.findFirst({
    where: { customerId, assignedTo: u.id },
    select: { id: true },
  });
  return !!assigned;
}

export async function canAccessCall(
  u: any,
  call: { userId: string | null; companyId: string; calleeUserId?: string | null },
): Promise<boolean> {
  if (call.userId && call.userId === u.id) return true;
  // الكالي في المكالمة الداخلية: لازم يقدر يرفض من شاشة الرنة ويشوف سجله
  if (call.calleeUserId && call.calleeUserId === u.id) return true;
  if (isAdmin(u)) return true;
  if (call.companyId !== companyOf(u)) return false;
  if (isManager(u)) return true;
  if (!call.userId || !canListen(u)) return false;
  return !!(await prisma.user.findFirst({ where: { id: call.userId, ...userScope(u) }, select: { id: true } }));
}
