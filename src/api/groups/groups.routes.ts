import express, { type RequestHandler } from "express";
import type { Prisma } from "../../../generated/prisma/index.js";
import { Permissions, type Permission } from "../../constants/permissions.js";
import { Roles } from "../../constants/roles.js";
import { authorize, protect } from "../../middlewares/protectRoutes.js";
import { prisma } from "../../lib/prisma.js";
import { io } from "../../socket.js";
import { notifyGroupMessagePush } from "../../services/fcm.service.js";
import { sendNotification } from "../../services/notification.service.js";
import { AppError } from "../../utils/appError.js";
import { successResponse } from "../../utils/responseHandler.js";
import { getUserCompanyId } from "../customers/customers.routes.js";
import { validate } from "../../middlewares/validate.js";
import { upload } from "../../utils/upload.js";
import { uploadToS3 } from "../../utils/s3.js";
import {
  createGroupMessageSchema,
  createGroupSchema,
  groupIdParamsSchema,
  groupMemberParamsSchema,
  groupMemberRoleSchema,
  groupMemberSchema,
  groupMessageParamsSchema,
  groupMessageReceiptSchema,
  groupMessagesQuerySchema,
  listGroupsQuerySchema,
  updateGroupSchema,
} from "./group.schema.js";

const router = express.Router();
router.use(protect);

const GROUP_MESSAGE_DELETE_WINDOW_MS = 30 * 60 * 1000;

const groupMessageInclude = {
  sender: { select: { id: true, name: true, email: true } },
  deletedBy: { select: { id: true, name: true, email: true } },
  replyTo: {
    select: {
      id: true,
      senderId: true,
      content: true,
      kind: true,
      stickerUrl: true,
      deletedAt: true,
      sender: { select: { id: true, name: true, email: true } },
    },
  },
  receipts: {
    orderBy: { sentAt: "asc" },
    include: {
      recipient: { select: { id: true, name: true, email: true } },
    },
  },
} satisfies Prisma.GroupMessageInclude;

type GroupMessageWithRelations = Prisma.GroupMessageGetPayload<{
  include: typeof groupMessageInclude;
}>;

function requiredParam(value: string | undefined, name: string): string {
  if (!value) {
    throw new AppError(`المعامل ${name} مطلوب`, 400);
  }
  return value;
}

function hasPermission(user: NonNullable<Express.Request["user"]>, permission: Permission) {
  return user.role.permissions.includes(permission);
}

function getGroupMessageStatus(
  receipts: Array<{
    status: GroupMessageWithRelations["receipts"][number]["status"];
  }>,
): "SENT" | "DELIVERED" | "READ" {
  if (receipts.length === 0) return "SENT";
  if (receipts.every((receipt) => receipt.status === "READ")) return "READ";
  if (
    receipts.every(
      (receipt) => receipt.status === "DELIVERED" || receipt.status === "READ",
    )
  ) {
    return "DELIVERED";
  }
  return "SENT";
}

function presentGroupMessage(
  message: GroupMessageWithRelations,
  canSeeDeletedContent: boolean,
  viewerId: string,
) {
  const isDeleted = message.deletedAt !== null;
  const isSender = message.senderId === viewerId;
  const receipts = message.receipts ?? [];
  const receiptInfo = receipts.map((receipt) => ({
    recipientId: receipt.recipientId,
    recipient: receipt.recipient,
    status: receipt.status,
    sentAt: receipt.sentAt,
    deliveredAt: receipt.deliveredAt,
    readAt: receipt.readAt,
  }));
  const myReceipt =
    receipts.find((receipt) => receipt.recipientId === viewerId) ?? null;
  const replyTo = message.replyTo
    ? {
        ...message.replyTo,
        content:
          message.replyTo.deletedAt && !canSeeDeletedContent
            ? null
            : message.replyTo.content,
        stickerUrl:
          message.replyTo.deletedAt && !canSeeDeletedContent
            ? null
            : message.replyTo.stickerUrl,
        isDeleted: message.replyTo.deletedAt !== null,
      }
    : null;
  const hideContent = isDeleted && !canSeeDeletedContent;
  return {
    id: message.id,
    groupId: message.groupId,
    senderId: message.senderId,
    sender: message.sender,
    content: hideContent ? null : message.content,
    kind: message.kind,
    stickerUrl: hideContent ? null : message.stickerUrl,
    mediaUrl: hideContent ? null : message.mediaUrl,
    mediaName: hideContent ? null : message.mediaName,
    mediaMimeType: hideContent ? null : message.mediaMimeType,
    mediaSize: hideContent ? null : message.mediaSize,
    mentionedUserIds: message.mentionedUserIds,
    createdAt: message.createdAt,
    deletedAt: message.deletedAt,
    isDeleted,
    deletedById: canSeeDeletedContent ? message.deletedById : null,
    deletedBy: canSeeDeletedContent ? message.deletedBy : null,
    replyToId: message.replyToId,
    replyTo,
    status: getGroupMessageStatus(receipts),
    receiptInfo: isSender ? receiptInfo : null,
    myReceipt,
  };
}

