import env from "../../env.js";
import { prisma } from "../../lib/prisma.js";
import type { Prisma } from "../../../generated/prisma/index.js";
import {
  postTikTokEvent,
  resolveTikTokEventTarget,
  TikTokEventError,
  type TikTokEventBody,
} from "../../services/tiktok/tiktok.events.js";

export interface TikTokEventJobData {
  eventRowId: string;
  eventId: string;
}

/**
 * Delivers one stored TikTok event and records the result on the row and the company.
 * Throws on failure so BullMQ retries; permanent errors mark the row FAILED right away.
 */
export async function tiktokEventProcessor(
  data: TikTokEventJobData,
  { attempt, maxAttempts }: { attempt: number; maxAttempts: number },
) {
  const row = await prisma.tikTokConversionEvent.findUnique({ where: { id: data.eventRowId } });
  if (!row || row.status === "SENT") return null;

  const customer = await prisma.customer.findUnique({
    where: { id: row.customerId },
    select: {
      company: {
        select: {
          id: true,
          tiktokAccessToken: true,
          tiktokEventsAccessToken: true,
          tiktokEventSetId: true,
          tiktokOfflineEventSetId: true,
          tiktokSyncStatus: true,
        },
      },
    },
  });
  const company = customer?.company;

  let response: any;
  try {
    const target = resolveTikTokEventTarget(company);
    const accessToken =
      target?.accessToken || env.TIKTOK_ACCESS_TOKEN || env.TIKTOK_EVENTS_ACCESS_TOKEN;
    if (!target || !accessToken) {
      throw new TikTokEventError("TikTok is not connected for this customer's company", false);
    }
    response = await postTikTokEvent(row.payload as TikTokEventBody, accessToken);
  } catch (err: any) {
    const message = String(err?.message || err).slice(0, 500);
    const willRetry =
      attempt < maxAttempts && !(err instanceof TikTokEventError && !err.retryable);
    const responseBody = err instanceof TikTokEventError ? err.responseBody : null;
    console.error("[TikTok Events] delivery failed:", { eventId: row.eventId, willRetry, message });

    await prisma.tikTokConversionEvent.update({
      where: { id: row.id },
      data: {
        status: willRetry ? "PENDING" : "FAILED",
        errorMessage: message,
        ...(responseBody ? { responseBody: responseBody as Prisma.InputJsonValue } : {}),
      },
    });
    if (!willRetry && company) {
      await prisma.company.update({
        where: { id: company.id },
        data: { tiktokSyncError: message },
      });
    }
    throw err;
  }

  await prisma.tikTokConversionEvent.update({
    where: { id: row.id },
    data: {
      status: "SENT",
      responseBody: response as Prisma.InputJsonValue,
      errorMessage: null,
    },
  });
  if (company) {
    await prisma.company.update({
      where: { id: company.id },
      data: { tiktokSyncError: null, tiktokLastSyncedAt: new Date() },
    });
  }

  console.log("[TikTok Events] sent:", row.eventName, row.eventId);
  return response;
}
