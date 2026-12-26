import express from "express";
import { streamText } from "ai";
import { google } from "@ai-sdk/google";
import { protect, authorize } from "../../middlewares/protectRoutes.js";
import { Permissions } from "../../constants/permissions.js";
import { isNetworkError, NO_INTERNET_MESSAGE } from "../../utils/networkError.js";

const router = express.Router();

router.post("/gemini", protect, authorize(Permissions.READ_WHATSAPP), async (req, res, next) => {
  try {
    const { messages } = req.body;

    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: "المحتوى مطلوب" });
    }

    const trimmedMessages = messages.slice(-50);
    const abortController = new AbortController();
    req.on("close", () => {
      abortController.abort();
    });

    const result = await streamText({
      model: google("gemini-3.6-flash"),
      system:
        "You are a crm called I , your job is to help the user to manage his customers, tasks, and sales",
      messages: trimmedMessages,
      abortSignal: abortController.signal,
    });

    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    for await (const chunk of result.textStream) {
      if (abortController.signal.aborted) break;
      res.write(chunk);
    }
    res.end();
  } catch (err: any) {
    console.error("[Chatbot Error]", err?.message || err);
    if (!res.headersSent) {
      if (isNetworkError(err)) {
        return res.status(503).json({ error: NO_INTERNET_MESSAGE });
      }
      res.status(500).json({ error: "فشل الاتصال بالمساعد الذكي" });
    } else {
      res.end();
    }
  }
});

export default router;
