import { Server } from "socket.io";
import http from "http";

import app from "./app.js";
import { type JwtPayload } from "jsonwebtoken";
import { verifySignToken } from "./utils/jwt.js";
import { prisma } from "./lib/prisma.js";
import { AppError } from "./utils/appError.js";
import { Permissions } from "./constants/permissions.js";
import { Roles } from "./constants/roles.js";
import corsOptions from "./constants/cors.js";
import { getReviewableUserIds } from "./utils/scope.js";
import { expandRolePermissions } from "./lib/authCache.js";
import { subscribeSupplierWaEvents } from "./services/supplierWhatsapp/redisBridge.js";
import { getAccessibleSessionIds } from "./api/supplier-whatsapp/supplier-whatsapp.service.js";
import { handleChatOpened } from "./services/chatRead.service.js";
import { deliverPendingDirectMessages } from "./services/directMessageDelivery.js";
import { markPendingInternalMessagesDelivered } from "./services/internalMessageStatus.service.js";
import { emitToChatRooms } from "./utils/chatSocket.js";
import { registerSessionSocket, unregisterSessionSocket } from "./services/auth/sessionPresence.js";
import { CUSTOMER_PHONE_HIDDEN_ROOM, canViewCustomerPhone } from "./utils/customerPhoneVisibility.js";
import { installCustomerPhoneSocketFilter } from "./utils/customerPhoneSocket.js";

const server = http.createServer(app);
const PRESENCE_RECONNECT_GRACE_MS = 30_000;
const disconnectTimers = new Map<string, NodeJS.Timeout>();

const io = new Server(server, {
  cors: corsOptions,
});
installCustomerPhoneSocketFilter(io);

io.use(async (socket, next) => {
  try {
    const token = socket.handshake.auth?.token;
    if (!token) return next(new Error("رمز المصادقة مطلوب"));
    const decoded = (await verifySignToken(token)) as JwtPayload;

    const user = await prisma.user.findUnique({
      where: { id: decoded.id },
      include: {
        role: true,
        managedCompany: { select: { id: true } },
        headedDepartment: { select: { id: true } },
        ledTeam: { select: { id: true } },
      },
    });
    if (!user) {
      return next(
        new AppError("المستخدم المصاحب لهذا الرمز غير موجود", 401),
      );
    }
    if ((user as any).isActive === false) {
      return next(new AppError("تم تعطيل هذا الحساب، يرجى التواصل مع الإدارة", 403));
    }

    if (typeof decoded?.iat === "number") {
      const tokenIatDate = new Date(decoded.iat * 1000);
      if (
        (user.lastPasswordChange && user.lastPasswordChange > tokenIatDate) ||
        (user.lastLogout && user.lastLogout > tokenIatDate)
      ) {
        return next(new AppError("لقد سجلت الخروج مؤخراً أو غيرت كلمة المرور، يرجى تسجيل الدخول مرة أخرى", 401));
      }
    }

    const sessionId = typeof decoded.sid === "string" ? decoded.sid : null;
    const activeSession = sessionId
      ? await prisma.refreshToken.findFirst({
          where: { sessionId, userId: user.id, revoked: false, expiresAt: { gt: new Date() } },
          orderBy: { updatedAt: "desc" },
          select: { platform: true },
        })
      : null;
    // Same rule as the HTTP `protect` middleware: a token of a signed-out session is rejected.
    if (sessionId && !activeSession) {
      return next(new AppError("تم تسجيل الخروج من هذا الجهاز، يرجى الدخول مرة أخرى", 401));
    }

    socket.data.user = {
      ...user,
      companyId: user.companyId ?? user.managedCompany?.id ?? null,
      sessionId: activeSession ? sessionId : null,
      sessionPlatform: activeSession?.platform ?? null,
    };
    // optionally load user role and attach
    next();
  } catch (err) {
    console.log(err);
    return next(new Error("خطأ في المصادقة"));
  }
});

