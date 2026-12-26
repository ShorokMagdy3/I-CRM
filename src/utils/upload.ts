import path from "path";
import multer from "multer";
import { AppError } from "./appError.js";

const ALLOWED_MIME_TYPES = new Set([
  // Images (SVG is stored with Content-Disposition: attachment to limit Stored XSS)
  "image/svg+xml",
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/gif",
  // Videos
  "video/mp4",
  "video/quicktime",
  "video/webm",
  "video/3gpp",
  // Audio / Voice notes
  "audio/ogg",
  "audio/mpeg",
  "audio/mp3",
  "audio/mp4",
  "audio/webm",
  "audio/wav",
  "audio/x-wav",
  "audio/aac",
  "audio/amr",
  "audio/opus",
  "audio/x-m4a",
  // Documents & Archives
  "application/pdf",
  "text/plain",
  "text/csv",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/zip",
  "application/x-zip-compressed",
  "application/vnd.rar",
  "application/x-rar-compressed",
  "application/octet-stream",
]);

const BLOCKED_EXTENSIONS = new Set([
  ".html",
  ".htm",
  ".xhtml",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".jsx",
  ".tsx",
  ".exe",
  ".dll",
  ".bat",
  ".cmd",
  ".sh",
  ".ps1",
  ".vbs",
  ".php",
  ".phtml",
  ".jsp",
  ".asp",
  ".aspx",
  ".msi",
  ".jar",
]);

const storage = multer.memoryStorage();

export const upload = multer({
  storage,
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    const baseMime = (file.mimetype || "").split(";")[0]?.trim().toLowerCase() || "";

    if (ext && BLOCKED_EXTENSIONS.has(ext)) {
      return cb(new AppError("نوع الملف غير مسموح به لأسباب أمنية", 400));
    }
    if (!ALLOWED_MIME_TYPES.has(baseMime)) {
      return cb(new AppError(`نوع الملف غير مدعوم (${baseMime || "unknown"})`, 400));
    }
    return cb(null, true);
  },
});