async function groupCompanyFilter(
  user: NonNullable<Express.Request["user"]>,
): Promise<Prisma.GroupWhereInput> {
  if (
    user.role.name === Roles.ADMIN &&
    hasPermission(user, Permissions.READ_ALL_GROUPS)
  ) {
    return {};
  }

  const companyId = await getUserCompanyId(user);
  if (companyId) {
    return { companyId };
  }
  return { companyId: null };
}

async function findGroupInScope(
  groupId: string,
  user: NonNullable<Express.Request["user"]>,
) {
  return prisma.group.findFirst({
    where: {
      id: groupId,
      ...(await groupCompanyFilter(user)),
    },
  });
}

async function requireGroupInScope(
  groupId: string,
  user: NonNullable<Express.Request["user"]>,
) {
  const group = await findGroupInScope(groupId, user);
  if (!group) {
    throw new AppError("المجموعة غير موجودة", 404);
  }
  return group;
}

async function requireMembership(groupId: string, userId: string) {
  const membership = await prisma.groupMember.findUnique({
    where: { groupId_userId: { groupId, userId } },
  });
  if (!membership) {
    throw new AppError("يجب أن تكون عضوًا في المجموعة للوصول إليها", 403);
  }
  return membership;
}

async function requireGroupReadAccess(
  groupId: string,
  user: NonNullable<Express.Request["user"]>,
) {
  const group = await requireGroupInScope(groupId, user);
  const membership = await prisma.groupMember.findUnique({
    where: { groupId_userId: { groupId, userId: user.id } },
  });
  if (!membership && !hasPermission(user, Permissions.READ_ALL_GROUPS)) {
    throw new AppError("غير مسموح بالوصول إلى هذه المجموعة", 403);
  }
  return group;
}

function requireGroupAdminOrPermission(permission: Permission): RequestHandler {
  const authorizePermission = authorize(permission);
  return async (req, res, next) => {
    const user = req.user;
    if (!user) {
      return next(new AppError("يرجى تسجيل الدخول للوصول", 401));
    }

    if (hasPermission(user, permission)) {
      return authorizePermission(req, res, next);
    }

    const group = await findGroupInScope(
      requiredParam(req.params.groupId, "groupId"),
      user,
    );
    if (!group) {
      return next(new AppError("المجموعة غير موجودة", 404));
    }
    const membership = await prisma.groupMember.findUnique({
      where: { groupId_userId: { groupId: group.id, userId: user.id } },
      select: { role: true },
    });
    if (membership?.role !== "ADMIN") {
      return next(new AppError("صلاحيات إدارة المجموعة مطلوبة", 403));
    }
    return next();
  };
}

async function assertUsersBelongToCompany(
  tx: Prisma.TransactionClient,
  companyId: string | null,
  userIds: string[],
): Promise<string[]> {
  const uniqueIds = [...new Set(userIds)];
  if (uniqueIds.length === 0) {
    return uniqueIds;
  }

  const tenantFilter = companyId
    ? {
        OR: [
          { companyId },
          { managedCompany: { is: { id: companyId } } },
        ],
      }
    : { companyId: null };
  const users = await tx.user.findMany({
    where: { id: { in: uniqueIds }, ...tenantFilter },
    select: { id: true },
  });
  if (users.length !== uniqueIds.length) {
    throw new AppError("لا يمكن إضافة مستخدمين من شركة أخرى إلى المجموعة", 403);
  }
  return uniqueIds;
}

