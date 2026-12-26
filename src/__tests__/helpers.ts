import express from "express";
import errorHandler from "../middlewares/errorHandler.js";
import type { Request, Response, NextFunction } from "express";

// Mock user object that mimics what protect middleware attaches to req.user
export const mockUser = {
  id: "user-123",
  name: "Test User",
  email: "test@test.com",
  role: {
    id: "role-123",
    name: "ADMIN",
    permissions: [
      "READ_WHATSAPP",
      "READ_WRITE_WHATSAPP",
      "READ_ALL_CHATS",
      "DELETE_CHAT",
      "ASSIGN_CHAT",
      "CREATE_USER",
      "READ_ROLES",
      "READ_USERS",
    ],
  },
};

/**
 * Creates a minimal Express app for testing a specific router.
 * Automatically attaches mock user and passes errors to errorHandler.
 */
export function createTestApp(router: express.Router) {
  const app = express();
  app.use(express.json());

  // Attach mock user to every request (simulates protect + authorize)
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as any).user = mockUser;
    next();
  });

  app.use("/api/chats", router);
  app.use("/api", router);
  app.use(errorHandler);

  return app;
}

/**
 * Creates an Express app with NO auth middleware (for testing auth rejection).
 */
export function createUnauthedTestApp(router: express.Router) {
  const app = express();
  app.use(express.json());
  app.use("/api/chats", router);
  app.use("/api", router);
  app.use(errorHandler);
  return app;
}
