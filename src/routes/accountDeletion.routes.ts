import { Router } from "express";
import env from "../env.js";
import { AppError } from "../utils/appError.js";
import {
  confirmDeletionRequest,
  createPublicDeletionRequest,
  DELETION_RETENTION_DAYS,
} from "../api/account-deletion/accountDeletion.service.js";
import {
  confirmDeletionSchema,
  publicDeletionRequestSchema,
} from "../api/account-deletion/accountDeletion.schema.js";
import {
  accountDeletionLimiter,
  DELETION_REQUEST_ACCEPTED_MESSAGE,
} from "../api/account-deletion/accountDeletion.routes.js";

const APP_NAME = "I CRM";
const COMPANY_NAME = "iChatey";

const router = Router();

const escapeHtml = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const layout = (body: string) => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${APP_NAME} by ${COMPANY_NAME} - Delete Account</title>
<style>
  body{font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#f5f6f8;color:#1f2937;margin:0;padding:24px;line-height:1.6}
  main{max-width:600px;margin:0 auto;background:#fff;border-radius:12px;padding:28px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
  header{border-bottom:1px solid #e5e7eb;padding-bottom:14px;margin-bottom:18px}
  .app{font-size:24px;font-weight:700;margin:0}
  .company{color:#6b7280;margin:0}
  h1{font-size:20px;margin:0 0 10px}
  h2{font-size:16px;margin:22px 0 8px}
  label{display:block;font-weight:600;margin:14px 0 6px}
  input,textarea{width:100%;box-sizing:border-box;padding:10px;border:1px solid #d1d5db;border-radius:8px;font:inherit}
  button{margin-top:18px;width:100%;padding:12px;border:0;border-radius:8px;background:#dc2626;color:#fff;font-weight:600;font-size:15px;cursor:pointer}
  .muted{color:#6b7280;font-size:14px}
  .error{background:#fef2f2;color:#b91c1c;padding:10px;border-radius:8px}
  .ok{background:#f0fdf4;color:#166534;padding:10px;border-radius:8px}
  ol,ul{padding-left:20px}
</style>
</head>
<body><main>
<header><p class="app">${APP_NAME}</p><p class="company">by ${COMPANY_NAME}</p></header>
${body}
</main></body>
</html>`;

const formPage = (opts: { error?: string; notice?: string } = {}) =>
  layout(`
<h1>Request account deletion</h1>
${opts.error ? `<p class="error">${escapeHtml(opts.error)}</p>` : ""}
${opts.notice ? `<p class="ok">${escapeHtml(opts.notice)}</p>` : ""}
<h2>How to delete your account</h2>
<ol>
  <li>Enter the email or mobile number registered on your ${APP_NAME} account.</li>
  <li>Press <b>Request account deletion</b>.</li>
  <li>Open the confirmation link we send to your account email (valid for 24 hours) and confirm.</li>
  <li>Your account is disabled immediately and permanently deleted within ${DELETION_RETENTION_DAYS} days.</li>
</ol>
<p class="muted">You can also delete your account from inside the app: Settings &rarr; Delete my account.</p>
<form method="post" action="/delete-account">
  <label for="email">Registered email</label>
  <input id="email" name="email" type="email" maxlength="254" autocomplete="email">
  <label for="phone">Or registered mobile number</label>
  <input id="phone" name="phone" type="tel" maxlength="30" autocomplete="tel">
  <label for="reason">Reason (optional)</label>
  <textarea id="reason" name="reason" rows="3" maxlength="1000"></textarea>
  <button type="submit">Request account deletion</button>
</form>
<h2>What will be deleted</h2>
<ul>
  <li>Your account data and login credentials.</li>
  <li>Your name, email and mobile number.</li>
  <li>Your profile photo.</li>
  <li>Your notification (push) tokens and all active sessions.</li>
</ul>
<h2>What will be kept, and why</h2>
<p>Chat conversations, call records, deals, customers and tasks you handled belong to the company workspace you worked in, so they stay with that company and are no longer linked to your personal details.</p>
<h2>Timeline</h2>
<p>After you confirm, your account is disabled immediately and your personal data is deleted within ${DELETION_RETENTION_DAYS} days.</p>
<p class="muted">Company owners and the only admin of a company must transfer ownership or assign another admin first. Questions: <a href="mailto:${escapeHtml(env.HOSTINGER_EMAIL)}">${escapeHtml(env.HOSTINGER_EMAIL)}</a></p>
`);

const confirmPage = (token: string) =>
  layout(`
<h1>Confirm account deletion</h1>
<p>Press the button below to confirm deleting your ${APP_NAME} account. Your account will be disabled immediately and deleted within ${DELETION_RETENTION_DAYS} days.</p>
<form method="post" action="/delete-account/confirm">
  <input type="hidden" name="token" value="${escapeHtml(token)}">
  <button type="submit">Confirm account deletion</button>
</form>
`);

const messagePage = (title: string, message: string, isError = false) =>
  layout(`
<h1>${escapeHtml(title)}</h1>
<p class="${isError ? "error" : "ok"}">${escapeHtml(message)}</p>
`);

router.get("/delete-account", (_req, res) => {
  res.type("html").send(formPage());
});

router.post("/delete-account", accountDeletionLimiter, async (req, res) => {
  const parsed = publicDeletionRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).type("html").send(formPage({ error: "Please enter a valid email or mobile number." }));
    return;
  }

  try {
    await createPublicDeletionRequest(parsed.data);
  } catch (error) {
    console.error("[Account Deletion Page] Request failed", error);
    res.status(500).type("html").send(formPage({ error: "Something went wrong. Please try again later." }));
    return;
  }

  res.type("html").send(messagePage("Check your email", DELETION_REQUEST_ACCEPTED_MESSAGE));
});

// GET only renders a confirm button so email link scanners cannot confirm the request.
router.get("/delete-account/confirm", (req, res) => {
  const parsed = confirmDeletionSchema.safeParse({ token: req.query.token });
  if (!parsed.success) {
    res.status(400).type("html").send(messagePage("Invalid link", "This confirmation link is invalid.", true));
    return;
  }
  res.type("html").send(confirmPage(parsed.data.token));
});

router.post("/delete-account/confirm", accountDeletionLimiter, async (req, res) => {
  const parsed = confirmDeletionSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).type("html").send(messagePage("Invalid link", "This confirmation link is invalid.", true));
    return;
  }

  try {
    await confirmDeletionRequest(parsed.data.token);
  } catch (error) {
    if (error instanceof AppError) {
      res.status(error.statusCode).type("html").send(messagePage("Request not completed", error.message, true));
      return;
    }
    console.error("[Account Deletion Page] Confirm failed", error);
    res.status(500).type("html").send(messagePage("Request not completed", "Something went wrong. Please try again later.", true));
    return;
  }

  res.type("html").send(
    messagePage(
      "Deletion confirmed",
      `Your account has been disabled and will be permanently deleted within ${DELETION_RETENTION_DAYS} days.`,
    ),
  );
});

export default router;