router.get(
  "/",
  authorize(Permissions.READ_GROUPS),
  validate({ query: listGroupsQuerySchema }),
  async (req, res) => {
    const user = req.user!;
    const canReadAll = hasPermission(user, Permissions.READ_ALL_GROUPS);
    const where: Prisma.GroupWhereInput = {
      ...(await groupCompanyFilter(user)),
      ...(canReadAll ? {} : { members: { some: { userId: user.id } } }),
      ...(req.query.search
        ? { name: { contains: req.query.search as string, mode: "insensitive" } }
        : {}),
    };
    const groups = await prisma.group.findMany({
      where,
      orderBy: [{ isDefault: "desc" }, { name: "asc" }],
      include: {
        _count: { select: { members: true, messages: true } },
        members: {
          where: { userId: user.id },
          select: { role: true },
        },
      },
    });
    const groupsWithUnreadCount = await Promise.all(
      groups.map(async (group) => ({
        ...group,
        unreadCount: await prisma.groupMessage.count({
          where: {
            groupId: group.id,
            senderId: { not: user.id },
            receipts: {
              some: { recipientId: user.id, status: { not: "READ" } },
            },
          },
        }),
      })),
    );
    return successResponse(res, 200, undefined, groupsWithUnreadCount);
  },
);

router.post(
  "/",
  authorize(Permissions.CREATE_GROUP),
  validate({ body: createGroupSchema }),
  async (req, res) => {
    const user = req.user!;
    const userCompanyId = await getUserCompanyId(user);
    let companyId = userCompanyId;

    if (userCompanyId) {
      if (req.body.companyId && req.body.companyId !== userCompanyId) {
        throw new AppError("غير مسموح بإنشاء مجموعة في شركة أخرى", 403);
      }
    } else {
      if (!hasPermission(user, Permissions.READ_ALL_GROUPS)) {
        throw new AppError("يجب ربط حسابك بشركة لإنشاء مجموعة", 403);
      }
      if (!req.body.companyId) {
        throw new AppError("الشركة مطلوبة لإنشاء المجموعة", 400);
      }
      companyId = req.body.companyId;
    }
    if (!companyId) {
      throw new AppError("الشركة مطلوبة لإنشاء المجموعة", 400);
    }

    const company = await prisma.company.findUnique({
      where: { id: companyId },
      select: { id: true },
    });
    if (!company) {
      throw new AppError("الشركة غير موجودة", 404);
    }

    const group = await prisma.$transaction(async (tx) => {
      const requestedMemberIds = req.body.memberIds ?? [];
      const memberIds = await assertUsersBelongToCompany(
        tx,
        company.id,
        requestedMemberIds.filter((id: string) => id !== user.id),
      );
      const created = await tx.group.create({
        data: {
          name: req.body.name,
          ...(req.body.description !== undefined
            ? { description: req.body.description }
            : {}),
          companyId: company.id,
          createdById: user.id,
        },
      });
      await tx.groupMember.createMany({
        data: [
          { groupId: created.id, userId: user.id, role: "ADMIN" },
          ...memberIds.map((userId) => ({
            groupId: created.id,
            userId,
            role: "MEMBER" as const,
          })),
        ],
        skipDuplicates: true,
      });
      return tx.group.findUniqueOrThrow({
        where: { id: created.id },
        include: {
          members: {
            include: {
              user: { select: { id: true, name: true, email: true } },
            },
          },
        },
      });
    });

    return successResponse(res, 201, "تم إنشاء المجموعة بنجاح", group);
  },
);

