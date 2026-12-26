import type { Server } from "socket.io";
import { CUSTOMER_PHONE_HIDDEN_ROOM, stripCustomerPhones } from "./customerPhoneVisibility.js";

/**
 * Every room broadcast (`io.to(...).emit(...)`) skips the sockets of users who may not see
 * customers' numbers; they get the same event with the numbers removed instead.
 */
export function installCustomerPhoneSocketFilter(io: Server) {
  const proto = Object.getPrototypeOf(io.to(CUSTOMER_PHONE_HIDDEN_ROOM));
  if (proto.__customerPhoneFilterInstalled) return;
  const originalEmit = proto.emit;

  proto.emit = function (this: any, event: string, ...args: any[]) {
    const rooms: Set<string> = this.rooms ?? new Set();
    const exceptRooms: Set<string> = this.exceptRooms ?? new Set();
    const adapterRooms: Map<string, Set<string>> | undefined = this.adapter?.rooms;
    const hiddenIds = adapterRooms?.get(CUSTOMER_PHONE_HIDDEN_ROOM);
    // Acks, reserved events or nobody hidden connected: nothing to do
    if (
      exceptRooms.has(CUSTOMER_PHONE_HIDDEN_ROOM) ||
      !hiddenIds?.size ||
      typeof args[args.length - 1] === "function"
    ) {
      return originalEmit.call(this, event, ...args);
    }

    const result = originalEmit.call(this.except(CUSTOMER_PHONE_HIDDEN_ROOM), event, ...args);

    const excluded = new Set<string>();
    for (const room of exceptRooms) {
      for (const id of adapterRooms?.get(room) ?? []) excluded.add(id);
    }
    const targets = new Set<string>();
    if (rooms.size === 0) {
      for (const id of hiddenIds) targets.add(id);
    } else {
      for (const room of rooms) {
        for (const id of adapterRooms?.get(room) ?? []) {
          if (hiddenIds.has(id)) targets.add(id);
        }
      }
    }
    if (targets.size) {
      const safeArgs = args.map((arg) => stripCustomerPhones(arg));
      const sockets = this.adapter.nsp.sockets;
      for (const id of targets) {
        if (!excluded.has(id)) sockets.get(id)?.emit(event, ...safeArgs);
      }
    }
    return result;
  };
  proto.__customerPhoneFilterInstalled = true;
}
