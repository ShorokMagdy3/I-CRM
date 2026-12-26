import { Permissions } from "../../constants/permissions.js";
import { Roles } from "../../constants/roles.js";
import { expandRolePermissions } from "../../lib/authCache.js";

export const UNREGISTERED_SUPPLIER_LABEL = "مورد غير مسجل";
export const MASKED_MENTION_FALLBACK = "@مورد";

export interface SupplierLike {
  id: string;
  name?: string | null;
  phone?: string | null;
  jid?: string | null;
  lid?: string | null;
  pushName?: string | null;
  avatarUrl?: string | null;
  notes?: string | null;
  isRegistered?: boolean;
  createdAt?: Date | string;
  updatedAt?: Date | string;
}

export interface UserLike {
  id: string;
  name?: string | null;
  profileImageUrl?: string | null;
}

export interface ParticipantLike {
  id: string;
  chatId?: string;
  supplierId: string;
  isAdmin: boolean;
  joinedAt?: Date | string;
  supplier?: SupplierLike | null;
}

export interface SupplierMessageLike {
  id: string;
  chatId: string;
  direction: string;
  status: string;
  type: string;
  content?: string | null;
  mediaUrl?: string | null;
  mediaMimeType?: string | null;
  mediaFileName?: string | null;
  reactions?: unknown;
  isDeleted?: boolean;
  deletedAt?: Date | string | null;
  isEdited?: boolean;
  editedAt?: Date | string | null;
  isForwarded?: boolean;
  createdAt: Date | string;
  senderSupplierId?: string | null;
  senderSupplier?: SupplierLike | null;
  sentByUserId?: string | null;
  sentByUser?: UserLike | null;
  quotedMessageId?: string | null;
  quotedMessage?: SupplierMessageLike | null;
}

export interface SupplierChatLike {
  id: string;
  sessionId?: string;
  session?: { id: string; label?: string | null } | null;
  type: string;
  remoteJid?: string;
  supplierId?: string | null;
  supplier?: SupplierLike | null;
  subject?: string | null;
  description?: string | null;
  avatarUrl?: string | null;
  isHidden?: boolean;
  isPinned?: boolean;
  pinnedAt?: Date | string | null;
  isArchived?: boolean;
  isMuted?: boolean;
  mutedUntil?: Date | string | null;
  unreadCount: number;
  lastMessageAt?: Date | string | null;
  createdAt?: Date | string;
  updatedAt?: Date | string;
  participants?: ParticipantLike[];
  messages?: SupplierMessageLike[];
  _count?: {
    participants?: number;
    messages?: number;
  };
}

/**
 * Only ADMIN, MANAGER, or users with MANAGE_SUPPLIER_WHATSAPP can see
 * raw supplier phone numbers, WhatsApp pushNames, or JIDs.
 */
export function canViewSupplierSensitiveInfo(user: any): boolean {
  if (!user) return false;
  const roleName = user?.role?.name;
  if (roleName === Roles.ADMIN || roleName === Roles.MANAGER) {
    return true;
  }
  const expanded = expandRolePermissions(user?.role?.permissions);
  return expanded.includes(Permissions.MANAGE_SUPPLIER_WHATSAPP);
}

/**
 * Display name priority:
 * 1. Internally registered name or linked phone's saved contact name (`supplier.name`)
 * 2. Supplier's WhatsApp profile/username (`supplier.pushName`)
 * 3. Safe fallback ("مورد غير مسجل")
 * Never falls back to phone number, JID, or LID.
 */
export function getSupplierDisplayName(supplier?: SupplierLike | null): string {
  const savedName = supplier?.name?.trim();
  if (savedName) {
    return savedName;
  }
  const waProfileName = supplier?.pushName?.trim();
  if (waProfileName) {
    return waProfileName;
  }
  return UNREGISTERED_SUPPLIER_LABEL;
}

/**
 * Builds a lookup map from normalized phone digits / LID user part -> registered display name.
 */