router.get(
  "/:groupId/messages",
  authorize(Permissions.READ_GROUPS),
  validate({ params: groupIdParamsSchema, query: groupMessagesQuerySchema }),
  async (req, res) => {
    const user = req.user!;
    const groupId = requiredParam(req.params.groupId, "groupId");
    await requireGroupReadAccess(groupId, user);
    const membership = await prisma.groupMember.findUnique({
      where: { groupId_userId: { groupId, userId: user.id } },
      select: { role: true },
    });
    const canSeeDeletedContent =
      membership?.role === "ADMIN" ||
      hasPermission(user, Permissions.DELETE_GROUP);

    const { cursor, limit } = groupMessagesQuerySchema.parse(req.query);
    if (cursor) {
      const cursorMessage = await prisma.groupMessage.findFirst({
        where: { id: cursor, groupId },
        select: { id: true },
      });
      if (!cursorMessage) {
        throw new AppError("مؤشر الرسائل غير صالح لهذه المجموعة", 400);
      }
    }

    const page = await prisma.groupMessage.findMany({
      where: { groupId },
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      include: groupMessageInclude,
    });
    const hasNextPage = page.length > limit;
    const messages = page
      .slice(0, limit)
      .reverse()
      .map((message) =>
        presentGroupMessage(message, canSeeDeletedContent, user.id),
      );
    return successResponse(res, 200, undefined, {
      messages,
      hasNextPage,
      nextCursor: hasNextPage ? messages[0]?.id ?? null : null,
    });
  },
);

