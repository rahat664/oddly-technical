import type Database from "better-sqlite3";
import { z } from "zod";
import { requestStructuredJson } from "../providers/llm/client.js";
import { getJobById } from "../db/jobs.js";
import { advancePipelineStage, assertAssetPlanningOutput, assertScriptGenerationOutput, assertVoiceGenerationOutput } from "../db/stages.js";
import { saveRunningStageOutput } from "../db/stage-output.js";
import { appendResearchEvent } from "../db/research-audit.js";
import { assertVoiceQaOutputForStage } from "./run-voice-qa-stage.js";
import { assertOperatorLlmAdmissionContext } from "./operator-llm-admission-context.js";
import { ASSET_PLANNING_DRAFT_TRANSPORT_SCHEMA, AssetPlanningDraftSchema, AssetPlanningOutputSchema, type AssetPlanningOutput } from "./asset-planning-output.js";
import { assembleAssetPlanningOutput, AssetPlanningError, assertCanonicalFullNarration, ASSET_OVERLAY_MAX_WORDS, finalizeAssetPlan, getPlannableScriptSections, type CanonicalScriptSection, type FinalizedAssetPlanCore } from "./asset-planning.js";

type StageRow = { id: string; rowid: number; output_json: string | null };
export interface AssetPlanningDependencies { generate?: (input: AssetPlanningPromptInput) => Promise<unknown>; }
export interface AssetPlanningPromptInput { topic: string; visualPotential: string | null; premise: string | null; topicArea: string | null; editorialFormat: string | null; viewerValue: string | null; durationSeconds: number; narration: string; sections: CanonicalScriptSection[]; correctionFeedback?: string | null; }
export interface AssetPlanningGenerationResult { core: FinalizedAssetPlanCore; generationAttempts: number; rejectedAttemptReasons: string[]; }
export type AssetPlanningStageResult = { status: "completed"; output: AssetPlanningOutput; job: ReturnType<typeof getJobById> } | { status: "failed"; error: string; job: ReturnType<typeof getJobById> };

const DraftSchema = AssetPlanningDraftSchema;
export const ASSET_PLANNING_SYSTEM_PROMPT = `You create only the creative scene decisions for a visual plan. Return scenes only. Use exact supplied section IDs. Do not return narration text, timings, bindings, video metadata, scene IDs, or creativeContext. Narration is immutable and is the only factual source. Do not rewrite narration, add facts, numbers, mechanisms, outcomes, or claims. visualPotential is creative guidance, not evidence. Prefer original motion graphics, diagrams, typography, and generic technical visuals. Never plan private dashboards, credentials, proprietary tools, unreleased interfaces, or copyrighted characters. Use an empty string for acquisition.query when it is not applicable. Every onScreenText entry MUST contain ${ASSET_OVERLAY_MAX_WORDS} words or fewer. Overlays are concise visual labels, not subtitles; do not copy narration sentences into them. Use only wording supported by the scene's bound narration, and use an empty onScreenText array when no concise evidence-safe label fits. Set visual.motion to exactly one supported policy: none, fade_in, or slide_in. Do not use descriptive prose or invent other motion values. Acquisition strategy is derived by the application from visual.type; do not return it. Return only schema-compatible JSON.`;

function creativeCorrection(reason: string): string {
    const overlay = /^Scene (scene-\d+) on-screen text is too long$/u.exec(reason);
    if (overlay) {
        return `${overlay[1]} exceeded the existing ${ASSET_OVERLAY_MAX_WORDS}-word visual-overlay limit. In the replacement draft, change only that scene's onScreenText: use one concise mobile-readable display label of at most ${ASSET_OVERLAY_MAX_WORDS} words, directly supported by its bound narration, or use an empty array if no such label fits. Preserve all sectionIds, narration meaning, numbers, visual decisions, acquisition decisions, and all other scenes. Do not copy a narration sentence into the overlay, truncate or rewrite narration, remove evidence, or invent factual wording.`;
    }
    return `Correct the previous draft: ${reason}. Return a complete replacement draft while preserving immutable narration, section ownership, evidence scope, and all unrelated scene decisions.`;
}