export function buildMentionLookupMap(
  suppliers: readonly SupplierLike[],
): Map<string, string> {
  const map = new Map<string, string>();
  for (const s of suppliers) {
    const displayName = getSupplierDisplayName(s);
    if (s.phone) {
      const digits = s.phone.replace(/\D/g, "");
      if (digits) map.set(digits, displayName);
    }
    if (s.jid) {
      const jidUser = s.jid.split("@")[0]?.split(":")[0]?.replace(/\D/g, "");
      if (jidUser) map.set(jidUser, displayName);
    }
    if (s.lid) {
      const lidUser = s.lid.split("@")[0]?.split(":")[0]?.replace(/\D/g, "");
      if (lidUser) map.set(lidUser, displayName);
    }
  }
  return map;
}

/**
 * Replaces WhatsApp numeric mentions (e.g. @201012345678 or @9665...) with the
 * registered supplier name (or "@مورد") so phone numbers never leak inside group text.
 */
export function sanitizeMentionsInText(
  text: string | null | undefined,
  mentionMap?: ReadonlyMap<string, string>,
): string | null {
  if (text == null) return null;
  return text.replace(/@(\d{7,16})\b/g, (_match, digits: string) => {
    const mappedName = mentionMap?.get(digits);
    if (mappedName && mappedName !== UNREGISTERED_SUPPLIER_LABEL) {
      return `@${mappedName}`;
    }
    return MASKED_MENTION_FALLBACK;
  });
}

export function serializeSupplier(
  supplier: SupplierLike,
  canSeeSensitive: boolean,
) {
  const displayName = getSupplierDisplayName(supplier);
  const base = {
    id: supplier.id,
    displayName,
    name: supplier.name?.trim() || null,
    avatarUrl: supplier.avatarUrl ?? null,
    isRegistered: Boolean(supplier.isRegistered && supplier.name?.trim()),
  };

    if (!canSeeSensitive) {
      return base;
    }

    return {
      ...base,
      phone: supplier.phone ?? null,
      pushName: supplier.pushName ?? null,
      notes: supplier.notes ?? null,
      createdAt: supplier.createdAt,
      updatedAt: supplier.updatedAt,
    };
}

export function serializeParticipant(
  participant: ParticipantLike,
  canSeeSensitive: boolean,
) {
  const displayName = getSupplierDisplayName(participant.supplier);
  const base = {
    id: participant.id,
    supplierId: participant.supplierId,
    displayName,
    avatarUrl: participant.supplier?.avatarUrl ?? null,
    isAdmin: participant.isAdmin,
    joinedAt: participant.joinedAt,
  };

  if (!canSeeSensitive) {
    return base;
  }

  return {
    ...base,
    phone: participant.supplier?.phone ?? null,
    pushName: participant.supplier?.pushName ?? null,
    isRegistered: Boolean(participant.supplier?.isRegistered),
  };
}