router.post(
  "/:groupId/messages",
  authorize(Permissions.READ_GROUPS),
  upload.single("file"),
  validate({ params: groupIdParamsSchema, body: createGroupMessageSchema }),
  async (req, res) => {
    const user = req.user!;
    const groupId = requiredParam(req.params.groupId, "groupId");
    const group = await requireGroupInScope(groupId, user);
    const membership = await prisma.groupMember.findUnique({
      where: { groupId_userId: { groupId, userId: user.id } },
      select: { role: true },
    });
    if (!membership && user.role.name !== Roles.MANAGER) {
      throw new AppError("يجب أن تكون عضوًا في المجموعة لإرسال الرسائل", 403);
    }
    const canSeeDeletedContent =
      membership?.role === "ADMIN" ||
      hasPermission(user, Permissions.DELETE_GROUP);
    const mentionedUserIds = [...new Set<string>(req.body.mentionedUserIds)];
    if (["FILE", "VOICE"].includes(req.body.kind) && !req.file) {
      throw new AppError("Attachment file is required", 400);
    }
    if (!req.body.content && !req.file && !req.body.stickerUrl && !req.body.replyToId) {
      throw new AppError("Message content or attachment is required", 400);
    }
    // لو فيه ملف، النوع لازم يبقى FILE أو VOICE
    const kind: string = req.file && !["FILE", "VOICE"].includes(req.body.kind) ? "FILE" : req.body.kind;
    const stickerUrl: string | null = kind === "STICKER" ? req.body.stickerUrl ?? null : null;
    const mediaUrl = req.file ? await uploadToS3(req.file.buffer, req.file.originalname, req.file.mimetype) : null;

    const result = await prisma.$transaction(async (tx) => {
      if (mentionedUserIds.length > 0) {
        const validMentions = await tx.groupMember.findMany({
          where: {
            groupId,
            userId: { in: mentionedUserIds },
          },
          select: { userId: true },
        });
        if (validMentions.length !== mentionedUserIds.length) {
          throw new AppError("يمكن الإشارة إلى أعضاء المجموعة فقط", 400);
        }
      }

      if (req.body.replyToId) {
        const replyTarget = await tx.groupMessage.findFirst({
          where: { id: req.body.replyToId, groupId },
          select: { id: true },
        });
        if (!replyTarget) {
          throw new AppError("الرسالة المراد الرد عليها غير موجودة في المجموعة", 404);
        }
      }

      const createdMessage = await tx.groupMessage.create({
        data: {
          groupId,
          senderId: user.id,
          content: req.body.content,
          kind,
          stickerUrl,
          mediaUrl,
          mediaName: req.file?.originalname ?? null,
          mediaMimeType: req.file?.mimetype ?? null,
          mediaSize: req.file?.size ?? null,
          mentionedUserIds,
          ...(req.body.replyToId ? { replyToId: req.body.replyToId } : {}),
        },
      });
      const recipients = await tx.groupMember.findMany({
        where: { groupId },
        select: {
          userId: true,
          role: true,
          user: {
            select: {
              role: { select: { permissions: true } },
            },
          },
        },
      });
      const otherRecipientIds = recipients
        .map((recipient) => recipient.userId)
        .filter((recipientId) => recipientId !== user.id);
      if (otherRecipientIds.length > 0) {
        await tx.groupMessageReceipt.createMany({
          data: otherRecipientIds.map((recipientId) => ({
            messageId: createdMessage.id,
            recipientId,
            status: "SENT" as const,
          })),
          skipDuplicates: true,
        });
      }
      const message = await tx.groupMessage.findUniqueOrThrow({
        where: { id: createdMessage.id },
        include: groupMessageInclude,
      });
      return { message, recipients };
    });

    const mentionTargets = mentionedUserIds.filter((mentionedUserId) => mentionedUserId !== user.id);
    if (mentionTargets.length > 0) {
      await Promise.all(
        mentionTargets.map((mentionedUserId) =>
          // sendNotification بيعمل السجل ويبعته بالسوكت وبالـ push مع بعض
          sendNotification({
            userId: mentionedUserId,
            title: `تمت الإشارة إليك في مجموعة ${group.name}`,
            message: `${user.name ?? user.email}: ${result.message.content}`,
            type: "GROUP_MENTION",
            link: `/groups/${groupId}`,
          }),
        ),
      );
    }

    for (const recipient of result.recipients) {
      const recipientCanSeeDeletedContent =
        recipient.role === "ADMIN" ||
        Boolean(
          recipient.user.role?.permissions.includes(Permissions.DELETE_GROUP),
        );
      io.to(`user:${recipient.userId}`).emit("groupMessage", {
        groupId,
        message: presentGroupMessage(
          result.message,
          recipientCanSeeDeletedContent,
          recipient.userId,
        ),
        mentionedUserIds,
      });
    }
    const pushTargets = result.recipients
      .map((r) => r.userId)
      .filter((id) => id !== user.id);

    const pushMediaType = kind === "STICKER"
      ? "sticker"
      : req.file
      ? req.file.mimetype.startsWith("image/")
        ? "image"
        : req.file.mimetype.startsWith("audio/")
          ? "audio"
          : req.file.mimetype.startsWith("video/")
            ? "video"
            : "document"
      : null;

    void notifyGroupMessagePush(pushTargets, {
      groupId,
      groupName: group.name,
      messageId: result.message.id,
      senderName: user.name ?? null,
      content: result.message.content,
      type: pushMediaType,
      imageUrl: pushMediaType === "sticker" ? stickerUrl : pushMediaType === "image" ? mediaUrl : null,
    });

    return successResponse(
      res,
      201,
      "تم إرسال الرسالة بنجاح",
      presentGroupMessage(result.message, canSeeDeletedContent, user.id),
    );
  },
);