async function defaultGenerate(input: AssetPlanningPromptInput): Promise<unknown> {
    // The supported production inference path is Operator execution, where each
    // POST is admitted to a durable job/stage/execution-bound ledger first.
    // The direct CLI remains usable for deterministic injected generators, but
    // cannot reach the model transport without that execution context.
    assertOperatorLlmAdmissionContext();
    const response = await requestStructuredJson({
        system: ASSET_PLANNING_SYSTEM_PROMPT,
        user: JSON.stringify({
            task: "Plan scenes for asset acquisition; do not acquire or render assets.",
            format: "short vertical 9:16, 1080x1920, 30fps",
            durationSeconds: input.durationSeconds,
            topic: input.topic,
            visualPotential: input.visualPotential,
            premise: input.premise,
            topicArea: input.topicArea,
            editorialFormat: input.editorialFormat,
            viewerValue: input.viewerValue,
            immutableNarration: input.narration,
            immutableSections: input.sections,
            requirements: ["cover every section", "use exact section IDs", "do not return narration text", "do not return timings", `keep each overlay at ${ASSET_OVERLAY_MAX_WORDS} words or fewer`, "overlays are concise display labels, not duplicate subtitles", "ground every number in bound narration", "return acquisition query and fallbackStrategy only"],
            correctionFeedback: input.correctionFeedback ?? null,
        }),
        schema: ASSET_PLANNING_DRAFT_TRANSPORT_SCHEMA,
        maxTokens: 2200,
    }, DraftSchema);
    return response.data;
}

export async function generateAndFinalizeAssetPlan(input: AssetPlanningPromptInput, generate: (input: AssetPlanningPromptInput) => Promise<unknown> = defaultGenerate, maxAttempts = 3): Promise<AssetPlanningGenerationResult> {
    const rejectedAttemptReasons: string[] = [];
    let correctionFeedback: string | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const draft = await generate({ ...input, correctionFeedback });
        try {
            return { core: finalizeAssetPlan(draft, input.sections, input.durationSeconds), generationAttempts: attempt, rejectedAttemptReasons };
        } catch (error) {
            if (!(error instanceof AssetPlanningError) || !error.retryable) throw error;
            const reason = error.message;
            rejectedAttemptReasons.push(reason);
            if (attempt === maxAttempts) throw error;
            correctionFeedback = creativeCorrection(reason);
        }
    }
    throw new Error("Asset planning generation attempts exhausted");
}

function parseVisualContext(sourceKind: string, sourceRef: string | null): { visualPotential: string | null; premise: string | null; topicArea: string | null; editorialFormat: string | null; viewerValue: string | null } {
    if (sourceKind !== "local_llm_ideation" || !sourceRef) return { visualPotential: null, premise: null, topicArea: null, editorialFormat: null, viewerValue: null };
    try {
        const parsed = JSON.parse(sourceRef) as Record<string, unknown>;
        const text = (key: string) => typeof parsed[key] === "string" ? parsed[key] as string : null;
        return { visualPotential: text("visualPotential"), premise: text("premise"), topicArea: text("topicArea"), editorialFormat: text("editorialFormat"), viewerValue: text("viewerValue") };
    } catch { return { visualPotential: null, premise: null, topicArea: null, editorialFormat: null, viewerValue: null }; }
}

function lineage(db: Database.Database, jobId: string, stage: StageRow): { voiceQa: StageRow; voiceGenerationStageRunId: string; voiceOutput: ReturnType<typeof assertVoiceGenerationOutput>; scriptStage: StageRow; scriptOutput: ReturnType<typeof assertScriptGenerationOutput> } {
    const voiceQa = db.prepare("SELECT id,rowid,output_json FROM stage_runs WHERE job_id=? AND stage='voice_qa' AND status='completed' AND rowid<? ORDER BY rowid DESC LIMIT 1").get(jobId, stage.rowid) as StageRow | undefined;
    if (!voiceQa) throw new Error("Completed voice_qa stage run is missing");
    const qaOutput = assertVoiceQaOutputForStage(db, jobId, voiceQa);
    const voiceStage = db.prepare("SELECT id,rowid,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='voice_generation' AND status='completed'").get(qaOutput.bindings.voiceGenerationStageRunId, jobId) as StageRow | undefined;
    if (!voiceStage) throw new Error("Voice QA voice_generation lineage is missing");
    const voiceOutput = assertVoiceGenerationOutput(db, jobId, voiceStage, voiceStage.output_json ? JSON.parse(voiceStage.output_json) : undefined);
    const scriptStage = db.prepare("SELECT id,rowid,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='script_generation' AND status='completed'").get(voiceOutput.bindings.scriptGenerationStageRunId, jobId) as StageRow | undefined;
    if (!scriptStage) throw new Error("Voice generation script_generation lineage is missing");
    const scriptOutput = assertScriptGenerationOutput(db, jobId, scriptStage.output_json, scriptStage.id);
    return { voiceQa, voiceGenerationStageRunId: voiceStage.id, voiceOutput, scriptStage, scriptOutput };
}

