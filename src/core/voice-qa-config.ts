import path from "node:path";

export interface VoiceQaConfig {
    whisperCliPath: string;
    whisperModelPath: string;
    language: "en";
    threads: number;
    maxWer: number;
    minTokenRecall: number;
    requiredNumericFactRecall: number;
    requiredAcronymRecall: number;
    minSpeechRateWpm: number;
    maxSpeechRateWpm: number;
}

const DEFAULT_CLI = String.raw`C:\OddlyTechnicalAI\whisper-v1.9.2\Release\whisper-cli.exe`;
const DEFAULT_MODEL = String.raw`C:\OddlyTechnicalAI\models\whisper\ggml-base.en.bin`;

function numberEnv(env: NodeJS.ProcessEnv, key: string, fallback: number, valid: (value: number) => boolean): number {
    const value = Number(env[key] ?? fallback);
    return Number.isFinite(value) && valid(value) ? value : fallback;
}

export function loadVoiceQaConfig(env: NodeJS.ProcessEnv = process.env): VoiceQaConfig {
    return {
        whisperCliPath: env.WHISPER_CLI_PATH || DEFAULT_CLI,
        whisperModelPath: env.WHISPER_MODEL_PATH || DEFAULT_MODEL,
        language: "en",
        threads: Math.round(numberEnv(env, "WHISPER_THREADS", 4, value => value >= 1 && value <= 64)),
        maxWer: numberEnv(env, "VOICE_QA_MAX_WER", 0.15, value => value >= 0 && value <= 1),
        minTokenRecall: numberEnv(env, "VOICE_QA_MIN_TOKEN_RECALL", 0.90, value => value >= 0 && value <= 1),
        requiredNumericFactRecall: numberEnv(env, "VOICE_QA_NUMERIC_RECALL", 1, value => value >= 0 && value <= 1),
        requiredAcronymRecall: numberEnv(env, "VOICE_QA_ACRONYM_RECALL", 1, value => value >= 0 && value <= 1),
        minSpeechRateWpm: numberEnv(env, "VOICE_QA_MIN_WPM", 90, value => value > 0 && value <= 1000),
        maxSpeechRateWpm: numberEnv(env, "VOICE_QA_MAX_WPM", 240, value => value > 0 && value <= 1000),
    };
}

export const VOICE_TRANSCRIPT_KIND = "voice_transcript";
export const voiceQaSmokeOutputDirectory = () => path.resolve(process.cwd(), "data", "smoke", "whisper");