router.patch(
  "/:groupId/messages/:messageId/receipt",
  authorize(Permissions.READ_GROUPS),
  validate({
    params: groupMessageParamsSchema,
    body: groupMessageReceiptSchema,
  }),
  async (req, res) => {
    const user = req.user!;
    const groupId = requiredParam(req.params.groupId, "groupId");
    const messageId = requiredParam(req.params.messageId, "messageId");
    const [, , message] = await Promise.all([
      requireGroupInScope(groupId, user),
      requireMembership(groupId, user.id),
      prisma.groupMessage.findFirst({
        where: { id: messageId, groupId },
        select: { id: true, senderId: true },
      }),
    ]);
    if (!message) {
      throw new AppError("رسالة المجموعة غير موجودة", 404);
    }
    if (message.senderId === user.id) {
      throw new AppError("لا يمكن تحديث حالة استلام رسالتك أنت", 400);
    }

    const receipt = await prisma.$transaction(async (tx) => {
      const currentReceipt = await tx.groupMessageReceipt.findUnique({
        where: {
          messageId_recipientId: { messageId, recipientId: user.id },
        },
      });
      if (!currentReceipt) {
        throw new AppError("إيصال استلام الرسالة غير موجود", 404);
      }

      const now = new Date();
      if (req.body.status === "DELIVERED" && currentReceipt.status === "SENT") {
        await tx.groupMessageReceipt.updateMany({
          where: { id: currentReceipt.id, status: "SENT" },
          data: { status: "DELIVERED", deliveredAt: now },
        });
      } else if (
        req.body.status === "READ" &&
        currentReceipt.status !== "READ"
      ) {
        await tx.groupMessageReceipt.updateMany({
          where: {
            id: currentReceipt.id,
            status: { in: ["SENT", "DELIVERED"] },
          },
          data: {
            status: "READ",
            deliveredAt: currentReceipt.deliveredAt ?? now,
            readAt: now,
          },
        });
      }

      const updatedReceipt = await tx.groupMessageReceipt.findUnique({
        where: {
          messageId_recipientId: { messageId, recipientId: user.id },
        },
      });
      if (!updatedReceipt) {
        throw new AppError("إيصال استلام الرسالة غير موجود", 404);
      }
      const allReceipts = await tx.groupMessageReceipt.findMany({
        where: { messageId },
        select: { status: true },
      });
      return { updatedReceipt, allReceipts };
    });

    const aggregateStatus = getGroupMessageStatus(receipt.allReceipts);
    const statusUpdate = {
      groupId,
      messageId,
      recipientId: user.id,
      status: receipt.updatedReceipt.status,
      deliveredAt: receipt.updatedReceipt.deliveredAt,
      readAt: receipt.updatedReceipt.readAt,
      aggregateStatus,
    };
    io.to(`user:${message.senderId}`).emit(
      "groupMessageStatusUpdated",
      statusUpdate,
    );
    io.to(`user:${user.id}`).emit("groupMessageStatusUpdated", statusUpdate);

    return successResponse(res, 200, "تم تحديث حالة الرسالة", {
      messageId,
      status: receipt.updatedReceipt.status,
      deliveredAt: receipt.updatedReceipt.deliveredAt,
      readAt: receipt.updatedReceipt.readAt,
      aggregateStatus,
    });
  },
);

router.get(
  "/:groupId/members",
  authorize(Permissions.READ_GROUPS),
  validate({ params: groupIdParamsSchema }),
  async (req, res) => {
    const group = await requireGroupReadAccess(
      requiredParam(req.params.groupId, "groupId"),
      req.user!,
    );
    const members = await prisma.groupMember.findMany({
      where: { groupId: group.id },
      orderBy: [{ role: "asc" }, { joinedAt: "asc" }],
      include: {
        user: { select: { id: true, name: true, email: true, profileImageUrl: true } },
      },
    });
    return successResponse(res, 200, undefined, members);
  },
);

router.post(
  "/:groupId/members",
  authorize(Permissions.READ_GROUPS),
  requireGroupAdminOrPermission(Permissions.UPDATE_GROUP),
  validate({ params: groupIdParamsSchema, body: groupMemberSchema }),
  async (req, res) => {
    const group = await requireGroupInScope(
      requiredParam(req.params.groupId, "groupId"),
      req.user!,
    );
    const membership = await prisma.$transaction(async (tx) => {
      const [userId] = await assertUsersBelongToCompany(
        tx,
        group.companyId,
        [req.body.userId],
      );
      if (!userId) {
        throw new AppError("المستخدم غير موجود", 404);
      }
      const membershipKey = {
        groupId_userId: { groupId: group.id, userId },
      };
      const existingMembership = await tx.groupMember.findUnique({
        where: membershipKey,
      });
      if (existingMembership) {
        throw new AppError("العضو موجود بالفعل في المجموعة", 409);
      }

      const created = await tx.groupMember.createMany({
        data: [{ groupId: group.id, userId, role: "MEMBER" }],
        skipDuplicates: true,
      });
      if (created.count === 0) {
        throw new AppError("العضو موجود بالفعل في المجموعة", 409);
      }
      const membership = await tx.groupMember.findUnique({
        where: membershipKey,
        include: {
          user: { select: { id: true, name: true, email: true } },
        },
      });
      if (!membership) {
        throw new AppError("تعذر إضافة العضو إلى المجموعة", 500);
      }
      return membership;
    });
    return successResponse(res, 200, "تمت إضافة العضو بنجاح", membership);
  },
);

