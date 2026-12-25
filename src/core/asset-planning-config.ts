export interface AssetPlanningConfig {
    maxScenes: number;
    maxLlmRequests: number;
    timingToleranceSeconds: number;
    fps: 30;
    width: 1080;
    height: 1920;
}

export const ASSET_PLANNING_LLM_REQUEST_LIMIT = 16;
export const ASSET_PLANNING_LLM_REQUEST_LIMIT_ENV = "ASSET_PLANNING_MAX_LLM_REQUESTS";

function positiveInteger(value: string | undefined, fallback: number): number {
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function boundedPositiveInteger(value: string | undefined, fallback: number, maximum: number, key: string): number {
    if (value === undefined) return fallback;
    if (!/^\d+$/u.test(value)) throw new Error(`${key}_must_be_a_positive_integer`);
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`${key}_must_be_a_positive_integer`);
    if (parsed > maximum) throw new Error(`${key}_exceeds_maximum_${maximum}`);
    return parsed;
}

export function loadAssetPlanningConfig(env: NodeJS.ProcessEnv = process.env): AssetPlanningConfig {
    return {
        maxScenes: Math.min(12, positiveInteger(env.ASSET_PLANNING_MAX_SCENES, 12)),
        maxLlmRequests: boundedPositiveInteger(env[ASSET_PLANNING_LLM_REQUEST_LIMIT_ENV], ASSET_PLANNING_LLM_REQUEST_LIMIT,
            ASSET_PLANNING_LLM_REQUEST_LIMIT, ASSET_PLANNING_LLM_REQUEST_LIMIT_ENV),
        timingToleranceSeconds: 0.01, fps: 30, width: 1080, height: 1920,
    };
}
