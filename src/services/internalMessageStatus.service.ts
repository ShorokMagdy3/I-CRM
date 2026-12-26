import { MessageStatus } from "../../generated/prisma/index.js";
import { prisma } from "../lib/prisma.js";
import { io } from "../socket.js";
import { emitToChatRooms, type ChatRoomTargets } from "../utils/chatSocket.js";

/**
 * Ticks for internal notes, as the chat's assignee sees them:
 * SENT on create, DELIVERED once the assignee is connected, READ once they open the chat.
 */

const STATUS_EVENTS = ["messageStatusUpdate", "companyNumber:messageStatusUpdate"] as const;

const chatRoomsSelect = {
  assignedTo: true,
  user: { select: { teamId: true, departmentId: true } },
  customer: { select: { companyId: true } },
} as const;

function emitInternalStatus(
  messages: { id: string; chatId: string; senderId: string | null }[],
  status: MessageStatus,
  rooms: Omit<ChatRoomTargets, "senderId">,
): void {
  for (const m of messages) {
    for (const event of STATUS_EVENTS) {
      emitToChatRooms(
        event,
        { chatId: m.chatId, messageId: m.id, waMessageId: null, status },
        { ...rooms, senderId: m.senderId },
      );
    }
  }
}

export async function isUserConnected(userId: string): Promise<boolean> {
  const sockets = await io.in(`user:${userId}`).fetchSockets().catch(() => []);
  return sockets.length > 0;
}

/** Called right after a note is created: DELIVERED at once if the assignee is connected. */
export async function markInternalMessageDeliveredIfConnected(
  message: { id: string; chatId: string; senderId: string | null },
  assigneeId: string | null | undefined,
  rooms: Omit<ChatRoomTargets, "senderId">,
): Promise<boolean> {
  if (!assigneeId || assigneeId === message.senderId) return false;
  if (!(await isUserConnected(assigneeId))) return false;
  const { count } = await prisma.message.updateMany({
    where: { id: message.id, isInternal: true, status: MessageStatus.SENT },
    data: { status: MessageStatus.DELIVERED },
  });
  if (count > 0) emitInternalStatus([message], MessageStatus.DELIVERED, rooms);
  return count > 0;
}

/**
 * Called when a user connects, or when the app gets the push while in the background:
 * notes waiting in the chats assigned to them become DELIVERED. Returns how many.
 */
export async function markPendingInternalMessagesDelivered(userId: string): Promise<number> {
  const pending = await prisma.message.findMany({
    where: {
      isInternal: true,
      isDeleted: false,
      status: MessageStatus.SENT,
      OR: [{ senderId: null }, { senderId: { not: userId } }],
      chat: { assignedTo: userId },
    },
    select: { id: true, chatId: true, senderId: true, chat: { select: chatRoomsSelect } },
    take: 500,
  });
  if (!pending.length) return 0;

  const { count } = await prisma.message.updateMany({
    where: { id: { in: pending.map((m) => m.id) }, status: MessageStatus.SENT },
    data: { status: MessageStatus.DELIVERED },
  });
  for (const m of pending) {
    emitInternalStatus([m], MessageStatus.DELIVERED, {
      assignedTo: m.chat.assignedTo,
      teamId: m.chat.user?.teamId ?? null,
      departmentId: m.chat.user?.departmentId ?? null,
      companyId: m.chat.customer?.companyId ?? null,
    });
  }
  return count;
}

/** Called when the assignee opens the chat: the notes others wrote there become READ. */
export async function markInternalMessagesRead(
  chatId: string,
  readerId: string,
  rooms: Omit<ChatRoomTargets, "senderId">,
): Promise<void> {
  const unread = await prisma.message.findMany({
    where: {
      chatId,
      isInternal: true,
      OR: [{ senderId: null }, { senderId: { not: readerId } }],
      AND: [{ OR: [{ status: null }, { status: { in: [MessageStatus.SENT, MessageStatus.DELIVERED] } }] }],
    },
    select: { id: true, chatId: true, senderId: true },
  });
  if (!unread.length) return;

  await prisma.message.updateMany({
    where: { id: { in: unread.map((m) => m.id) } },
    data: { status: MessageStatus.READ },
  });
  emitInternalStatus(unread, MessageStatus.READ, rooms);
}
