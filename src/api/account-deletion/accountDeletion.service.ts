import crypto from "crypto";
import { prisma } from "../../lib/prisma.js";
import type { AccountDeletionStatus } from "../../../generated/prisma/index.js";
import env from "../../env.js";
import { AppError } from "../../utils/appError.js";
import { hashToken } from "../../utils/jwt.js";
import { getSharedTransporter } from "../../utils/email.js";
import { Roles } from "../../constants/roles.js";
import { deleteDeviceTokensForUser } from "../auth/auth.service.js";
import { invalidateAuthSessionsForUser, invalidateAuthUserCache } from "../../lib/authCache.js";

export const DELETION_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
export const DELETION_RETENTION_DAYS = 30;

export const BLOCKED_OWNER_MESSAGE =
  "This account owns a company workspace. Transfer ownership or contact support before deleting the account.";
export const BLOCKED_SOLE_ADMIN_MESSAGE =
  "This account is the only admin of its company. Assign another admin before deleting the account.";

const backendUrl = () => (env.BACKEND_URL?.trim() || "https://api.ichatey.com").replace(/\/+$/, "");

const escapeHtml = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const fromAddress = () => {
  const senderName = env.EMAIL_FROM.replace(/<[^>]*>/g, "").trim();
  return senderName ? `"${senderName}" <${env.HOSTINGER_EMAIL}>` : env.HOSTINGER_EMAIL;
};

async function findUserByIdentifier(identifier: { email?: string | undefined; phone?: string | undefined }) {
  if (identifier.email) {
    return prisma.user.findUnique({
      where: { email: identifier.email.toLowerCase() },
      select: { id: true, email: true, isActive: true },
    });
  }

  const digits = (identifier.phone ?? "").replace(/\D/g, "");
  if (digits.length < 7) return null;
  const suffix = digits.slice(-9);
  const matches = await prisma.user.findMany({
    where: {
      OR: [{ personalPhone: { endsWith: suffix } }, { workPhone: { endsWith: suffix } }],
    },
    select: { id: true, email: true, isActive: true },
    take: 2,
  });
  // Ambiguous phone matches are ignored so a request never targets the wrong account.
  return matches.length === 1 ? matches[0]! : null;
}

/** Throws a 409 AppError when the account cannot be deleted without breaking its company. */
export async function assertUserCanBeDeleted(userId: string): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      companyId: true,
      role: { select: { name: true } },
      managedCompany: { select: { id: true } },
    },
  });
  if (!user) throw new AppError("User not found", 404);

  if (user.managedCompany) throw new AppError(BLOCKED_OWNER_MESSAGE, 409);

  const roleName = user.role?.name;
  if (roleName === Roles.ADMIN || roleName === Roles.MANAGER) {
    const otherAdmins = await prisma.user.count({
      where: {
        id: { not: user.id },
        isActive: true,
        companyId: user.companyId,
        role: { name: roleName },
      },
    });
    if (otherAdmins === 0) throw new AppError(BLOCKED_SOLE_ADMIN_MESSAGE, 409);
  }
}

/** Revokes every session and push token and disables login until an admin completes the deletion. */
async function lockAccount(userId: string): Promise<void> {
  const now = new Date();
  await Promise.all([
    prisma.refreshToken.updateMany({
      where: { userId, revoked: false },
      data: { revoked: true, revokedAt: now, updatedAt: now },
    }),
    prisma.user.update({
      where: { id: userId },
      data: { lastLogout: now, isActive: false, deactivatedAt: now },
    }),
    deleteDeviceTokensForUser(userId),
  ]);
  invalidateAuthSessionsForUser(userId);
  invalidateAuthUserCache(userId);
}

async function notifySupport(request: { id: string; email: string; reason: string | null; source: string }) {
  try {
    await getSharedTransporter().sendMail({
      from: fromAddress(),
      to: env.HOSTINGER_EMAIL,
      replyTo: request.email,
      subject: `Confirmed account deletion request: ${request.email}`,
      html: `<h3>Confirmed account deletion request</h3>
<p><b>Request ID:</b> ${escapeHtml(request.id)}</p>
<p><b>Email:</b> ${escapeHtml(request.email)}</p>
<p><b>Source:</b> ${escapeHtml(request.source)}</p>
<p><b>Reason:</b> ${escapeHtml(request.reason || "-")}</p>
<p>The account has been deactivated and its sessions revoked. Complete the deletion within ${DELETION_RETENTION_DAYS} days.</p>`,
    });
  } catch (error) {
    console.error("[Account Deletion] Failed to notify support", error);
  }
}

/**
 * Public flow: creates a pending request and emails a confirmation link to the account owner.
 * Always resolves silently when no account matches, so the endpoint cannot be used to discover accounts.
 */