io.on("connection", (socket) => {
  const user = socket.data.user;
  registerSessionSocket(user.sessionId, socket.id);
  const previousDisconnect = disconnectTimers.get(user.id);
  if (previousDisconnect) {
    clearTimeout(previousDisconnect);
    disconnectTimers.delete(user.id);
  }

  console.log(`Socket connected: ${socket.id} (role: ${user.role?.name ?? "unknown"})`);
  const permissionsSet = new Set(user.role?.permissions ?? []);
  socket.join(`user:${user.id}`);
  if (!canViewCustomerPhone(user)) {
    socket.join(CUSTOMER_PHONE_HIDDEN_ROOM);
  }

  // أي رسائل مباشرة لسه SENT للمستخدم ده بتتحسب اتسلّمت بمجرد ما يتصل،
  // حتى لو كان فاتح صفحة تانية مش المحادثة. مش بنستناها ومش بتكسر الاتصال لو فشلت.
  void markPendingInternalMessagesDelivered(user.id).catch((error: unknown) => {
    console.error(`[Socket internal-message delivery] Failed for user ${user.id}:`, (error as any)?.message || error);
  });
  void deliverPendingDirectMessages(user.id).catch((error: unknown) => {
    console.error(
      `[Socket direct-message delivery] Failed for user ${user.id}:`,
      (error as any)?.message || error,
    );
  });

  if (user.companyId) {
    socket.join(`company:${user.companyId}`);
  }

  if (user.role?.name === Roles.ADMIN) {
    console.log(`Joining room admins`);
    socket.join("admins");
  } else if (user.role?.name === Roles.MANAGER) {
    if (user.companyId) {
      console.log(`Joining room company-admins:${user.companyId}`);
      socket.join(`company-admins:${user.companyId}`);
    }
  } else if (
    permissionsSet.has(Permissions.READ_ALL_CHATS) ||
    permissionsSet.has(Permissions.READ_COMPANY_CHATS)
  ) {
    if (user.companyId) {
      console.log(`Joining room company-admins:${user.companyId}`);
      socket.join(`company-admins:${user.companyId}`);
    }
  }


  // WhatsApp Business messages of the whole company (company-number messages are not sent here)
  if (user.companyId && permissionsSet.has(Permissions.READ_ALL_OFFICIAL_CHATS)) {
    socket.join(`official-chats:${user.companyId}`);
  }

  const effectiveTeamId = user.ledTeam?.id || user.teamId || null;
  if (
    effectiveTeamId &&
    (user.role?.name === Roles.TEAM_LEADER || permissionsSet.has(Permissions.READ_TEAM_CHATS))
  ) {
    console.log(`Joining room team-leaders:${effectiveTeamId}`);
    socket.join(`team-leaders:${effectiveTeamId}`);
  }

  const effectiveDepartmentId = user.headedDepartment?.id || user.departmentId || null;
  if (effectiveDepartmentId && user.role?.name === Roles.HEAD_OF_DEPARTMENT) {
    console.log(`Joining room department-heads:${effectiveDepartmentId}`);
    socket.join(`department-heads:${effectiveDepartmentId}`);
  }

  if (permissionsSet.has(Permissions.REVIEW_USERS)) {
    void getReviewableUserIds(user)
      .then((targetIds) => {
        for (const targetId of targetIds) {
          socket.join(`reviewers:user:${targetId}`);
        }
      })
      .catch(() => {});
  }

  // Supplier WhatsApp Rooms (per-session access control via assigned users/teams)
  const expandedPerms = new Set(expandRolePermissions(user.role?.permissions));
  const isSupplierAdmin =
    user.role?.name === Roles.ADMIN ||
    user.role?.name === Roles.MANAGER ||
    expandedPerms.has(Permissions.MANAGE_SUPPLIER_WHATSAPP);

  if (user.companyId) {
    if (
      user.role?.name === Roles.MANAGER ||
      expandedPerms.has(Permissions.MANAGE_COMPANY_WA_NUMBERS)
    ) {
      socket.join(`company-wa-numbers-admins:${user.companyId}`);
    }
    if (isSupplierAdmin) {
      socket.join(`suppliers-admin:${user.companyId}`);
    }
    if (isSupplierAdmin || expandedPerms.has(Permissions.READ_SUPPLIER_CHATS)) {
      void getAccessibleSessionIds(user, user.companyId)
        .then((sessionIds) => {
          for (const sid of sessionIds) {
            socket.join(`supplier-session:${sid}`);
          }
        })
        .catch(() => {});
    }
  }

  socket.on("chatOpened", async (chatId) => {
    if (typeof chatId !== "string" || !chatId.trim()) return;
    console.log("chatOpened", chatId);
    try {
      const result = await handleChatOpened(chatId, user);
      if (result.handled && result.rooms) {
        emitToChatRooms("chatReset", { chatId }, result.rooms);
      }
    } catch (err) {
      console.error(`[Socket chatOpened] Failed for chat ${chatId}:`, err);
    }
  });

  // Same as "chatOpened", for the company-numbers screen
  socket.on("companyNumber:chatOpened", async (chatId) => {
    if (typeof chatId !== "string" || !chatId.trim()) return;
    try {
      const result = await handleChatOpened(chatId, user, "companyNumber");
      if (result.handled && result.rooms) {
        emitToChatRooms("companyNumber:chatReset", { chatId }, result.rooms);
        // The WhatsApp Business messages shown there were read too
        emitToChatRooms("chatReset", { chatId }, result.rooms);
      }
    } catch (err) {
      console.error(`[Socket companyNumber:chatOpened] Failed for chat ${chatId}:`, err);
    }
  });

  socket.on("disconnect", () => {
    unregisterSessionSocket(socket.id);
    console.log("socket disconnected", socket.id);
    const existing = disconnectTimers.get(user.id);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      disconnectTimers.delete(user.id);
      void io.in(`user:${user.id}`).fetchSockets()
        .then(async (sockets) => {
          if (sockets.length) return;
          const { updateAvailability } = await import("./api/requests/request.services.js");
          await updateAvailability(user.id, "OFFLINE");
        })
        .catch((error: unknown) => {
          console.error(`[Socket presence] Failed to mark user ${user.id} offline:`, error);
        });
    }, PRESENCE_RECONNECT_GRACE_MS);
    timer.unref();
    disconnectTimers.set(user.id, timer);
  });
});

