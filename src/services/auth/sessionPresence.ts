const socketsBySession = new Map<string, Set<string>>();
const sessionBySocket = new Map<string, string>();

export function registerSessionSocket(sessionId: string | null | undefined, socketId: string): void {
  if (!sessionId) return;
  const sockets = socketsBySession.get(sessionId) ?? new Set<string>();
  sockets.add(socketId);
  socketsBySession.set(sessionId, sockets);
  sessionBySocket.set(socketId, sessionId);
}

export function unregisterSessionSocket(socketId: string): void {
  const sessionId = sessionBySocket.get(socketId);
  if (!sessionId) return;
  sessionBySocket.delete(socketId);
  const sockets = socketsBySession.get(sessionId);
  sockets?.delete(socketId);
  if (sockets?.size === 0) socketsBySession.delete(sessionId);
}

export function isSessionOnline(sessionId: string | null | undefined): boolean {
  return Boolean(sessionId && (socketsBySession.get(sessionId)?.size ?? 0) > 0);
}
