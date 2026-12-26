import { z } from "zod";

export const ATTRIBUTION_CHANNELS = [
  "TIKTOK",
  "FACEBOOK",
  "INSTAGRAM",
  "SNAPCHAT",
  "GOOGLE",
  "WEBSITE",
  "WHATSAPP",
  "OTHER",
] as const;

export const MATCH_TYPES = ["CONTAINS", "STARTS_WITH", "EXACT", "REGEX"] as const;

export const idParamSchema = z.object({
  id: z.string().min(1, "المعرف مطلوب"),
});

export const companyQuerySchema = z.object({
  companyId: z.string().min(1).optional(),
});

export const createAttributionRuleSchema = z.object({
  companyId: z.string().min(1).optional(),
  name: z.string().trim().min(1, "اسم القاعدة مطلوب").max(120),
  channel: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .transform((v) => v.toUpperCase())
    .default("TIKTOK"),
  matchType: z.enum(MATCH_TYPES).default("CONTAINS"),
  matchPattern: z.string().trim().min(2, "نص المطابقة يجب أن يكون حرفين على الأقل").max(500),
  campaignId: z.string().trim().max(120).optional().nullable(),
  campaignName: z.string().trim().max(160).optional().nullable(),
  adId: z.string().trim().max(120).optional().nullable(),
  isActive: z.boolean().optional().default(true),
  priority: z.number().int().min(0).max(1000).optional().default(0),
});

export const updateAttributionRuleSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  channel: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .transform((v) => v.toUpperCase())
    .optional(),
  matchType: z.enum(MATCH_TYPES).optional(),
  matchPattern: z.string().trim().min(2).max(500).optional(),
  campaignId: z.string().trim().max(120).optional().nullable(),
  campaignName: z.string().trim().max(160).optional().nullable(),
  adId: z.string().trim().max(120).optional().nullable(),
  isActive: z.boolean().optional(),
  priority: z.number().int().min(0).max(1000).optional(),
});

export const createTrackingLinkSchema = z.object({
  companyId: z.string().min(1).optional(),
  name: z.string().trim().min(1, "اسم رابط التتبع مطلوب").max(120),
  slug: z
    .string()
    .trim()
    .min(3, "الـ slug يجب أن يكون 3 أحرف على الأقل")
    .max(60)
    .regex(/^[a-zA-Z0-9_-]+$/, "الـ slug يقبل أحرف إنجليزية وأرقام و - و _ فقط")
    .transform((v) => v.toLowerCase())
    .optional(),
  channel: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .transform((v) => v.toUpperCase())
    .default("TIKTOK"),
  campaignId: z.string().trim().max(120).optional().nullable(),
  campaignName: z.string().trim().max(160).optional().nullable(),
  adId: z.string().trim().max(120).optional().nullable(),
  prefilledMessage: z.string().trim().max(500).optional().nullable(),
  hideTrackingCode: z.boolean().optional().default(true),
  isActive: z.boolean().optional().default(true),
});

export const updateTrackingLinkSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  channel: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .transform((v) => v.toUpperCase())
    .optional(),
  campaignId: z.string().trim().max(120).optional().nullable(),
  campaignName: z.string().trim().max(160).optional().nullable(),
  adId: z.string().trim().max(120).optional().nullable(),
  prefilledMessage: z.string().trim().max(500).optional().nullable(),
  hideTrackingCode: z.boolean().optional(),
  isActive: z.boolean().optional(),
});