export async function createPublicDeletionRequest(input: {
  email?: string | undefined;
  phone?: string | undefined;
  reason?: string | undefined;
}): Promise<void> {
  const user = await findUserByIdentifier(input);
  if (!user) return;

  const token = crypto.randomBytes(32).toString("hex");
  await prisma.accountDeletionRequest.create({
    data: {
      userId: user.id,
      email: user.email,
      reason: input.reason || null,
      source: "web",
      tokenHash: hashToken(token),
      tokenExpiresAt: new Date(Date.now() + DELETION_TOKEN_TTL_MS),
    },
  });

  const link = `${backendUrl()}/delete-account/confirm?token=${token}`;
  await getSharedTransporter().sendMail({
    from: fromAddress(),
    to: user.email,
    subject: "Confirm your I CRM account deletion",
    html: `<p>We received a request to delete your I CRM (iChatey) account.</p>
<p>To confirm, open this link within 24 hours:</p>
<p><a href="${link}">${link}</a></p>
<p>If you did not request this, ignore this email and your account will stay active.</p>`,
  });
}

/** Confirms a public request by its emailed token and queues it for admin processing. */
export async function confirmDeletionRequest(token: string): Promise<void> {
  const request = await prisma.accountDeletionRequest.findUnique({
    where: { tokenHash: hashToken(token) },
  });
  if (
    !request ||
    request.status !== "PENDING_CONFIRMATION" ||
    !request.tokenExpiresAt ||
    request.tokenExpiresAt < new Date()
  ) {
    throw new AppError("This confirmation link is invalid or has expired.", 400);
  }
  if (!request.userId) throw new AppError("This account no longer exists.", 404);

  try {
    await assertUserCanBeDeleted(request.userId);
  } catch (error) {
    await prisma.accountDeletionRequest.update({
      where: { id: request.id },
      data: { status: "REJECTED", tokenHash: null, processedAt: new Date() },
    });
    throw error;
  }

  const confirmed = await prisma.accountDeletionRequest.update({
    where: { id: request.id },
    data: { status: "CONFIRMED", tokenHash: null, confirmedAt: new Date() },
  });
  await lockAccount(request.userId);
  await notifySupport(confirmed);
}

export async function listDeletionRequests(status?: AccountDeletionStatus | undefined) {
  return prisma.accountDeletionRequest.findMany({
    where: status ? { status } : {},
    orderBy: { createdAt: "desc" },
    take: 200,
  });
}

async function getConfirmedRequest(requestId: string) {
  const request = await prisma.accountDeletionRequest.findUnique({ where: { id: requestId } });
  if (!request) throw new AppError("Deletion request not found", 404);
  if (request.status !== "CONFIRMED") {
    throw new AppError(`Only confirmed requests can be processed (current status: ${request.status})`, 409);
  }
  return request;
}

/**
 * Permanently removes the user's personal data. The user row is kept (anonymized) because
 * company records such as chats, calls and deals reference it.
 */
export async function completeDeletionRequest(requestId: string) {
  const request = await getConfirmedRequest(requestId);

  if (request.userId) {
    const userId = request.userId;
    const now = new Date();
    await prisma.$transaction([
      prisma.refreshToken.deleteMany({ where: { userId } }),
      prisma.deviceToken.deleteMany({ where: { userId } }),
      prisma.user.update({
        where: { id: userId },
        data: {
          email: `deleted-${userId}@deleted.ichatey.invalid`,
          name: "Deleted user",
          password: null,
          isActive: false,
          deactivatedAt: now,
          lastLogout: now,
          magicToken: null,
          magicTokenExpiry: null,
          resetCode: null,
          codeExpiry: null,
          verificationToken: null,
          resendCodeToken: null,
          profileImageUrl: null,
          personalPhoneCode: null,
          personalPhone: null,
          workPhoneCode: null,
          workPhone: null,
          jobTitle: null,
          pbxExtension: null,
          pbxSipPasswordEnc: null,
        },
      }),
    ]);
    invalidateAuthSessionsForUser(userId);
    invalidateAuthUserCache(userId);
  }

  return prisma.accountDeletionRequest.update({
    where: { id: request.id },
    data: {
      status: "COMPLETED",
      processedAt: new Date(),
      email: `deleted-${request.userId ?? request.id}@deleted.ichatey.invalid`,
      reason: null,
    },
  });
}

/** Cancels a confirmed request and re-enables the account (e.g. the user changed their mind). */
export async function rejectDeletionRequest(requestId: string) {
  const request = await getConfirmedRequest(requestId);
  if (request.userId) {
    await prisma.user.update({
      where: { id: request.userId },
      data: { isActive: true, deactivatedAt: null },
    });
    invalidateAuthUserCache(request.userId);
  }
  return prisma.accountDeletionRequest.update({
    where: { id: request.id },
    data: { status: "REJECTED", processedAt: new Date() },
  });
}

/** In-app flow: the caller is already authenticated, so the request is confirmed immediately. */
export async function createInAppDeletionRequest(userId: string, reason?: string | undefined) {
  await assertUserCanBeDeleted(userId);

  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
  if (!user) throw new AppError("User not found", 404);

  const request = await prisma.accountDeletionRequest.create({
    data: {
      userId,
      email: user.email,
      reason: reason || null,
      source: "in_app",
      status: "CONFIRMED",
      confirmedAt: new Date(),
    },
  });
  await lockAccount(userId);
  await notifySupport(request);
  return request;
}
