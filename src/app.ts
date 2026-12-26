import express from "express";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import apiRoutes from "./api/index.js";
import accountDeletionRoutes from "./routes/accountDeletion.routes.js";
import { AppError } from "./utils/appError.js";
import errorHandler from "./middlewares/errorHandler.js";
import morgan from "morgan";
import cors from "cors";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import compression from "compression";
import rateLimit from "express-rate-limit";
import hpp from "hpp";
import corsOptions from "./constants/cors.js";
import swaggerJsdoc from "swagger-jsdoc";
import swaggerUi from "swagger-ui-express";
import swaggerOptions from "./config/swagger.js";
import env from "./env.js";
import { protect } from "./middlewares/protectRoutes.js";
import webhookRoutes from "./api/webhooks/webhook.routes.js";
import trackingRedirectRoutes from "./api/tracking/redirect.routes.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();

// Trust first proxy (e.g. Cloudflare, Nginx, Railway) so req.ip reflects the real client IP
app.set("trust proxy", 1);

// Security headers
app.use(helmet());

// CORS
app.use(cors(corsOptions));

// Gzip / deflate response compression
app.use(compression());

// Meta webhook signature validation requires the raw JSON body.
const webhookJsonBodyParser = express.json({
  limit: "1mb",
  verify: (req, _res, buffer) => {
    (req as typeof req & { rawBody?: Buffer }).rawBody = Buffer.from(buffer);
  },
});

const jsonBodyParser = express.json({
  limit: "10kb",
  verify: (req, _res, buffer) => {
    (req as typeof req & { rawBody?: Buffer }).rawBody = Buffer.from(buffer);
  },
});

// Public campaign tracking redirect links (e.g. GET /r/:slug -> wa.me/...)
app.use("/r", trackingRedirectRoutes);

// Meta Webhook endpoints (exempt from general API rate limiting & accessible at root and /api)
app.use("/webhook", webhookJsonBodyParser, webhookRoutes);
app.use("/webhooks", webhookJsonBodyParser, webhookRoutes);
app.use("/api/webhook", webhookJsonBodyParser, webhookRoutes);
app.use("/api/webhooks", webhookJsonBodyParser, webhookRoutes);

// Rate limiting
const limiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute window so any temporary spike recovers quickly
  limit: 500,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) =>
    env.NODE_ENV === "test" ||
    req.method === "OPTIONS" ||
    req.path.startsWith("/chats") ||
    req.path.startsWith("/chat") ||
    req.path.startsWith("/supplier-wa") ||
    req.path.startsWith("/notifications"),
  message: { status: "error", message: "طلبات كثيرة جداً، يرجى المحاولة لاحقاً" },
});
app.use("/api", limiter);

// Generous rate limit for high-frequency chat & supplier-wa endpoints (prevents abuse/loops without throttling normal use)
const messagingLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => env.NODE_ENV === "test" || req.method === "OPTIONS",
  message: { status: "error", message: "طلبات كثيرة جداً، يرجى المحاولة لاحقاً" },
});
app.use(["/api/chats", "/api/supplier-wa"], messagingLimiter);

// Strict rate limit for heavy / anti-ban-sensitive WhatsApp operations (broadcast, connect, sync-groups)
const waSensitiveLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 15,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => env.NODE_ENV === "test" || req.method === "OPTIONS",
  message: { status: "error", message: "طلبات كثيرة جداً على هذه العملية، يرجى الانتظار دقيقة" },
});
app.use(
  [
    "/api/chats/broadcast",
    "/api/supplier-wa/broadcast",
    "/api/supplier-wa/sessions/:sessionId/connect",
    "/api/supplier-wa/sessions/:sessionId/sync-groups",
  ],
  waSensitiveLimiter,
);

// Only rate-limit failed attempts on brute-forceable auth endpoints (not /refresh or admin CRUD)
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 50,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  skip: () => env.NODE_ENV === "test",
  message: { status: "error", message: "طلبات كثيرة جداً، يرجى المحاولة لاحقاً" },
});
app.use(
  [
    "/api/auth/login",
    "/api/users/login",
    "/api/auth/admin/login",
  ],
  authLimiter,
);

// Dedicated rate limiter for password reset endpoints (counts ALL requests to prevent email bombing)
const passwordResetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => env.NODE_ENV === "test",
  message: { status: "error", message: "طلبات كثيرة جداً لاستعادة كلمة المرور، يرجى المحاولة بعد 15 دقيقة" },
});
app.use(
  [
    "/api/auth/admin/forgetPassword",
    "/api/auth/admin/resendCode",
    "/api/auth/admin/verifyCode",
    "/api/auth/admin/resetPassword",
  ],
  passwordResetLimiter,
);

// Body parsing with size limits
app.use(jsonBodyParser);
app.use(express.urlencoded({ extended: true, limit: "10kb" }));

// Prevent HTTP parameter pollution
app.use(hpp());

app.use(cookieParser());

app.use(morgan(env.NODE_ENV === "production" ? "combined" : "dev"));

app.use("/uploads", protect, express.static(path.join(__dirname, "../uploads")));

const emailAssetsDir = fs.existsSync(path.join(process.cwd(), "src/views/emails/assets"))
  ? path.join(process.cwd(), "src/views/emails/assets")
  : path.join(__dirname, "views/emails/assets");
app.use(
  "/email-assets",
  (_req, res, next) => {
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    next();
  },
  express.static(emailAssetsDir, { maxAge: "1d" }),
);

if (env.NODE_ENV !== "production") {
  const swaggerSpec = swaggerJsdoc(swaggerOptions);
  app.use("/docs", swaggerUi.serve, swaggerUi.setup(swaggerSpec, {
    customSiteTitle: "I-Locale CRM API Docs",
    customCss: ".swagger-ui .topbar { display: none }",
  }));
  app.get("/docs.json", (_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.send(swaggerSpec);
  });
}

app.get("/", (req, res) => {
  res.send("مرحباً من الصفحة الرئيسية");
});

app.use(accountDeletionRoutes);

app.use("/api", apiRoutes);

app.use((req, res, next) => {
  next(new AppError(`غير موجود - ${req.originalUrl}`, 404));
});
app.use(errorHandler);

export default app;
