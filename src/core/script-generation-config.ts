export const SCRIPT_GENERATION_CONFIG={
    maxAttempts:3,
    minShortWords:20,
    maxShortWords:180,
    // Shorts duration policy is authoritative for prompts, validation, repair,
    // and persisted diagnostics. The preferred interval is advisory only.
    narrationWordsPerMinute:150,
    shortDurationSeconds:27,
    hookCandidateCount:4,
    hookShortlistCount:2,
    scriptCandidateCount:2,
    minimumEligibleHooks:2,
    minimumGroundedScripts:2,
    minimumHookEditorialScore:60,
    minimumScriptQualityScore:65,
    minimumFinalEditorialScore:65,
    minimumShortDurationSeconds:15,
    preferredShortDurationMinSeconds:20,
    preferredShortDurationMaxSeconds:35,
    maximumShortDurationSeconds:45,
    maxDeterministicEditorialRepairDeficitSeconds:10,
    maxGroundedRestatements:2,
    maxHookRounds:3,
    maxScriptDraftAttempts:6,
    hookScoreWeights:{immediate_attention:25,curiosity_gap:20,clarity:20,payoff_alignment:15,spoken_naturalness:10,brevity_efficiency:10},
    qualityScoreWeights:{retention_progression:25,information_density:20,clarity:15,pacing:15,payoff_strength:15,spoken_naturalness:10},
    closeScoreBand:3,
} as const;

/** Keep legacy long-form timing separate from the approved Shorts policy. */
export function getScriptDurationPolicy(contentType: string) {
    if (contentType === "short") {
        return {
            format: "short" as const,
            minimumSeconds: SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds,
            preferredMinimumSeconds: SCRIPT_GENERATION_CONFIG.preferredShortDurationMinSeconds,
            preferredMaximumSeconds: SCRIPT_GENERATION_CONFIG.preferredShortDurationMaxSeconds,
            maximumSeconds: SCRIPT_GENERATION_CONFIG.maximumShortDurationSeconds,
            targetSeconds: SCRIPT_GENERATION_CONFIG.shortDurationSeconds,
            narrationWordsPerMinute: SCRIPT_GENERATION_CONFIG.narrationWordsPerMinute,
            preferredIsEligibilityGate: false as const,
        };
    }
    // Existing long_form output targets 120 seconds and historically used the
    // shared 25–60 second eligibility bounds. Preserve that contract; do not
    // apply the new Shorts range or preference to long-form jobs.
    return {
        format: "long_form" as const,
        minimumSeconds: 25,
        preferredMinimumSeconds: null,
        preferredMaximumSeconds: null,
        maximumSeconds: 60,
        targetSeconds: 120,
        narrationWordsPerMinute: SCRIPT_GENERATION_CONFIG.narrationWordsPerMinute,
        preferredIsEligibilityGate: false as const,
    };
}

export function getScriptDurationConfig(contentType: string) {
    const policy = getScriptDurationPolicy(contentType);
    return {
        ...SCRIPT_GENERATION_CONFIG,
        minimumShortDurationSeconds: policy.minimumSeconds,
        maximumShortDurationSeconds: policy.maximumSeconds,
        shortDurationSeconds: policy.targetSeconds,
    };
}

/** Preserve the production estimator's nearest-whole-second rounding. */
export function estimateShortDurationSeconds(wordCount: number): number {
    return Math.round((wordCount / SCRIPT_GENERATION_CONFIG.narrationWordsPerMinute) * 60);
}

export function shortDurationPromptGuidance(): string {
    const c = SCRIPT_GENERATION_CONFIG;
    return `Acceptable narration duration: ${c.minimumShortDurationSeconds}-${c.maximumShortDurationSeconds} seconds. Prefer ${c.preferredShortDurationMinSeconds}-${c.preferredShortDurationMaxSeconds} seconds when the evidence and explanation naturally support it; this preference is not an eligibility gate. Estimate at ${c.narrationWordsPerMinute} words per minute. Do not repeat facts, add filler, or slow narration to reach the preferred range.`;
}
