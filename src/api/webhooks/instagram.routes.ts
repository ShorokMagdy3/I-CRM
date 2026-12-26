import { createHmac, timingSafeEqual } from "node:crypto";
import express, { type Request } from "express";
import { prisma } from "../../lib/prisma.js";
import env from "../../env.js";
import { AppError } from "../../utils/appError.js";
import { validate } from "../../middlewares/validate.js";
import { webhookVerifySchema } from "./webhook.schema.js";

const router = express.Router();

router.get("/", validate({ query: webhookVerifySchema }), (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode === "subscribe" && token === env.VERIFY_TOKEN_WEBHOOK) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

router.post("/", async (req: Request, res, next) => {
  try {
    if (req.body?.object !== "instagram" || !Array.isArray(req.body.entry)) {
      return res.sendStatus(400);
    }

    const signature = req.get("x-hub-signature-256");
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
    if (!signature?.startsWith("sha256=") || !rawBody) {
      return res.sendStatus(401);
    }

    const accountIds = [
      ...new Set<string>(
        (req.body.entry as Array<{ id?: unknown }>).flatMap((entry) =>
          typeof entry?.id === "string" ? [entry.id] : [],
        ),
      ),
    ];
    if (accountIds.length === 0) return res.sendStatus(400);

    const companies = await prisma.company.findMany({
      where: { instagramAccountId: { in: accountIds } },
      select: { instagramAccountId: true, metaAppSecret: true },
    });
    const appSecret = companies[0]?.metaAppSecret;
    if (
      companies.length !== accountIds.length ||
      !appSecret ||
      companies.some((company) => company.metaAppSecret !== appSecret)
    ) {
      return res.sendStatus(401);
    }

    const received = Buffer.from(signature.slice("sha256=".length), "hex");
    const expected = createHmac("sha256", appSecret)
      .update(rawBody)
      .digest();
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
      return res.sendStatus(401);
    }

    // Acknowledge Meta Instagram webhook immediately to prevent timeouts & retries
    res.sendStatus(200);
    const payload = req.body;
    void import("../../services/instagram/instagram.messaging.js")
      .then(({ handleInstagramWebhook }) => handleInstagramWebhook(payload))
      .catch((error: unknown) => {
        console.error("[Instagram Webhook Processing Error]:", error);
      });
    return;
  } catch (error) {
    return next(error);
  }
});

export default router;