export function serializeSupplierMessage(
  message: SupplierMessageLike,
  canSeeSensitive: boolean,
  mentionMap?: ReadonlyMap<string, string>,
): Record<string, unknown> {
  const isDeleted = Boolean(message.isDeleted);
  const sanitizedContent = isDeleted
    ? null
    : canSeeSensitive
      ? (message.content ?? null)
      : sanitizeMentionsInText(message.content, mentionMap);

  const sender =
    message.direction === "OUTGOING"
      ? {
          type: "USER" as const,
          id: message.sentByUserId ?? null,
          displayName: message.sentByUser?.name?.trim() || "موظف",
          profileImageUrl: message.sentByUser?.profileImageUrl ?? null,
        }
      : {
          type: "SUPPLIER" as const,
          id: message.senderSupplierId ?? null,
          displayName: getSupplierDisplayName(message.senderSupplier),
          avatarUrl: message.senderSupplier?.avatarUrl ?? null,
          ...(canSeeSensitive
            ? {
                phone: message.senderSupplier?.phone ?? null,
                pushName: message.senderSupplier?.pushName ?? null,
              }
            : {}),
        };

  const quotedMessage = message.quotedMessage
    ? {
        id: message.quotedMessage.id,
        direction: message.quotedMessage.direction,
        type: message.quotedMessage.type,
        isDeleted: Boolean(message.quotedMessage.isDeleted),
        content: message.quotedMessage.isDeleted
          ? null
          : canSeeSensitive
            ? (message.quotedMessage.content ?? null)
            : sanitizeMentionsInText(message.quotedMessage.content, mentionMap),
        mediaUrl: message.quotedMessage.isDeleted ? null : (message.quotedMessage.mediaUrl ?? null),
        sender:
          message.quotedMessage.direction === "OUTGOING"
            ? {
                type: "USER" as const,
                id: message.quotedMessage.sentByUserId ?? null,
                displayName: message.quotedMessage.sentByUser?.name?.trim() || "موظف",
              }
            : {
                type: "SUPPLIER" as const,
                id: message.quotedMessage.senderSupplierId ?? null,
                displayName: getSupplierDisplayName(message.quotedMessage.senderSupplier),
              },
      }
    : null;

  return {
    id: message.id,
    chatId: message.chatId,
    direction: message.direction,
    status: message.status,
    type: message.type,
    content: sanitizedContent,
    mediaUrl: isDeleted ? null : (message.mediaUrl ?? null),
    mediaMimeType: isDeleted ? null : (message.mediaMimeType ?? null),
    mediaFileName: isDeleted ? null : (message.mediaFileName ?? null),
    reactions: isDeleted ? [] : (message.reactions ?? []),
    isDeleted,
    deletedAt: message.deletedAt ?? null,
    isEdited: Boolean(message.isEdited),
    editedAt: message.editedAt ?? null,
    isForwarded: Boolean(message.isForwarded),
    createdAt: message.createdAt,
    sender,
    quotedMessageId: message.quotedMessageId ?? null,
    quotedMessage,
  };
}

export function serializeSupplierChat(
  chat: SupplierChatLike,
  canSeeSensitive: boolean,
  mentionMap?: ReadonlyMap<string, string>,
) {
  const isGroup = chat.type === "GROUP";
  const title = isGroup
    ? (chat.subject?.trim() || "مجموعة موردين")
    : getSupplierDisplayName(chat.supplier);

  const lastMessage =
    Array.isArray(chat.messages) && chat.messages.length > 0
      ? serializeSupplierMessage(chat.messages[0]!, canSeeSensitive, mentionMap)
      : null;

  const base: Record<string, unknown> = {
    id: chat.id,
    sessionId: chat.sessionId ?? chat.session?.id ?? null,
    session: chat.session
      ? { id: chat.session.id, label: chat.session.label ?? "رقم الموردين" }
      : null,
    type: chat.type,
    title,
    subject: isGroup ? (chat.subject ?? null) : null,
    description: isGroup ? (chat.description ?? null) : null,
    avatarUrl: chat.avatarUrl ?? (!isGroup ? (chat.supplier?.avatarUrl ?? null) : null),
    isPinned: Boolean(chat.isPinned),
    pinnedAt: chat.pinnedAt ?? null,
    isArchived: Boolean(chat.isArchived),
    isMuted: Boolean(chat.isMuted),
    mutedUntil: chat.mutedUntil ?? null,
    unreadCount: chat.unreadCount,
    lastMessageAt: chat.lastMessageAt ?? null,
    supplierId: isGroup ? null : (chat.supplierId ?? null),
    participantsCount: chat._count?.participants ?? chat.participants?.length ?? 0,
    lastMessage,
    createdAt: chat.createdAt,
    updatedAt: chat.updatedAt,
  };

  if (Array.isArray(chat.participants)) {
    base.participants = chat.participants.map((p) =>
      serializeParticipant(p, canSeeSensitive),
    );
  }

  if (canSeeSensitive) {
    base.isHidden = Boolean(chat.isHidden);
    if (!isGroup && chat.supplier) {
      base.supplier = serializeSupplier(chat.supplier, true);
    }
  }

  return base;
}
