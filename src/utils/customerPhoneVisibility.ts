import type { NextFunction, Request, Response } from "express";
import { Permissions } from "../constants/permissions.js";

/** Sockets of users who may not see customers' phone numbers join this room. */
export const CUSTOMER_PHONE_HIDDEN_ROOM = "customer-phone-hidden";

/** Seeing customers' numbers depends only on the VIEW_CUSTOMER_PHONE permission, whatever the role. */
export function canViewCustomerPhone(user: any): boolean {
  if (!user) return false;
  return Boolean(user.role?.permissions?.includes(Permissions.VIEW_CUSTOMER_PHONE));
}

const CUSTOMER_KEYS = new Set(["customer", "customers"]);

function isPlainObject(value: unknown): value is Record<string, any> {
  if (!value || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function stripCustomerFields(obj: Record<string, any>) {
  if ("phone" in obj) obj.phone = null;
  if ("formattedPhone" in obj) obj.formattedPhone = null;
  // A WhatsApp user id is the phone number unless it is a BSUID (e.g. "EG.xxx")
  if (typeof obj.whatsappUserId === "string" && /^\+?\d+$/.test(obj.whatsappUserId)) {
    obj.whatsappUserId = null;
  }
}

function stripMessageFields(obj: Record<string, any>) {
  if (obj.direction === "INCOMING" && "from" in obj) obj.from = null;
  if (obj.direction === "OUTGOING" && "to" in obj) obj.to = null;
  if ("waRemoteJid" in obj) obj.waRemoteJid = null;
}

function sanitize(value: any, parentKey: string | null, seen: WeakMap<object, any>): any {
  if (Array.isArray(value)) {
    if (seen.has(value)) return seen.get(value);
    const out: any[] = [];
    seen.set(value, out);
    for (const item of value) out.push(sanitize(item, parentKey, seen));
    return out;
  }
  if (!isPlainObject(value)) return value;
  if (seen.has(value)) return seen.get(value);

  const out: Record<string, any> = {};
  seen.set(value, out);
  for (const [key, child] of Object.entries(value)) {
    out[key] = sanitize(child, key, seen);
  }
  if (parentKey && CUSTOMER_KEYS.has(parentKey)) stripCustomerFields(out);
  if ("direction" in out && ("from" in out || "to" in out)) stripMessageFields(out);
  if ("customerPhone" in out) out.customerPhone = null;
  // Calls (the number to dial goes in `dialNumber`, which is kept so the call still works)
  if ("customerId" in out && "phone" in out && "direction" in out) out.phone = null;
  // Old company-number chats with people outside the CRM
  if ("numberId" in out && "jid" in out) {
    if ("phone" in out) out.phone = null;
    out.jid = null;
  }
  return out;
}

/** Deep copy without customers' phone numbers (customer.phone, message from/to, WhatsApp JIDs). */
export function stripCustomerPhones<T>(value: T, rootKey: string | null = null): T {
  return sanitize(value, rootKey, new WeakMap());
}

/** Express middleware: removes customers' numbers from JSON responses for users who may not see them. */
export function hideCustomerPhoneInResponse(req: Request, res: Response, next: NextFunction) {
  const originalJson = res.json.bind(res);
  res.json = ((body: any) => {
    const user = (req as any).user;
    return originalJson(user && !canViewCustomerPhone(user) ? stripCustomerPhones(body) : body);
  }) as Response["json"];
  next();
}
