import fs from "node:fs";
import { spawnSync } from "node:child_process";

export interface AudioProbe { durationSeconds: number; sampleRateHz: number; channels: number; codec: string; }

export function probeWavSync(filePath: string, expectedSampleRateHz = 24_000): AudioProbe {
    if (!fs.existsSync(filePath)) throw new Error(`Audio file is missing: ${filePath}`);
    const result = spawnSync("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", filePath], { encoding: "utf8", shell: false, windowsHide: true });
    if (result.error || result.status !== 0) throw new Error(`ffprobe failed: ${(result.stderr || result.error?.message || "unknown error").trim()}`);
    let parsed: any; try { parsed = JSON.parse(result.stdout); } catch { throw new Error("ffprobe returned invalid JSON"); }
    const stream = (parsed.streams ?? []).find((s: any) => s.codec_type === "audio");
    if (!stream) throw new Error("Audio file has no audio stream");
    const duration = Number(parsed.format?.duration ?? stream.duration);
    const sampleRate = Number(stream.sample_rate);
    const channels = Number(stream.channels);
    if (!Number.isFinite(duration) || duration <= 0) throw new Error("Audio duration is invalid");
    if (!Number.isInteger(sampleRate) || sampleRate <= 0) throw new Error("Audio sample rate is invalid");
    if (expectedSampleRateHz > 0 && sampleRate !== expectedSampleRateHz) throw new Error(`Unexpected audio sample rate: ${sampleRate}Hz (expected ${expectedSampleRateHz}Hz)`);
    if (!Number.isInteger(channels) || channels <= 0) throw new Error("Audio channel count is invalid");
    return { durationSeconds: duration, sampleRateHz: sampleRate, channels, codec: String(stream.codec_name ?? "unknown") };
}
