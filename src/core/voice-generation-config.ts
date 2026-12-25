import path from "node:path";

export const VOICE_ARTIFACT_KIND = "narration_audio";
export const DEFAULT_KOKORO_PYTHON_PATH = String.raw`C:\OddlyTechnicalAI\venvs\kokoro\Scripts\python.exe`;

export interface VoiceGenerationConfig {
    provider: "kokoro";
    pythonPath: string;
    voice: string;
    languageCode: string;
    speed: number;
    expectedSampleRateHz: number;
    format: "wav";
    bridgePath: string;
}

export function loadVoiceGenerationConfig(env: NodeJS.ProcessEnv = process.env): VoiceGenerationConfig {
    const parsedSpeed = Number(env.KOKORO_SPEED ?? "1.0");
    const speed = Number.isFinite(parsedSpeed) && parsedSpeed > 0 && parsedSpeed <= 4 ? parsedSpeed : 1;
    return {
        provider: "kokoro",
        pythonPath: env.KOKORO_PYTHON_PATH || DEFAULT_KOKORO_PYTHON_PATH,
        voice: env.KOKORO_VOICE || "af_heart",
        languageCode: env.KOKORO_LANG_CODE || "a",
        speed,
        expectedSampleRateHz: 24_000,
        format: "wav",
        bridgePath: path.resolve(process.cwd(), "scripts", "kokoro_tts.py"),
    };
}
