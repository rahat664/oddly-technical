import { randomUUID } from "node:crypto";
import { shouldSuppressPipelineAdvance } from "../core/stage-execution-context.js";

import type Database from "better-sqlite3";

import {
    INITIAL_PIPELINE_STAGE,
    PipelineStageSchema,
    getNextStage,
    isApprovalStage,
    type PipelineStage,
} from "../core/pipeline-stage.js";

import {
    assertJobTransition,
} from "../core/job-state.js";

import {
    TopicEvaluationSchema,
} from "../core/topic-evaluation.js";
import { ResearchStageOutputSchema, type ResearchStageOutput } from "../core/research-stage-output.js";
import { ResearchValidationOutputSchema, type ResearchValidationOutput } from "../core/research-validation-output.js";
import { AnyScriptGenerationOutputSchema, ScriptGenerationOutputSchema, ScriptGenerationOutputV2Schema, type ScriptGenerationOutput } from "../core/script-generation-output.js";
import { assertNarrativeSpineMatchesValidation } from "../core/script-narrative-spine.js";
import { SCRIPT_GENERATION_CONFIG } from "../core/script-generation-config.js";
import { VoiceGenerationOutputSchema, type VoiceGenerationOutput } from "../core/voice-generation-output.js";
import { resolveArtifactStoragePath } from "../core/artifact-storage.js";
import { VOICE_ARTIFACT_KIND } from "../core/voice-generation-config.js";
import { probeWavSync } from "../core/audio-validation.js";
import { assertVoiceQaOutputForStage } from "../core/run-voice-qa-stage.js";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { AssetPlanningOutputSchema } from "../core/asset-planning-output.js";
import { assertAssetAcquisitionOutput } from "../core/run-asset-acquisition-stage.js";
import { assertRenderOutput } from "../core/run-render-stage.js";
import { assertRenderQaOutput } from "../core/run-render-qa-stage.js";
import { RenderQaOutputSchema } from "../core/render-qa-output.js";
import { assertCanonicalFullNarration, validateAssetPlan, type CanonicalScriptSection } from "../core/asset-planning.js";
import { validateManualScriptContentSafety } from "../core/script-content-safety.js";

import { appendResearchEvent } from "./research-audit.js";
import { assertActiveOperator, type OperatorPrincipal } from "../operator/api/auth.js";
import { failVerificationRun } from "./research-verification-v9.js";
import { loadVerificationRuntimePolicy } from "../core/research-policy.js";
import { getAutonomousEditorialDecision, isAutonomousEditorialStageActivated } from "./autonomous-editorial-schema.js";

import {
    getJobById,
} from "./jobs.js";

import type {
    JobRecord,
    JobStatus,
} from "../core/job.js";

function scriptNumberTokens(text:string):string[]{return text.match(/\b\d+(?:\.\d+)?\s*%?|\b\d+(?:\.\d+)?\b/gu) ?? [];}

interface StageRunRow {
    id: string;
    rowid: number;
    output_json: string | null;
}

interface ApprovalRow {
    id: string;
    stage_run_id: string;
    status:
        | "pending"
        | "approved"
        | "rejected";
}

function insertEvent(
    db: Database.Database,
    jobId: string,
    type: string,
    payload: unknown,
): void {
    db.prepare(`
        INSERT INTO events (
            job_id,
            type,
            payload_json
        )
        VALUES (?, ?, ?)
    `).run(
        jobId,
        type,
        JSON.stringify(payload),
    );
}



function getAnyRunningStageRun(
    db: Database.Database,
    jobId: string,
): StageRunRow | undefined {
    return db
        .prepare(`
            SELECT
                id,
                rowid,
                output_json
            FROM stage_runs
            WHERE job_id = ?
              AND status = 'running'
            ORDER BY rowid DESC
            LIMIT 1
        `)
        .get(jobId) as StageRunRow | undefined;
}

function getNextStageAttempt(
    db: Database.Database,
    jobId: string,
    stage: PipelineStage,
): number {
    const row = db
        .prepare(`
            SELECT
                COALESCE(MAX(attempt), 0) AS max_attempt
            FROM stage_runs
            WHERE job_id = ?
              AND stage = ?
        `)
        .get(
            jobId,
            stage,
        ) as {
        max_attempt: number;
    };

    return row.max_attempt + 1;
}

export type StageParentBinding = {
    parentResearchStageRunId?: string;
    parentResearchValidationStageRunId?: string;
    parentResearchValidationOutputSha256?: string;
    scriptStageAuthorizationOperationId?: string;
    recoveryReason?: string;
    sourceResearchStageRunId?: string;
    sourceNoCoverageResearchStageRunId?: string;
    blockedResearchValidationStageRunId?: string;
    reworkContext?: {
        reason: string;
        objective: string;
        sourceScriptGenerationStageRunId: string;
        sourceResearchValidationStageRunId: string;
    };
    renderReworkContext?: {
        reason: "visual_fidelity" | "caption_layout" | "semantic_mismatch" | "media_quality";
        sourceRenderQaStageRunId: string;
        rejectedRenderStageRunId: string;
    };
};

export interface AuthorizeScriptGenerationFromValidationCheckpointInput {
    jobId: string;
    phaseAttemptId: string;
    validationStageRunId: string;
    validationOutputSha256: string;
    checkpointAuditEventId: number;
    expectedClaimIds: string[];
    expectedPriorScriptAttempts: number;
}

/** Atomically opens only script_generation from a completed, explicitly bound validation checkpoint. */
export function authorizeScriptGenerationFromValidationCheckpoint(
    db: Database.Database,
    input: AuthorizeScriptGenerationFromValidationCheckpointInput,
): { status: "running"; stageRunId: string; attempt: number; auditEventId: number; validationStageRunId: string } {
    const operationId = `script-generation-from-validation:${input.phaseAttemptId}:${input.validationStageRunId}`;
    return db.transaction(() => {
        const priorEvent = db.prepare("SELECT id,payload_json FROM events WHERE job_id=? AND type='script_generation_authorized_from_validation_checkpoint'")
            .all(input.jobId) as {id:number;payload_json:string|null}[];
        if (priorEvent.some(event => { try { return JSON.parse(event.payload_json ?? "{}").operationId === operationId; } catch { return false; } }))
            throw new Error("script_generation_checkpoint_transition_already_used");

        const job = db.prepare("SELECT id,status,current_stage,topic,content_type FROM jobs WHERE id=?").get(input.jobId) as
            {id:string;status:string;current_stage:string|null;topic:string;content_type:string}|undefined;
        if (!job || job.status !== "running" || job.current_stage !== "research_validation" ||
            job.topic !== "Why QR codes can still work when part of the code is damaged" || job.content_type !== "short")
            throw new Error("script_generation_checkpoint_job_mismatch");
        const topicApproval = db.prepare("SELECT job_id,stage_run_id,status FROM approvals WHERE id=? AND stage='topic_approval'")
            .get("c5d36018-06f5-43a3-87d1-528b464af9d4") as {job_id:string;stage_run_id:string;status:string}|undefined;
        if (!topicApproval || topicApproval.job_id !== input.jobId || topicApproval.stage_run_id !== "e047d8cb-2164-4462-848e-c43106c30f33" || topicApproval.status !== "approved")
            throw new Error("script_generation_checkpoint_topic_approval_invalid");
        const validationStage = db.prepare("SELECT id,job_id,stage,status,output_json FROM stage_runs WHERE id=?")
            .get(input.validationStageRunId) as {id:string;job_id:string;stage:string;status:string;output_json:string|null}|undefined;
        if (!validationStage || validationStage.job_id !== input.jobId || validationStage.stage !== "research_validation" || validationStage.status !== "completed" || !validationStage.output_json)
            throw new Error("script_generation_checkpoint_validation_stage_invalid");
        const actualHash = crypto.createHash("sha256").update(validationStage.output_json, "utf8").digest("hex");
        if (actualHash !== input.validationOutputSha256) throw new Error("script_generation_checkpoint_validation_hash_mismatch");
        const validation = assertResearchValidationOutput(db, input.jobId, validationStage.output_json, validationStage.id);
        if (validation.validation.passed !== true || validation.validation.enoughEvidenceForScript !== true || validation.validation.blockers.length !== 0)
            throw new Error("script_generation_checkpoint_validation_not_passing");
        const actualClaimIds = validation.scriptEvidence.claims.map(claim => claim.claimId).sort();
        const expectedClaimIds = [...input.expectedClaimIds].sort();
        if (new Set(actualClaimIds).size !== actualClaimIds.length || JSON.stringify(actualClaimIds) !== JSON.stringify(expectedClaimIds))
            throw new Error("script_generation_checkpoint_claim_set_mismatch");
        assertResearchValidationEvidenceNotContradicted(db, input.jobId, validation);

        const researchStage = db.prepare("SELECT id,status,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research'")
            .get(validation.researchStageRunId, input.jobId) as {id:string;status:string;output_json:string|null}|undefined;
        if (!researchStage || researchStage.status !== "completed" || !researchStage.output_json)
            throw new Error("script_generation_checkpoint_research_lineage_invalid");
        const checkpointEvent = db.prepare("SELECT id,type,payload_json FROM events WHERE id=? AND job_id=?")
            .get(input.checkpointAuditEventId, input.jobId) as {id:number;type:string;payload_json:string|null}|undefined;
        let checkpointPayload: any;
        try { checkpointPayload = JSON.parse(checkpointEvent?.payload_json ?? ""); } catch { throw new Error("script_generation_checkpoint_audit_invalid"); }
        if (!checkpointEvent || checkpointEvent.type !== "research_validation_checkpoint_finalized" ||
            checkpointPayload.researchStageRunId !== validation.researchStageRunId ||
            checkpointPayload.validationStageRunId !== validationStage.id ||
            checkpointPayload.verificationRunId !== validation.verificationRunId ||
            checkpointPayload.validationOutputSha256 !== actualHash || checkpointPayload.scriptStageCreated !== false)
            throw new Error("script_generation_checkpoint_audit_binding_mismatch");

        const activeRuns = db.prepare("SELECT id,stage FROM stage_runs WHERE job_id=? AND status='running'").all(input.jobId) as {id:string;stage:string}[];
        if (activeRuns.length !== 0) throw new Error("script_generation_checkpoint_active_stage_run");
        const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {name:string}[]).map(row => row.name));
        if (tables.has("operator_executions") && db.prepare("SELECT 1 FROM operator_executions WHERE job_id=? AND status IN ('queued','executing') LIMIT 1").get(input.jobId))
            throw new Error("script_generation_checkpoint_active_operator_execution");
        if (tables.has("operator_orchestrations") && db.prepare("SELECT 1 FROM operator_orchestrations WHERE job_id=? AND status IN ('running','waiting_approval','blocked_prerequisite','paused_failure','paused_operator','interrupted') LIMIT 1").get(input.jobId))
            throw new Error("script_generation_checkpoint_active_operator_orchestration");
        const scripts = db.prepare("SELECT attempt,status,output_json FROM stage_runs WHERE job_id=? AND stage='script_generation' ORDER BY attempt")
            .all(input.jobId) as {attempt:number;status:string;output_json:string|null}[];
        if (scripts.length !== input.expectedPriorScriptAttempts || scripts.some((run,index) => run.attempt !== index + 1 || !["failed","blocked"].includes(run.status) || run.output_json !== null))
            throw new Error("script_generation_checkpoint_historical_attempts_mismatch");
        if (db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND stage IN ('voice_generation','voice_qa','asset_planning','asset_acquisition','render','render_qa','final_approval') LIMIT 1").get(input.jobId))
            throw new Error("script_generation_checkpoint_downstream_stage_exists");
        if (db.prepare("SELECT 1 FROM approvals WHERE job_id=? AND stage='script_approval' LIMIT 1").get(input.jobId))
            throw new Error("script_generation_checkpoint_script_approval_exists");

        const moved = db.prepare("UPDATE jobs SET current_stage='script_generation',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='running' AND current_stage='research_validation'").run(input.jobId);
        if (moved.changes !== 1) throw new Error("script_generation_checkpoint_job_raced");
        const stageRunId = createStageRun(db, input.jobId, "script_generation", {
            parentResearchValidationStageRunId: validationStage.id,
            parentResearchValidationOutputSha256: actualHash,
            scriptStageAuthorizationOperationId: operationId,
        });
        const stage = db.prepare("SELECT attempt,status,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='script_generation'")
            .get(stageRunId, input.jobId) as {attempt:number;status:string;output_json:string|null};
        if (stage.attempt !== input.expectedPriorScriptAttempts + 1 || stage.status !== "running" || stage.output_json !== null)
            throw new Error("script_generation_checkpoint_stage_creation_invalid");
        const auditEventId = appendResearchEvent(db, input.jobId, "script_generation_authorized_from_validation_checkpoint", {
            operationId,
            phaseAttemptId: input.phaseAttemptId,
            researchStageRunId: validation.researchStageRunId,
            validationStageRunId: validationStage.id,
            validationOutputSha256: actualHash,
            verificationRunId: validation.verificationRunId,
            scriptGenerationStageRunId: stageRunId,
            scriptAttempt: stage.attempt,
            claimIds: actualClaimIds,
            priorScriptAttemptsPreserved: scripts.length,
            laterStagesCreated: false,
        });
        return {status:"running",stageRunId,attempt:stage.attempt,auditEventId,validationStageRunId:validationStage.id} as const;
    }).immediate();
}

export const RENDER_REWORK_REASONS = [
    "visual_fidelity",
    "caption_layout",
    "semantic_mismatch",
    "media_quality",
] as const;
export type RenderReworkReason = typeof RENDER_REWORK_REASONS[number];

export function parseStageParentBinding(inputJson: string | null): StageParentBinding | undefined {
    if (!inputJson) return undefined;
    try {
        const parsed = JSON.parse(inputJson) as unknown;
        if (!parsed || typeof parsed !== "object") return undefined;
        return parsed as StageParentBinding;
    } catch { return undefined; }
}

function createStageRun(
    db: Database.Database,
    jobId: string,
    stage: PipelineStage,
    input?: StageParentBinding,
): string {
    const existingRunningStage =
        getAnyRunningStageRun(
            db,
            jobId,
        );

    if (existingRunningStage) {
        throw new Error(
            `Job ${jobId} already has an active stage run`,
        );
    }

    const stageRunId =
        randomUUID();

    const attempt =
        getNextStageAttempt(
            db,
            jobId,
            stage,
        );

    db.prepare(`
        INSERT INTO stage_runs (
            id,
            job_id,
            stage,
            status,
            attempt,
            input_json,
            started_at
        )
        VALUES (
            @id,
            @jobId,
            @stage,
            'running',
            @attempt,
            @inputJson,
            CURRENT_TIMESTAMP
        )
    `).run({
        id:
        stageRunId,
        jobId,
        stage,
        attempt,
        inputJson: input ? JSON.stringify(input) : null,
    });

    return stageRunId;
}

function createApproval(
    db: Database.Database,
    jobId: string,
    stage: PipelineStage,
    stageRunId: string,
): void {
    db.prepare(`
        INSERT INTO approvals (
            id,
            job_id,
            stage_run_id,
            stage,
            status
        )
        VALUES (
                   @id,
                   @jobId,
                   @stageRunId,
                   @stage,
                   'pending'
               )
    `).run({
        id:
            randomUUID(),
        jobId,
        stageRunId,
        stage,
    });
}

function getRunningStageRun(
    db: Database.Database,
    jobId: string,
    stage: PipelineStage,
): StageRunRow | undefined {
    return db
        .prepare(`
            SELECT
                id,
                rowid,
                output_json
            FROM stage_runs
            WHERE job_id = ?
              AND stage = ?
              AND status = 'running'
            ORDER BY rowid DESC
                LIMIT 1
        `)
        .get(
            jobId,
            stage,
        ) as StageRunRow | undefined;
}

interface FailedStageRunRow {
    id: string;
    attempt: number;
    input_json: string | null;
    output_json: string | null;
}

function getLatestFailedStageRun(
    db: Database.Database,
    jobId: string,
    stage: PipelineStage,
): FailedStageRunRow | undefined {
    return db
        .prepare(`
            SELECT
                id,
                attempt,
                input_json,
                output_json
            FROM stage_runs
            WHERE job_id = ?
              AND stage = ?
              AND status = 'failed'
            ORDER BY attempt DESC, rowid DESC
            LIMIT 1
        `)
        .get(
            jobId,
            stage,
        ) as FailedStageRunRow | undefined;
}

function getApprovalForStageRun(
    db: Database.Database,
    jobId: string,
    stage: PipelineStage,
    stageRunId: string,
): ApprovalRow | undefined {
    return db
        .prepare(`
            SELECT
                id,
                stage_run_id,
                status
            FROM approvals
            WHERE job_id = ?
              AND stage = ?
              AND stage_run_id = ?
                LIMIT 1
        `)
        .get(
            jobId,
            stage,
            stageRunId,
        ) as ApprovalRow | undefined;
}

function validateApprovalBeforeLeavingStage(
    db: Database.Database,
    jobId: string,
    stage: PipelineStage,
    stageRunId: string,
): void {
    if (!isApprovalStage(stage)) {
        return;
    }

    const machineDecision=getAutonomousEditorialDecision(db,jobId,stage,stageRunId);
    if(machineDecision?.decision==="approved"&&isAutonomousEditorialStageActivated(db,stage))return;
    if(machineDecision?.decision==="held")throw new Error(`Machine editorial policy held stage: ${stage}`);
    const approval =
        getApprovalForStageRun(
            db,
            jobId,
            stage,
            stageRunId,
        );

    if (!approval) {
        throw new Error(
            `Approval record missing for stage run: ${stageRunId}`,
        );
    }

    if (approval.status === "pending") {
        throw new Error(
            `Approval required before leaving stage: ${stage}`,
        );
    }

    if (approval.status === "rejected") {
        throw new Error(
            `Approval was rejected for stage: ${stage}`,
        );
    }
}

