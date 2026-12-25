import crypto from "node:crypto";

export function canonicalizeJson(value: unknown): string {
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(canonicalizeJson).join(",")}]`;
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${canonicalizeJson(object[key])}`).join(",")}}`;
}

export function canonicalJsonBytes(value: unknown): Buffer { return Buffer.from(canonicalizeJson(value), "utf8"); }
export function sha256(value: Buffer | string): string { return crypto.createHash("sha256").update(value).digest("hex"); }