router.patch(
  "/:groupId/members/:userId/role",
  authorize(Permissions.READ_GROUPS),
  requireGroupAdminOrPermission(Permissions.UPDATE_GROUP),
  validate({ params: groupMemberParamsSchema, body: groupMemberRoleSchema }),
  async (req, res) => {
    const group = await requireGroupInScope(
      requiredParam(req.params.groupId, "groupId"),
      req.user!,
    );
    const userId = requiredParam(req.params.userId, "userId");
    const target = await prisma.groupMember.findUnique({
      where: {
        groupId_userId: { groupId: group.id, userId },
      },
    });
    if (!target) {
      throw new AppError("عضو المجموعة غير موجود", 404);
    }
    if (target.role === "ADMIN" && req.body.role === "MEMBER") {
      const adminCount = await prisma.groupMember.count({
        where: { groupId: group.id, role: "ADMIN" },
      });
      if (adminCount <= 1) {
        throw new AppError("لا يمكن إزالة صلاحية آخر مدير للمجموعة", 400);
      }
    }
    const updated = await prisma.groupMember.update({
      where: {
        groupId_userId: { groupId: group.id, userId },
      },
      data: { role: req.body.role },
    });
    return successResponse(res, 200, "تم تحديث صلاحية العضو", updated);
  },
);

router.delete(
  "/:groupId/members/:userId",
  authorize(Permissions.READ_GROUPS),
  requireGroupAdminOrPermission(Permissions.UPDATE_GROUP),
  validate({ params: groupMemberParamsSchema }),
  async (req, res) => {
    const group = await requireGroupInScope(
      requiredParam(req.params.groupId, "groupId"),
      req.user!,
    );
    const userId = requiredParam(req.params.userId, "userId");
    const target = await prisma.groupMember.findUnique({
      where: {
        groupId_userId: { groupId: group.id, userId },
      },
    });
    if (!target) {
      throw new AppError("عضو المجموعة غير موجود", 404);
    }
    if (target.role === "ADMIN") {
      const adminCount = await prisma.groupMember.count({
        where: { groupId: group.id, role: "ADMIN" },
      });
      if (adminCount <= 1) {
        throw new AppError("لا يمكن إزالة آخر مدير للمجموعة", 400);
      }
    }
    await prisma.groupMember.delete({
      where: {
        groupId_userId: { groupId: group.id, userId },
      },
    });
    return successResponse(res, 200, "تمت إزالة العضو من المجموعة", null);
  },
);

router.patch(
  "/:groupId",
  requireGroupAdminOrPermission(Permissions.UPDATE_GROUP),
  validate({ params: groupIdParamsSchema, body: updateGroupSchema }),
  async (req, res) => {
    const group = await requireGroupInScope(
      requiredParam(req.params.groupId, "groupId"),
      req.user!,
    );
    const updated = await prisma.group.update({
      where: { id: group.id },
      data: {
        ...(req.body.name !== undefined ? { name: req.body.name } : {}),
        ...(req.body.description !== undefined
          ? { description: req.body.description }
          : {}),
      },
    });
    return successResponse(res, 200, "تم تحديث المجموعة بنجاح", updated);
  },
);

