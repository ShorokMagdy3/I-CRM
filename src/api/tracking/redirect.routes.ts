import crypto from "crypto";
import express from "express";
import { prisma } from "../../lib/prisma.js";
import {
  encodeInvisibleToken,
  generateShortToken,
} from "../../services/attribution/attribution.service.js";

const router = express.Router();

const DEFAULT_PREFILLED_MESSAGE = "مرحباً، أود الاستفسار ومعرفة المزيد من التفاصيل.";

/**
 * Public campaign tracking redirect:
 * GET /r/:slug?ttclid=...&utm_source=...&utm_campaign=...&utm_content=...
 *
 * Logs the click and redirects immediately to WhatsApp (wa.me/<phone>?text=...)
 * with an invisible Zero-Width tracking token appended to the clean pre-filled message
 * so the customer never sees any tracking code.
 */
router.get("/:slug", async (req, res, next) => {
  try {
    const slug = String(req.params.slug || "").trim().toLowerCase();
    if (!slug) {
      return res.status(404).send("Tracking link not found");
    }

    const link = await prisma.trackingLink.findUnique({
      where: { slug },
      include: {
        company: {
          select: {
            id: true,
            phoneNumber: true,
          },
        },
      },
    });

    if (!link || !link.isActive || !link.company?.phoneNumber) {
      return res.status(404).send("Tracking link is unavailable");
    }

    const digitsPhone = link.company.phoneNumber.replace(/[^\d]/g, "");
    if (!digitsPhone) {
      return res.status(404).send("Company WhatsApp number is not configured");
    }

    const queryStr = (key: string): string | null => {
      const val = req.query[key];
      if (typeof val !== "string") return null;
      const trimmed = val.trim();
      return trimmed ? trimmed.slice(0, 250) : null;
    };

    const clickToken = generateShortToken(6);
    const rawIp = req.ip || "";
    const ipHash = rawIp
      ? crypto.createHash("sha256").update(rawIp).digest("hex").slice(0, 24)
      : null;
    const userAgent =
      typeof req.headers["user-agent"] === "string"
        ? req.headers["user-agent"].slice(0, 300)
        : null;

    await Promise.all([
      prisma.trackingClick.create({
        data: {
          trackingLinkId: link.id,
          companyId: link.companyId,
          clickToken,
          ttclid: queryStr("ttclid"),
          fbclid: queryStr("fbclid"),
          gclid: queryStr("gclid"),
          utmSource: queryStr("utm_source"),
          utmMedium: queryStr("utm_medium"),
          utmCampaign: queryStr("utm_campaign"),
          utmContent: queryStr("utm_content"),
          ipHash,
          userAgent,
        },
      }),
      prisma.trackingLink.update({
        where: { id: link.id },
        data: { clicksCount: { increment: 1 } },
      }),
    ]);

    const baseMessage = link.prefilledMessage?.trim() || DEFAULT_PREFILLED_MESSAGE;
    const finalMessage = link.hideTrackingCode
      ? `${baseMessage}${encodeInvisibleToken(clickToken)}`
      : `${baseMessage} [REF-${link.channel}-${clickToken}]`;

    const waUrl = `https://wa.me/${digitsPhone}?text=${encodeURIComponent(finalMessage)}`;
    return res.redirect(302, waUrl);
  } catch (err) {
    next(err);
  }
});

export default router;