export function assertScriptApprovalReadyToAdvance(db: Database.Database, jobId: string, runningStage: StageRunRow): void {
    const approval = getApprovalForStageRun(db, jobId, "script_approval", runningStage.id);
    const machineDecision=getAutonomousEditorialDecision(db,jobId,"script_approval",runningStage.id);
    if(!approval&&machineDecision?.decision==="approved"&&isAutonomousEditorialStageActivated(db,"script_approval")){
        const activeRow=db.prepare("SELECT rowid FROM stage_runs WHERE id=? AND job_id=?").get(runningStage.id,jobId) as {rowid:number}|undefined;
        const previous=activeRow?db.prepare("SELECT id,output_json,rowid FROM stage_runs WHERE job_id=? AND stage='script_generation' AND status='completed' AND rowid<? ORDER BY rowid DESC LIMIT 1").get(jobId,activeRow.rowid) as {id:string;output_json:string|null;rowid:number}|undefined:undefined;
        if(!previous)throw new Error("Approved script has no preceding script_generation output");
        assertScriptGenerationOutput(db,jobId,previous.output_json,previous.id);return;
    }
    if(machineDecision?.decision==="held")throw new Error("Machine editorial policy held script approval");
    if (approval && approval.stage_run_id !== runningStage.id) throw new Error("Script approval is bound to a different stage run");
    if (!approval) {
        const other = db.prepare("SELECT stage_run_id FROM approvals WHERE job_id=? AND stage='script_approval' ORDER BY rowid DESC LIMIT 1").get(jobId) as {stage_run_id:string}|undefined;
        if (other && other.stage_run_id !== runningStage.id) throw new Error("Script approval is bound to a different stage run");
        throw new Error("Script approval has not been decided");
    }
    if (approval.status === "pending") throw new Error("Script approval has not been decided");
    if (approval.status === "rejected") throw new Error("Script approval is rejected");
    if (approval.status !== "approved") throw new Error(`Unsupported script approval status: ${approval.status}`);
    const activeRow = db.prepare("SELECT rowid FROM stage_runs WHERE id=? AND job_id=?").get(runningStage.id, jobId) as {rowid:number}|undefined;
    const previous = activeRow ? db.prepare("SELECT id,output_json,rowid FROM stage_runs WHERE job_id=? AND stage='script_generation' AND status='completed' AND rowid<? ORDER BY rowid DESC LIMIT 1").get(jobId, activeRow.rowid) as {id:string;output_json:string|null;rowid:number}|undefined : undefined;
    if (!previous) throw new Error("Approved script has no preceding script_generation output");
    assertScriptGenerationOutput(db, jobId, previous.output_json, previous.id);
}
export function assertVoiceGenerationOutput(db: Database.Database, jobId: string, runningStage: StageRunRow, outputInput?: unknown): VoiceGenerationOutput {
    const output = VoiceGenerationOutputSchema.parse(outputInput ?? (runningStage.output_json ? JSON.parse(runningStage.output_json) : null));
    const voiceRow = db.prepare("SELECT rowid FROM stage_runs WHERE id=? AND job_id=? AND stage='voice_generation' AND status IN ('running','completed')").get(runningStage.id, jobId) as { rowid: number } | undefined;
    if (!voiceRow) throw new Error("Voice generation stage run is missing");
    const approvalStage = db.prepare("SELECT id,rowid FROM stage_runs WHERE job_id=? AND stage='script_approval' AND status='completed' AND rowid<? ORDER BY rowid DESC LIMIT 1").get(jobId, voiceRow.rowid) as { id: string; rowid: number } | undefined;
    if (!approvalStage || approvalStage.id !== output.bindings.scriptApprovalStageRunId) throw new Error("Voice output is not bound to its preceding script approval stage");
    const approval = db.prepare("SELECT id,status,stage_run_id FROM approvals WHERE job_id=? AND stage='script_approval' AND stage_run_id=?").get(jobId, approvalStage.id) as { id: string; status: string; stage_run_id: string } | undefined;
    const machineDecision=getAutonomousEditorialDecision(db,jobId,"script_approval",approvalStage.id);
    const humanBound=Boolean(approval&&approval.id===output.bindings.approvalId&&approval.stage_run_id===approvalStage.id&&approval.status==="approved");
    const machineBound=Boolean(!approval&&machineDecision&&machineDecision.id===output.bindings.machineDecisionId&&machineDecision.decision==="approved"&&isAutonomousEditorialStageActivated(db,"script_approval"));
    if(!humanBound&&!machineBound)throw new Error("Voice output approval lineage is invalid");
    const scriptStage = db.prepare("SELECT id,rowid,output_json FROM stage_runs WHERE job_id=? AND stage='script_generation' AND status='completed' AND rowid<? ORDER BY rowid DESC LIMIT 1").get(jobId, approvalStage.rowid) as { id: string; rowid: number; output_json: string | null } | undefined;
    if (!scriptStage || scriptStage.id !== output.bindings.scriptGenerationStageRunId) throw new Error("Voice output is not bound to its preceding script generation stage");
    const script = assertScriptGenerationOutput(db, jobId, scriptStage.output_json, scriptStage.id);
    const textHash = crypto.createHash("sha256").update(Buffer.from(script.content.fullNarration, "utf8")).digest("hex");
    if (textHash !== output.narration.textSha256) throw new Error("Voice narration hash does not match approved script");
    const artifact = db.prepare("SELECT id,job_id,stage,kind,path,sha256,metadata_json FROM artifacts WHERE id=?").get(output.audio.artifactId) as { id: string; job_id: string; stage: string; kind: string; path: string; sha256: string | null; metadata_json: string | null } | undefined;
    if (!artifact || artifact.job_id !== jobId || artifact.stage !== "voice_generation" || artifact.kind !== VOICE_ARTIFACT_KIND || artifact.path !== output.audio.path || artifact.sha256 !== output.audio.sha256) throw new Error("Voice artifact binding is invalid");
    const expectedPath = ["data", "artifacts", jobId, "voice", runningStage.id, "narration.wav"].join("/");
    if (output.audio.path !== expectedPath) throw new Error("Voice artifact path is not bound to the active voice generation stage run");
    const absolutePath = resolveArtifactStoragePath(artifact.path);
    if (!fs.existsSync(absolutePath)) throw new Error("Voice artifact file is missing");
    const stat = fs.statSync(absolutePath);
    if (stat.size !== output.audio.sizeBytes) throw new Error("Voice artifact size does not match output");
    const actualHash = crypto.createHash("sha256").update(fs.readFileSync(absolutePath)).digest("hex");
    if (actualHash !== output.audio.sha256) throw new Error("Voice artifact SHA-256 does not match output");
    if (output.audio.sampleRateHz !== 24_000) throw new Error("Voice output sample rate is not the Kokoro contract rate");
    const probe = probeWavSync(absolutePath, 24_000);
    if (Math.abs(probe.durationSeconds - output.audio.durationSeconds) > 0.05 || probe.sampleRateHz !== output.audio.sampleRateHz || probe.channels !== output.audio.channels) throw new Error("Voice artifact media metadata does not match output");
    return output;
}

function assertTopicEvaluationOutput(
    outputJson: string | null,
): void {
    if (!outputJson) {
        throw new Error(
            "Topic evaluation cannot complete without output",
        );
    }

    let parsed: unknown;

    try {
        parsed = JSON.parse(outputJson);
    } catch {
        throw new Error(
            "Topic evaluation output is not valid JSON",
        );
    }

    /*
     * Support both:
     *
     * 1. Raw topic evaluation
     * 2. Wrapped output such as:
     *    {
     *      evaluation: {...},
     *      provider: {...}
     *    }
     *
     * This keeps the gate compatible with the current evaluator
     * while still validating the actual evaluation payload.
     */
    const evaluation =
        typeof parsed === "object" &&
        parsed !== null &&
        "evaluation" in parsed
            ? (
                parsed as {
                    evaluation: unknown;
                }
            ).evaluation
            : parsed;

    const validated =
        TopicEvaluationSchema.parse(
            evaluation,
        );

    const expectedScore =
        Math.max(
            0,
            Math.min(
                100,
                validated
                    .weightedScoreBeforePenalties +
                validated.penaltyTotal,
            ),
        );

    if (
        validated.score !==
        expectedScore
    ) {
        throw new Error(
            `Topic evaluation score consistency failure: expected ${expectedScore}, got ${validated.score}`,
        );
    }

    const expectedApproval =
        validated.editorialPassed &&
        validated.score >=
        validated.approvalThreshold;

    if (
        validated.approved !==
        expectedApproval
    ) {
        throw new Error(
            `Topic evaluation approval consistency failure: score=${validated.score}, threshold=${validated.approvalThreshold}, editorialPassed=${validated.editorialPassed}, approved=${validated.approved}`,
        );
    }
}

function assertStageReadyToAdvance(
    db: Database.Database,
    jobId: string,
    stage: PipelineStage,
    runningStage: StageRunRow,
): void {
    switch (stage) {
        case "topic_evaluation": {
            assertTopicEvaluationOutput(
                runningStage.output_json,
            );

            return;
        }

        case "topic_approval": {
            validateApprovalBeforeLeavingStage(
                db,
                jobId,
                stage,
                runningStage.id,
            );

            return;
        }

        case "research": {
            assertResearchStageOutput(db,jobId,runningStage.output_json);
            return;
        }

        case "research_validation": {
            assertResearchValidationOutput(db,jobId,runningStage.output_json,runningStage.id);
            return;
        }

        case "script_generation": {
            assertScriptGenerationOutput(db,jobId,runningStage.output_json,runningStage.id);
            return;
        }

        case "script_approval": {
            assertScriptApprovalReadyToAdvance(db, jobId, runningStage);
            return;
        }

        case "voice_generation": {
            assertVoiceGenerationOutput(db, jobId, runningStage);
            return;
        }

        case "voice_qa": {
            assertVoiceQaOutputForStage(db, jobId, runningStage);
            return;
        }

        case "asset_planning": {
            assertAssetPlanningOutput(db, jobId, runningStage);
            return;
        }

        case "asset_acquisition": {
            assertAssetAcquisitionOutput(db, jobId, runningStage);
            return;
        }

        case "render": {
            assertRenderOutput(db, jobId, runningStage);
            return;
        }

        case "render_qa": {
            assertRenderQaOutput(db, jobId, runningStage);
            return;
        }

        case "final_approval": {
            validateApprovalBeforeLeavingStage(
                db,
                jobId,
                stage,
                runningStage.id,
            );
            return;
        }

        default: {
            throw new Error(
                `Stage '${stage}' cannot advance yet because its completion gate is not implemented`,
            );
        }
    }
}

