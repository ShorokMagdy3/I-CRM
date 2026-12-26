import { describe, it, expect, vi, beforeEach } from "vitest";

const sendMail: any = vi.fn();

const prismaMock: any = {
  user: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
    count: vi.fn(),
    update: vi.fn(),
  },
  refreshToken: { updateMany: vi.fn(), deleteMany: vi.fn() },
  deviceToken: { deleteMany: vi.fn() },
  $transaction: vi.fn(async (ops: unknown[]) => ops),
  accountDeletionRequest: {
    create: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
  },
};

vi.mock("../../../lib/prisma.js", () => ({ prisma: prismaMock }));
vi.mock("../../../utils/email.js", () => ({ getSharedTransporter: () => ({ sendMail }) }));
vi.mock("../../auth/auth.service.js", () => ({ deleteDeviceTokensForUser: vi.fn() }));
vi.mock("../../../lib/authCache.js", () => ({
  invalidateAuthSessionsForUser: vi.fn(),
  invalidateAuthUserCache: vi.fn(),
}));

const {
  createPublicDeletionRequest,
  confirmDeletionRequest,
  createInAppDeletionRequest,
  BLOCKED_OWNER_MESSAGE,
  BLOCKED_SOLE_ADMIN_MESSAGE,
  completeDeletionRequest,
  rejectDeletionRequest,
} = await import("../accountDeletion.service.js");
const { deleteDeviceTokensForUser } = await import("../../auth/auth.service.js");

const regularUser = { id: "u1", companyId: "c1", role: { name: "USER" }, managedCompany: null };

beforeEach(() => {
  vi.clearAllMocks();
});

describe("createPublicDeletionRequest", () => {
  it("does nothing and sends no email when no account matches", async () => {
    prismaMock.user.findUnique.mockResolvedValue(null);
    await createPublicDeletionRequest({ email: "nobody@test.com" });
    expect(prismaMock.accountDeletionRequest.create).not.toHaveBeenCalled();
    expect(sendMail).not.toHaveBeenCalled();
  });

  it("stores a hashed token and emails a confirmation link to the account email", async () => {
    prismaMock.user.findUnique.mockResolvedValue({ id: "u1", email: "a@test.com", isActive: true });
    await createPublicDeletionRequest({ email: "A@test.com", reason: "bye" });

    const data = prismaMock.accountDeletionRequest.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ userId: "u1", email: "a@test.com", reason: "bye", source: "web" });
    expect(data.tokenHash).toMatch(/^[a-f0-9]{64}$/);

    const mail = sendMail.mock.calls[0][0];
    expect(mail.to).toBe("a@test.com");
    const token = mail.html.match(/token=([a-f0-9]{64})/)[1];
    expect(token).not.toBe(data.tokenHash);
  });

  it("ignores ambiguous phone matches", async () => {
    prismaMock.user.findMany.mockResolvedValue([{ id: "u1" }, { id: "u2" }]);
    await createPublicDeletionRequest({ phone: "+20 100 123 4567" });
    expect(prismaMock.accountDeletionRequest.create).not.toHaveBeenCalled();
  });
});

describe("confirmDeletionRequest", () => {
  const pending = {
    id: "r1",
    userId: "u1",
    email: "a@test.com",
    reason: null,
    source: "web",
    status: "PENDING_CONFIRMATION",
    tokenExpiresAt: new Date(Date.now() + 60_000),
  };

  it("rejects expired tokens", async () => {
    prismaMock.accountDeletionRequest.findUnique.mockResolvedValue({
      ...pending,
      tokenExpiresAt: new Date(Date.now() - 1000),
    });
    await expect(confirmDeletionRequest("a".repeat(64))).rejects.toMatchObject({ statusCode: 400 });
  });

  it("confirms, locks the account and clears sessions and push tokens", async () => {
    prismaMock.accountDeletionRequest.findUnique.mockResolvedValue(pending);
    prismaMock.user.findUnique.mockResolvedValue(regularUser);
    prismaMock.accountDeletionRequest.update.mockResolvedValue({ ...pending, status: "CONFIRMED" });

    await confirmDeletionRequest("a".repeat(64));

    expect(prismaMock.accountDeletionRequest.update.mock.calls[0][0].data).toMatchObject({
      status: "CONFIRMED",
      tokenHash: null,
    });
    expect(prismaMock.refreshToken.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: "u1", revoked: false } }),
    );
    expect(prismaMock.user.update.mock.calls[0][0].data).toMatchObject({ isActive: false });
    expect(deleteDeviceTokensForUser).toHaveBeenCalledWith("u1");
  });

  it("rejects company owners with a clear message and does not lock the account", async () => {
    prismaMock.accountDeletionRequest.findUnique.mockResolvedValue(pending);
    prismaMock.user.findUnique.mockResolvedValue({ ...regularUser, managedCompany: { id: "c1" } });

    await expect(confirmDeletionRequest("a".repeat(64))).rejects.toMatchObject({
      statusCode: 409,
      message: BLOCKED_OWNER_MESSAGE,
    });
    expect(prismaMock.accountDeletionRequest.update.mock.calls[0][0].data.status).toBe("REJECTED");
    expect(prismaMock.refreshToken.updateMany).not.toHaveBeenCalled();
  });
});

