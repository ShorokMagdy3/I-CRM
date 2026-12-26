import { PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { Readable } from "node:stream";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner"; // npm i @aws-sdk/s3-request-presigner
import { s3 } from "../../utils/s3.js";
import env from "../../env.js";

// التسجيلات خاصة: بنرفعها على S3 من غير أي رابط عام، ونسمعها بلينك مؤقت.
// (uploadToS3 الحالي بيرجّع رابط عام، فمش مناسب لتسجيلات العملاء.)
function client() {
  if (!s3 || !env.AWS_BUCKET_NAME) throw new Error("تسجيلات المكالمات تحتاج إعدادات AWS S3 (مش Supabase)");
  return s3;
}

export function recordingKey(companyId: string, callId: string, ext: string) {
  const d = new Date();
  return `calls/${companyId}/${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${callId}.${ext}`;
}

export async function uploadRecording(key: string, data: Buffer, mime: string) {
  await client().send(new PutObjectCommand({
    Bucket: env.AWS_BUCKET_NAME!, Key: key, Body: data, ContentType: mime, ServerSideEncryption: "AES256",
  }));
}

export async function recordingUrl(key: string, seconds = 300) {
  return getSignedUrl(client(), new GetObjectCommand({ Bucket: env.AWS_BUCKET_NAME!, Key: key }), { expiresIn: seconds });
}

// نفس التسجيل بس متدفق من السيرفر بدل لينك S3 مؤقت، عشان الفرونت يشغّله
// من غير CORS، ويدعم Range (seek) في المتصفح.
export async function getRecordingStream(key: string, range?: string) {
  const res = await client().send(new GetObjectCommand({
    Bucket: env.AWS_BUCKET_NAME!, Key: key, ...(range ? { Range: range } : {}),
  }));
  return {
    body: res.Body as Readable,
    contentType: res.ContentType ?? "audio/wav",
    acceptRanges: res.AcceptRanges ?? "bytes",
    contentRange: res.ContentRange,
    contentLength: res.ContentLength,
  };
}