export async function runAssetPlanningStage(db: Database.Database, jobId: string, deps: AssetPlanningDependencies = {}): Promise<AssetPlanningStageResult> {
    const job = getJobById(db, jobId);
    if (!job || job.status !== "running" || job.current_stage !== "asset_planning") throw new Error("Job must be running at asset_planning");
    const runs = db.prepare("SELECT id,rowid,output_json FROM stage_runs WHERE job_id=? AND stage='asset_planning' AND status='running' ORDER BY rowid DESC").all(jobId) as StageRow[];
    if (runs.length !== 1) throw new Error(runs.length ? "Multiple active asset_planning stage runs" : "No active asset_planning stage run");
    const stage = runs[0]!;
    try {
        const upstream = lineage(db, jobId, stage);
        const allSections: CanonicalScriptSection[] = [upstream.scriptOutput.content.hook, ...upstream.scriptOutput.content.body, upstream.scriptOutput.content.closing].map((section) => ({ id: section.id, text: section.text }));
        assertCanonicalFullNarration(upstream.scriptOutput.content.fullNarration, allSections);
        const sections = getPlannableScriptSections(allSections);
        const candidate = db.prepare("SELECT id,topic,source_kind,source_ref FROM topic_candidates WHERE job_id=? ORDER BY rowid ASC LIMIT 1").get(jobId) as { id: string; topic: string; source_kind: string; source_ref: string | null } | undefined;
        const topic = candidate?.topic ?? job.topic;
        const context = parseVisualContext(candidate?.source_kind ?? "manual", candidate?.source_ref ?? null);
        if (stage.output_json) {
            const output = AssetPlanningOutputSchema.parse(JSON.parse(stage.output_json));
            assertAssetPlanningOutput(db, jobId, stage);
            const advanced = advancePipelineStage(db, jobId);
            return { status: "completed", output, job: advanced };
        }
        if (!deps.generate) assertOperatorLlmAdmissionContext({ jobId, stageRunId: stage.id });
        const generated = await generateAndFinalizeAssetPlan({ topic, ...context, durationSeconds: upstream.voiceOutput.audio.durationSeconds, narration: upstream.scriptOutput.content.fullNarration, sections }, deps.generate ?? defaultGenerate);
        const finalized = generated.core;
        const output = assembleAssetPlanningOutput({ core: finalized, bindings: { voiceQaStageRunId: upstream.voiceQa.id, voiceGenerationStageRunId: upstream.voiceGenerationStageRunId, scriptGenerationStageRunId: upstream.scriptStage.id, topicCandidateId: candidate?.id ?? null }, creativeContext: { topic, visualPotential: context.visualPotential } });
        saveRunningStageOutput(db, jobId, "asset_planning", output);
        appendResearchEvent(db, jobId, "asset_planning_completed", { assetPlanningStageRunId: stage.id, voiceQaStageRunId: upstream.voiceQa.id, scriptGenerationStageRunId: upstream.scriptStage.id, topicCandidateId: candidate?.id ?? null, durationSeconds: output.video.durationSeconds, sceneCount: output.scenes.length, generationAttempts: generated.generationAttempts, rejectedAttemptReasons: generated.rejectedAttemptReasons });
        const advanced = advancePipelineStage(db, jobId);
        return { status: "completed", output, job: advanced };
    } catch (error) {
        return { status: "failed", error: error instanceof Error ? error.message : String(error), job: getJobById(db, jobId) };
    }
}

export { defaultGenerate as generateAssetPlanningDraft, parseVisualContext };
