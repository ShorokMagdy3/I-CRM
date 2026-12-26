import axios from "axios";
import env from "../env.js";
import formData from "form-data";
import * as fs from "node:fs";
import path from "path";
import { dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));

const UPLOADS_DIR = path.join(__dirname, "../../uploads/media");
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

export interface WhatsAppApiOptions {
  phoneNumberId?: string;
  whatsappToken?: string;
  contextMessageId?: string;
  languageCode?: string;
  components?: any[];
}

// Never let a call to Meta hang forever: a stalled socket keeps the BullMQ job alive
// (its lock is renewed) and can block the whole "messages" queue.
export const META_API_TIMEOUT_MS = 30_000;
const META_UPLOAD_TIMEOUT_MS = 120_000;

const WHATSAPP_BSUID_REGEX = /^[A-Z]{2}\.[A-Za-z0-9_-]+$/;

export function isWhatsAppBsuid(value?: string | null): value is string {
  return typeof value === "string" && WHATSAPP_BSUID_REGEX.test(value.trim());
}

export function buildWhatsAppRecipientField(
  to?: string | null,
): { to: string | undefined } | { recipient: string } {
  if (isWhatsAppBsuid(to)) {
    return { recipient: to.trim() };
  }
  return { to: to ?? undefined };
}

export async function sendTemplateMsg(name?: string, to?: string, options?: WhatsAppApiOptions) {
  const phoneId = options?.phoneNumberId || env.WHATS_APP_NUMBER_ID;
  const token = options?.whatsappToken || env.WHATSAPP_TOKEN;
  const languageCode = options?.languageCode || "en_US";

  const response = await axios({
    url: `https://graph.facebook.com/v22.0/${phoneId}/messages`,
    method: "post",
    timeout: META_API_TIMEOUT_MS,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    data: {
      messaging_product: "whatsapp",
      ...buildWhatsAppRecipientField(to),
      type: "template",
      template: {
        name: name,
        language: {
          code: languageCode,
        },
        ...(options?.components?.length ? { components: options.components } : {}),
      },
    },
  });
  return response;
}

export async function createMetaWhatsAppTemplate(wabaId: string, body: any, options: WhatsAppApiOptions) {
  const token = options.whatsappToken || env.WHATSAPP_TOKEN;
  return axios.post(`https://graph.facebook.com/v22.0/${wabaId}/message_templates`, body, {
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    timeout: META_API_TIMEOUT_MS,
  });
}

export async function listMetaWhatsAppTemplates(wabaId: string, options: WhatsAppApiOptions) {
  const token = options.whatsappToken || env.WHATSAPP_TOKEN;
  const headers = { Authorization: `Bearer ${token}` };
  let nextUrl: string | undefined = `https://graph.facebook.com/v22.0/${wabaId}/message_templates?limit=100&fields=id,name,language,status,category,components,rejected_reason`;
  const data: any[] = [];
  while (nextUrl) {
    const page: any = await axios.get(nextUrl, { headers, timeout: META_API_TIMEOUT_MS });
    data.push(...(page.data?.data ?? []));
    nextUrl = page.data?.paging?.next;
  }
  return { data: { data } };
}

/** Meta replaces every component with the ones sent here; anything left out is removed. */
export async function editMetaWhatsAppTemplate(metaTemplateId: string, body: { category?: string; components: any[] }, options: WhatsAppApiOptions) {
  const token = options.whatsappToken || env.WHATSAPP_TOKEN;
  return axios.post(`https://graph.facebook.com/v22.0/${metaTemplateId}`, body, {
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    timeout: META_API_TIMEOUT_MS,
  });
}

export async function getMetaWhatsAppTemplate(metaTemplateId: string, options: WhatsAppApiOptions) {
  const token = options.whatsappToken || env.WHATSAPP_TOKEN;
  return axios.get(`https://graph.facebook.com/v22.0/${metaTemplateId}`, {
    params: { fields: "status,category,rejected_reason" }, headers: { Authorization: `Bearer ${token}` }, timeout: META_API_TIMEOUT_MS,
  });
}

/** Deletes one language version. Without hsm_id Meta deletes every language that shares the name. */
export async function deleteMetaWhatsAppTemplate(wabaId: string, name: string, metaTemplateId: string, options: WhatsAppApiOptions) {
  const token = options.whatsappToken || env.WHATSAPP_TOKEN;
  return axios.delete(`https://graph.facebook.com/v22.0/${wabaId}/message_templates`, {
    params: { hsm_id: metaTemplateId, name }, headers: { Authorization: `Bearer ${token}` }, timeout: META_API_TIMEOUT_MS,
  });
}