// Bridge Redis Pub/Sub events from the separate Baileys PM2 worker to Socket.IO rooms
if (process.env.NODE_ENV !== "test") {
  subscribeSupplierWaEvents((evt) => {
    if (evt.event === "companyNumber:chatEvent") {
      emitToChatRooms(evt.payload.socketEvent, evt.payload.data, evt.payload.targets);
    } else if (evt.event === "companyNumber:qr" || evt.event === "companyNumber:status") {
      io.to(evt.room).to("admins").emit(evt.event, evt.payload);
    } else if (evt.event === "supplierWa:qr") {
      io.to(evt.room).to("admins").emit(evt.event, evt.payload);
    } else if (evt.event === "supplierWa:status") {
      io.to(evt.room).to("admins").emit(evt.event, evt.payload);
      const sid = evt.payload?.sessionId;
      if (sid) {
        io.to(`supplier-session:${sid}`)
          .except(evt.room)
          .except("admins")
          .emit(evt.event, {
            companyId: evt.companyId,
            sessionId: sid,
            status: evt.payload?.status,
            connectedAt: evt.payload?.connectedAt ?? null,
          });
      }
    } else {
      io.to(evt.room)
        .to(`suppliers-admin:${evt.companyId}`)
        .to("admins")
        .emit(evt.event, evt.payload);
    }
  });
}

export { io, server };
