import { io } from "../socket.js";

export interface ChatRoomTargets {
  assignedTo?: string | null;
  senderId?: string | null;
  teamId?: string | null;
  departmentId?: string | null;
  companyId?: string | null;
}

export function getChatRooms(targets: ChatRoomTargets): string[] {
  const rooms = new Set<string>();
  if (targets.assignedTo) {
    rooms.add(`user:${targets.assignedTo}`);
    rooms.add(`reviewers:user:${targets.assignedTo}`);
  }
  if (targets.senderId) {
    rooms.add(`user:${targets.senderId}`);
  }
  if (targets.teamId) {
    rooms.add(`team-leaders:${targets.teamId}`);
  }
  if (targets.departmentId) {
    rooms.add(`department-heads:${targets.departmentId}`);
  }
  if (targets.companyId) {
    rooms.add(`company-admins:${targets.companyId}`);
  }
  rooms.add("admins");
  rooms.add("readonly");
  return Array.from(rooms);
}

export function emitToChatRooms(
  event: string,
  payload: unknown,
  targets: ChatRoomTargets,
): void {
  const rooms = getChatRooms(targets);
  let emitter = io.to(rooms[0]!);
  for (let i = 1; i < rooms.length; i++) {
    emitter = emitter.to(rooms[i]!);
  }
  emitter.emit(event, payload);
}