export async function sendReactionMsg(
  to: string,
  messageId: string,
  emoji: string,
  options?: WhatsAppApiOptions
) {
  const phoneId = options?.phoneNumberId || env.WHATS_APP_NUMBER_ID;
  const token = options?.whatsappToken || env.WHATSAPP_TOKEN;

  const data: any = {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    ...buildWhatsAppRecipientField(to),
    type: "reaction",
    reaction: {
      message_id: messageId,
      emoji: emoji,
    },
  };

  const response = await axios({
    url: `https://graph.facebook.com/v22.0/${phoneId}/messages`,
    method: "post",
    timeout: META_API_TIMEOUT_MS,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    data,
  });
  return response;
}

export async function sendTextMsg(to: string, body: string, options?: WhatsAppApiOptions) {
  const phoneId = options?.phoneNumberId || env.WHATS_APP_NUMBER_ID;
  const token = options?.whatsappToken || env.WHATSAPP_TOKEN;

  const data: any = {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    ...buildWhatsAppRecipientField(to),
    type: "text",
    text: {
      body: body,
    },
  };

  if (options?.contextMessageId) {
    data.context = {
      message_id: options.contextMessageId,
    };
  }

  const response = await axios({
    url: `https://graph.facebook.com/v22.0/${phoneId}/messages`,
    method: "post",
    timeout: META_API_TIMEOUT_MS,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    data,
  });
  return response;
}

export async function markWhatsAppMessageAsRead(
  messageId: string,
  options?: WhatsAppApiOptions,
) {
  const phoneId = options?.phoneNumberId || env.WHATS_APP_NUMBER_ID;
  const token = options?.whatsappToken || env.WHATSAPP_TOKEN;

  const response = await axios({
    url: `https://graph.facebook.com/v22.0/${phoneId}/messages`,
    method: "post",
    timeout: META_API_TIMEOUT_MS,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    data: {
      messaging_product: "whatsapp",
      status: "read",
      message_id: messageId,
    },
  });
  return response;
}

export async function uploadMedia(filePath: string) {
  const data = new formData();
  data.append("messaging_product", "whatsapp");
  data.append("file", fs.createReadStream(filePath));

  const response = await axios({
    url: `https://graph.facebook.com/v22.0/${env.WHATS_APP_NUMBER_ID}/media`,
    method: "post",
    timeout: META_UPLOAD_TIMEOUT_MS,
    headers: {
      Authorization: `Bearer ${env.WHATSAPP_TOKEN}`,
      ...data.getHeaders(),
    },
    data: data,
  });
  return response.data.id;
}

export async function uploadMediaBuffer(
  buffer: Buffer,
  fileName: string,
  mimeType: string,
) {
  const data = new formData();

  data.append("messaging_product", "whatsapp");
  data.append("file", buffer, {
    filename: fileName,
    contentType: mimeType,
  });

  const response = await axios({
    url: `https://graph.facebook.com/v22.0/${env.WHATS_APP_NUMBER_ID}/media`,
    method: "post",
    timeout: META_UPLOAD_TIMEOUT_MS,
    headers: {
      Authorization: `Bearer ${env.WHATSAPP_TOKEN}`,
      ...data.getHeaders(),
    },
    data,
  });

  return response.data.id;
}

