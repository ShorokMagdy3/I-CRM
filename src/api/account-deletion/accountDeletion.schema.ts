import { z } from "zod";

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((value) => value || undefined);

export const publicDeletionRequestSchema = z
  .object({
    email: z
      .string()
      .trim()
      .toLowerCase()
      .max(254)
      .optional()
      .transform((value) => value || undefined)
      .pipe(z.string().email().optional()),
    phone: optionalText(30),
    reason: optionalText(1000),
  })
  .refine((data) => Boolean(data.email || data.phone), {
    message: "Email or phone number is required",
    path: ["email"],
  });

export const confirmDeletionSchema = z.object({
  token: z.string().trim().regex(/^[a-f0-9]{64}$/, "Invalid token"),
});

export const listDeletionRequestsQuerySchema = z.object({
  status: z.enum(["PENDING_CONFIRMATION", "CONFIRMED", "COMPLETED", "REJECTED"]).optional(),
});

export const deletionRequestParamsSchema = z.object({
  id: z.string().uuid(),
});

export const inAppDeletionRequestSchema = z.object({
  reason: optionalText(1000),
});
