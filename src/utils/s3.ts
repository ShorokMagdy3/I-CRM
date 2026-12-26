import axios from "axios";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { createClient } from "@supabase/supabase-js";
import env from "../env.js";
import http from "http";
import https from "https";

// Which provider to use is decided once, at startup, based on which
// credentials are present in .env. AWS takes priority if fully configured;
// otherwise falls back to Supabase Storage.
const hasAwsConfig = !!(
  env.AWS_ACCESS_KEY_ID &&
  env.AWS_SECRET_ACCESS_KEY &&
  env.AWS_REGION &&
  env.AWS_BUCKET_NAME
);

const hasSupabaseConfig = !!(
  env.SUPABASE_URL &&
  env.SUPABASE_SERVICE_ROLE_KEY &&
  env.SUPABASE_BUCKET_NAME
);

if (!hasAwsConfig && !hasSupabaseConfig) {
  throw new Error(
    "No storage provider configured. Set either AWS_* or SUPABASE_* variables in .env",
  );
}

console.log(
  `[storage] Using ${hasAwsConfig ? "AWS S3" : "Supabase Storage"} as the media storage provider`,
);

export const s3 = hasAwsConfig
  ? new S3Client({
      region: env.AWS_REGION!,
      credentials: {
        accessKeyId: env.AWS_ACCESS_KEY_ID!,
        secretAccessKey: env.AWS_SECRET_ACCESS_KEY!,
      },
    })
  : null;

export const supabase = hasSupabaseConfig
  ? createClient(env.SUPABASE_URL!, env.SUPABASE_SERVICE_ROLE_KEY!)
  : null;

async function uploadToSupabase(buffer: Buffer, key: string, mimeType: string) {
  const { error } = await supabase!.storage
    .from(env.SUPABASE_BUCKET_NAME!)
    .upload(key, buffer, { contentType: mimeType, upsert: true });

  if (error) {
    throw new Error(`Supabase upload failed: ${error.message}`);
  }

  const { data } = supabase!.storage
    .from(env.SUPABASE_BUCKET_NAME!)
    .getPublicUrl(key);

  return data.publicUrl;
}

const sharedHttpAgent = new http.Agent({ keepAlive: true });
const sharedHttpsAgent = new https.Agent({ keepAlive: true });

// Downloads a file from a Meta-hosted media URL and re-uploads it to
// whichever storage provider is active, returning a public URL.
export async function metaUrlToS3(metaUrl: string, type: string, token?: string) {
  const authToken = token || env.WHATSAPP_TOKEN;
  const httpAgent = sharedHttpAgent;
  const httpsAgent = sharedHttpsAgent;

  if (hasAwsConfig) {
    const response = await axios.get(metaUrl, {
      responseType: "stream",
      timeout: 60_000, // large videos/documents need more than 15s
      headers: {
        Authorization: `Bearer ${authToken}`,
        Connection: "keep-alive",
      },
      httpAgent,
      httpsAgent,
    });

    const contentType =
      (response.headers["content-type"] as string | undefined) || "application/octet-stream";
    const cleanContentType = (contentType.split(";")[0] || "application/octet-stream").trim();
    const ext = cleanContentType.split("/")[1] || "bin";
    const key = `whatsapp/${type}/${Date.now()}-${Math.random()
      .toString(36)
      .slice(2)}.${ext}`;

    const upload = new Upload({
      client: s3!,
      queueSize: 4,
      partSize: 5 * 1024 * 1024,
      leavePartsOnError: false,
      params: {
        Bucket: env.AWS_BUCKET_NAME!,
        Key: key,
        Body: response.data,
        ContentType: cleanContentType,
      },
    });

    await upload.done();

    return `https://${env.AWS_BUCKET_NAME}.s3.${env.AWS_REGION}.amazonaws.com/${encodeURI(key)}`;
  }

  // Supabase path: buffer the whole file (media is capped at 20MB by multer anyway)
  const response = await axios.get(metaUrl, {
    responseType: "arraybuffer",
    timeout: 60_000, // large videos/documents need more than 15s
    headers: {
      Authorization: `Bearer ${authToken}`,
      Connection: "keep-alive",
    },
    httpAgent,
    httpsAgent,
  });

  const contentType =
    (response.headers["content-type"] as string | undefined) || "application/octet-stream";
  const cleanContentType = (contentType.split(";")[0] || "application/octet-stream").trim();
  const ext = cleanContentType.split("/")[1] || "bin";
  const key = `whatsapp/${type}/${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`;

  return uploadToSupabase(Buffer.from(response.data), key, cleanContentType);
}

// Uploads a buffer (already in memory, e.g. from a Multer upload) to
// whichever storage provider is active, and returns a public URL.
export async function uploadToS3(
  buffer: Buffer,
  fileName: string,
  mimeType: string,
) {
  const safeFileName = fileName.trim().replace(/\s+/g, "_");
  const cleanMime = (mimeType.split(";")[0] || mimeType).trim();
  const key = `whatsapp/uploads/${cleanMime}/${Date.now()}-${safeFileName}`;

  if (hasAwsConfig) {
    await s3!.send(
      new PutObjectCommand({
        Bucket: env.AWS_BUCKET_NAME!,
        Key: key,
        Body: buffer,
        ContentType: cleanMime,
        // SVG can carry scripts: force download when opened directly; <img> still renders it
        ...(cleanMime === "image/svg+xml" ? { ContentDisposition: "attachment" } : {}),
      }),
    );

    return `https://${env.AWS_BUCKET_NAME}.s3.${env.AWS_REGION}.amazonaws.com/${encodeURI(key)}`;
  }

  return uploadToSupabase(buffer, key, cleanMime);
}