// mediaRef can be EITHER a public URL (e.g. a Supabase Storage link) OR a
// Meta media ID (from uploadMediaBuffer). We auto-detect which one it is:
// URLs use WhatsApp's "link" field, IDs use the "id" field. Never mix them.
export async function sendMedia(
  mediaRef: string | undefined,
  type: string,
  to: string,
  caption?: string,
  lat?: string,
  long?: string,
  contacts?: any[],
  options?: WhatsAppApiOptions,
) {
  const body: any = {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    ...buildWhatsAppRecipientField(to),
    type,
  };

  if (options?.contextMessageId) {
    body.context = {
      message_id: options.contextMessageId,
    };
  }

  const isUrl = typeof mediaRef === "string" && /^https?:\/\//i.test(mediaRef);
  const mediaField =
    mediaRef === undefined
      ? undefined
      : isUrl
        ? { link: mediaRef }
        : { id: mediaRef };

  if (type === "audio") {
    body.audio = {
      ...mediaField,
      voice: true,
    };
  }

  if (type === "image") {
    body.image = {
      ...mediaField,
      caption: caption || "",
    };
  }

  if (type === "video") {
    body.video = {
      ...mediaField,
      caption: caption || "",
    };
  }

  if (type === "document") {
    body.document = {
      ...mediaField,
      caption: caption || "",
    };
  }

  if (type === "sticker") {
    body.sticker = {
      ...mediaField,
    };
  }
  if (type === "location") {
    body.location = {
      latitude: lat || "",
      longitude: long || "",
    };
  }
  if (type === "contacts") {
    body.contacts = contacts;
  }

  const phoneId = options?.phoneNumberId || env.WHATS_APP_NUMBER_ID;
  const token = options?.whatsappToken || env.WHATSAPP_TOKEN;

  const response = await axios({
    url: `https://graph.facebook.com/v22.0/${phoneId}/messages`,
    method: "post",
    timeout: META_API_TIMEOUT_MS,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    data: body,
  });

  return response;
}

export async function getMediaUrl(mediaId?: StringNull, options?: WhatsAppApiOptions) {
  if (!mediaId) {
    throw new Error("Media ID is required");
  }
  const phoneId = options?.phoneNumberId || env.WHATS_APP_NUMBER_ID;
  const token = options?.whatsappToken || env.WHATSAPP_TOKEN;

  const urlResponse = await axios.get(
    `https://graph.facebook.com/v22.0/${mediaId}?phone_number_id=${phoneId}`,
    { headers: { Authorization: `Bearer ${token}` }, timeout: META_API_TIMEOUT_MS },
  );

  return urlResponse?.data?.url;
}

export type StringNull = string | null;

// NOTE: kept for reference / manual use only. The main incoming-message flow
// (receiveMessage.ts) no longer calls this — everything now goes through
// Supabase Storage via metaUrlToS3 in s3.ts, with no local-disk fallback.
export async function downloadMetaMedia(
  mediaId: string,
  type: string,
): Promise<string> {
  const urlResponse = await axios.get(
    `https://graph.facebook.com/v22.0/${mediaId}?phone_number_id=${env.WHATS_APP_NUMBER_ID}`,
    { headers: { Authorization: `Bearer ${env.WHATSAPP_TOKEN}` }, timeout: META_API_TIMEOUT_MS },
  );
  const mediaUrl = urlResponse?.data?.url;

  const response = await axios.get(mediaUrl, {
    responseType: "arraybuffer",
    headers: { Authorization: `Bearer ${env.WHATSAPP_TOKEN}` },
  });

  const contentType =
    (response.headers["content-type"] as string | undefined) || "application/octet-stream";
  const ext = contentType.split("/")[1]?.split(";")[0] || "bin";
  const fileName = `${type}_${Date.now()}_${Math.random().toString(36).slice(2)}.${ext}`;
  const typeDir = path.join(UPLOADS_DIR, type);
  fs.mkdirSync(typeDir, { recursive: true });
  const filePath = path.join(typeDir, fileName);
  fs.writeFileSync(filePath, Buffer.from(response.data));

  return `/uploads/media/${type}/${fileName}`;
}

export interface WhatsAppBusinessProfileData {
  about?: string;
  address?: string;
  description?: string;
  email?: string;
  websites?: string[];
  vertical?: string;
  profilePictureHandle?: string;
}

export async function getWhatsappBusinessProfile(options?: WhatsAppApiOptions) {
  const phoneId = options?.phoneNumberId || env.WHATS_APP_NUMBER_ID;
  const token = options?.whatsappToken || env.WHATSAPP_TOKEN;

  const response = await axios.get(
    `https://graph.facebook.com/v22.0/${phoneId}/whatsapp_business_profile?fields=about,address,description,email,profile_picture_url,websites,vertical`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  );
  return response.data?.data?.[0] || response.data;
}

