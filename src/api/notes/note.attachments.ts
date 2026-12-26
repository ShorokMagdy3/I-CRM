import crypto from "crypto";
import path from "path";
import type { NextFunction, Request, Response } from "express";
import { AppError } from "../../utils/appError.js";
import { convertVoiceBuffer } from "../../utils/convertFile.js";
import { uploadToS3 } from "../../utils/s3.js";
import { upload } from "../../utils/upload.js";

export const MAX_NOTE_FILES = 10;

/**
 * Parses multipart uploads in the "files" field (same field name as the chat).
 * JSON requests pass through untouched.
 */
export function uploadNoteFiles(req: Request, res: Response, next: NextFunction) {
  upload.array("files", MAX_NOTE_FILES)(req, res, (err: any) => {
    if (!err) return next();
    if (err.name !== "MulterError") return next(err);
    if (err.code === "LIMIT_FILE_SIZE") {
      return next(new AppError("حجم الملف أكبر من الحد المسموح (20 ميجابايت)", 400));
    }
    if (err.code === "LIMIT_UNEXPECTED_FILE") {
      return next(
        new AppError(`يجب إرسال الملفات في الحقل files وبحد أقصى ${MAX_NOTE_FILES} ملفات`, 400),
      );
    }
    return next(new AppError("تعذر قراءة الملفات المرفقة", 400));
  });
}

export function getNoteFiles(req: Request): Express.Multer.File[] {
  return Array.isArray(req.files) ? req.files : [];
}

// Multer decodes file names as latin1, which garbles Arabic names.
function decodeFileName(name: string): string {
  if (/[^\u0000-\u00ff]/.test(name)) return name;
  const decoded = Buffer.from(name, "latin1").toString("utf8");
  return decoded.includes("\ufffd") ? name : decoded;
}

function attachmentType(mimeType: string) {
  if (mimeType.startsWith("image/")) return "IMAGE" as const;
  if (mimeType.startsWith("video/")) return "VIDEO" as const;
  if (mimeType.startsWith("audio/")) return "AUDIO" as const;
  return "DOCUMENT" as const;
}

async function storeFile(file: Express.Multer.File, position: number) {
  let buffer = file.buffer;
  let mimeType = (file.mimetype.split(";")[0] || file.mimetype).trim().toLowerCase();
  let fileName = decodeFileName(file.originalname);
  const type = attachmentType(mimeType);

  if (type === "AUDIO") {
    // Same OGG/Opus conversion as chat voice notes
    try {
      buffer = await convertVoiceBuffer(file.buffer);
    } catch (err) {
      console.error("[notes] voice conversion failed:", err);
      throw new AppError("ملف صوت غير صالح", 400);
    }
    mimeType = "audio/ogg";
    fileName = `${fileName.replace(/\.[^.]+$/, "") || "voice"}.ogg`;
  }

  // Storage key is random and ASCII-only: Supabase rejects Arabic keys, and the
  // URL of a private note should not be guessable. The real name is kept in the DB.
  const ext = path.extname(fileName).toLowerCase();
  const key = `note-${crypto.randomUUID()}${/^\.[a-z0-9]{1,10}$/.test(ext) ? ext : ""}`;
  const url = await uploadToS3(buffer, key, mimeType);

  return { type, url, fileName, mimeType, size: buffer.length, position };
}

export function storeNoteFiles(files: Express.Multer.File[]) {
  return Promise.all(files.map(storeFile));
}
