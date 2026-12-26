import { prisma } from "../../lib/prisma.js";
import { AppError } from "../../utils/appError.js";
import { decryptSecret } from "../../utils/secretBox.js";
import type { PbxClient } from "./pbx.types.js";
import { UcmClient } from "./ucm.client.js";
import { MockPbxClient } from "./mock.client.js";

const mock = new MockPbxClient();
const cache = new Map<string, { client: PbxClient; sig: string }>();

/** PBX_MODE=mock (الافتراضي) يشغّل السنترال الوهمي لكل الشركات. PBX_MODE=ucm للحقيقي. */
export async function getPbxClient(
  companyId: string,
): Promise<PbxClient> {
  if ((process.env.PBX_MODE || "mock") === "mock") {
    return mock;
  }

  const cfg = await prisma.pbxConfig.findUnique({
    where: { companyId },
  });

  if (!cfg || !cfg.enabled) {
    throw new AppError("PBX غير مُفعّل لهذه الشركة", 400);
  }

  const host = cfg.apiHost?.trim() || cfg.host.trim();
  const port = cfg.port;

  const sig = [
    host,
    port,
    cfg.apiUser,
    cfg.apiPasswordEnc,
    cfg.verifyTls,
  ].join(":");

  const hit = cache.get(companyId);

  if (hit && hit.sig === sig) {
    return hit.client;
  }

  const client = new UcmClient({
    host,
    port,
    user: cfg.apiUser,
    password: decryptSecret(cfg.apiPasswordEnc),
    verifyTls: cfg.verifyTls,
  });

  cache.set(companyId, {
    client,
    sig,
  });

  return client;
}