export async function uploadWhatsappProfilePicture(
  buffer: Buffer,
  mimeType: string,
  options?: WhatsAppApiOptions,
): Promise<string> {
  const token = options?.whatsappToken || env.WHATSAPP_TOKEN;

  const sessionRes = await axios.post(
    `https://graph.facebook.com/v22.0/app/uploads`,
    null,
    {
      params: {
        file_length: buffer.length,
        file_type: mimeType,
      },
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  );

  const uploadSessionId = sessionRes.data?.id;
  if (!uploadSessionId) {
    throw new Error("Failed to create upload session on Meta Graph API");
  }

  const uploadRes = await axios.post(
    `https://graph.facebook.com/v22.0/${uploadSessionId}`,
    buffer,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        file_offset: "0",
        "Content-Type": "application/octet-stream",
      },
    },
  );

  const handle = uploadRes.data?.h;
  if (!handle) {
    throw new Error("Failed to obtain file handle from Meta Graph API");
  }

  return handle;
}

export async function updateWhatsappBusinessProfile(
  data: WhatsAppBusinessProfileData,
  options?: WhatsAppApiOptions,
) {
  const phoneId = options?.phoneNumberId || env.WHATS_APP_NUMBER_ID;
  const token = options?.whatsappToken || env.WHATSAPP_TOKEN;

  const body: any = {
    messaging_product: "whatsapp",
  };

  if (data.about !== undefined) body.about = data.about;
  if (data.address !== undefined) body.address = data.address;
  if (data.description !== undefined) body.description = data.description;
  if (data.email !== undefined) body.email = data.email;
  if (data.websites !== undefined) {
    body.websites = data.websites.slice(0, 2);
  }
  if (data.vertical !== undefined) body.vertical = data.vertical;
  if (data.profilePictureHandle !== undefined) {
    body.profile_picture_handle = data.profilePictureHandle;
  }

  const response = await axios.post(
    `https://graph.facebook.com/v22.0/${phoneId}/whatsapp_business_profile`,
    body,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
    },
  );

  return response.data;
}

export async function getWhatsappPhoneNumberDetails(options?: WhatsAppApiOptions) {
  const phoneId = options?.phoneNumberId || env.WHATS_APP_NUMBER_ID;
  const token = options?.whatsappToken || env.WHATSAPP_TOKEN;

  const response = await axios.get(
    `https://graph.facebook.com/v22.0/${phoneId}?fields=id,display_phone_number,verified_name,name_status,new_name_status,quality_rating,code_verification_status`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  );
  return response.data;
}

export async function updateWhatsappDisplayName(
  name: string,
  options?: WhatsAppApiOptions,
) {
  const phoneId = options?.phoneNumberId || env.WHATS_APP_NUMBER_ID;
  const token = options?.whatsappToken || env.WHATSAPP_TOKEN;

  const response = await axios.post(
    `https://graph.facebook.com/v22.0/${phoneId}`,
    null,
    {
      params: {
        new_display_name: name,
      },
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  );

  return response.data;
}

/**
 * Registers / re-registers a WhatsApp Cloud API phone number with its 6-digit 2FA PIN.
 * Required by Meta AFTER a display name change is approved (new_name_status === "APPROVED")
 * so the new certificate with the updated display name goes live on WhatsApp.
 */
export async function registerWhatsappPhoneNumber(
  pin: string,
  options?: WhatsAppApiOptions,
) {
  const phoneId = options?.phoneNumberId || env.WHATS_APP_NUMBER_ID;
  const token = options?.whatsappToken || env.WHATSAPP_TOKEN;

  const response = await axios.post(
    `https://graph.facebook.com/v22.0/${phoneId}/register`,
    {
      messaging_product: "whatsapp",
      pin,
    },
    {
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
    },
  );
  return response.data;
}

export async function getMetaPricingAnalytics(
  wabaId: string,
  params: {
    start: number;
    end: number;
    granularity?: "HALF_HOUR" | "DAILY" | "MONTHLY";
  },
  options?: WhatsAppApiOptions,
) {
  const token = options?.whatsappToken || env.WHATSAPP_TOKEN;
  const response = await axios.get(
    `https://graph.facebook.com/v22.0/${wabaId}/pricing_analytics`,
    {
      params: {
        start: params.start,
        end: params.end,
        granularity: params.granularity ?? "DAILY",
        metric_types: JSON.stringify(["VOLUME", "COST"]),
        dimensions: JSON.stringify([
          "PRICING_CATEGORY",
          "PRICING_TYPE",
          "COUNTRY",
        ]),
      },
      headers: {
        Authorization: `Bearer ${token}`,
      },
      timeout: 10000,
    },
  );
  return response.data;
}

