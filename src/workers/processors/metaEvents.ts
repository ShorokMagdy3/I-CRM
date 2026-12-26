import axios from "axios";
import { prisma } from "../../lib/prisma.js";
import { META_GRAPH_BASE_URL } from "../../services/facebook/facebook.events.js";
import type { Prisma } from "../../../generated/prisma/index.js";

export interface MetaEventJobData {
  eventRowId: string;
  eventId: string;
}

interface StoredMetaEventPayload {
  event?: Record<string, unknown> | null;
  datasetId?: string;
  testEventCode?: string;
  partnerAgent?: string;
  held?: boolean;
  holdReason?: string;
}

/**
 * بيرسل صف meta_conversion_events لـ Graph API ويسجّل النتيجة على الصف وعلى الشركة.
 * بيرمي error لو فشل عشان BullMQ يعيد المحاولة (3 محاولات).
 */
export async function metaEventProcessor(
  data: MetaEventJobData,
  attempt?: { attempt: number; maxAttempts: number },
) {
  const row = await prisma.metaConversionEvent.findUnique({ where: { id: data.eventRowId } });
  if (!row) return null;
  if (row.status === "SENT") return null;

  const payload = row.payload as StoredMetaEventPayload;
  const isLastAttempt = (attempt?.attempt ?? 1) >= (attempt?.maxAttempts ?? 3);

  const company = await prisma.company.findUnique({
    where: { id: row.companyId },
    select: { id: true, metaDatasetId: true, metaConversionsAccessToken: true },
  });

  const fail = async (message: string, responseCode: number | null) => {
    await prisma.metaConversionEvent.update({
      where: { id: row.id },
      data: {
        attempts: { increment: 1 },
        lastResponseCode: responseCode,
        status: isLastAttempt ? "FAILED" : "PENDING",
        errorMessage: message.slice(0, 500),
      },
    });
    await prisma.company.update({
      where: { id: row.companyId },
      data: { metaLastError: message.slice(0, 500) },
    });
  };

  if (!company?.metaDatasetId || !company.metaConversionsAccessToken || !payload?.event) {
    const message = !payload?.event
      ? `Meta event ${row.eventId} has no sendable payload (${payload?.holdReason ?? "empty"})`
      : `Meta config missing for company ${row.companyId} (metaDatasetId / metaConversionsAccessToken)`;
    await fail(message, null);
    throw new Error(message);
  }

  const body: Record<string, unknown> = { data: [payload.event] };
  if (payload.testEventCode) body.test_event_code = payload.testEventCode;
  if (payload.partnerAgent) body.partner_agent = payload.partnerAgent;

  const response = await axios.post(
    `${META_GRAPH_BASE_URL}/${company.metaDatasetId}/events`,
    body,
    {
      params: { access_token: company.metaConversionsAccessToken },
      timeout: 10000,
      validateStatus: () => true,
    },
  );

  if (response.status < 200 || response.status >= 300) {
    const message = `Meta CAPI rejected event ${row.eventId} (HTTP ${response.status}): ${
      JSON.stringify(response.data ?? {}).slice(0, 300)
    }`;
    await fail(message, response.status);
    throw new Error(message);
  }

  await prisma.metaConversionEvent.update({
    where: { id: row.id },
    data: {
      status: "SENT",
      attempts: { increment: 1 },
      lastResponseCode: response.status,
      responseBody: response.data as unknown as Prisma.InputJsonValue,
      errorMessage: null,
    },
  });
  await prisma.company.update({
    where: { id: row.companyId },
    data: { metaLastEventAt: new Date(), metaLastError: null },
  });

  console.log("[Meta CAPI] sent:", row.eventName, row.eventId);
  return response.data;
}
