import { z } from "zod";
import { prisma } from "../../lib/prisma.js";
import { AppError } from "../../utils/appError.js";
import { encryptSecret } from "../../utils/secretBox.js";
import { getPbxClient } from "../../services/pbx/index.js";

export const pbxConfigSchema = z.object({
    companyId: z.string().optional(),
    host: z.string().min(3),
    apiHost: z.string().trim().min(3).nullable().optional(),
    port: z.number().int().default(8089),
    apiUser: z.string().min(1),
    apiPassword: z.string().min(1).optional(),
    verifyTls: z.boolean().default(false),
    dialFormat: z.enum(["E164", "LOCAL_SA", "INTL_00"]).default("E164"),
    dialPrefix: z.string().default(""),
    enabled: z.boolean().default(false),
});

export async function getCompanyPbxConfig(companyId: string) {
    return prisma.pbxConfig.findUnique({
        where: { companyId },
        select: {
            host: true,
            apiHost: true,
            port: true,
            apiUser: true,
            verifyTls: true,
            dialFormat: true,
            dialPrefix: true,
            enabled: true,
            lastCdrSyncAt: true,
        },
    });
}

export async function upsertCompanyPbxConfig(companyId: string, body: unknown) {
    const b = pbxConfigSchema.parse(body);
    const { apiPassword, companyId: _c, apiHost, ...rest } = b;
    const existing = await prisma.pbxConfig.findUnique({ where: { companyId } });
    if (!existing && !apiPassword) {
        throw new AppError("كلمة مرور الـ API مطلوبة", 400);
    }
    const data = {
        ...rest,
        ...(apiHost !== undefined ? { apiHost: apiHost || null } : {}),
        ...(apiPassword ? { apiPasswordEnc: encryptSecret(apiPassword) } : {}),
    };
    await prisma.pbxConfig.upsert({
        where: { companyId },
        update: data,
        create: { ...data, apiPasswordEnc: data.apiPasswordEnc!, companyId },
    });
}

export async function testCompanyPbxConfig(companyId: string) {
    try {
        await (await getPbxClient(companyId)).ping();
    } catch (e: any) {
        throw new AppError(`فشل الاتصال: ${e.message}`, 502);
    }
}
