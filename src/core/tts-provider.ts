import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import type { VoiceGenerationConfig } from "./voice-generation-config.js";

export interface TtsSynthesisRequest { text: string; outputPath: string; config: VoiceGenerationConfig; }
export interface TtsSynthesisResult { packageVersion: string; sampleRateHz: number; }
export interface TtsProvider { readonly name: string; synthesize(request: TtsSynthesisRequest): Promise<TtsSynthesisResult>; }

export const KOKORO_PROTOCOL_PREFIX = "HARNESS_TTS_RESULT=";

function excerpt(value: string): string {
    return value.trim().slice(-1000);
}

export function parseKokoroProtocol(stdout: string, stderr = ""): Record<string, unknown> {
    const line = stdout.split(/\r?\n/u).map(value => value.trim()).filter(Boolean).reverse().find(value => value.startsWith(KOKORO_PROTOCOL_PREFIX));
    if (!line) throw new Error(`Kokoro bridge returned no valid protocol result${stdout || stderr ? ` (stdout/stderr: ${excerpt(stdout)} ${excerpt(stderr)})` : ""}`);
    const payload = line.slice(KOKORO_PROTOCOL_PREFIX.length);
    let parsed: unknown;
    try { parsed = JSON.parse(payload); } catch { throw new Error(`Kokoro bridge returned malformed protocol JSON (line: ${excerpt(line)})`); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Kokoro bridge protocol payload is not an object");
    const result = parsed as Record<string, unknown>;
    if (result.status !== "ok") throw new Error(`Kokoro bridge reported synthesis failure: ${String(result.status ?? "unknown")}`);
    return result;
}

export class KokoroTtsProvider implements TtsProvider {
    readonly name = "kokoro";
    async synthesize(request: TtsSynthesisRequest): Promise<TtsSynthesisResult> {
        const inputPath = path.join(path.dirname(request.outputPath), `.narration-${process.pid}-${Date.now()}.txt`);
        await fs.writeFile(inputPath, request.text, "utf8");
        try {
            const result = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
                const child = spawn(request.config.pythonPath, [request.config.bridgePath, "--text-file", inputPath, "--output", request.outputPath, "--voice", request.config.voice, "--lang-code", request.config.languageCode, "--speed", String(request.config.speed)], { stdio: ["ignore", "pipe", "pipe"], shell: false, windowsHide: true });
                let stdout = "", stderr = "";
                child.stdout.on("data", chunk => { if (stdout.length < 100_000) stdout += String(chunk).slice(0, 100_000 - stdout.length); });
                child.stderr.on("data", chunk => { if (stderr.length < 100_000) stderr += String(chunk).slice(0, 100_000 - stderr.length); });
                child.once("error", reject);
                child.once("close", code => code === 0 ? resolve({ stdout, stderr }) : reject(new Error(`Kokoro synthesis failed (${code}): ${excerpt(stderr)}`)));
            });
            const metadata = parseKokoroProtocol(result.stdout, result.stderr);
            return { packageVersion: String(metadata.packageVersion ?? "kokoro-unknown"), sampleRateHz: Number(metadata.sampleRateHz ?? request.config.expectedSampleRateHz) };
        } finally { await fs.rm(inputPath, { force: true }); }
    }
}