export function assertAssetPlanningOutput(
    db: Database.Database,
    jobId: string,
    runningStage: { id: string; rowid?: number; output_json: string | null },
): void {
    const output = AssetPlanningOutputSchema.parse(runningStage.output_json ? JSON.parse(runningStage.output_json) : null);
    const assetRow = db.prepare("SELECT id,rowid FROM stage_runs WHERE id=? AND job_id=? AND stage='asset_planning' AND status IN ('running','completed')").get(runningStage.id, jobId) as { id: string; rowid: number } | undefined;
    if (!assetRow) throw new Error("Asset planning stage run is not active");
    const voiceQa = db.prepare("SELECT id,rowid,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='voice_qa' AND status='completed'").get(output.bindings.voiceQaStageRunId, jobId) as { id: string; rowid: number; output_json: string | null } | undefined;
    if (!voiceQa || voiceQa.rowid >= assetRow.rowid) throw new Error("Asset planning voice_qa lineage is invalid");
    if (db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND stage='voice_qa' AND status='completed' AND rowid>? AND rowid<?").get(jobId, voiceQa.rowid, assetRow.rowid)) throw new Error("Asset planning voice_qa lineage is not the immediately preceding completed run");
    const qa = assertVoiceQaOutputForStage(db, jobId, voiceQa);
    if (qa.bindings.voiceGenerationStageRunId !== output.bindings.voiceGenerationStageRunId) throw new Error("Asset planning voice_generation binding is invalid");
    const voice = db.prepare("SELECT id,rowid,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='voice_generation' AND status='completed'").get(output.bindings.voiceGenerationStageRunId, jobId) as { id: string; rowid: number; output_json: string | null } | undefined;
    if (!voice) throw new Error("Asset planning voice_generation lineage is missing");
    const voiceOutput = assertVoiceGenerationOutput(db, jobId, voice, voice.output_json ? JSON.parse(voice.output_json) : undefined);
    if (voiceOutput.bindings.scriptGenerationStageRunId !== output.bindings.scriptGenerationStageRunId) throw new Error("Asset planning script_generation binding is invalid");
    const script = db.prepare("SELECT id,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='script_generation' AND status='completed'").get(output.bindings.scriptGenerationStageRunId, jobId) as { id: string; output_json: string | null } | undefined;
    if (!script) throw new Error("Asset planning script_generation lineage is missing");
    const scriptOutput = assertScriptGenerationOutput(db, jobId, script.output_json, script.id);
    const sections: CanonicalScriptSection[] = [scriptOutput.content.hook, ...scriptOutput.content.body, scriptOutput.content.closing].map((section) => ({ id: section.id, text: section.text }));
    assertCanonicalFullNarration(scriptOutput.content.fullNarration, sections);
    validateAssetPlan(output, sections, voiceOutput.audio.durationSeconds);
    const candidate = output.bindings.topicCandidateId ? db.prepare("SELECT id,topic FROM topic_candidates WHERE id=? AND job_id=?").get(output.bindings.topicCandidateId, jobId) as { id: string; topic: string } | undefined : undefined;
    if (output.bindings.topicCandidateId && !candidate) throw new Error("Asset planning topic candidate binding is invalid");
    if (candidate && output.creativeContext.topic !== candidate.topic) throw new Error("Asset planning topic context does not match the bound topic candidate");
    if (!candidate && output.creativeContext.topic !== (getJobById(db, jobId)?.topic ?? output.creativeContext.topic)) throw new Error("Asset planning topic context does not match the job");
}

function assertJobStatusMatchesStage(
    db: Database.Database,
    status: JobStatus,
    stage: PipelineStage,
): void {
    if (isApprovalStage(stage)) {
        if(status==="running"&&isAutonomousEditorialStageActivated(db,stage))return;
        if (
            status !==
            "waiting_approval"
        ) {
            throw new Error(
                `Approval stage '${stage}' requires job status 'waiting_approval'. Current status: ${status}`,
            );
        }

        return;
    }

    if (status !== "running") {
        throw new Error(
            `Stage '${stage}' requires job status 'running'. Current status: ${status}`,
        );
    }
}

function assertJobStatusChange(
    from: JobStatus,
    to: JobStatus,
): void {
    if (from === to) {
        return;
    }

    assertJobTransition(
        from,
        to,
    );
}

export function retryCurrentStage(
    db: Database.Database,
    jobId: string,
    expectedStage?: PipelineStage,
    expectedStageRunId?: string,
): JobRecord {
    const transaction =
        db.transaction(
            (): JobRecord => {
                const job =
                    getJobById(
                        db,
                        jobId,
                    );

                if (!job) {
                    throw new Error(
                        `Job not found: ${jobId}`,
                    );
                }

                if (
                    job.status !==
                    "failed"
                ) {
                    throw new Error(
                        `Only failed jobs can retry. Current status: ${job.status}`,
                    );
                }

                if (!job.current_stage) {
                    throw new Error(
                        "Failed job has no current stage",
                    );
                }

                const stage =
                    PipelineStageSchema.parse(
                        job.current_stage,
                    );

                if (expectedStage && expectedStage !== stage) {
                    throw new Error("Pipeline stage changed since the operator loaded this job");
                }

                const activeStage =
                    getAnyRunningStageRun(
                        db,
                        jobId,
                    );

                if (activeStage) {
                    throw new Error(
                        "Failed job unexpectedly has an active running stage",
                    );
                }

                const previousRun =
                    getLatestFailedStageRun(
                        db,
                        jobId,
                        stage,
                    );

                if (!previousRun) {
                    throw new Error(
                        `No failed stage run found for retry: ${stage}`,
                    );
                }

                if (expectedStageRunId && expectedStageRunId !== previousRun.id) {
                    throw new Error("Failed stage run changed since the operator loaded this job");
                }

                const nextStatus: JobStatus =
                    isApprovalStage(stage)
                        ? "waiting_approval"
                        : "running";

                assertJobTransition(
                    "failed",
                    nextStatus,
                );

                const nextStageRunId =
                    createStageRun(
                        db,
                        jobId,
                        stage,
                        parseStageParentBinding(previousRun.input_json),
                    );

                if (
                    isApprovalStage(stage)
                ) {
                    createApproval(
                        db,
                        jobId,
                        stage,
                        nextStageRunId,
                    );
                }

                const result =
                    db.prepare(`
                        UPDATE jobs
                        SET
                            status = @nextStatus,
                            updated_at = CURRENT_TIMESTAMP
                        WHERE id = @jobId
                          AND status = 'failed'
                          AND current_stage = @stage
                    `)
                        .run({
                            jobId,
                            nextStatus,
                            stage,
                        });

                if (
                    result.changes !== 1
                ) {
                    throw new Error(
                        "Retry aborted because job state changed",
                    );
                }

                const newRun =
                    db.prepare(`
                        SELECT attempt
                        FROM stage_runs
                        WHERE id = ?
                    `)
                        .get(
                            nextStageRunId,
                        ) as {
                        attempt: number;
                    };

                insertEvent(
                    db,
                    jobId,
                    "pipeline_stage_retried",
                    {
                        stage,
                        previousStageRunId:
                        previousRun.id,
                        previousAttempt:
                        previousRun.attempt,
                        newStageRunId:
                        nextStageRunId,
                        newAttempt:
                        newRun.attempt,
                    },
                );

                const updated =
                    getJobById(
                        db,
                        jobId,
                    );

                if (!updated) {
                    throw new Error(
                        "Retried job could not be read back",
                    );
                }

                return updated;
            },
        );

    return transaction();
}

export function failCurrentStage(
    db: Database.Database,
    jobId: string,
    error: string,
): JobRecord {
    const normalizedError =
        error.trim();

    if (!normalizedError) {
        throw new Error(
            "Stage failure requires a non-empty error message",
        );
    }

    const transaction =
        db.transaction(
            (): JobRecord => {
                const job =
                    getJobById(
                        db,
                        jobId,
                    );

                if (!job) {
                    throw new Error(
                        `Job not found: ${jobId}`,
                    );
                }

                if (
                    job.status !== "running" &&
                    job.status !== "waiting_approval"
                ) {
                    throw new Error(
                        `Current job status cannot be failed: ${job.status}`,
                    );
                }

                if (!job.current_stage) {
                    throw new Error(
                        "Job has no active pipeline stage",
                    );
                }

                const stage =
                    PipelineStageSchema.parse(
                        job.current_stage,
                    );

                const runningStage =
                    getRunningStageRun(
                        db,
                        jobId,
                        stage,
                    );

                if (!runningStage) {
                    throw new Error(
                        `No running stage record found for: ${stage}`,
                    );
                }

                assertJobTransition(
                    job.status,
                    "failed",
                );

                const stageResult =
                    db.prepare(`
                        UPDATE stage_runs
                        SET
                            status = 'failed',
                            error = @error,
                            finished_at = CURRENT_TIMESTAMP
                        WHERE id = @stageRunId
                          AND status = 'running'
                    `)
                        .run({
                            stageRunId:
                            runningStage.id,
                            error:
                            normalizedError,
                        });

                if (
                    stageResult.changes !== 1
                ) {
                    throw new Error(
                        "Stage failure could not be persisted because stage state changed",
                    );
                }

                const jobResult =
                    db.prepare(`
                        UPDATE jobs
                        SET
                            status = 'failed',
                            updated_at = CURRENT_TIMESTAMP
                        WHERE id = @jobId
                          AND status = @currentStatus
                          AND current_stage = @currentStage
                    `)
                        .run({
                            jobId,
                            currentStatus:
                            job.status,
                            currentStage:
                            stage,
                        });

                if (
                    jobResult.changes !== 1
                ) {
                    throw new Error(
                        "Job failure could not be persisted because job state changed",
                    );
                }

                insertEvent(
                    db,
                    jobId,
                    "pipeline_stage_failed",
                    {
                        stage,
                        stageRunId:
                        runningStage.id,
                        error:
                        normalizedError,
                    },
                );

                const updated =
                    getJobById(
                        db,
                        jobId,
                    );

                if (!updated) {
                    throw new Error(
                        "Failed job could not be read back",
                    );
                }

                return updated;
            },
        );

    return transaction();
}

export function startPipeline(
    db: Database.Database,
    jobId: string,
): JobRecord {
    const transaction = db.transaction(
        (): JobRecord => {
            const job = getJobById(
                db,
                jobId,
            );

            if (!job) {
                throw new Error(
                    `Job not found: ${jobId}`,
                );
            }

            if (job.status !== "created") {
                throw new Error(
                    `Pipeline can only start from created status. Current status: ${job.status}`,
                );
            }

            if (job.current_stage !== null) {
                throw new Error(
                    `Pipeline already has a current stage: ${job.current_stage}`,
                );
            }

            const existingRunningStage =
                getAnyRunningStageRun(
                    db,
                    jobId,
                );

            if (existingRunningStage) {
                throw new Error(
                    `Pipeline cannot start because job ${jobId} already has an active stage run`,
                );
            }

            assertJobTransition(
                "created",
                "running",
            );

            const result = db
                .prepare(`
                    UPDATE jobs
                    SET
                        status = 'running',
                        current_stage = @stage,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = @jobId
                      AND status = 'created'
                      AND current_stage IS NULL
                `)
                .run({
                    jobId,
                    stage:
                    INITIAL_PIPELINE_STAGE,
                });

            if (result.changes !== 1) {
                throw new Error(
                    "Pipeline start aborted because job state changed",
                );
            }

            createStageRun(
                db,
                jobId,
                INITIAL_PIPELINE_STAGE,
            );

            insertEvent(
                db,
                jobId,
                "pipeline_started",
                {
                    stage:
                    INITIAL_PIPELINE_STAGE,
                },
            );

            const updated =
                getJobById(
                    db,
                    jobId,
                );

            if (!updated) {
                throw new Error(
                    "Started job could not be read back",
                );
            }

            return updated;
        },
    );

    return transaction();
}

export function advancePipelineStage(
    db: Database.Database,
    jobId: string,
    expectedStage?: PipelineStage,
    expectedStageRunId?: string,
): JobRecord {
    if (shouldSuppressPipelineAdvance()) {
        const current = getJobById(db, jobId);
        if (!current) throw new Error(`Job not found: ${jobId}`);
        return current;
    }
    const transaction = db.transaction(
        (): JobRecord => {
            const job = getJobById(
                db,
                jobId,
            );

            if (!job) {
                throw new Error(
                    `Job not found: ${jobId}`,
                );
            }

            if (!job.current_stage) {
                throw new Error(
                    "Job has no active pipeline stage",
                );
            }

            const currentStage =
                PipelineStageSchema.parse(
                    job.current_stage,
                );

            assertJobStatusMatchesStage(
                db,
                job.status,
                currentStage,
            );

            const runningStage =
                getRunningStageRun(
                    db,
                    jobId,
                    currentStage,
                );

            if (!runningStage) {
                throw new Error(
                    `No running stage record found for: ${currentStage}`,
                );
            }

            if (expectedStage !== undefined && currentStage !== expectedStage) {
                throw new Error("Pipeline stage changed since the operator loaded this job");
            }
            if (expectedStageRunId !== undefined && runningStage.id !== expectedStageRunId) {
                throw new Error("Pipeline stage run changed since the operator loaded this job");
            }

            /*
             * This is the main integrity gate.
             * Nothing below runs unless the current stage has
             * actually satisfied its completion contract.
             */
            assertStageReadyToAdvance(
                db,
                jobId,
                currentStage,
                runningStage,
            );

            const nextStage =
                getNextStage(
                    currentStage,
                );

            const completeStageResult =
                db.prepare(`
                    UPDATE stage_runs
                    SET
                        status = 'completed',
                        finished_at = CURRENT_TIMESTAMP
                    WHERE id = ?
                      AND status = 'running'
                `).run(
                    runningStage.id,
                );

            if (
                completeStageResult.changes !== 1
            ) {
                throw new Error(
                    `Failed to complete stage: ${currentStage}`,
                );
            }

            if (nextStage === null) {
                assertJobStatusChange(
                    job.status,
                    "completed",
                );

                const result = db
                    .prepare(`
                        UPDATE jobs
                        SET
                            status = 'completed',
                            current_stage = NULL,
                            updated_at = CURRENT_TIMESTAMP
                        WHERE id = @jobId
                          AND status = @currentStatus
                          AND current_stage = @currentStage
                    `)
                    .run({
                        jobId,
                        currentStatus:
                        job.status,
                        currentStage,
                    });

                if (result.changes !== 1) {
                    throw new Error(
                        "Pipeline completion aborted because job state changed",
                    );
                }

                insertEvent(
                    db,
                    jobId,
                    "pipeline_completed",
                    {
                        completedStage:
                        currentStage,
                    },
                );

                const completedJob =
                    getJobById(
                        db,
                        jobId,
                    );

                if (!completedJob) {
                    throw new Error(
                        "Completed job could not be read back",
                    );
                }

                return completedJob;
            }

            const machineApproval=isApprovalStage(nextStage)&&isAutonomousEditorialStageActivated(db,nextStage);
            const nextJobStatus: JobStatus =
                isApprovalStage(nextStage)&&!machineApproval
                    ? "waiting_approval"
                    : "running";

            assertJobStatusChange(
                job.status,
                nextJobStatus,
            );

            const updateResult = db
                .prepare(`
                    UPDATE jobs
                    SET
                        status = @nextStatus,
                        current_stage = @nextStage,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = @jobId
                      AND status = @currentStatus
                      AND current_stage = @currentStage
                `)
                .run({
                    jobId,
                    currentStatus:
                    job.status,
                    currentStage,
                    nextStatus:
                    nextJobStatus,
                    nextStage,
                });

            if (updateResult.changes !== 1) {
                throw new Error(
                    "Stage advance aborted because job state changed",
                );
            }

            const parentBinding: StageParentBinding | undefined =
                currentStage === "research"
                    ? { parentResearchStageRunId: runningStage.id }
                    : currentStage === "research_validation"
                        ? { parentResearchValidationStageRunId: runningStage.id }
                        : undefined;
            const nextStageRunId =
                createStageRun(
                    db,
                    jobId,
                    nextStage,
                    parentBinding,
                );

            if (isApprovalStage(nextStage)&&!machineApproval) {
                createApproval(
                    db,
                    jobId,
                    nextStage,
                    nextStageRunId,
                );
            }

            insertEvent(
                db,
                jobId,
                "pipeline_stage_advanced",
                {
                    from:
                    currentStage,
                    to:
                    nextStage,
                    jobStatus:
                    nextJobStatus,
                },
            );

            const updated =
                getJobById(
                    db,
                    jobId,
                );

            if (!updated) {
                throw new Error(
                    "Advanced job could not be read back",
                );
            }

            return updated;
        },
    );

    return transaction();
}

export function decideCurrentApproval(
    db: Database.Database,
    jobId: string,
    decision:
        | "approved"
        | "rejected",
    note: string | undefined,
    expectedApprovalId: string | undefined,
    expectedStageRunId: string | undefined,
    operator: OperatorPrincipal,
): void {
    const transaction = db.transaction(
        (): void => {
            assertActiveOperator(db, operator);
            const job = getJobById(
                db,
                jobId,
            );

            if (!job) {
                throw new Error(
                    `Job not found: ${jobId}`,
                );
            }

            if (
                job.status !==
                "waiting_approval"
            ) {
                throw new Error(
                    `Job is not waiting for approval. Current status: ${job.status}`,
                );
            }

            if (!job.current_stage) {
                throw new Error(
                    "Job has no current stage",
                );
            }

            const stage =
                PipelineStageSchema.parse(
                    job.current_stage,
                );

            if (!isApprovalStage(stage)) {
                throw new Error(
                    `Current stage is not an approval stage: ${stage}`,
                );
            }

            const runningStage =
                getRunningStageRun(
                    db,
                    jobId,
                    stage,
                );

            if (!runningStage) {
                throw new Error(
                    `No running stage record found for approval stage: ${stage}`,
                );
            }

            const approval =
                getApprovalForStageRun(
                    db,
                    jobId,
                    stage,
                    runningStage.id,
                );

            if (!approval) {
                throw new Error(
                    `Approval record missing for current stage run: ${runningStage.id}`,
                );
            }

            if (expectedStageRunId !== undefined && runningStage.id !== expectedStageRunId) {
                throw new Error("Approval stage run changed since the operator loaded this job");
            }
            if (expectedApprovalId !== undefined && approval.id !== expectedApprovalId) {
                throw new Error("Approval record changed since the operator loaded this job");
            }

            if (
                approval.status !==
                "pending"
            ) {
                throw new Error(
                    `Approval already decided: ${approval.status}`,
                );
            }

            const result = db.prepare(`
                UPDATE approvals
                SET
                    status = @decision,
                    note = @note,
                    decided_at = CURRENT_TIMESTAMP
                WHERE id = @id
                  AND status = 'pending'
            `).run({
                id:
                approval.id,
                decision,
                note:
                    note ?? null,
            });

            if (result.changes !== 1) {
                throw new Error(
                    "Approval decision failed because approval state changed",
                );
            }

            db.prepare("INSERT INTO operator_approval_attributions(approval_id,operator_id,decided_at) VALUES(?,?,CURRENT_TIMESTAMP)")
                .run(approval.id, operator.id);

            insertEvent(
                db,
                jobId,
                "approval_decided",
                {
                    stage,
                    decision,
                    note:
                        note ?? null,
                    decidedByOperatorId: operator.id,
                    decidedBy: operator.username,
                },
            );
        },
    );

    transaction();
}

export const SCRIPT_RESEARCH_REWORK_REASONS = ["insufficient_script_evidence_for_duration", "targeted_evidence_expansion_after_script_failure"] as const;
export type ScriptResearchReworkReason = typeof SCRIPT_RESEARCH_REWORK_REASONS[number];
/** Reject only a later completed verification that actually changes the status of a claim in this exact validation snapshot. */
export function assertResearchValidationEvidenceNotContradicted(db:Database.Database,jobId:string,validation:ResearchValidationOutput):void{
    const selected=new Set(validation.scriptEvidence.claims.map(claim=>claim.groupId));
    const source=db.prepare("SELECT rowid FROM research_verification_runs WHERE id=? AND job_id=? AND status='completed'").get(validation.verificationRunId,jobId) as {rowid:number}|undefined;
    if(!source)throw new Error("script_checkpoint_validation_source_verification_missing");
    const later=db.prepare("SELECT id FROM research_verification_runs WHERE job_id=? AND status='completed' AND rowid>? ORDER BY rowid").all(jobId,source.rowid) as {id:string}[];
    for(const run of later)for(const groupId of selected){
        const current=db.prepare("SELECT verification_status FROM research_claim_group_verifications WHERE run_id=? AND group_id=?").get(run.id,groupId) as {verification_status:string}|undefined;
        if(current&&current.verification_status!=="verified")throw new Error("script_checkpoint_validation_evidence_contradicted");
    }
}
/** Atomically restores one exact prior validation after the optional evidence rework failed. */
export function recoverFailedOptionalResearchToScript(db:Database.Database,jobId:string,failedResearchStageRunId:string,validationStageRunId:string,now=new Date()):{job:JobRecord;scriptStageRunId:string;verificationAbandoned:boolean}{
    if(jobId!=="2f41f11c-bb62-479e-8d82-6f587ce18c94"||failedResearchStageRunId!=="daf02043-ed7f-4025-83f5-6d34550f0552"||validationStageRunId!=="97d4332d-83bd-470e-b0d9-cfbf6a2a79a5")throw new Error("script_checkpoint_recovery_identity_mismatch");
    if(!Number.isFinite(now.getTime()))throw new Error("script_checkpoint_recovery_time_invalid");
    return db.transaction(()=>{
        const existing=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_validation_re_adopted_for_generation'").all(jobId) as {payload_json:string}[];
        for(const row of existing){let p:any;try{p=JSON.parse(row.payload_json)}catch{continue}if(p.failedResearchStageRunId===failedResearchStageRunId&&p.validationStageRunId===validationStageRunId){
            const run=db.prepare("SELECT status FROM stage_runs WHERE id=? AND job_id=? AND stage='script_generation'").get(p.scriptStageRunId,jobId) as {status:string}|undefined;const j=getJobById(db,jobId);
            if(run?.status==="running"&&j?.status==="running"&&j.current_stage==="script_generation")return{job:j,scriptStageRunId:p.scriptStageRunId,verificationAbandoned:p.verificationAbandoned===true};throw new Error("script_checkpoint_recovery_already_consumed");}}
        const job=getJobById(db,jobId);if(!job||job.status!=="failed"||job.current_stage!=="research")throw new Error("script_checkpoint_recovery_job_state_mismatch");if(getAnyRunningStageRun(db,jobId))throw new Error("script_checkpoint_recovery_active_stage_run");
        const failed=db.prepare("SELECT attempt,status,error,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research'").get(failedResearchStageRunId,jobId) as any;
        if(!failed||failed.attempt!==4||failed.status!=="failed"||failed.output_json!==null||!failed.error?.startsWith("Targeted evidence recovery stopped after the per-operation request cap was exceeded"))throw new Error("script_checkpoint_recovery_failed_research_mismatch");
        const latest=db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='research' ORDER BY attempt DESC LIMIT 1").get(jobId) as {id:string}|undefined;if(latest?.id!==failedResearchStageRunId)throw new Error("script_checkpoint_recovery_research_not_latest");
        const scripts=db.prepare("SELECT id,attempt,status,output_json,input_json FROM stage_runs WHERE job_id=? AND stage='script_generation' ORDER BY attempt").all(jobId) as any[];
        if(scripts.length!==2||scripts[0].id!=="7fb54fdf-38ae-4ff9-8719-46a48ff69879"||scripts[0].attempt!==1||scripts[0].status!=="blocked"||scripts[0].output_json!==null||scripts[1].id!=="d737da6e-3775-4944-8a77-b518f61f379a"||scripts[1].attempt!==2||scripts[1].status!=="failed"||scripts[1].output_json!==null||parseStageParentBinding(scripts[1].input_json)?.parentResearchValidationStageRunId!==validationStageRunId)throw new Error("script_checkpoint_recovery_historical_scripts_mismatch");
        if(db.prepare("SELECT 1 FROM approvals WHERE job_id=? AND stage='script_approval'").get(jobId))throw new Error("script_checkpoint_recovery_script_approval_exists");
        if(db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND stage IN ('voice_generation','voice_qa','asset_planning','asset_acquisition','render','render_qa','final_approval')").get(jobId))throw new Error("script_checkpoint_recovery_downstream_exists");
        if(getNextStageAttempt(db,jobId,"script_generation")!==3)throw new Error("script_checkpoint_recovery_attempt_number_mismatch");
        const validation=db.prepare("SELECT output_json,rowid FROM stage_runs WHERE id=? AND job_id=? AND stage='research_validation' AND status='completed'").get(validationStageRunId,jobId) as {output_json:string|null;rowid:number}|undefined;if(!validation?.output_json)throw new Error("script_checkpoint_recovery_validation_missing");
        const output=assertResearchValidationOutput(db,jobId,validation.output_json,validationStageRunId);const expected=[
            {id:"68fec69a-c1cb-4e42-b62b-82eee35461c7",group:"claim-group:da63f5ab495903b1f4f0ce18578c6623cfa59a0a813188418e63250dfff469c8",text:"QR Code has error correction capability to restore data if the code is dirty or damaged."},
            {id:"1d4b2f90-b1b8-4c75-87fb-c91e6657a417",group:"claim-group:fbb72bf35afa82daf7690e9307b569704bfbe1cb5d282cc5c09eb9bee6db789f",text:"The error correction capability depends on the amount of data to be corrected."}];
        const claims=output.scriptEvidence.claims;if(claims.length!==2||claims.some((c:any,i:number)=>c.claimId!==expected[i]?.id||c.groupId!==expected[i]?.group||c.sourceId!=="422a2a0b-5167-4217-9d4a-acb157c7d204"||c.verificationStatus!=="verified"||c.evidence?.text!==expected[i]?.text))throw new Error("script_checkpoint_recovery_evidence_mismatch");
        const rejectedGroup="claim-group:80f5cdffb439b3be0aa7d1e1e4a6a704d9fe56d983150f0707477ef599070163";const reviews=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='research_claim_group_human_adjudicated'").all(jobId) as {payload_json:string}[];
        if(!reviews.some(r=>{try{const p=JSON.parse(r.payload_json);return p.reviewId==="e041e29a-52ed-4b27-bbe4-6e45b4e75d02"&&p.groupId===rejectedGroup&&p.decision==="reject_ambiguous"}catch{return false}})||claims.some((c:any)=>c.groupId===rejectedGroup))throw new Error("script_checkpoint_recovery_human_rejection_missing");
        const researchParent=db.prepare("SELECT status,rowid FROM stage_runs WHERE id=? AND job_id=? AND stage='research'").get(output.researchStageRunId,jobId) as {status:string;rowid:number}|undefined;if(!researchParent||researchParent.status!=="completed"||researchParent.rowid>=validation.rowid)throw new Error("script_checkpoint_recovery_validation_parent_mismatch");
        assertResearchValidationEvidenceNotContradicted(db,jobId,output);
        const approval=db.prepare("SELECT job_id,stage_run_id,status FROM approvals WHERE id='c5d36018-06f5-43a3-87d1-528b464af9d4' AND stage='topic_approval'").get() as any;if(!approval||approval.job_id!==jobId||approval.stage_run_id!=="e047d8cb-2164-4462-848e-c43106c30f33"||approval.status!=="approved")throw new Error("script_checkpoint_recovery_topic_approval_missing");
        const seeds=db.prepare("SELECT id FROM research_reviewed_source_seeds WHERE job_id=? AND research_stage_run_id='fbbc286f-05d6-494d-ac5a-5667613dacfa' AND id IN ('6ce732a7-44d2-410e-81eb-5d0da8e3adda','d97369ed-1f69-4d75-a4d7-a921151b5681') ORDER BY id").all(jobId) as {id:string}[];
        if(seeds.length!==2)throw new Error("script_checkpoint_recovery_source_seed_missing");
        let verificationAbandoned=false;const interrupted=db.prepare("SELECT status,summary_json,started_at FROM research_verification_runs WHERE id='508c08c3-b7ac-4111-a186-e0af5394d620' AND job_id=?").get(jobId) as any;
        if(interrupted?.status==="running"){
            if(interrupted.summary_json!==null)throw new Error("script_checkpoint_recovery_interrupted_verification_has_summary");
            const staleSeconds=loadVerificationRuntimePolicy().stale_run_seconds;const old=db.prepare("SELECT julianday(?)<=julianday(?) - ?/86400.0 stale").get(interrupted.started_at,now.toISOString(),staleSeconds) as {stale:number};if(!old.stale)throw new Error("script_checkpoint_recovery_verification_not_stale");
            const parent=db.prepare("SELECT status FROM stage_runs WHERE id=? AND job_id=? AND stage='research'").get(failedResearchStageRunId,jobId) as {status:string}|undefined;if(parent?.status!=="failed")throw new Error("script_checkpoint_recovery_verification_parent_not_terminal");
            failVerificationRun(db,"508c08c3-b7ac-4111-a186-e0af5394d620","verification_abandoned");verificationAbandoned=true;
        }else if(interrupted&&interrupted.status!=="failed")throw new Error("script_checkpoint_recovery_verification_state_invalid");
        if(db.prepare("SELECT 1 FROM research_verification_runs WHERE job_id=? AND status='running'").get(jobId))throw new Error("script_checkpoint_recovery_verification_still_active");
        assertJobTransition("failed","running");const scriptStageRunId=createStageRun(db,jobId,"script_generation",{parentResearchValidationStageRunId:validationStageRunId,recoveryReason:"re_adopt_prior_validation_after_optional_research_failure"});
        const changed=db.prepare("UPDATE jobs SET status='running',current_stage='script_generation',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='failed' AND current_stage='research'").run(jobId);if(changed.changes!==1)throw new Error("script_checkpoint_recovery_job_update_conflict");
        appendResearchEvent(db,jobId,"script_validation_re_adopted_for_generation",{failedResearchStageRunId,validationStageRunId,researchStageRunId:output.researchStageRunId,verificationRunId:output.verificationRunId,scriptStageRunId,attempt:3,verificationAbandoned,recoveryReason:"optional_evidence_expansion_failed_without_invalidating_prior_passing_validation"});
        const recovered=getJobById(db,jobId);if(!recovered)throw new Error("script_checkpoint_recovery_readback_failed");return{job:recovered,scriptStageRunId,verificationAbandoned};
    }).immediate();
}
export const RESEARCH_REWORK_RECOVERY_REASONS = ["research_rework_no_effective_discovery", "research_rework_no_meaningful_coverage"] as const;
export type ResearchReworkRecoveryReason = typeof RESEARCH_REWORK_RECOVERY_REASONS[number];

export type ResearchReworkContext = {
    reason: ScriptResearchReworkReason;
    objective: string;
    sourceScriptGenerationStageRunId: string;
    sourceResearchValidationStageRunId: string;
    priorValidatedEvidence: Array<{ claimId: string; evidence: string; groupId: string }>;
};

/**
 * Atomically reopens a failed script job at research for a separately audited,
 * source-backed evidence expansion. This does not create or replay a script
 * stage-run; the two failed script attempts remain immutable.
 */
export function beginTargetedEvidenceExpansionFromFailedScript(
    db: Database.Database,
    jobId: string,
    expectedScriptStageRunId: string,
    expectedValidationStageRunId: string,
): { job: JobRecord; researchStageRunId: string } {
    const transaction = db.transaction(() => {
        const job = getJobById(db, jobId);
        if (!job || job.status !== "failed" || job.current_stage !== "script_generation")
            throw new Error("Evidence expansion requires the failed script-generation checkpoint");
        if (getAnyRunningStageRun(db, jobId)) throw new Error("Evidence expansion is blocked by an active stage-run");
        const latest = getLatestFailedStageRun(db, jobId, "script_generation");
        if (!latest || latest.id !== expectedScriptStageRunId)
            throw new Error("Failed script stage-run changed since recovery was inspected");
        const run = db.prepare(`SELECT attempt,status,error,output_json,input_json FROM stage_runs
            WHERE id=? AND job_id=? AND stage='script_generation'`).get(expectedScriptStageRunId, jobId) as
            {attempt:number;status:string;error:string|null;output_json:string|null;input_json:string|null}|undefined;
        if (!run || run.attempt !== 2 || run.status !== "failed" || run.output_json !== null || !run.error)
            throw new Error("Expected a terminal failed second script attempt without output");
        const parent = parseStageParentBinding(run.input_json);
        if (parent?.parentResearchValidationStageRunId !== expectedValidationStageRunId)
            throw new Error("Failed script attempt is bound to a different validation lineage");
        const validation = db.prepare(`SELECT output_json FROM stage_runs
            WHERE id=? AND job_id=? AND stage='research_validation' AND status='completed'`)
            .get(expectedValidationStageRunId, jobId) as {output_json:string|null}|undefined;
        if (!validation?.output_json) throw new Error("Passing research validation lineage is missing");
        const validationOutput = JSON.parse(validation.output_json) as any;
        const claims = validationOutput.scriptEvidence?.claims;
        const expectedClaims = [
            {id:"68fec69a-c1cb-4e42-b62b-82eee35461c7",text:"QR Code has error correction capability to restore data if the code is dirty or damaged."},
            {id:"1d4b2f90-b1b8-4c75-87fb-c91e6657a417",text:"The error correction capability depends on the amount of data to be corrected."},
        ];
        const expectedClaimIds = expectedClaims.map(claim=>claim.id).sort();
        if (validationOutput.validation?.passed !== true || validationOutput.validation?.enoughEvidenceForScript !== true ||
            validationOutput.validation?.blockers?.length !== 0 || !Array.isArray(claims) || claims.length !== 2 ||
            JSON.stringify(claims.map((claim:any)=>claim.claimId).sort()) !== JSON.stringify(expectedClaimIds) ||
            claims.some((claim:any)=>claim.sourceId !== "422a2a0b-5167-4217-9d4a-acb157c7d204" || claim.verificationStatus !== "verified" ||
                claim.evidence?.text !== expectedClaims.find(expected=>expected.id===claim.claimId)?.text))
            throw new Error("Evidence expansion requires the exact passing two-claim validation");
        if (db.prepare("SELECT 1 FROM approvals WHERE job_id=? AND stage='script_approval'").get(jobId))
            throw new Error("Evidence expansion cannot replace an approved or pending script");
        const diagnostics = db.prepare(`SELECT payload_json FROM events WHERE job_id=? AND type='script_generation_failure_diagnostics'
            ORDER BY id DESC`).all(jobId) as {payload_json:string}[];
        const diagnostic = diagnostics.map(row=>{try{return JSON.parse(row.payload_json)}catch{return null}})
            .find(item=>item?.scriptGenerationStageRunId===expectedScriptStageRunId && item?.researchValidationStageRunId===expectedValidationStageRunId);
        if (!diagnostic || !Array.isArray(diagnostic.primaryGenerationClaimIds) ||
            diagnostic.primaryGenerationClaimIds.some((id:string)=>!expectedClaimIds.includes(id)))
            throw new Error("Failed attempt diagnostics do not bind to the inspected evidence set");
        if (db.prepare("SELECT 1 FROM events WHERE job_id=? AND type='script_generation_rework_started'").all(jobId)
            .some((row:any)=>{try{return JSON.parse(row.payload_json).sourceScriptGenerationStageRunId===expectedScriptStageRunId}catch{return false}}))
            throw new Error("Evidence expansion for this failed script attempt already started");
        assertJobTransition("failed", "running");
        const objective = "Verify distinct source-supported QR error-correction facts from the already-fetched DENSO source to address the documented script evidence-coverage and duration shortfall; do not broaden claims or weaken grounding.";
        const researchStageRunId = createStageRun(db, jobId, "research", {reworkContext:{
            reason:"targeted_evidence_expansion_after_script_failure", objective,
            sourceScriptGenerationStageRunId:expectedScriptStageRunId,
            sourceResearchValidationStageRunId:expectedValidationStageRunId,
        }});
        const updated = db.prepare("UPDATE jobs SET status='running',current_stage='research',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='failed' AND current_stage='script_generation'").run(jobId);
        if (updated.changes !== 1) throw new Error("Evidence expansion job state changed during recovery");
        appendResearchEvent(db, jobId, "script_generation_rework_started", {
            reworkReason:"targeted_evidence_expansion_after_script_failure",
            sourceScriptGenerationStageRunId:expectedScriptStageRunId,
            sourceResearchValidationStageRunId:expectedValidationStageRunId,
            newResearchStageRunId:researchStageRunId,
            researchObjective:objective,
            recoveryReason:"targeted_evidence_expansion_after_script_failure",
        });
        const recovered = getJobById(db, jobId);
        if (!recovered) throw new Error("Evidence expansion job could not be read back");
        return {job:recovered,researchStageRunId};
    });
    return transaction.immediate();
}

/** Opens one append-only research rework from the specifically inspected terminal Attempt 7 checkpoint. */
export function beginQrEvidenceExpansionFromAttemptSeven(
    db: Database.Database,
    input: { jobId: string; scriptStageRunId: string; validationStageRunId: string; densoSourceId: string; rejectionReviewId: string;
        recoveredLock?:{pid:number;startedAt:string;archivedPath:string} },
): { job: JobRecord; researchStageRunId: string } {
    return db.transaction(() => {
        const job = getJobById(db, input.jobId);
        if (!job || job.status !== "failed" || job.current_stage !== "script_generation" ||
            job.topic !== "Why QR codes can still work when part of the code is damaged")
            throw new Error("QR evidence recovery requires the failed script-generation checkpoint");
        if (getAnyRunningStageRun(db, input.jobId)) throw new Error("QR evidence recovery is blocked by an active stage-run");
        const scripts = db.prepare("SELECT id,attempt,status,output_json,input_json FROM stage_runs WHERE job_id=? AND stage='script_generation' ORDER BY attempt")
            .all(input.jobId) as Array<{id:string;attempt:number;status:string;output_json:string|null;input_json:string|null}>;
        if (scripts.length !== 7 || scripts.some((run,index)=>run.attempt!==index+1 || !["failed","blocked"].includes(run.status)) ||
            scripts[6]?.id !== input.scriptStageRunId || scripts[6]?.attempt !== 7 || scripts[6]?.status !== "failed" || scripts[6]?.output_json !== null)
            throw new Error("QR evidence recovery requires the exact terminal Attempt 7 history");
        if (parseStageParentBinding(scripts[6]!.input_json)?.parentResearchValidationStageRunId !== input.validationStageRunId)
            throw new Error("Attempt 7 validation lineage mismatch");
        if (db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND stage='script_generation' AND attempt>7").get(input.jobId))
            throw new Error("A later script attempt already exists");
        if (db.prepare("SELECT 1 FROM approvals WHERE job_id=? AND stage='script_approval'").get(input.jobId))
            throw new Error("QR evidence recovery cannot replace an approved or pending script");
        if (!db.prepare(`SELECT 1 FROM approvals a JOIN stage_runs s ON s.id=a.stage_run_id AND s.job_id=a.job_id
            WHERE a.job_id=? AND a.stage='topic_approval' AND a.status='approved' AND s.status='completed'`).get(input.jobId))
            throw new Error("QR evidence recovery requires the existing approved topic");
        const validation = db.prepare("SELECT output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research_validation' AND status='completed'")
            .get(input.validationStageRunId,input.jobId) as {output_json:string|null}|undefined;
        if(!validation) throw new Error("Passing research validation lineage is missing");
        const output = assertResearchValidationOutput(db,input.jobId,validation.output_json,input.validationStageRunId);
        const expected = new Map([
            ["68fec69a-c1cb-4e42-b62b-82eee35461c7","QR Code has error correction capability to restore data if the code is dirty or damaged."],
            ["1d4b2f90-b1b8-4c75-87fb-c91e6657a417","The error correction capability depends on the amount of data to be corrected."],
        ]);
        if (output.scriptEvidence.claims.length !== 2 || output.scriptEvidence.claims.some(claim =>
            expected.get(claim.claimId) !== claim.evidence.text || claim.sourceId !== input.densoSourceId || claim.verificationStatus !== "verified"))
            throw new Error("QR evidence recovery requires the exact passing DENSO validation");
        const source = db.prepare("SELECT status,content_text,content_sha256 FROM research_sources WHERE id=? AND job_id=?")
            .get(input.densoSourceId,input.jobId) as {status:string;content_text:string|null;content_sha256:string|null}|undefined;
        if (!source || source.status !== "fetched" || !source.content_text || !source.content_sha256 ||
            crypto.createHash("sha256").update(source.content_text,"utf8").digest("hex") !== source.content_sha256 ||
            source.content_sha256 !== "51ac961a6399af34ecdd33876066f4b9198b1de8003d4dc49d912c98879d0b36")
            throw new Error("QR evidence recovery source hash mismatch");
        const rejection = db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='research_claim_group_human_adjudicated'")
            .all(input.jobId) as Array<{payload_json:string}>;
        if (!rejection.some(row => { try { const p=JSON.parse(row.payload_json); return p.reviewId===input.rejectionReviewId && p.decision==="reject_ambiguous"; } catch { return false; } }))
            throw new Error("QR evidence recovery cannot confirm the human rejection");
        const diagnostics = db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_generation_failure_diagnostics' ORDER BY id DESC")
            .all(input.jobId) as Array<{payload_json:string}>;
        const diagnostic = diagnostics.map(row=>{try{return JSON.parse(row.payload_json)}catch{return null}})
            .find(p=>p?.scriptGenerationStageRunId===input.scriptStageRunId && p?.researchValidationStageRunId===input.validationStageRunId);
        if (!diagnostic || diagnostic.failureClass !== "insufficient_grounded_scripts" ||
            !Array.isArray(diagnostic.hookCandidateDiagnostics) || !Array.isArray(diagnostic.scriptDecisions))
            throw new Error("Attempt 7 evidence-gap diagnostics are missing or inconsistent");
        if (db.prepare("SELECT 1 FROM events WHERE job_id=? AND type='script_generation_rework_started'").all(input.jobId)
            .some((row:any)=>{try{return JSON.parse(row.payload_json).sourceScriptGenerationStageRunId===input.scriptStageRunId}catch{return false}}))
            throw new Error("Attempt 7 evidence recovery was already consumed");
        assertJobTransition("failed","running");
        const objective="Re-verify distinct, directly stated DENSO QR error-correction facts already extracted after the adopted validation; preserve numerical and human-review gates, and do not fetch sources or launch script generation.";
        const researchStageRunId=createStageRun(db,input.jobId,"research",{reworkContext:{
            reason:"targeted_evidence_expansion_after_script_failure",objective,
            sourceScriptGenerationStageRunId:input.scriptStageRunId,sourceResearchValidationStageRunId:input.validationStageRunId,
        }});
        const updated=db.prepare("UPDATE jobs SET status='running',current_stage='research',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='failed' AND current_stage='script_generation'").run(input.jobId);
        if(updated.changes!==1) throw new Error("QR evidence recovery job state changed during transition");
        appendResearchEvent(db,input.jobId,"script_generation_rework_started",{
            reworkReason:"targeted_evidence_expansion_after_script_failure",sourceScriptGenerationStageRunId:input.scriptStageRunId,
            sourceResearchValidationStageRunId:input.validationStageRunId,newResearchStageRunId:researchStageRunId,
            researchObjective:objective,recoveryReason:"targeted_verified_evidence_expansion_after_attempt_7",
            priorFailureClass:diagnostic.failureClass,sourceId:input.densoSourceId,
            ...(input.recoveredLock ? {staleResearchLockArchived:{pid:input.recoveredLock.pid,startedAt:input.recoveredLock.startedAt,
                archiveName:path.basename(input.recoveredLock.archivedPath)}} : {}),
        });
        const recovered=getJobById(db,input.jobId);
        if(!recovered) throw new Error("QR evidence recovery job could not be read back");
        return {job:recovered,researchStageRunId};
    }).immediate();
}

/** Opens one new research attempt only when the prior targeted run failed at the exact pre-extraction focus guard. */
export function retryTargetedEvidenceExpansionAfterPreflightFailure(
    db: Database.Database,
    jobId: string,
    failedResearchStageRunId: string,
    expectedScriptStageRunId: string,
    expectedValidationStageRunId: string,
): { job: JobRecord; researchStageRunId: string } {
    return db.transaction(() => {
        const job = getJobById(db, jobId);
        if (!job || job.status !== "failed" || job.current_stage !== "research")
            throw new Error("Targeted evidence retry requires the failed research preflight checkpoint");
        if (getAnyRunningStageRun(db, jobId)) throw new Error("Targeted evidence retry is blocked by an active stage-run");
        const failed = db.prepare(`SELECT attempt,status,error,started_at FROM stage_runs
            WHERE id=? AND job_id=? AND stage='research'`).get(failedResearchStageRunId, jobId) as
            {attempt:number;status:string;error:string|null;started_at:string}|undefined;
        if (!failed || failed.attempt !== 3 || failed.status !== "failed" || failed.error !== "Extraction focus must be at most 300 characters")
            throw new Error("Targeted evidence retry is not bound to the exact pre-transport failure");
        const startedEvent = db.prepare("SELECT id,payload_json FROM events WHERE job_id=? AND type='targeted_script_evidence_expansion_started' ORDER BY id").all(jobId) as {id:number;payload_json:string}[];
        const prior = startedEvent.find(row => { try { return JSON.parse(row.payload_json).researchStageRunId === failedResearchStageRunId; } catch { return false; } });
        if (!prior) throw new Error("Targeted evidence retry start event is missing");
        const laterEvents = db.prepare("SELECT type,payload_json FROM events WHERE job_id=? AND id>? ORDER BY id").all(jobId, prior.id) as {type:string;payload_json:string}[];
        if (laterEvents.some(row => ["research_claim_extraction_started", "research_discovery_run_started", "research_source_fetched"].includes(row.type)))
            throw new Error("Targeted evidence retry cannot follow extraction, discovery, or source acquisition");
        if (db.prepare("SELECT 1 FROM research_claim_extractions WHERE job_id=? AND started_at>=? LIMIT 1").get(jobId, failed.started_at))
            throw new Error("Targeted evidence retry found extraction work after the failed preflight");
        if (db.prepare("SELECT 1 FROM research_claims WHERE job_id=? AND created_at>=? LIMIT 1").get(jobId, failed.started_at))
            throw new Error("Targeted evidence retry found new claims after the failed preflight");
        if (db.prepare("SELECT 1 FROM events WHERE job_id=? AND type='targeted_evidence_expansion_preflight_retry_started'").get(jobId))
            throw new Error("Targeted evidence preflight retry was already consumed");
        const scripts = db.prepare("SELECT id,attempt,status,output_json,input_json FROM stage_runs WHERE job_id=? AND stage='script_generation' ORDER BY attempt").all(jobId) as any[];
        if (scripts.length !== 2 || scripts[0].id !== "7fb54fdf-38ae-4ff9-8719-46a48ff69879" || scripts[0].status !== "blocked" ||
            scripts[1].id !== expectedScriptStageRunId || scripts[1].attempt !== 2 || scripts[1].status !== "failed" || scripts[1].output_json !== null ||
            parseStageParentBinding(scripts[1].input_json)?.parentResearchValidationStageRunId !== expectedValidationStageRunId)
            throw new Error("Targeted evidence retry script history or validation lineage changed");
        assertJobTransition("failed", "running");
        const objective = "Retry targeted extraction from the unchanged, hash-verified DENSO source after correcting a preflight-only focus-length error; preserve verification and grounding rules.";
        const researchStageRunId = createStageRun(db, jobId, "research", { reworkContext: {
            reason: "targeted_evidence_expansion_after_script_failure", objective,
            sourceScriptGenerationStageRunId: expectedScriptStageRunId,
            sourceResearchValidationStageRunId: expectedValidationStageRunId,
        } });
        const updated = db.prepare("UPDATE jobs SET status='running',current_stage='research',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='failed' AND current_stage='research'").run(jobId);
        if (updated.changes !== 1) throw new Error("Targeted evidence retry job state changed during recovery");
        appendResearchEvent(db, jobId, "script_generation_rework_started", {
            reworkReason: "targeted_evidence_expansion_after_script_failure", sourceScriptGenerationStageRunId: expectedScriptStageRunId,
            sourceResearchValidationStageRunId: expectedValidationStageRunId, newResearchStageRunId: researchStageRunId,
            researchObjective: objective, recoveryReason: "targeted_evidence_expansion_after_script_failure",
            retryAfterPreflightStageRunId: failedResearchStageRunId,
        });
        appendResearchEvent(db, jobId, "targeted_evidence_expansion_preflight_retry_started", {
            failedResearchStageRunId, researchStageRunId, sourceScriptGenerationStageRunId: expectedScriptStageRunId,
            sourceResearchValidationStageRunId: expectedValidationStageRunId,
        });
        const recovered = getJobById(db, jobId);
        if (!recovered) throw new Error("Targeted evidence retry job could not be read back");
        return { job: recovered, researchStageRunId };
    }).immediate();
}

/** Resolve rework metadata only for the exact active research stage run. */
export function getResearchReworkContext(db: Database.Database, jobId: string, researchStageRunId: string): ResearchReworkContext | undefined {
    const stage = db.prepare("SELECT id,status,input_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research' AND status='running'").get(researchStageRunId, jobId) as {id:string;status:string;input_json:string|null}|undefined;
    if (!stage) return undefined;
    const rows = db.prepare("SELECT id,payload_json FROM events WHERE job_id=? AND type='script_generation_rework_started' ORDER BY id DESC").all(jobId) as {id:number;payload_json:string}[];
    let payload: any;
    let stageInput:any;
    try { stageInput=JSON.parse(stage.input_json??"{}"); } catch { throw new Error("Research rework stage input is invalid"); }
    const inherited=stageInput?.reworkContext;
    if(inherited && inherited.sourceScriptGenerationStageRunId && inherited.sourceResearchValidationStageRunId &&
        SCRIPT_RESEARCH_REWORK_REASONS.includes(inherited.reason as ScriptResearchReworkReason)) {
        payload={reworkReason:inherited.reason,sourceScriptGenerationStageRunId:inherited.sourceScriptGenerationStageRunId,
            sourceResearchValidationStageRunId:inherited.sourceResearchValidationStageRunId,researchObjective:inherited.objective};
    }
    for (const row of rows) {
        try {
            const candidate = JSON.parse(row.payload_json) as any;
            if (candidate.newResearchStageRunId === researchStageRunId && candidate.sourceScriptGenerationStageRunId && candidate.sourceResearchValidationStageRunId) { payload = candidate; break; }
        } catch { /* ignore malformed unrelated audit rows */ }
    }
    if (!payload || !SCRIPT_RESEARCH_REWORK_REASONS.includes(payload.reworkReason as ScriptResearchReworkReason)) return undefined;
    const validation = db.prepare("SELECT id,output_json,rowid FROM stage_runs WHERE id=? AND job_id=? AND stage='research_validation' AND status='completed'").get(payload.sourceResearchValidationStageRunId, jobId) as {id:string;output_json:string|null;rowid:number}|undefined;
    if (!validation) throw new Error("Research rework source validation is missing");
    const stageRow = db.prepare("SELECT rowid FROM stage_runs WHERE id=?").get(researchStageRunId) as {rowid:number};
    if (validation.rowid >= stageRow.rowid) throw new Error("Research rework source validation must precede the research stage");
    const output = assertResearchValidationOutput(db, jobId, validation.output_json, validation.id);
    return {
        reason: payload.reworkReason,
        objective: typeof payload.researchObjective === "string" ? payload.researchObjective.slice(0, 2000) : "",
        sourceScriptGenerationStageRunId: payload.sourceScriptGenerationStageRunId,
        sourceResearchValidationStageRunId: payload.sourceResearchValidationStageRunId,
        priorValidatedEvidence: output.scriptEvidence.claims.map(claim => ({ claimId: claim.claimId, evidence: claim.evidence.text, groupId: claim.groupId })),
    };
}

/** Close an exhausted script attempt and open append-only research rework. */
export function reworkScriptGenerationToResearch(db: Database.Database, jobId: string, reason: ScriptResearchReworkReason): JobRecord {
    if (!(SCRIPT_RESEARCH_REWORK_REASONS as readonly string[]).includes(reason)) throw new Error("Unsupported script-to-research rework reason");
    return db.transaction((): JobRecord => {
        const job = getJobById(db, jobId);
        if (!job) throw new Error(`Job not found: ${jobId}`);
        if (job.status !== "running" || job.current_stage !== "script_generation") throw new Error("Research rework requires a running job at script_generation");
        const runs = db.prepare("SELECT id,rowid,attempt,status,output_json,error FROM stage_runs WHERE job_id=? AND stage='script_generation' AND status='running' ORDER BY rowid DESC").all(jobId) as {id:string;rowid:number;attempt:number;status:string;output_json:string|null;error:string|null}[];
        if (runs.length !== 1) throw new Error(runs.length ? "Multiple active script_generation stage runs" : "No active script_generation stage run");
        const source = runs[0]!;
        if (source.output_json) throw new Error("Cannot rework a script_generation attempt with persisted output");
        if (db.prepare("SELECT 1 FROM approvals WHERE job_id=? AND stage='script_approval' AND stage_run_id=? AND status='pending'").get(jobId, source.id)) throw new Error("Cannot rework while script approval is pending");
        if (db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND stage='research' AND rowid>?").get(jobId, source.rowid)) throw new Error("A newer research attempt already exists");
        if (db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND stage='script_generation' AND rowid>? ").get(jobId, source.rowid)) throw new Error("A newer script_generation attempt already exists");
        const priorValidation = db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='research_validation' AND status='completed' AND rowid<? ORDER BY rowid DESC LIMIT 1").get(jobId, source.rowid) as {id:string}|undefined;
        if (!priorValidation) throw new Error("No completed research_validation lineage exists for script rework");
        const eligibilityRows = db.prepare("SELECT id,payload_json FROM events WHERE job_id=? AND type='script_generation_rework_eligible' ORDER BY id DESC").all(jobId) as {id:number;payload_json:string}[];
        let eligibility: {id:number;payload:any}|undefined;
        for (const row of eligibilityRows) {
            try {
                const payload = JSON.parse(row.payload_json) as any;
                if (payload.scriptGenerationStageRunId === source.id) { eligibility = { id: row.id, payload }; break; }
            } catch { /* ignore malformed unrelated audit rows */ }
        }
        if (!eligibility) throw new Error("Script generation attempt has no rework eligibility event");
        if (eligibility.payload.failureClass !== reason) throw new Error("Rework eligibility event does not match requested reason");
        if (eligibility.payload.researchValidationStageRunId !== priorValidation.id) throw new Error("Rework eligibility event is bound to a different research_validation lineage");
        if (reason === "insufficient_script_evidence_for_duration") {
            if (eligibility.payload.eligibilityContractVersion !== 2 || eligibility.payload.factualReserveExhausted !== true || typeof eligibility.payload.executionId !== "string" || !eligibility.payload.reserveExhaustion || eligibility.payload.unattemptedDistinctFactualClaimCount !== 0) {
                throw new Error("Rework eligibility event does not satisfy the factual-reserve exhaustion contract");
            }
        }
        if (db.prepare("SELECT id FROM events WHERE job_id=? AND type='script_generation_rework_started'").all(jobId).some((row:any) => { try { return JSON.parse(row.payload_json).sourceScriptGenerationStageRunId === source.id; } catch { return false; } })) throw new Error("Script generation rework eligibility has already been consumed");
        const close = db.prepare("UPDATE stage_runs SET status='blocked', error=?, finished_at=CURRENT_TIMESTAMP WHERE id=? AND status='running' AND output_json IS NULL").run(reason, source.id);
        if (close.changes !== 1) throw new Error("Script rework aborted because the current attempt changed");
        const jobUpdate = db.prepare("UPDATE jobs SET current_stage='research', updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='running' AND current_stage='script_generation'").run(jobId);
        if (jobUpdate.changes !== 1) throw new Error("Script rework aborted because job state changed");
        const researchStageRunId = createStageRun(db, jobId, "research", {
            reworkContext: {
                reason,
                objective: "Seek additional independently sourced QR-specific evidence that materially supports the damaged-QR topic without injecting unvalidated facts.",
                sourceScriptGenerationStageRunId: source.id,
                sourceResearchValidationStageRunId: priorValidation.id,
            },
        });
        appendResearchEvent(db, jobId, "script_generation_rework_started", {
            reworkReason: reason,
            sourceScriptGenerationStageRunId: source.id,
            sourceResearchValidationStageRunId: priorValidation.id,
            newResearchStageRunId: researchStageRunId,
            sourceEligibilityEventId: eligibility.id,
            researchObjective: "Seek additional independently sourced QR-specific evidence that materially supports the damaged-QR topic without injecting unvalidated facts.",
        });
        const updated = getJobById(db, jobId);
        if (!updated) throw new Error("Reworked job could not be read back");
        return updated;
    })();
}

type NoCoverageResearchMetrics = {
    discoveryRounds: number;
    queriesGenerated: number;
    networkRequests: number;
    newSources: number;
    newFindings: number;
};

/**
 * Return deterministic, run-scoped discovery metrics for a completed research
 * rework. Job-level source/claim totals are deliberately excluded.
 */
export function getNoCoverageResearchMetrics(db: Database.Database, researchStageRunId: string): NoCoverageResearchMetrics | undefined {
    const row = db.prepare("SELECT output_json FROM stage_runs WHERE id=? AND stage='research' AND status='completed'").get(researchStageRunId) as {output_json:string|null}|undefined;
    if (!row?.output_json) return undefined;
    let output: any;
    try { output = JSON.parse(row.output_json); } catch { return undefined; }
    if (!output || typeof output.researchRunId !== "string") return undefined;
    const discovery = db.prepare("SELECT result_json FROM research_discovery_runs WHERE id=? AND status='completed'").get(output.researchRunId) as {result_json:string|null}|undefined;
    if (!discovery?.result_json) return undefined;
    try {
        const result = JSON.parse(discovery.result_json) as any;
        const rounds = Array.isArray(result.rounds) ? result.rounds : [];
        return {
            discoveryRounds: rounds.length,
            queriesGenerated: rounds.reduce((sum:number, round:any) => sum + (Number.isFinite(round?.queries) ? Number(round.queries) : 0), 0),
            networkRequests: Number.isFinite(result.usage?.network) ? Number(result.usage.network) : 0,
            newSources: rounds.reduce((sum:number, round:any) => sum + (Number.isFinite(round?.fetched) ? Number(round.fetched) : 0), 0),
            newFindings: rounds.reduce((sum:number, round:any) => sum + (Number.isFinite(round?.claims) ? Number(round.claims) : 0), 0) + (Number.isFinite(result.localReview?.evidenceFound) ? Number(result.localReview.evidenceFound) : 0),
        };
    } catch { return undefined; }
}

export function isNoCoverageResearchRework(db: Database.Database, jobId: string, researchStageRunId: string): NoCoverageResearchMetrics | undefined {
    const metrics = getNoCoverageResearchMetrics(db, researchStageRunId);
    if (!metrics || metrics.discoveryRounds !== 0 || metrics.queriesGenerated !== 0 || metrics.networkRequests !== 0 || metrics.newSources !== 0 || metrics.newFindings !== 0) return undefined;
    const started = db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_generation_rework_started' ORDER BY id DESC").all(jobId) as {payload_json:string}[];
    for (const row of started) {
        try {
            const payload = JSON.parse(row.payload_json) as any;
            if (payload.newResearchStageRunId === researchStageRunId && payload.sourceScriptGenerationStageRunId && payload.sourceResearchValidationStageRunId) return metrics;
        } catch { /* ignore malformed audit rows */ }
    }
    return undefined;
}

function objectiveFromPayload(payload: any): string | undefined {
    return typeof payload?.researchObjective === "string" && payload.researchObjective.trim()
        ? payload.researchObjective.slice(0, 2000)
        : undefined;
}

/** Block an ineffective validation rework and append a fresh research rework. */
export function reworkUnexecutedResearchValidationToResearch(db: Database.Database, jobId: string, reason: ResearchReworkRecoveryReason = "research_rework_no_effective_discovery"): JobRecord {
    if (!(RESEARCH_REWORK_RECOVERY_REASONS as readonly string[]).includes(reason)) throw new Error("Unsupported research rework recovery reason");
    return db.transaction((): JobRecord => {
        const job = getJobById(db, jobId);
        if (!job) throw new Error(`Job not found: ${jobId}`);
        if (job.status !== "running" || job.current_stage !== "research_validation") throw new Error("Research recovery requires a running job at research_validation");
        const validations = db.prepare("SELECT id,rowid,input_json,output_json,error,attempt,status FROM stage_runs WHERE job_id=? AND stage='research_validation' AND status='running' ORDER BY rowid DESC").all(jobId) as {id:string;rowid:number;input_json:string|null;output_json:string|null;error:string|null;attempt:number;status:string}[];
        if (validations.length !== 1) throw new Error(validations.length ? "Multiple active research_validation stage runs" : "No active research_validation stage run");
        const validation = validations[0]!;
        if (validation.output_json) throw new Error("Cannot recover a research_validation attempt with persisted output");
        if (validation.error) throw new Error("Cannot recover a research_validation attempt with an execution error");
        const binding = parseStageParentBinding(validation.input_json)?.parentResearchStageRunId;
        if (!binding) throw new Error("Research validation attempt has no explicit research parent binding");
        const parent = db.prepare("SELECT id,rowid,attempt,status,output_json,input_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research' AND status='completed'").get(binding, jobId) as {id:string;rowid:number;attempt:number;status:string;output_json:string|null;input_json:string|null}|undefined;
        if (!parent) throw new Error("Bound research parent is missing or not completed");
        if (parent.rowid >= validation.rowid) throw new Error("Bound research parent must precede the validation attempt");
        if (db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND stage='research' AND rowid>? ").get(jobId, parent.rowid)) throw new Error("A newer research attempt already exists");
        if (db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND stage='research_validation' AND rowid>? ").get(jobId, validation.rowid)) throw new Error("A newer research_validation attempt already exists");
        if (db.prepare("SELECT 1 FROM approvals WHERE job_id=? AND status='pending'").get(jobId)) throw new Error("Pending downstream approval blocks research recovery");
        const reworkRows = db.prepare("SELECT id,payload_json FROM events WHERE job_id=? AND type='script_generation_rework_started' ORDER BY id DESC").all(jobId) as {id:number;payload_json:string}[];
        let original: {eventId:number;payload:any}|undefined;
        for (const row of reworkRows) {
            try { const payload = JSON.parse(row.payload_json) as any; if (payload.newResearchStageRunId === parent.id) { original = {eventId:row.id,payload}; break; } } catch { /* ignore malformed rows */ }
        }
        if (!original) throw new Error("Bound research parent is not a script rework attempt");
        if (!(SCRIPT_RESEARCH_REWORK_REASONS as readonly string[]).includes(original.payload.reworkReason)) throw new Error("Bound research parent has an unsupported rework reason");
        if (typeof original.payload.sourceScriptGenerationStageRunId !== "string" || typeof original.payload.sourceResearchValidationStageRunId !== "string" || !objectiveFromPayload(original.payload)) throw new Error("Bound research rework context is incomplete");
        const sourceScriptRow = db.prepare("SELECT 1 FROM stage_runs WHERE id=? AND job_id=? AND stage='script_generation'").get(original.payload.sourceScriptGenerationStageRunId, jobId);
        const sourceValidationRow = db.prepare("SELECT 1 FROM stage_runs WHERE id=? AND job_id=? AND stage='research_validation' AND status='completed'").get(original.payload.sourceResearchValidationStageRunId, jobId);
        if (!sourceScriptRow || !sourceValidationRow) throw new Error("Bound research rework source lineage is missing");
        const metrics = isNoCoverageResearchRework(db, jobId, parent.id);
        if (!metrics) throw new Error("Bound research parent has effective discovery or is not an authorized rework");
        const sourceScript = original.payload.sourceScriptGenerationStageRunId;
        const sourceValidation = original.payload.sourceResearchValidationStageRunId;
        const objective = objectiveFromPayload(original.payload)!;
        const blockMessage = "research_rework_no_effective_discovery: bound research rework completed without executing discovery";
        const blocked = db.prepare("UPDATE stage_runs SET status='blocked',error=?,finished_at=CURRENT_TIMESTAMP WHERE id=? AND status='running' AND output_json IS NULL").run(blockMessage, validation.id);
        if (blocked.changes !== 1) throw new Error("Research recovery aborted because validation state changed");
        const jobUpdate = db.prepare("UPDATE jobs SET current_stage='research',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='running' AND current_stage='research_validation'").run(jobId);
        if (jobUpdate.changes !== 1) throw new Error("Research recovery aborted because job state changed");
        const recoveryEventPayload = { recoveryReason:reason, sourceNoCoverageResearchStageRunId:parent.id, blockedResearchValidationStageRunId:validation.id, sourceScriptGenerationStageRunId:sourceScript, sourceResearchValidationStageRunId:sourceValidation, originalReworkEventId:original.eventId, metrics };
        const recoveryEventId = db.prepare("INSERT INTO events(job_id,type,payload_json) VALUES(?,?,?)").run(jobId,"research_rework_no_effective_discovery_recovered",JSON.stringify({action:"research_rework_no_effective_discovery_recovered",actor:"harness",tool:"research",risk_class:"low",result:"started",...recoveryEventPayload})).lastInsertRowid as number;
        const newResearchId = createStageRun(db, jobId, "research", { reworkContext:{ reason: original.payload.reworkReason, objective, sourceScriptGenerationStageRunId:sourceScript, sourceResearchValidationStageRunId:sourceValidation }, recoveryReason:reason, sourceNoCoverageResearchStageRunId:parent.id, blockedResearchValidationStageRunId:validation.id });
        appendResearchEvent(db, jobId, "script_generation_rework_started", { reworkReason:original.payload.reworkReason, sourceScriptGenerationStageRunId:sourceScript, sourceResearchValidationStageRunId:sourceValidation, newResearchStageRunId:newResearchId, researchObjective:objective, recoveryReason:reason, sourceNoCoverageResearchStageRunId:parent.id, blockedResearchValidationStageRunId:validation.id, sourceRecoveryEventId:recoveryEventId });
        const updated = getJobById(db, jobId); if (!updated) throw new Error("Recovered job could not be read back"); return updated;
    })();
}

/**
 * Recover a rework whose discovery did execute but completed under the old
 * generic-gate semantics before producing any useful new material. Historical
 * stage and candidate rows are left untouched; the validation is blocked and
 * a fresh, append-only research attempt receives the original rework context.
 */
export function reworkCompletedResearchValidationToResearch(db: Database.Database, jobId: string, reason: ResearchReworkRecoveryReason = "research_rework_no_meaningful_coverage"): JobRecord {
    if (reason !== "research_rework_no_meaningful_coverage") throw new Error("Unsupported completed-rework recovery reason");
    return db.transaction((): JobRecord => {
        const job=getJobById(db,jobId);
        if (!job) throw new Error(`Job not found: ${jobId}`);
        if (job.status !== "running" || job.current_stage !== "research_validation") throw new Error("Research recovery requires a running job at research_validation");
        const validations=db.prepare("SELECT id,rowid,input_json,output_json,error,attempt FROM stage_runs WHERE job_id=? AND stage='research_validation' AND status='running' ORDER BY rowid DESC").all(jobId) as {id:string;rowid:number;input_json:string|null;output_json:string|null;error:string|null;attempt:number}[];
        if (validations.length !== 1) throw new Error(validations.length ? "Multiple active research_validation stage runs" : "No active research_validation stage run");
        const validation=validations[0]!;
        if (validation.output_json || validation.error) throw new Error("Research validation attempt has already executed");
        const parentId=parseStageParentBinding(validation.input_json)?.parentResearchStageRunId;
        if (!parentId) throw new Error("Research validation attempt has no explicit research parent binding");
        const parent=db.prepare("SELECT id,rowid,attempt,status,output_json,input_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research' AND status='completed'").get(parentId,jobId) as {id:string;rowid:number;attempt:number;status:string;output_json:string|null;input_json:string|null}|undefined;
        if (!parent || parent.rowid>=validation.rowid) throw new Error("Bound research parent is missing or out of order");
        if (db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND stage='research' AND rowid>? ").get(jobId,parent.rowid)) throw new Error("A newer research attempt already exists");
        if (db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND stage='research_validation' AND rowid>? ").get(jobId,validation.rowid)) throw new Error("A newer research_validation attempt already exists");
        if (db.prepare("SELECT 1 FROM approvals WHERE job_id=? AND status='pending'").get(jobId)) throw new Error("Pending downstream approval blocks research recovery");
        const events=db.prepare("SELECT id,payload_json FROM events WHERE job_id=? AND type='script_generation_rework_started' ORDER BY id DESC").all(jobId) as {id:number;payload_json:string}[];
        let original:{eventId:number;payload:any}|undefined;
        for(const row of events){try{const p=JSON.parse(row.payload_json) as any;if(p.newResearchStageRunId===parent.id){original={eventId:row.id,payload:p};break;}}catch{/* malformed audit rows are ignored */}}
        if(!original) throw new Error("Bound research parent is not a script rework attempt");
        if(!SCRIPT_RESEARCH_REWORK_REASONS.includes(original.payload.reworkReason as ScriptResearchReworkReason)) throw new Error("Bound research rework reason is not authorized");
        const sourceScript=original.payload.sourceScriptGenerationStageRunId, sourceValidation=original.payload.sourceResearchValidationStageRunId, objective=objectiveFromPayload(original.payload);
        if(typeof sourceScript!=="string" || typeof sourceValidation!=="string" || !objective) throw new Error("Bound research rework context is incomplete");
        if(!db.prepare("SELECT 1 FROM stage_runs WHERE id=? AND job_id=? AND stage='script_generation'").get(sourceScript,jobId)) throw new Error("Bound source script lineage is missing");
        if(!db.prepare("SELECT 1 FROM stage_runs WHERE id=? AND job_id=? AND stage='research_validation' AND status='completed'").get(sourceValidation,jobId)) throw new Error("Bound source validation lineage is missing");
        let parentOutput:any;try{parentOutput=JSON.parse(parent.output_json ?? "");}catch{throw new Error("Bound research output is invalid");}
        const discoveryId=parentOutput?.researchRunId;
        const discovery=db.prepare("SELECT result_json,status FROM research_discovery_runs WHERE id=? AND job_id=? AND status='completed'").get(discoveryId,jobId) as {result_json:string|null;status:string}|undefined;
        if(!discovery?.result_json) throw new Error("Bound research discovery history is missing");
        let result:any;try{result=JSON.parse(discovery.result_json);}catch{throw new Error("Bound discovery result is invalid");}
        const rounds=Array.isArray(result.rounds)?result.rounds:[];
        const queriesGenerated=rounds.reduce((n:number,r:any)=>n+(Number.isFinite(r?.queries)?Number(r.queries):0),0);
        const networkRequests=Number.isFinite(result.usage?.network)?Number(result.usage.network):0;
        const newSources=rounds.reduce((n:number,r:any)=>n+(Number.isFinite(r?.fetched)?Number(r.fetched):0),0);
        const newFindings=rounds.reduce((n:number,r:any)=>n+(Number.isFinite(r?.claims)?Number(r.claims):0),0)+(Number.isFinite(result.localReview?.evidenceFound)?Number(result.localReview.evidenceFound):0);
        if(rounds.length===0 || queriesGenerated===0 || networkRequests===0) throw new Error("Bound research rework did not execute discovery; use the no-effective-discovery recovery");
        if(newSources>0 || newFindings>0) throw new Error("Bound research rework produced meaningful new coverage");
        if(result.stopReason!="approval_required") throw new Error("Bound research rework has no unresolved candidate-approval completion state");
        const metrics={discoveryRounds:rounds.length,queriesGenerated,networkRequests,newSources,newFindings,approvalRequired:rounds.reduce((n:number,r:any)=>n+(Number.isFinite(r?.approvalRequired)?Number(r.approvalRequired):0),0)};
        const blockMessage="research_rework_no_meaningful_coverage: discovery completed without meaningful new coverage";
        const blocked=db.prepare("UPDATE stage_runs SET status='blocked',error=?,finished_at=CURRENT_TIMESTAMP WHERE id=? AND status='running' AND output_json IS NULL").run(blockMessage,validation.id);
        if(blocked.changes!==1) throw new Error("Research recovery aborted because validation state changed");
        const jobUpdate=db.prepare("UPDATE jobs SET current_stage='research',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='running' AND current_stage='research_validation'").run(jobId);
        if(jobUpdate.changes!==1) throw new Error("Research recovery aborted because job state changed");
        const recoveryEventId=db.prepare("INSERT INTO events(job_id,type,payload_json) VALUES(?,?,?)").run(jobId,"research_rework_no_meaningful_coverage_recovered",JSON.stringify({action:"research_rework_no_meaningful_coverage_recovered",actor:"harness",tool:"research",risk_class:"low",result:"started",recoveryReason:reason,sourceResearchStageRunId:parent.id,blockedResearchValidationStageRunId:validation.id,sourceScriptGenerationStageRunId:sourceScript,sourceResearchValidationStageRunId:sourceValidation,originalReworkEventId:original.eventId,metrics})).lastInsertRowid as number;
        const newResearchId=createStageRun(db,jobId,"research",{reworkContext:{reason:original.payload.reworkReason,objective,sourceScriptGenerationStageRunId:sourceScript,sourceResearchValidationStageRunId:sourceValidation},recoveryReason:reason,sourceResearchStageRunId:parent.id,blockedResearchValidationStageRunId:validation.id});
        appendResearchEvent(db,jobId,"script_generation_rework_started",{reworkReason:original.payload.reworkReason,sourceScriptGenerationStageRunId:sourceScript,sourceResearchValidationStageRunId:sourceValidation,newResearchStageRunId:newResearchId,researchObjective:objective,recoveryReason:reason,sourceResearchStageRunId:parent.id,blockedResearchValidationStageRunId:validation.id,sourceRecoveryEventId:recoveryEventId});
        const updated=getJobById(db,jobId);if(!updated)throw new Error("Recovered job could not be read back");return updated;
    })();
}

/** Reopen only a rejected script review as a fresh script-generation attempt. */
export function reworkRejectedScriptApproval(db:Database.Database,jobId:string):JobRecord {
    const transaction=db.transaction(():JobRecord=>{
        const job=getJobById(db,jobId);
        if(!job) throw new Error(`Job not found: ${jobId}`);
        if(job.status!=="waiting_approval" || job.current_stage!=="script_approval") throw new Error("Script rework requires a rejected script approval at script_approval");
        const active=db.prepare("SELECT id,rowid FROM stage_runs WHERE job_id=? AND stage='script_approval' AND status='running' ORDER BY rowid DESC").all(jobId) as {id:string;rowid:number}[];
        if(active.length!==1) throw new Error(active.length?"Multiple active script approval stage runs":"No active script approval stage run");
        if(db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND status='running' AND id<>?").get(jobId,active[0]!.id)) throw new Error("Another stage is already running");
        const approval=db.prepare("SELECT id,status,stage_run_id,note FROM approvals WHERE job_id=? AND stage='script_approval' AND stage_run_id=?").get(jobId,active[0]!.id) as {id:string;status:string;stage_run_id:string;note:string|null}|undefined;
        if(!approval || approval.status!=="rejected" || approval.stage_run_id!==active[0]!.id) throw new Error("Current script approval is not rejected or is bound to another stage run");
        const previous=db.prepare("SELECT id,attempt,output_json,rowid FROM stage_runs WHERE job_id=? AND stage='script_generation' AND status='completed' AND rowid<? ORDER BY rowid DESC LIMIT 1").get(jobId,active[0]!.rowid) as {id:string;attempt:number;output_json:string|null;rowid:number}|undefined;
        if(!previous) throw new Error("Completed script generation attempt is missing");
        assertScriptGenerationOutput(db,jobId,previous.output_json,previous.id);
        if(db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND stage='script_generation' AND rowid>?").get(jobId,previous.rowid)) throw new Error("A newer script generation attempt already exists");
        const close=db.prepare("UPDATE stage_runs SET status='completed',finished_at=CURRENT_TIMESTAMP WHERE id=? AND status='running'").run(active[0]!.id);
        if(close.changes!==1) throw new Error("Rejected script approval state changed");
        assertJobTransition("waiting_approval","running");
        const jobUpdate=db.prepare("UPDATE jobs SET status='running',current_stage='script_generation',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='waiting_approval' AND current_stage='script_approval'").run(jobId);
        if(jobUpdate.changes!==1) throw new Error("Script rework aborted because job state changed");
        const newStageRunId=createStageRun(db,jobId,"script_generation");
        insertEvent(db,jobId,"script_rework_started",{rejectedApprovalStageRunId:active[0]!.id,rejectedApprovalId:approval.id,previousScriptStageRunId:previous.id,newScriptStageRunId:newStageRunId,previousAttempt:previous.attempt,newAttempt:previous.attempt+1});
        const updated=getJobById(db,jobId);if(!updated)throw new Error("Reworked job could not be read back");return updated;
    });
    return transaction();
}

/** Reject a render in QA and open one append-only render attempt. */
export function reworkRenderQaToRender(db: Database.Database, jobId: string, reason: RenderReworkReason, expectedQaStageRunId?: string, expectedSourceRenderStageRunId?: string): JobRecord {
    if (!RENDER_REWORK_REASONS.includes(reason)) throw new Error("Unsupported render rework reason");
    return db.transaction((): JobRecord => {
        const job = getJobById(db, jobId);
        if (!job) throw new Error(`Job not found: ${jobId}`);
        if (job.status !== "running" || job.current_stage !== "render_qa") throw new Error("Render rework requires a running job at render_qa");
        const qaRuns = db.prepare("SELECT id,rowid,status,output_json FROM stage_runs WHERE job_id=? AND stage='render_qa' AND status='running' ORDER BY rowid DESC").all(jobId) as {id:string;rowid:number;status:string;output_json:string|null}[];
        if (qaRuns.length !== 1) throw new Error(qaRuns.length ? "Multiple active render_qa stage runs" : "No active render_qa stage run");
        const qa = qaRuns[0]!;
        if (expectedQaStageRunId && expectedQaStageRunId !== qa.id) throw new Error("Render QA stage run changed since the operator loaded this job");
        if (qa.output_json) {
            const output = RenderQaOutputSchema.parse(JSON.parse(qa.output_json));
            if (output.verdict !== "fail") throw new Error("Only failed render_qa results can be reworked");
        }
        if (db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND status='running' AND id<>?").get(jobId, qa.id)) throw new Error("Another stage is already running");
        const source = db.prepare("SELECT id,rowid,status,output_json FROM stage_runs WHERE job_id=? AND stage='render' AND status='completed' AND rowid<? ORDER BY rowid DESC LIMIT 1").get(jobId, qa.rowid) as {id:string;rowid:number;status:string;output_json:string|null}|undefined;
        if (!source) throw new Error("Completed render source is missing");
        if (expectedSourceRenderStageRunId && expectedSourceRenderStageRunId !== source.id) throw new Error("Render source changed since the operator loaded this job");
        assertRenderOutput(db, jobId, { id: source.id, rowid: source.rowid, output_json: source.output_json });
        if (db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND stage='render' AND rowid>? ").get(jobId, source.rowid)) throw new Error("A newer render attempt already exists");
        const closed = db.prepare("UPDATE stage_runs SET status='blocked',error=?,finished_at=CURRENT_TIMESTAMP WHERE id=? AND status='running'").run(reason, qa.id);
        if (closed.changes !== 1) throw new Error("Render rework aborted because QA state changed");
        const moved = db.prepare("UPDATE jobs SET current_stage='render',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='running' AND current_stage='render_qa'").run(jobId);
        if (moved.changes !== 1) throw new Error("Render rework aborted because job state changed");
        const newRender = createStageRun(db, jobId, "render", { renderReworkContext: { reason, sourceRenderQaStageRunId: qa.id, rejectedRenderStageRunId: source.id } });
        appendResearchEvent(db, jobId, "render_qa_reworked_to_render", { sourceRenderQaStageRunId: qa.id, rejectedRenderStageRunId: source.id, newRenderStageRunId: newRender, reason });
        const updated = getJobById(db, jobId);
        if (!updated) throw new Error("Reworked job could not be read back");
        return updated;
    })();
}

export function assertResearchStageOutput(db:Database.Database,jobId:string,outputJson:string|null):ResearchStageOutput {
    if(!outputJson)throw new Error("Research stage cannot advance without a valid research output");
    let parsed:unknown;try{parsed=JSON.parse(outputJson);}catch{throw new Error("Research stage output is not valid JSON");}
    const output=ResearchStageOutputSchema.parse(parsed);
    const discovery=db.prepare("SELECT id,job_id,status,research_stage_run_id FROM research_discovery_runs WHERE id=?").get(output.researchRunId) as {id:string;job_id:string;status:string;research_stage_run_id:string|null}|undefined;
    if(!discovery || discovery.job_id!==jobId || discovery.status!=="completed")throw new Error("Research stage output references invalid research history");
    if(output.evidenceReuse){
        if(output.evidenceReuse.sourceDiscoveryRunId!==output.researchRunId||output.evidenceReuse.sourceResearchStageRunId!==discovery.research_stage_run_id||
            output.evidenceReuse.reason!=="fresh_verification_over_persisted_evidence")throw new Error("Research stage output evidence reuse binding is invalid");
        const source=db.prepare("SELECT stage,status FROM stage_runs WHERE id=? AND job_id=?").get(output.evidenceReuse.sourceResearchStageRunId,jobId) as {stage:string;status:string}|undefined;
        if(!source||source.stage!=="research"||source.status!=="failed")throw new Error("Research stage output evidence reuse source is invalid");
    }
    const verification=db.prepare("SELECT job_id,status,summary_json FROM research_verification_runs WHERE id=?").get(output.verificationRunId) as {job_id:string;status:string;summary_json:string}|undefined;
    if(!verification || verification.job_id!==jobId || verification.status!=="completed")throw new Error("Research stage output references invalid verification history");
    let summary:unknown;try{summary=JSON.parse(verification.summary_json);}catch{throw new Error("Research verification summary is not valid JSON");}
    if(typeof summary!=="object" || summary===null || (summary as {enoughEvidenceForScript?:unknown}).enoughEvidenceForScript!==true ||
        (summary as {humanReviewRequired?:unknown}).humanReviewRequired===true || (summary as {gateBlockers?:unknown[]}).gateBlockers?.length!==0)
        throw new Error("Research stage output gate does not match persisted verification");
    const groupIds=[...output.research.verifiedGroupIds,...output.research.removableGroupIds];
    if(groupIds.some(groupId=>!(db.prepare("SELECT 1 FROM research_claim_groups WHERE id=? AND job_id=?").get(groupId,jobId))))
        throw new Error("Research stage output references an unknown claim group");
    return output;
}

export function assertResearchValidationOutput(db:Database.Database,jobId:string,outputJson:string|null,validationStageRunId?:string):ResearchValidationOutput {
    if(!outputJson) throw new Error("Research validation stage cannot advance without a valid validation output");
    let parsed:unknown; try { parsed=JSON.parse(outputJson); } catch { throw new Error("Research validation output is not valid JSON"); }
    const output=ResearchValidationOutputSchema.parse(parsed);
    if(!output.validation.passed || !output.validation.enoughEvidenceForScript || output.validation.blockers.length) throw new Error("Research validation output gate is not passing");
    const validationRun = validationStageRunId
        ? db.prepare("SELECT rowid,input_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research_validation'").get(validationStageRunId,jobId) as {rowid:number;input_json:string|null}|undefined
        : db.prepare("SELECT rowid,input_json FROM stage_runs WHERE job_id=? AND stage='research_validation' AND status='running' ORDER BY rowid DESC LIMIT 1").get(jobId) as {rowid:number;input_json:string|null}|undefined;
    if(!validationRun) throw new Error("Research validation stage run is missing");
    const stage=db.prepare("SELECT id,job_id,status,output_json,rowid FROM stage_runs WHERE id=? AND stage='research' AND job_id=? AND status='completed'").get(output.researchStageRunId,jobId) as {id:string;job_id:string;status:string;output_json:string|null;rowid:number}|undefined;
    if(!stage) throw new Error("Research validation output references invalid research stage run");
    const explicitParent=parseStageParentBinding(validationRun.input_json)?.parentResearchStageRunId;
    const immediatelyBound=explicitParent
        ? (stage.id===explicitParent ? stage : undefined)
        : db.prepare("SELECT id,rowid FROM stage_runs WHERE job_id=? AND stage='research' AND status='completed' AND rowid<? ORDER BY rowid DESC LIMIT 1").get(jobId,validationRun.rowid) as {id:string;rowid:number}|undefined;
    if(!immediatelyBound || immediatelyBound.id!==stage.id || stage.rowid>=validationRun.rowid) throw new Error("Research validation output is not bound to its parent research stage run");
    const research=assertResearchStageOutput(db,jobId,stage.output_json);
    const carriedForward=new Set(research.research.carriedForwardVerifiedGroupIds ?? []);
    let carriedValidation: ResearchValidationOutput | undefined;
    if (carriedForward.size) {
        let researchInput:any; try { researchInput=JSON.parse(stage.output_json ? (db.prepare("SELECT input_json FROM stage_runs WHERE id=?").get(stage.id) as {input_json:string|null}).input_json ?? "{}" : "{}"); } catch { throw new Error("Rework research input is not valid JSON"); }
        const sourceValidationId=researchInput.reworkContext?.sourceResearchValidationStageRunId;
        if(sourceValidationId!==research.research.carriedForwardFromResearchValidationStageRunId) throw new Error("Rework manifest source validation binding is invalid");
        const source=db.prepare("SELECT id,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research_validation' AND status='completed'").get(sourceValidationId,jobId) as {id:string;output_json:string|null}|undefined;
        if(!source) throw new Error("Carried-forward research validation is missing");
        carriedValidation=assertResearchValidationOutput(db,jobId,source.output_json,source.id);
    }
    if(research.researchRunId!==output.researchRunId || research.verificationRunId!==output.verificationRunId) throw new Error("Research validation output does not match its research handoff");
    const verification=db.prepare("SELECT job_id,status,summary_json FROM research_verification_runs WHERE id=?").get(output.verificationRunId) as {job_id:string;status:string;summary_json:string}|undefined;
    if(!verification || verification.job_id!==jobId || verification.status!=="completed") throw new Error("Research validation output references invalid verification history");
    let summary:unknown; try {summary=JSON.parse(verification.summary_json);} catch {throw new Error("Research verification summary is not valid JSON");}
    if(typeof summary!=="object" || summary===null || (summary as {enoughEvidenceForScript?:unknown}).enoughEvidenceForScript!==true || (summary as {gateBlockers?:unknown[]}).gateBlockers?.length!==0) throw new Error("Research validation references a failing research gate");
    const verified=new Set(research.research.verifiedGroupIds), removable=new Set(research.research.removableGroupIds);
    if(output.scriptEvidence.verifiedGroupIds.some(id=>!verified.has(id)) || output.scriptEvidence.excludedGroupIds.some(id=>!removable.has(id))) throw new Error("Research validation group references do not match the research handoff");
    if(output.scriptEvidence.verifiedGroupIds.some(id=>removable.has(id))) throw new Error("Removable group included in script evidence");
    const seen=new Set<string>();
    const seenGroups=new Set<string>();
    for(const claim of output.scriptEvidence.claims){
        if(seen.has(claim.claimId)) throw new Error("Duplicate script evidence claim"); seen.add(claim.claimId);
        if(!verified.has(claim.groupId) || removable.has(claim.groupId)) throw new Error("Script evidence claim belongs to an ineligible group");
        seenGroups.add(claim.groupId);
        const carriedClaim=carriedValidation?.scriptEvidence.claims.find(candidate=>candidate.claimId===claim.claimId && candidate.groupId===claim.groupId);
        if(carriedClaim){
            if(claim.evidence.text!==carriedClaim.evidence.text || claim.sourceId!==carriedClaim.sourceId) throw new Error("Carried script evidence does not match its source validation lineage");
            continue;
        }
        const row=db.prepare(`SELECT c.id,m.group_id,c.source_id,c.evidence_text,c.job_id,c.evidence_verified,m.run_id
            FROM research_claims c JOIN research_claim_group_members m ON m.claim_id=c.id AND m.group_id=? AND m.run_id=?
            WHERE c.id=? AND c.job_id=?`).get(claim.groupId,output.verificationRunId,claim.claimId,jobId) as {id:string;group_id:string;source_id:string;evidence_text:string;job_id:string;evidence_verified:number;run_id:string}|undefined;
        if(!row || row.evidence_verified!==1 || row.evidence_text!==claim.evidence.text) throw new Error("Script evidence claim is not a persisted verified excerpt");
        if(!db.prepare("SELECT 1 FROM research_sources WHERE id=? AND job_id=?").get(row.source_id,jobId)) throw new Error("Script evidence source does not belong to this job");
        const classification=db.prepare("SELECT source_tier FROM research_source_classifications WHERE run_id=? AND source_id=?").get(output.verificationRunId,row.source_id) as {source_tier:string|null}|undefined;
        if(!classification || !["A","B"].includes(classification.source_tier ?? "")) throw new Error("Script evidence source authority is invalid");
    }
    if(!output.scriptEvidence.claims.length) throw new Error("Research validation output contains no eligible script claims");
    if([...verified].some(id=>!seenGroups.has(id))) throw new Error("Research validation output omits a verified group");
    return output;
}

export interface FinalizeResearchValidationCheckpointInput {
    jobId:string;
    researchStageRunId:string;
    validationStageRunId:string;
    verificationRunId:string;
    completionAuditEventId:number;
}

/**
 * Complete a persisted research-validation checkpoint without creating or
 * advancing into script generation. State and its append-only audit record
 * commit together; retries with the same identities are idempotent.
 */
export function finalizeResearchValidationCheckpoint(
    db:Database.Database,
    input:FinalizeResearchValidationCheckpointInput,
):{status:"completed";alreadyFinalized:boolean;auditEventId:number;validationStageRunId:string} {
    const operationId=`research-validation-checkpoint:${input.validationStageRunId}`;
    return db.transaction(():{status:"completed";alreadyFinalized:boolean;auditEventId:number;validationStageRunId:string}=>{
        const existing=db.prepare("SELECT id,payload_json FROM events WHERE job_id=? AND type='research_validation_checkpoint_finalized' ORDER BY id DESC")
            .all(input.jobId) as {id:number;payload_json:string|null}[];
        const prior=existing.find(event=>{try{return JSON.parse(event.payload_json??"{}").operationId===operationId;}catch{return false;}});
        const stage=db.prepare("SELECT id,job_id,stage,status,attempt,input_json,output_json,error,started_at,finished_at FROM stage_runs WHERE id=?")
            .get(input.validationStageRunId) as {id:string;job_id:string;stage:string;status:string;attempt:number;input_json:string|null;output_json:string|null;error:string|null;started_at:string|null;finished_at:string|null}|undefined;
        const job=db.prepare("SELECT id,status,current_stage FROM jobs WHERE id=?").get(input.jobId) as {id:string;status:string;current_stage:string|null}|undefined;
        if(!stage||stage.job_id!==input.jobId||stage.stage!=="research_validation")throw new Error("research_validation_checkpoint_stage_identity_mismatch");
        if(!job||job.status!=="running"||job.current_stage!=="research_validation")throw new Error("research_validation_checkpoint_job_state_mismatch");

        if(stage.status==="completed"){
            if(!prior)throw new Error("research_validation_checkpoint_completed_without_audit");
            const p=JSON.parse(prior.payload_json??"{}");
            if(p.researchStageRunId!==input.researchStageRunId||p.validationStageRunId!==input.validationStageRunId||p.verificationRunId!==input.verificationRunId)
                throw new Error("research_validation_checkpoint_idempotency_binding_mismatch");
            const output=assertResearchValidationOutput(db,input.jobId,stage.output_json,input.validationStageRunId);
            if(output.researchStageRunId!==input.researchStageRunId||output.verificationRunId!==input.verificationRunId)
                throw new Error("research_validation_checkpoint_output_binding_mismatch");
            return {status:"completed",alreadyFinalized:true,auditEventId:prior.id,validationStageRunId:stage.id};
        }
        if(stage.status!=="running"||stage.error!==null||stage.finished_at!==null||!stage.output_json)
            throw new Error("research_validation_checkpoint_not_running_with_output");
        if(prior)throw new Error("research_validation_checkpoint_audit_exists_before_finalization");
        const active=db.prepare("SELECT id,stage FROM stage_runs WHERE job_id=? AND status='running'").all(input.jobId) as {id:string;stage:string}[];
        if(active.length!==1||active[0]!.id!==input.validationStageRunId||active[0]!.stage!=="research_validation")
            throw new Error("research_validation_checkpoint_conflicting_stage_run");

        if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='operator_executions'").get()){
            const activeExecution=db.prepare("SELECT 1 FROM operator_executions WHERE job_id=? AND status IN ('queued','executing') LIMIT 1").get(input.jobId);
            if(activeExecution)throw new Error("research_validation_checkpoint_active_operator_execution");
        }
        if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='operator_orchestrations'").get()){
            const activeOrchestration=db.prepare("SELECT 1 FROM operator_orchestrations WHERE job_id=? AND status IN ('running','waiting_approval','blocked_prerequisite','paused_failure','paused_operator','interrupted') LIMIT 1").get(input.jobId);
            if(activeOrchestration)throw new Error("research_validation_checkpoint_active_operator_orchestration");
        }

        const output=assertResearchValidationOutput(db,input.jobId,stage.output_json,input.validationStageRunId);
        if(output.researchStageRunId!==input.researchStageRunId||output.verificationRunId!==input.verificationRunId)
            throw new Error("research_validation_checkpoint_output_binding_mismatch");
        const original=db.prepare("SELECT id,type,payload_json FROM events WHERE id=? AND job_id=?")
            .get(input.completionAuditEventId,input.jobId) as {id:number;type:string;payload_json:string|null}|undefined;
        if(!original||original.type!=="phase_4c4h_fresh_validation_completed")throw new Error("research_validation_checkpoint_completion_event_missing");
        let originalPayload:any;try{originalPayload=JSON.parse(original.payload_json??"");}catch{throw new Error("research_validation_checkpoint_completion_event_invalid");}
        if(originalPayload.researchStageRunId!==input.researchStageRunId||originalPayload.verificationRunId!==input.verificationRunId||
            originalPayload.validationPassed!==true||!Array.isArray(originalPayload.scriptClaimIds)||
            JSON.stringify(originalPayload.scriptClaimIds)!==JSON.stringify(output.scriptEvidence.claims.map(claim=>claim.claimId)))
            throw new Error("research_validation_checkpoint_completion_event_binding_mismatch");
        const recordedValidationStageRunId=originalPayload.validationStageRunId;
        if(recordedValidationStageRunId!==input.researchStageRunId&&recordedValidationStageRunId!==input.validationStageRunId)
            throw new Error("research_validation_checkpoint_audit_reference_unexpected");

        const completed=db.prepare("UPDATE stage_runs SET status='completed',finished_at=CURRENT_TIMESTAMP WHERE id=? AND job_id=? AND stage='research_validation' AND status='running' AND output_json=? AND error IS NULL")
            .run(input.validationStageRunId,input.jobId,stage.output_json);
        if(completed.changes!==1)throw new Error("research_validation_checkpoint_stage_raced");

        const auditEventId=appendResearchEvent(db,input.jobId,"research_validation_checkpoint_finalized",{
            operationId,
            researchStageRunId:input.researchStageRunId,
            validationStageRunId:input.validationStageRunId,
            verificationRunId:input.verificationRunId,
            validationOutputSha256:crypto.createHash("sha256").update(stage.output_json,"utf8").digest("hex"),
            originalCompletionAuditEventId:original.id,
            originalCompletionAuditType:original.type,
            correctedField:"validationStageRunId",
            previouslyRecordedValue:recordedValidationStageRunId,
            correctValue:input.validationStageRunId,
            auditReferenceCorrected:recordedValidationStageRunId!==input.validationStageRunId,
            correctionReason:recordedValidationStageRunId!==input.validationStageRunId
                ? "Historical completion event referenced the research stage-run as the validation stage-run."
                : null,
            completionMode:"checkpoint_only_no_pipeline_advance",
            jobStatusRetained:job.status,
            currentStageRetained:job.current_stage,
            scriptStageCreated:false,
            scriptGenerationExecuted:false,
        });
        return {status:"completed",alreadyFinalized:false,auditEventId,validationStageRunId:input.validationStageRunId};
    }).immediate();
}

export function assertScriptGenerationOutput(db:Database.Database,jobId:string,outputJson:string|null,scriptStageRunId?:string):ScriptGenerationOutput {
    if(!outputJson) throw new Error("Script generation stage cannot advance without a valid script output");
    let parsed:unknown;try{parsed=JSON.parse(outputJson);}catch{throw new Error("Script generation output is not valid JSON");}
    const output=AnyScriptGenerationOutputSchema.parse(parsed);
    if(output.version!==3){
        if(!output.grounding.factualValidationPassed || output.grounding.unsupportedClaimIds.length) throw new Error("Script grounding gate is not passing");
        if(new Set(output.grounding.allowedClaimIds).size!==output.grounding.allowedClaimIds.length || new Set(output.grounding.usedClaimIds).size!==output.grounding.usedClaimIds.length || output.grounding.usedClaimIds.some(id=>!output.grounding.allowedClaimIds.includes(id))) throw new Error("Script grounding claim references are invalid");
    }
    const scriptRun=scriptStageRunId ? db.prepare("SELECT rowid,input_json FROM stage_runs WHERE id=? AND job_id=? AND stage='script_generation'").get(scriptStageRunId,jobId) as {rowid:number;input_json:string|null}|undefined : db.prepare("SELECT rowid,input_json FROM stage_runs WHERE job_id=? AND stage='script_generation' AND status='running' ORDER BY rowid DESC LIMIT 1").get(jobId) as {rowid:number;input_json:string|null}|undefined;
    if(!scriptRun) throw new Error("Script generation stage run is missing");
    const explicitParent=parseStageParentBinding(scriptRun.input_json)?.parentResearchValidationStageRunId;
    const validationStage=explicitParent
        ? db.prepare("SELECT id,output_json,rowid FROM stage_runs WHERE id=? AND job_id=? AND stage='research_validation' AND status='completed'").get(explicitParent,jobId) as {id:string;output_json:string|null;rowid:number}|undefined
        : db.prepare("SELECT id,output_json,rowid FROM stage_runs WHERE job_id=? AND stage='research_validation' AND status='completed' AND rowid<? ORDER BY rowid DESC LIMIT 1").get(jobId,scriptRun.rowid) as {id:string;output_json:string|null;rowid:number}|undefined;
    if(!validationStage || validationStage.rowid>=scriptRun.rowid || validationStage.id!==output.bindings.researchValidationStageRunId) throw new Error("Script output is not bound to its parent research validation stage");
    const validation=assertResearchValidationOutput(db,jobId,validationStage.output_json,validationStage.id);
    if(validation.researchStageRunId!==output.bindings.researchStageRunId || validation.researchRunId!==output.bindings.researchRunId || validation.verificationRunId!==output.bindings.verificationRunId) throw new Error("Script output research bindings do not match validation");
    const researchValidationClaimIds=new Set(validation.scriptEvidence.claims.map(c=>c.claimId));
    const optimizedCurrent=output.version===2 && Boolean(output.optimization.metrics);
    const outputAllowedIds=new Set(output.version===3?output.citations.map(c=>c.claimId):output.grounding.allowedClaimIds);
    const outputAllowedMatchesUniverse=outputAllowedIds.size===researchValidationClaimIds.size && [...outputAllowedIds].every(id=>researchValidationClaimIds.has(id));
    // New outputs use allowedClaimIds for the complete trusted universe. A
    // bounded compatibility window also accepts earlier optimized V2 records
    // that stored the candidate spine in that field; the spine checks below
    // still bind every claim to the exact validation output.
    if(output.version!==3 && !outputAllowedMatchesUniverse && !optimizedCurrent) throw new Error("Script allowed claims do not match research validation");
    if(output.version===3){
        if(output.review.status!=="pending_human_approval") throw new Error("Manual script must remain pending human approval");
        if([output.content.hook,...output.content.body,output.content.closing].some(section=>!section.text.trim())) throw new Error("Manual script sections cannot be empty");
        if(new Set(output.citations.map(c=>c.claimId)).size!==output.citations.length) throw new Error("Manual script may cite each validated claim only once");
        const claimMap=new Map(validation.scriptEvidence.claims.map(claim=>[claim.claimId,claim]));
        const sectionMap=new Map([output.content.hook,...output.content.body,output.content.closing].map(section=>[section.id,section]));
        const sourceCache=new Map<string,{content_text:string;content_sha256:string;url:string;status:string}>();
        for(const citation of output.citations){
            const section=sectionMap.get(citation.sectionId),claim=claimMap.get(citation.claimId);
            if(!section || !claim || !section.supportingClaimIds.includes(citation.claimId)) throw new Error("Manual script citation is not bound to its validated section and claim");
            if(citation.sourceId!==claim.sourceId || citation.evidenceText!==claim.evidence.text || citation.evidenceStart!==claim.evidence.start || citation.evidenceEnd!==claim.evidence.end) throw new Error("Manual script citation differs from validated evidence");
            let source=sourceCache.get(citation.sourceId);
            if(!source){
                source=db.prepare("SELECT content_text,content_sha256,COALESCE(canonical_url,url) AS url,status FROM research_sources WHERE id=? AND job_id=?").get(citation.sourceId,jobId) as typeof source;
                if(source) sourceCache.set(citation.sourceId,source);
            }
            if(!source || source.status!=="fetched" || source.content_sha256!==citation.sourceSha256 || source.url!==citation.sourceUrl || crypto.createHash("sha256").update(source.content_text,"utf8").digest("hex")!==source.content_sha256 || !source.content_text.includes(citation.evidenceText)) throw new Error("Manual script source provenance could not be verified");
        }
        const expectedOccurrences=[output.content.hook,...output.content.body,output.content.closing].flatMap(section=>section.supportingClaimIds.map(claimId=>`${section.id}\u0000${claimId}`)).sort();
        const citationOccurrences=output.citations.map(citation=>`${citation.sectionId}\u0000${citation.claimId}`).sort();
        if(JSON.stringify(expectedOccurrences)!==JSON.stringify(citationOccurrences)) throw new Error("Manual script claim citations do not match section claim ownership");
        validateManualScriptContentSafety(output.content,validation.scriptEvidence.claims);
        const estimatedDuration=output.content.wordCount/SCRIPT_GENERATION_CONFIG.narrationWordsPerMinute*60;
        if(estimatedDuration<SCRIPT_GENERATION_CONFIG.minimumShortDurationSeconds || estimatedDuration>SCRIPT_GENERATION_CONFIG.maximumShortDurationSeconds || output.content.targetDurationSeconds!==Math.round(estimatedDuration)) throw new Error("Manual script duration is outside the configured Shorts policy");
        const artifact=db.prepare("SELECT id,job_id,stage,kind,path,sha256,metadata_json FROM artifacts WHERE id=?").get(output.submissionArtifact.artifactId) as {id:string;job_id:string;stage:string;kind:string;path:string;sha256:string|null;metadata_json:string|null}|undefined;
        if(!artifact || artifact.job_id!==jobId || artifact.stage!=="script_generation" || artifact.kind!=="manual_script_submission" || artifact.path!==output.submissionArtifact.path || artifact.sha256!==output.submissionArtifact.sha256) throw new Error("Manual script submission artifact lineage is invalid");
        const artifactPath=resolveArtifactStoragePath(artifact.path);
        if(!fs.existsSync(artifactPath) || fs.statSync(artifactPath).size!==output.submissionArtifact.sizeBytes || crypto.createHash("sha256").update(fs.readFileSync(artifactPath)).digest("hex")!==output.submissionArtifact.sha256 || output.origin.narrationSha256!==crypto.createHash("sha256").update(output.content.fullNarration,"utf8").digest("hex")) throw new Error("Manual script submission artifact integrity check failed");
    }
    if(optimizedCurrent){
        for(const candidate of output.optimization.scriptCandidates){
            if(candidate.narrativeSpine){
                assertNarrativeSpineMatchesValidation(candidate.narrativeSpine,validation.scriptEvidence.claims,validationStage.id);
                if(candidate.narrativeSpine.hookCandidateId!==candidate.hookCandidateId) throw new Error("Narrative spine hook binding does not match script candidate");
                if(JSON.stringify(candidate.narrativeSpine.selectedClaimIds)!==JSON.stringify(candidate.generationClaimIds??[])) throw new Error("Narrative spine claim scope does not match script generation lineage");
                if(candidate.scriptEvidenceClaimIds && JSON.stringify(candidate.narrativeSpine.selectedClaimIds)!==JSON.stringify(candidate.scriptEvidenceClaimIds)) throw new Error("Narrative spine claim scope does not match candidate evidence scope");
            }
            // Earlier immutable V2 outputs predate candidate spines. Keep them
            // parseable and auditable; enforce the stricter relation whenever
            // the new field is present on a current candidate.
            if(candidate.generationClaimIds!==undefined){
                const generationMode=(candidate as any).generationMode??(candidate.generationClaimIds.length>1?"validated_claim_expansion":"single_claim");if(generationMode==="validated_claim_expansion"){const requiredIds=new Set<string>(((candidate as any).requiredExpansionClaimIds??candidate.generationClaimIds) as string[]);const generatedIds=new Set<string>(candidate.generationClaimIds);const usedIds=new Set<string>(candidate.grounding.usedClaimIds);if(candidate.generationClaimIds.length<requiredIds.size||generatedIds.size!==candidate.generationClaimIds.length||[...requiredIds].some(id=>!generatedIds.has(id)||!usedIds.has(id)))throw new Error("Optimized expansion candidate claim coverage is invalid");}else if(candidate.generationClaimIds.length!==1) throw new Error("Optimized script candidate must have exactly one generation claim");
                const generationIds=new Set(candidate.generationClaimIds);
                if([...generationIds].some(id=>!researchValidationClaimIds.has(id))) throw new Error("Script generation claim is outside research validation");
                const candidateAllowedIds=new Set(candidate.grounding.allowedClaimIds);
                const candidateAllowedMatchesUniverse=candidateAllowedIds.size===researchValidationClaimIds.size && [...candidateAllowedIds].every(id=>researchValidationClaimIds.has(id));
                const candidateAllowedMatchesSpine=candidateAllowedIds.size===generationIds.size && [...candidateAllowedIds].every(id=>generationIds.has(id));
                if(!candidateAllowedMatchesUniverse && !candidateAllowedMatchesSpine) throw new Error("Script candidate claim set does not match research validation or its generation spine");
                const scriptEvidenceIds=new Set<string>((candidate as any).scriptEvidenceClaimIds??candidate.generationClaimIds);
                if([...scriptEvidenceIds].some(id=>!researchValidationClaimIds.has(id))) throw new Error("Script evidence claim is outside research validation");
                if((candidate as any).scriptEvidenceClaimIds!==undefined && [...scriptEvidenceIds].some(id=>!candidateAllowedIds.has(id))) throw new Error("Script evidence claim is outside the candidate evidence binding");
                if(candidate.grounding.usedClaimIds.some(id=>!scriptEvidenceIds.has(id))) throw new Error("Script candidate uses a claim outside its validated script evidence");
                for(const section of [candidate.content.hook,...candidate.content.body,candidate.content.closing]) if(section.supportingClaimIds.some(id=>!scriptEvidenceIds.has(id))) throw new Error("Script section uses a claim outside its validated script evidence");
                if(candidate.lockedFact){
                    if(!generationIds.has(candidate.lockedFact.generationClaimId)) throw new Error("Locked fact uses a claim outside its generation spine");
                    const lockedSections=[candidate.content.hook,...candidate.content.body,candidate.content.closing].filter(section=>section.supportingClaimIds.includes(candidate.lockedFact!.generationClaimId));
                    if(!lockedSections.some(section=>section.text===candidate.lockedFact!.text)) throw new Error("Locked fact does not match a grounded script section");
                }
            }
        }
    }
    const assertUniqueContentIds=(content:{hook:{id:string};body:Array<{id:string}>;closing:{id:string}},label:string)=>{const ids=[content.hook,...content.body,content.closing].map(section=>section.id);if(new Set(ids).size!==ids.length) throw new Error(`Script section IDs must be unique${label ? ` in ${label}` : ""}`);};
    assertUniqueContentIds(output.content,"top-level content");
    if(output.version===2) for(const candidate of output.optimization.scriptCandidates) assertUniqueContentIds(candidate.content,`candidate ${candidate.id}`);
    const sections=[output.content.hook,...output.content.body,output.content.closing];const text=sections.map(s=>s.text).filter(Boolean).join(" ").replace(/\s+/gu," ").trim();
    if(text!==output.content.fullNarration) throw new Error("Script fullNarration does not match structured sections");
    const count=text.split(/\s+/u).filter(Boolean).length;if(count!==output.content.wordCount || count<SCRIPT_GENERATION_CONFIG.minShortWords || count>SCRIPT_GENERATION_CONFIG.maxShortWords) throw new Error("Script word count is invalid");
    const claimMap=new Map(validation.scriptEvidence.claims.map(c=>[c.claimId,c]));
    for(const section of sections){
        for(const id of section.supportingClaimIds)if(!researchValidationClaimIds.has(id))throw new Error("Script section cites an unknown or excluded claim");
        const numbers=scriptNumberTokens(section.text);
        if(numbers.length && (!section.supportingClaimIds.length || numbers.some(n=>!section.supportingClaimIds.some(id=>scriptNumberTokens(claimMap.get(id)?.evidence.text ?? "").includes(n))))) throw new Error("Script contains an unsupported numeric value");
        const sectionQuestion=/\?\s*$/.test(section.text.trim());
        const sectionPresupposesRelation=/\b(?:why|how)\b[\s\S]*\b(?:use|uses|used|based|similar|same|work|works|help|helps|let|lets|allow|allows|method|mechanism|principle|designed|built|called)\b/i.test(section.text)
            || /\b(?:use|uses|used|based on|similar to|same as|works? like|called)\b/i.test(section.text);
        const safeScenarioQuestion=sectionQuestion && /^(?:what happens|what if|would|could|if)\b/i.test(section.text.trim()) && !sectionPresupposesRelation;
        if(!section.supportingClaimIds.length && !safeScenarioQuestion && /\b(?:is|are|has|have|can|uses?|used|works?|allows?|restores?|corrects?|method|code|data|error|damage|dirty|mathematical)\b/i.test(section.text)) throw new Error("Script contains an unsupported factual segment");
    }
    if(output.version===2){
        if(new Set(output.optimization.hookCandidates.map(h=>h.id)).size!==output.optimization.hookCandidates.length || new Set(output.optimization.scriptCandidates.map(c=>c.id)).size!==output.optimization.scriptCandidates.length) throw new Error("Script optimization candidate IDs must be unique");
        const selected=output.optimization.scriptCandidates.find(candidate=>candidate.id===output.optimization.selectedScriptCandidateId);
        if(!selected || !selected.eligible) throw new Error("Selected script candidate is missing or ineligible");
        const weights=SCRIPT_GENERATION_CONFIG.qualityScoreWeights;const hookWeights=SCRIPT_GENERATION_CONFIG.hookScoreWeights;const optimizedV2=Boolean(output.optimization.metrics);const normalizedScoreV2=optimizedV2 || (!optimizedV2 && output.optimization.hookCandidates.every(candidate=>candidate.finalScore<=100) && output.optimization.scriptCandidates.every(candidate=>candidate.finalScore<=200));
        if(output.optimization.metrics){const metrics=output.optimization.metrics;if(metrics.uniqueHookCount<metrics.groundedEligibleHookCount || metrics.groundedEligibleHookCount!==output.optimization.hookCandidates.filter(candidate=>candidate.eligible).length || metrics.groundedScriptCount!==output.optimization.scriptCandidates.filter(candidate=>candidate.eligible).length || metrics.rawHookCount<metrics.structurallyValidHookCount || metrics.structurallyValidHookCount<metrics.uniqueHookCount) throw new Error("Script optimization metrics are inconsistent");if(metrics.editoriallyEligibleScriptCount!==undefined && metrics.editoriallyEligibleScriptCount!==output.optimization.scriptCandidates.filter(candidate=>candidate.editoriallyEligible===true).length) throw new Error("Editorial eligibility metrics are inconsistent");if(metrics.editoriallyRejectedGroundedScriptCount!==undefined && metrics.editoriallyRejectedGroundedScriptCount!==metrics.groundedScriptCount-(metrics.editoriallyEligibleScriptCount??0)) throw new Error("Editorial rejection metrics are inconsistent");if(metrics.groundedEligibleHookCount<SCRIPT_GENERATION_CONFIG.minimumEligibleHooks || metrics.groundedScriptCount<SCRIPT_GENERATION_CONFIG.minimumGroundedScripts || (metrics.editoriallyEligibleScriptCount!==undefined && metrics.editoriallyEligibleScriptCount<SCRIPT_GENERATION_CONFIG.minimumGroundedScripts)) throw new Error("Script optimization did not produce the configured minimum candidates");}
        for(const candidate of output.optimization.scriptCandidates){
            const hook=output.optimization.hookCandidates.find(item=>item.id===candidate.hookCandidateId);if(!hook)throw new Error("Script candidate references an unknown hook");
            const expectedHookRaw=hook.dimensionScores.immediate_attention*hookWeights.immediate_attention+hook.dimensionScores.curiosity_gap*hookWeights.curiosity_gap+hook.dimensionScores.clarity*hookWeights.clarity+hook.dimensionScores.payoff_alignment*hookWeights.payoff_alignment+hook.dimensionScores.spoken_naturalness*hookWeights.spoken_naturalness+hook.dimensionScores.brevity_efficiency*hookWeights.brevity_efficiency;
            const expectedQualityRaw=candidate.qualityScores.retention_progression*weights.retention_progression+candidate.qualityScores.information_density*weights.information_density+candidate.qualityScores.clarity*weights.clarity+candidate.qualityScores.pacing*weights.pacing+candidate.qualityScores.payoff_strength*weights.payoff_strength+candidate.qualityScores.spoken_naturalness*weights.spoken_naturalness;
            const expectedHook=(normalizedScoreV2?expectedHookRaw/10:expectedHookRaw)-hook.penalties.length*8;
            const expectedQuality=(normalizedScoreV2?expectedQualityRaw/10:expectedQualityRaw)-Math.max(0,candidate.penalties.length-hook.penalties.length)*8;
            const expectedFinal=normalizedScoreV2?(expectedQuality+expectedHook)/2:expectedQuality+expectedHook;
            if(normalizedScoreV2 && (hook.finalScore<0 || hook.finalScore>100 || candidate.finalScore<0 || candidate.finalScore>100)) throw new Error("Script optimization score is outside the configured 0-100 range");
            if(Math.abs(hook.finalScore-expectedHook)>1e-9 || Math.abs(candidate.finalScore-expectedFinal)>1e-9) throw new Error("Script optimization score is not application-calculated");
        }
        if(JSON.stringify(selected.content)!==JSON.stringify({hook:output.content.hook,body:output.content.body,closing:output.content.closing,fullNarration:output.content.fullNarration,wordCount:output.content.wordCount})) throw new Error("Selected script content does not match top-level content");
        if(JSON.stringify(selected.grounding)!==JSON.stringify(output.grounding)) throw new Error("Selected script grounding does not match top-level grounding");
            if(output.optimization.selectedHookIds.indexOf(selected.hookCandidateId)<0) throw new Error("Selected script hook is not shortlisted");
            if(selected.editoriallyEligible===false) throw new Error("Selected script candidate is editorially ineligible");
    }
    return output;
}

