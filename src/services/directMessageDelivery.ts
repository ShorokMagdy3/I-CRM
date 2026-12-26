import { prisma } from "../lib/prisma.js";
import { io } from "../socket.js";

// أقصى عدد رسائل بنعالجها في المرة الواحدة، عشان إعادة الاتصال ما تعملش ضغط على الداتابيز
const PENDING_DELIVERY_LIMIT = 500;

export interface DirectMessageDeliveredPayload {
  conversationId: string;
  messageId: string;
  status: "DELIVERED";
  deliveredAt: Date;
}

/**
 * لما المستخدم يتصل بالسوكيت، بنعتبر كل الرسائل المعلقة الجاية له اتسلّمت،
 * حتى لو كان فاتح صفحة تانية غير المحادثة. اللي بيبعت بياخد حدث التسليم فورًا.
 */
export async function deliverPendingDirectMessages(userId: string): Promise<number> {
  const pending = await prisma.directMessage.findMany({
    where: {
      status: "SENT",
      senderId: { not: userId },
      conversation: { OR: [{ userAId: userId }, { userBId: userId }] },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: PENDING_DELIVERY_LIMIT,
    select: { id: true, conversationId: true, senderId: true },
  });

  if (!pending.length) return 0;

  const deliveredAt = new Date();
  const { count } = await prisma.directMessage.updateMany({
    where: { id: { in: pending.map((message) => message.id) }, status: "SENT" },
    data: { status: "DELIVERED", deliveredAt },
  });

  // بنبعت الحدث بس لو في صفوف اتغيرت فعلاً، عشان ما نكررش التسليم اللي حصل خلاص
  if (count > 0) {
    for (const message of pending) {
      const payload: DirectMessageDeliveredPayload = {
        conversationId: message.conversationId,
        messageId: message.id,
        status: "DELIVERED",
        deliveredAt,
      };
      io.to(`user:${message.senderId}`).emit("directMessageStatus", payload);
    }
  }

  return count;
}
