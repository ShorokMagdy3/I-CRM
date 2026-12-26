import z from "zod"


export const qrRedeemSchema = z.object({
  code: z.string().trim().min(1).max(512),
  deviceId: z.string().trim().min(1).max(255).optional(),
  platform: z.string().trim().min(1).max(32).optional(),
})


export const sessionParamsSchema = z.object({
  id: z.string().trim().min(1),
})

export const qrApproveSchema = z.object({
  code: z.string().trim().min(1).max(512),
})


export const qrCodeParamsSchema = z.object({
  code: z.string().trim().min(1).max(512),
})

export const sessionTeamQuerySchema = z.object({
  companyId: z.string().trim().min(1).max(64).optional(),
})
