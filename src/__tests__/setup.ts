// Global mocks for heavy infrastructure dependencies
// These must be mocked before any route/module imports

import { vi } from "vitest";

vi.mock("../../lib/prisma.js", () => ({
  prisma: {
    user: {
      findUnique: vi.fn(),
      count: vi.fn(),
      findMany: vi.fn(),
    },
    customer: {
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      count: vi.fn(),
    },
    chat: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      count: vi.fn(),
    },
    message: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
    },
    role: {
      update: vi.fn(),
    },
    deal: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      count: vi.fn(),
    },
    dealActivity: {
      create: vi.fn(),
      findMany: vi.fn(),
    },
    pipeline: {
      findUnique: vi.fn(),
      create: vi.fn(),
    },
    dealStage: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    notification: {
      create: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
  },
}));

vi.mock("../../lib/redis.js", () => ({
  connection: {},
}));

vi.mock("../../queues/message.queue.js", () => ({
  messageQueue: { add: vi.fn() },
  statusUpdateQueue: { add: vi.fn() },
  broadcastQueue: { add: vi.fn() },
}));

vi.mock("../../socket.js", () => ({
  io: { to: vi.fn().mockReturnThis(), emit: vi.fn() },
  server: {},
}));

vi.mock("../../utils/whatsapp.js", () => ({
  sendTextMsg: vi.fn(),
  sendMedia: vi.fn(),
  sendTemplateMsg: vi.fn(),
  uploadMedia: vi.fn(),
  uploadMediaBuffer: vi.fn(),
  getMediaUrl: vi.fn(),
}));

vi.mock("../../utils/s3.js", () => ({
  uploadToS3: vi.fn(),
}));

vi.mock("../../utils/convertFile.js", () => ({
  convertImageBuffer: vi.fn(),
  convertVoiceBuffer: vi.fn(),
}));

vi.mock("../../middlewares/protectRoutes.js", () => ({
  protect: vi.fn((req: any, _res: any, next: any) => {
    req.user = {
      id: "setup-global-user",
      name: "Test User",
      email: "test@test.com",
      role: { id: "setup-global-role", name: "USER", permissions: [] },
      headedDepartment: null,
    };
    next();
  }),
  authorize: () => vi.fn((_req: any, _res: any, next: any) => next()),
  restrictTo: () => vi.fn((_req: any, _res: any, next: any) => next()),
}));

vi.mock("../../utils/normalizePhone.js", () => ({
  normalizePhoneNumber: vi.fn((phone: string) => phone),
}));

vi.mock("../../jobs/message.jobs.js", () => ({
  addSendMessageJob: vi.fn(),
  addIncomingMessageJob: vi.fn(),
  addStatusUpdateJob: vi.fn(),
}));

vi.mock("../../utils/upload.js", () => ({
  upload: {
    array: vi.fn(() => (req: any, _res: any, next: any) => {
      req.files = [];
      next();
    }),
  },
}));

vi.mock("fs", () => ({
  default: { existsSync: vi.fn(), readFileSync: vi.fn(), mkdirSync: vi.fn() },
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
  mkdirSync: vi.fn(),
}));

vi.mock("../../queues/message.event.js", () => ({}));