describe("createInAppDeletionRequest", () => {
  it("blocks the only admin of a company", async () => {
    prismaMock.user.findUnique.mockResolvedValue({ ...regularUser, role: { name: "ADMIN" } });
    prismaMock.user.count.mockResolvedValue(0);

    await expect(createInAppDeletionRequest("u1")).rejects.toMatchObject({
      statusCode: 409,
      message: BLOCKED_SOLE_ADMIN_MESSAGE,
    });
    expect(prismaMock.accountDeletionRequest.create).not.toHaveBeenCalled();
  });

  it("creates a confirmed request and locks the account", async () => {
    prismaMock.user.findUnique
      .mockResolvedValueOnce(regularUser)
      .mockResolvedValueOnce({ email: "a@test.com" });
    prismaMock.accountDeletionRequest.create.mockResolvedValue({ id: "r2", status: "CONFIRMED" });

    const result = await createInAppDeletionRequest("u1", "bye");

    expect(prismaMock.accountDeletionRequest.create.mock.calls[0][0].data).toMatchObject({
      userId: "u1",
      source: "in_app",
      status: "CONFIRMED",
    });
    expect(result.id).toBe("r2");
    expect(deleteDeviceTokensForUser).toHaveBeenCalledWith("u1");
  });
});

describe("admin processing", () => {
  const confirmed = { id: "r1", userId: "u1", email: "a@test.com", status: "CONFIRMED" };

  it("anonymizes the user's personal data and marks the request completed", async () => {
    prismaMock.accountDeletionRequest.findUnique.mockResolvedValue(confirmed);
    prismaMock.accountDeletionRequest.update.mockResolvedValue({ ...confirmed, status: "COMPLETED" });

    await completeDeletionRequest("r1");

    const userData = prismaMock.user.update.mock.calls[0][0].data;
    expect(userData).toMatchObject({
      email: "deleted-u1@deleted.ichatey.invalid",
      password: null,
      personalPhone: null,
      workPhone: null,
      profileImageUrl: null,
      isActive: false,
    });
    expect(prismaMock.refreshToken.deleteMany).toHaveBeenCalledWith({ where: { userId: "u1" } });
    expect(prismaMock.deviceToken.deleteMany).toHaveBeenCalledWith({ where: { userId: "u1" } });
    expect(prismaMock.accountDeletionRequest.update.mock.calls[0][0].data).toMatchObject({
      status: "COMPLETED",
      reason: null,
    });
  });

  it("refuses to process requests that are not confirmed", async () => {
    prismaMock.accountDeletionRequest.findUnique.mockResolvedValue({ ...confirmed, status: "PENDING_CONFIRMATION" });
    await expect(completeDeletionRequest("r1")).rejects.toMatchObject({ statusCode: 409 });
    expect(prismaMock.user.update).not.toHaveBeenCalled();
  });

  it("rejecting re-enables the account", async () => {
    prismaMock.accountDeletionRequest.findUnique.mockResolvedValue(confirmed);
    await rejectDeletionRequest("r1");
    expect(prismaMock.user.update.mock.calls[0][0].data).toEqual({ isActive: true, deactivatedAt: null });
    expect(prismaMock.accountDeletionRequest.update.mock.calls[0][0].data.status).toBe("REJECTED");
  });
});
