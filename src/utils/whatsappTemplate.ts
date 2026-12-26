import { z } from "zod";
import { AppError } from "./appError.js";

/** Multipart requests send arrays as JSON strings, so accept both forms. */
const stringList = z.preprocess((value) => {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}, z.array(z.string().min(1)).nullish().transform((list) => list ?? []));

export const templateParamsShape = {
  /** Body values, in placeholder order (order of first appearance for named placeholders). */
  variables: stringList,
  headerVariable: z.string().min(1).optional(),
  /** Public link that Meta downloads for IMAGE / VIDEO / DOCUMENT headers. */
  headerMediaUrl: z.string().url().startsWith("https://", "رابط الوسائط يجب أن يبدأ بـ https").optional(),
  headerMediaFilename: z.string().min(1).max(240).optional(),
  /** One value per button that needs one (dynamic URL or copy code), in button order. */
  buttonVariables: stringList,
};
export const templateParamsSchema = z.object(templateParamsShape);
export type TemplateParams = z.infer<typeof templateParamsSchema>;

export interface TemplatePayload {
  name: string;
  language: string;
  components: any[];
}

const PLACEHOLDER = /\{\{\s*(\w+)\s*\}\}/g;
const MEDIA_FORMATS = ["IMAGE", "VIDEO", "DOCUMENT"];
const UNSUPPORTED_BUTTONS = ["MPM", "SPM"];

/** {{1}}, {{2}} -> ["1", "2"]; {{first_name}} -> ["first_name"]. */
function placeholders(text: unknown): string[] {
  const keys = [...new Set([...String(text ?? "").matchAll(PLACEHOLDER)].map((match) => match[1]!))];
  if (!keys.length || !keys.every((key) => /^\d+$/.test(key))) return keys;
  return Array.from({ length: Math.max(...keys.map(Number)) }, (_, index) => String(index + 1));
}

function textParameter(key: string, text: string) {
  return { type: "text", ...(/^\d+$/.test(key) ? {} : { parameter_name: key }), text };
}

function headerComponent(header: any, params: TemplateParams): any | null {
  const format = String(header.format ?? "TEXT").toUpperCase();
  if (format === "TEXT") {
    const [key] = placeholders(header.text);
    if (!key) return null;
    if (!params.headerVariable) throw new AppError("يجب إدخال قيمة متغير عنوان القالب", 400);
    return { type: "header", parameters: [textParameter(key, params.headerVariable)] };
  }
  if (!MEDIA_FORMATS.includes(format)) {
    throw new AppError(`نوع عنوان القالب غير مدعوم للإرسال: ${format}`, 400);
  }
  if (!params.headerMediaUrl) throw new AppError("يجب إدخال رابط الوسائط الخاص بعنوان القالب", 400);
  const type = format.toLowerCase();
  return {
    type: "header",
    parameters: [{
      type,
      [type]: {
        link: params.headerMediaUrl,
        ...(type === "document" && params.headerMediaFilename ? { filename: params.headerMediaFilename } : {}),
      },
    }],
  };
}

function buttonComponents(buttons: any[], params: TemplateParams): any[] {
  const result: any[] = [];
  let next = 0;
  buttons.forEach((button, index) => {
    const type = String(button.type ?? "").toUpperCase();
    if (UNSUPPORTED_BUTTONS.includes(type)) throw new AppError(`نوع زر القالب غير مدعوم للإرسال: ${type}`, 400);
    const [key] = type === "URL" ? placeholders(button.url) : [];
    if (!key && type !== "COPY_CODE") return;
    const value = params.buttonVariables[next++];
    if (value === undefined) return;
    result.push({
      type: "button",
      sub_type: type.toLowerCase(),
      index: String(index),
      parameters: [key ? textParameter(key, value) : { type: "coupon_code", coupon_code: value }],
    });
  });
  if (next !== params.buttonVariables.length) throw new AppError(`يجب إدخال ${next} متغير لأزرار القالب`, 400);
  return result;
}

/** Builds the Cloud API components for a stored template, or explains which value is missing. */
export function buildTemplateMessage(
  template: { name: string; language: string; components: unknown },
  params: TemplateParams,
): { payload: TemplatePayload; renderedText: string } {
  const parts: any[] = Array.isArray(template.components) ? template.components : [];
  const components: any[] = [];
  let renderedText = "";

  const bodyPart = parts.find((part) => part.type === "BODY");
  const bodyKeys = placeholders(bodyPart?.text);
  if (params.variables.length !== bodyKeys.length) {
    throw new AppError(`يجب إدخال ${bodyKeys.length} متغير للقالب`, 400);
  }

  for (const part of parts) {
    if (part.type === "HEADER") {
      const header = headerComponent(part, params);
      if (header) components.push(header);
    } else if (part.type === "BODY") {
      // Single pass, so a value that itself contains {{2}} is left alone.
      renderedText = String(part.text ?? "").replace(
        PLACEHOLDER,
        (_match, key: string) => params.variables[bodyKeys.indexOf(/^\d+$/.test(key) ? String(Number(key)) : key)] ?? "",
      );
      if (bodyKeys.length) {
        components.push({
          type: "body",
          parameters: bodyKeys.map((key, index) => textParameter(key, params.variables[index]!)),
        });
      }
    } else if (part.type === "BUTTONS") {
      components.push(...buttonComponents(part.buttons ?? [], params));
    } else if (part.type !== "FOOTER") {
      throw new AppError(`القالب يحتوي على مكون غير مدعوم للإرسال: ${part.type}`, 400);
    }
  }
  return { payload: { name: template.name, language: template.language, components }, renderedText };
}

const META_STATUS = {
  APPROVED: "APPROVED",
  REINSTATED: "APPROVED",
  PENDING: "PENDING",
  IN_APPEAL: "PENDING",
  REJECTED: "REJECTED",
  PAUSED: "PAUSED",
  DISABLED: "DISABLED",
  ARCHIVED: "DISABLED",
  DELETED: "DISABLED",
  PENDING_DELETION: "DISABLED",
  LIMIT_EXCEEDED: "DISABLED",
} as const;

/**
 * Maps a Meta status or webhook event to ours. Returns null for events that do not say what the
 * new status is: FLAGGED and LOCKED are warnings, UNARCHIVED restores an unnamed earlier status.
 */
export function mapMetaTemplateStatus(value: unknown) {
  return META_STATUS[String(value ?? "").toUpperCase() as keyof typeof META_STATUS] ?? null;
}
