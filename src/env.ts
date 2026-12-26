import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const envSchema = z.object({
  /* APP */
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),
  PORT: z.string(),
  DATABASE_URL: z.string().url(),
  /* FRONT URLS */
  FLUTTER_URL: z.string(),
  FRONTEND_URL: z.string(),
  BACKEND_URL: z.string().trim().optional(),
  EMAIL_LOGO_URL: z.string().trim().optional(),
  ALLOWED_EMAIL_DOMAINS: z.string().trim().optional(),
  APP_DOWNLOAD_URL: z.string().trim().optional(),
  ANDROID_APP_URL: z.string().trim().optional(),
  IOS_APP_URL: z.string().trim().optional(),
  ALLOWED_ORIGINS: z.string().optional(),
  /* AUTH */
  // Comma-separated user IDs exempt from the one-session-per-platform limit (e.g. store review/demo accounts).
  SESSION_LIMIT_EXEMPT_USER_IDS: z.string().trim().optional(),
  JWT_SECRET: z.string(),
  JWT_EXPIRES_IN: z.string(),
  JWT_REFRESH_SECRET: z.string(),
  JWT_REFRESH_EXPIRES_IN: z.string(),
  /* MAILER */
  EMAIL_FROM: z.string(),
  HOSTINGER_EMAIL: z.string(),
  HOSTINGER_PASSWORD: z.string(),
  EMAIL_HOST: z.string(),
  EMAIL_PORT: z.string(),
  EMAIL_USERNAME: z.string(),
  EMAIL_PASSWORD: z.string(),
  /* WHATSAPP */
  WHATSAPP_TOKEN: z.string(),
  My_NUMBER: z.string(),
  VERIFY_TOKEN_WEBHOOK: z.string(),
  WHATS_APP_BUSINESS_NUMBER: z.string(),
  WHATS_APP_NUMBER_ID: z.string(),
  WHATS_APP_BUSINESS_ID: z.string(),
  META_APP_SECRET: z.string().trim().optional(),
  /* AWS (optional - falls back to Supabase Storage if not set) */
  AWS_ACCESS_KEY_ID: z.string().optional(),
  AWS_SECRET_ACCESS_KEY: z.string().optional(),
  AWS_REGION: z.string().optional(),
  AWS_BUCKET_NAME: z.string().optional(),
  /* SUPABASE */
  SUPABASE_URL: z.string().url(),
  SUPABASE_SERVICE_ROLE_KEY: z.string(),
  SUPABASE_BUCKET_NAME: z.string(),
  /* GOOGLE AI */
  GOOGLE_GENERATIVE_AI_API_KEY: z.string(),
  /* REDIS */
  REDIS_HOST: z.string().default("127.0.0.1"),
  REDIS_PORT: z.string().default("6379"),
  REDIS_USERNAME: z.string().default("default"),
  REDIS_PASSWORD: z.string().default(""),
  /* TIKTOK */
  TIKTOK_APP_ID: z.string().optional(),
  TIKTOK_APP_SECRET: z.string().optional(),
  TIKTOK_REDIRECT_URI: z.string().optional(),
  TIKTOK_ACCESS_TOKEN: z.string().optional(),
  TIKTOK_EVENTS_ACCESS_TOKEN: z.string().optional(),
  TIKTOK_PIXEL_ID: z.string().optional(),
  TIKTOK_TEST_EVENT_CODE: z.string().optional(),
  TIKTOK_ADVERTISER_ID: z.string().optional(),
  /* FACEBOOK */
  FACEBOOK_DATASET_ID: z.string().optional(),
  FACEBOOK_CAPI_ACCESS_TOKEN: z.string().optional(),
  FACEBOOK_TEST_EVENT_CODE: z.string().optional(),
  FACEBOOK_ADS_ACCESS_TOKEN: z.string().optional(),
  FACEBOOK_EVENT_NAME: z.string().default("LeadSubmitted"),
  FACEBOOK_PARTNER_AGENT: z.string().trim().optional(),
});

export default envSchema.parse(process.env);