router.delete(
  "/:groupId/messages/:messageId",
  authorize(Permissions.READ_GROUPS),
  validate({ params: groupMessageParamsSchema }),
  async (req, res) => {
    const user = req.user!;
    const group = await requireGroupInScope(
      requiredParam(req.params.groupId, "groupId"),
      user,
    );
    const membership = await prisma.groupMember.findUnique({
      where: { groupId_userId: { groupId: group.id, userId: user.id } },
      select: { role: true },
    });
    const canModerate =
      membership?.role === "ADMIN" ||
      hasPermission(user, Permissions.DELETE_GROUP);
    if (!membership && !canModerate) {
      throw new AppError("يجب أن تكون عضوًا في المجموعة لحذف الرسائل", 403);
    }

    const messageId = requiredParam(req.params.messageId, "messageId");
    const message = await prisma.groupMessage.findFirst({
      where: { id: messageId, groupId: group.id },
      select: {
        id: true,
        senderId: true,
        createdAt: true,
        deletedAt: true,
      },
    });
    if (!message) {
      throw new AppError("رسالة المجموعة غير موجودة", 404);
    }
    if (message.deletedAt) {
      throw new AppError("الرسالة محذوفة بالفعل", 409);
    }

    if (message.senderId === user.id) {
      const age = Date.now() - message.createdAt.getTime();
      if (age > GROUP_MESSAGE_DELETE_WINDOW_MS) {
        throw new AppError("يمكن حذف رسالتك خلال أول 30 دقيقة فقط", 403);
      }
    } else if (!canModerate) {
      throw new AppError("يمكنك حذف رسائلك فقط", 403);
    }

    const deletedAt = new Date();
    const result = await prisma.$transaction(async (tx) => {
      const updateResult = await tx.groupMessage.updateMany({
        where: {
          id: message.id,
          groupId: group.id,
          deletedAt: null,
        },
        data: {
          deletedAt,
          deletedById: user.id,
        },
      });
      if (updateResult.count === 0) {
        throw new AppError("الرسالة محذوفة بالفعل", 409);
      }
      const deletedMessage = await tx.groupMessage.findUnique({
        where: { id: message.id },
        include: groupMessageInclude,
      });
      if (!deletedMessage) {
        throw new AppError("رسالة المجموعة غير موجودة", 404);
      }
      const recipients = await tx.groupMember.findMany({
        where: { groupId: group.id },
        select: {
          userId: true,
          role: true,
          user: {
            select: {
              role: { select: { permissions: true } },
            },
          },
        },
      });
      return { deletedMessage, recipients };
    });

    for (const recipient of result.recipients) {
      const recipientCanSeeDeletedContent =
        recipient.role === "ADMIN" ||
        Boolean(
          recipient.user?.role?.permissions.includes(Permissions.DELETE_GROUP),
        );
      io.to(`user:${recipient.userId}`).emit("groupMessageDeleted", {
        groupId: group.id,
        messageId: result.deletedMessage.id,
        message: presentGroupMessage(
          result.deletedMessage,
          recipientCanSeeDeletedContent,
          recipient.userId,
        ),
      });
    }
    return successResponse(
      res,
      200,
      "تم حذف الرسالة بنجاح",
      presentGroupMessage(result.deletedMessage, canModerate, user.id),
    );
  },
);

router.get(
  "/:groupId",
  authorize(Permissions.READ_GROUPS),
  validate({ params: groupIdParamsSchema }),
  async (req, res) => {
    const group = await requireGroupReadAccess(
      requiredParam(req.params.groupId, "groupId"),
      req.user!,
    );
    const details = await prisma.group.findFirst({
      where: { id: group.id, ...(await groupCompanyFilter(req.user!)) },
      include: {
        _count: { select: { members: true, messages: true } },
        members: {
          include: {
            user: { select: { id: true, name: true, email: true, profileImageUrl: true } },
          },
          orderBy: [{ role: "asc" }, { joinedAt: "asc" }],
        },
      },
    });
    return successResponse(res, 200, undefined, details);
  },
);

router.delete(
  "/:groupId",
  requireGroupAdminOrPermission(Permissions.DELETE_GROUP),
  validate({ params: groupIdParamsSchema }),
  async (req, res) => {
    const group = await requireGroupInScope(
      requiredParam(req.params.groupId, "groupId"),
      req.user!,
    );
    if (group.isDefault) {
      throw new AppError("لا يمكن حذف المجموعة الافتراضية للفريق", 400);
    }
    await prisma.group.delete({ where: { id: group.id } });
    return successResponse(res, 200, "تم حذف المجموعة بنجاح", null);
  },
);

export default router;
