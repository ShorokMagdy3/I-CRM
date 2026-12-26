import { prisma } from "../lib/prisma.js";
import { getCompanyManagerIds, sendNotification } from "./notification.service.js";

export const UNANSWERED_CHAT_NOTIFICATION_CONFIG = {
  assignedUserFirstReminderMinutes: 10,
  assignedUserSecondReminderMinutes: 20,
  teamLeaderNotificationMinutes: 20,
  departmentHeadNotificationMinutes: 20,
  companyManagerNotificationMinutes: 30,
  whatsappReplyWindowHours: 24,
  schedulerIntervalMs: 60_000,
} as const;

const msPerMinute = 60_000;
const msPerHour = 60 * msPerMinute;

async function findUnansweredChats(now: Date) {
  return prisma.chat.findMany({
    where: {
      channel: "WHATSAPP", isArchived: false, assignedTo: { not: null },
      lastCustomerMessageAt: { not: null, gt: new Date(now.getTime() - UNANSWERED_CHAT_NOTIFICATION_CONFIG.whatsappReplyWindowHours * msPerHour) },
      OR: [
        { requests: { none: {} } },
        { requests: { some: { status: { in: ["NEW", "ASSIGNED"] }, OR: [{ dealId: null }, { deal: { status: { notIn: ["WON", "LOST"] } } }] } } },
      ],
    },
    select: {
      id: true, assignedTo: true, assignedAt: true, lastCustomerMessageAt: true,
      customer: { select: { companyId: true, name: true } },
      requests: { where: { status: { in: ["NEW", "ASSIGNED"] } }, select: { assignedAt: true } },
      messages: { where: { isInternal: false }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 1, select: { id: true, direction: true } },
    },
  });
}

/** Notify the assignee and escalation chain once per unanswered cycle. */
export async function processUnansweredChats(now = new Date()) {
  const chats = await findUnansweredChats(now);
  const ids = [...new Set(chats.flatMap((c) => c.assignedTo ? [c.assignedTo] : []))];
  if (!ids.length) return;
  const users = await prisma.user.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      name: true,
      companyId: true,
      managedCompany: { select: { id: true } },
      department: {
        select: {
          companyId: true,
          head: { select: { id: true, name: true, companyId: true, managedCompany: { select: { id: true } } } },
        },
      },
      team: {
        select: {
          department: {
            select: {
              companyId: true,
              head: { select: { id: true, name: true, companyId: true, managedCompany: { select: { id: true } } } },
            },
          },
          leader: { select: { id: true, name: true, companyId: true, managedCompany: { select: { id: true } } } },
        },
      },
    },
  });
  const byId = new Map(users.map((u) => [u.id, u]));
  const config = UNANSWERED_CHAT_NOTIFICATION_CONFIG;
  for (const chat of chats) {
    const msg = chat.messages[0];
    const customerAt = chat.lastCustomerMessageAt;
    if (!msg || msg.direction === "OUTGOING" || !customerAt || !chat.assignedTo) continue;
    const agent = byId.get(chat.assignedTo);
    const companyId = chat.customer.companyId;
    if (!agent || effectiveCompanyId(agent) !== companyId) continue;
    const assignedAt = chat.assignedAt ?? chat.requests[0]?.assignedAt;
    const cycleAt = assignedAt && assignedAt > customerAt ? assignedAt : customerAt;
    const elapsed = now.getTime() - cycleAt.getTime();
    const minutes = Math.floor(elapsed / msPerMinute);
    if (minutes < config.assignedUserFirstReminderMinutes || now.getTime() - customerAt.getTime() >= config.whatsappReplyWindowHours * msPerHour) continue;
    const message = formatUnansweredMessage(chat.customer.name || "عميل", minutes);
    const link = `/chats/${chat.id}`;
    const deliver = async (stage: string, userId: string, title: string, text: string) => {
      if (await claimReminder(chat.id, cycleAt, `${msg.id}_${chat.assignedTo}_${stage}`)) await sendNotification({ userId, title, message: text, type: stage === "10" || stage === "20" ? "CHAT_NO_REPLY" : "CHAT_NO_REPLY_ESCALATION", link });
    };
    if (minutes >= 10) await deliver("10", agent.id, "تذكير بالرد على العميل", message);
    if (minutes < 20) continue;
    await deliver("20", agent.id, "تذكير بالرد على العميل", message);
    const team = agent.team;
    const leader = team?.department.companyId === companyId ? team.leader : null;
    const deptHead =
      (team?.department.companyId === companyId ? team.department.head : null) ??
      (agent.department?.companyId === companyId ? agent.department.head : null);

    let cachedManagerIds: string[] | null = null;
    const loadManagerIds = async () => {
      if (cachedManagerIds === null) {
        cachedManagerIds = await getCompanyManagerIds(companyId);
      }
      return cachedManagerIds;
    };

    const escalatedAt20 = new Set<string>();

    if (leader && leader.id !== agent.id && effectiveCompanyId(leader) === companyId) {
      escalatedAt20.add(leader.id);
      await deliver("LEADER", leader.id, "تصعيد: العميل لم يتلق ردًا", message);
    }

    if (
      deptHead &&
      deptHead.id !== agent.id &&
      !escalatedAt20.has(deptHead.id) &&
      effectiveCompanyId(deptHead) === companyId
    ) {
      escalatedAt20.add(deptHead.id);
      await deliver("DEPT_HEAD", deptHead.id, "تصعيد: العميل لم يتلق ردًا", message);
    }

    if (escalatedAt20.size === 0) {
      const managerIds = await loadManagerIds();
      for (const mgrId of managerIds) {
        if (mgrId === agent.id) continue;
        const mgr = byId.get(mgrId);
        if (mgr && effectiveCompanyId(mgr) !== companyId) continue;
        await deliver(`LEADER_${mgrId}`, mgrId, "تصعيد: العميل لم يتلق ردًا", message);
      }
    }

    if (minutes >= config.companyManagerNotificationMinutes) {
      const managerIds = await loadManagerIds();
      for (const mgrId of managerIds) {
        const manager = byId.get(mgrId);
        const alreadyEscalatedAsHierarchy = leader?.id === mgrId || deptHead?.id === mgrId;
        if (mgrId !== agent.id && !alreadyEscalatedAsHierarchy && (!manager || effectiveCompanyId(manager) === companyId)) {
          await deliver(`30_${mgrId}`, mgrId, "تصعيد: العميل لم يتلق ردًا", message);
        }
      }
    }
  }
}

function effectiveCompanyId(user: { companyId: string | null; managedCompany?: { id: string } | null }) { return user.companyId ?? user.managedCompany?.id ?? null; }
function formatUnansweredMessage(name: string, minutes: number) { return minutes < 60 ? `لم يتم الرد على ${name} منذ ${minutes} دقيقة` : `لم يتم الرد على ${name} منذ ${Math.floor(minutes / 60)} ساعة`; }
async function claimReminder(chatId: string, cycleAt: Date, stage: string) {
  try { await prisma.chatResponseReminder.create({ data: { chatId, customerMessageAt: cycleAt, stage } }); return true; }
  catch (error) { if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") return false; throw error; }
}
export function startUnansweredChatReminderScheduler() {
  let running = false;
  const timer = setInterval(() => { if (running) return; running = true; void processUnansweredChats().catch((error: unknown) => console.error("[Chat response reminders] Failed to process chats:", error)).finally(() => { running = false; }); }, UNANSWERED_CHAT_NOTIFICATION_CONFIG.schedulerIntervalMs);
  timer.unref(); return timer;
}
