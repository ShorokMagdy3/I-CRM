import crypto from "node:crypto";

function key(): Buffer {
    const hex = process.env.CALLS_ENC_KEY || "";
    if (hex.length !== 64) throw new Error("CALLS_ENC_KEY must be 64 hex chars");
    return Buffer.from(hex, "hex");
}

export function encryptSecret(plain: string): string {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv("aes-256-gcm", key(), iv);
    const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return [iv, c.getAuthTag(), enc].map((b) => b.toString("base64")).join(".");
}

export function decryptSecret(blob: string): string {
    const parts = blob.split(".");
    if (parts.length !== 3) throw new Error("Invalid encrypted secret format");
    const [iv, tag, enc] = parts.map((s) => Buffer.from(s, "base64"));
    if (!iv || !tag || !enc) throw new Error("Invalid encrypted secret format");
    const d = crypto.createDecipheriv("aes-256-gcm", key(), iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(enc), d.final()]).toString("utf8");
}
