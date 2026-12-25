import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { SCHEMA_VERSION } from "../db/schema.js";
import { equivalentAbsolutePaths, type PathSemantics } from "./phase-4c4h-bound-execution.js";
import { currentScriptGenerationExecution, withScriptGenerationExecution } from "./script-generation-context.js";
import { ScriptGenerationLedger, SCRIPT_GENERATION_LEDGER_LIMIT, SCRIPT_GENERATION_INVOCATION_LIMIT, SCRIPT_GENERATION_REPO_ROOT, SCRIPT_GENERATION_ATTEMPT_2_STAGE_RUN_ID, SCRIPT_GENERATION_ATTEMPT_1_STAGE_RUN_ID, scriptInvocationLimitForBinding, type ScriptLedgerBinding } from "./script-generation-ledger.js";
import { runScriptGenerationStage } from "./run-script-generation-stage.js";
import { assertResearchValidationEvidenceNotContradicted, assertResearchValidationOutput } from "../db/stages.js";
import { failCurrentStage } from "../db/stages.js";
import { appendResearchEvent } from "../db/research-audit.js";
import { checkLlmReadinessOnly } from "../providers/llm/client.js";
import { serializeScriptGenerationError } from "./script-generation-error-diagnostics.js";

export const PHASE_SCRIPT_IDENTITY = {
    phaseId: "4C.4H",
    attemptId: "4a42dbdb-121f-4944-8208-86f58c7ba2df",
    jobId: "2f41f11c-bb62-479e-8d82-6f587ce18c94",
    stageRunId: "7fb54fdf-38ae-4ff9-8719-46a48ff69879",
    researchStageRunId: "fbbc286f-05d6-494d-ac5a-5667613dacfa",
    validationStageRunId: "e5325a38-d1b2-4a7d-9199-ca831764fbb2",
    researchRunId: "bbc18698-262e-459f-8d07-fda235988071",
    verificationRunId: "fb35903f-bd4e-4993-ac65-7da784a23805",
    approvalId: "c5d36018-06f5-43a3-87d1-528b464af9d4",
    keyenceSeedId: "6ce732a7-44d2-410e-81eb-5d0da8e3adda",
    densoSeedId: "d97369ed-1f69-4d75-a4d7-a921151b5681",
    stageAttempt: 1,
} as const;

export const PHASE_SCRIPT_ATTEMPT_2_IDENTITY = {
    ...PHASE_SCRIPT_IDENTITY,
    stageRunId: SCRIPT_GENERATION_ATTEMPT_2_STAGE_RUN_ID,
    researchStageRunId: "656c26e1-f0ac-4627-aaa2-4f1da929bfd4",
    validationStageRunId: "97d4332d-83bd-470e-b0d9-cfbf6a2a79a5",
    researchRunId: "4f7fdd20-1968-4ce4-84c0-e5702d0bf928",
    verificationRunId: "da35318a-224b-4a22-bfba-4b9120625c46",
    stageAttempt: 2,
} as const;

export const PHASE_SCRIPT_ATTEMPT_3_VALIDATION_ID = "97d4332d-83bd-470e-b0d9-cfbf6a2a79a5" as const;

function scriptIdentityForStageRun(stageRunId: string) {
    if (stageRunId === PHASE_SCRIPT_IDENTITY.stageRunId) return PHASE_SCRIPT_IDENTITY;
    if (stageRunId === PHASE_SCRIPT_ATTEMPT_2_IDENTITY.stageRunId) return PHASE_SCRIPT_ATTEMPT_2_IDENTITY;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(stageRunId)) throw new Error("phase_script_identity_mismatch");
    // A well-formed UUID is only a path/binding candidate. The read-only
    // checkpoint below derives and authorizes its attempt from persisted lineage.
    return { ...PHASE_SCRIPT_IDENTITY, stageRunId, researchStageRunId:"", validationStageRunId:PHASE_SCRIPT_ATTEMPT_3_VALIDATION_ID,
        researchRunId:"", verificationRunId:"", stageAttempt:0 } as const;
}

export interface PhaseScriptBinding extends ScriptLedgerBinding { databasePath: string; artifactRoot: string }

function expectedPaths(repoRoot: string, stageRunId: string) {
    const isolated = path.resolve(repoRoot, "data", "phase-runs", `phase-4c4h-${PHASE_SCRIPT_IDENTITY.attemptId}`);
    return {
        databasePath: path.join(isolated, "harness.sqlite"),
        artifactRoot: path.join(isolated, "artifacts"),
        scriptLedgerPath: stageRunId === PHASE_SCRIPT_IDENTITY.stageRunId
            ? path.resolve(repoRoot, "data", "phase-ledgers", "phase-4c4h-script.sqlite")
            : stageRunId === PHASE_SCRIPT_ATTEMPT_2_IDENTITY.stageRunId
            ? path.resolve(repoRoot, "data", "phase-ledgers", `phase-4c4h-script-${stageRunId}.sqlite`)
            : path.resolve(repoRoot, "data", "phase-ledgers", `phase-4c4h-script-${stageRunId}.sqlite`),
    };
}

export function validatePhaseScriptPaths(binding: PhaseScriptBinding, repoRoot = SCRIPT_GENERATION_REPO_ROOT, semantics?: PathSemantics, allowMissingLedger = false): void {
    const identity = scriptIdentityForStageRun(binding.stageRunId);
    if (binding.phaseId !== identity.phaseId || binding.attemptId !== identity.attemptId || binding.jobId !== identity.jobId) throw new Error("phase_script_identity_mismatch");
    const expected = expectedPaths(repoRoot, binding.stageRunId);
    const mode = semantics ?? (process.platform === "win32" ? "win32" : "posix");
    for (const [key, actual, target] of [
        ["databasePath", binding.databasePath, expected.databasePath],
        ["artifactRoot", binding.artifactRoot, expected.artifactRoot],
        ["scriptLedgerPath", binding.ledgerPath, expected.scriptLedgerPath],
    ] as const) {
        if (typeof actual !== "string" || actual.trim().length === 0) throw new Error(`phase_script_path_missing:${key}`);
        if (!path.isAbsolute(actual) && !(mode === "win32" && /^[A-Za-z]:[\\/]/u.test(actual))) throw new Error(`phase_script_path_must_be_absolute:${key}`);
        if (!equivalentAbsolutePaths(actual, target, mode)) throw new Error(`phase_script_path_mismatch:${key}`);
        if (!fs.existsSync(actual)) {
            if (key === "scriptLedgerPath" && allowMissingLedger && fs.existsSync(path.dirname(actual))) {
                const parentReal = fs.realpathSync.native(path.dirname(actual));
                if (!equivalentAbsolutePaths(parentReal, path.dirname(target), mode)) throw new Error("phase_script_ledger_parent_mismatch");
                continue;
            }
            throw new Error(`phase_script_path_missing:${key}`);
        }
        let real: string;
        try { real = fs.realpathSync.native(actual); } catch { throw new Error(`phase_script_realpath_failed:${key}`); }
        if (!equivalentAbsolutePaths(real, target, mode)) throw new Error(`phase_script_realpath_mismatch:${key}`);
    }
    if (!fs.statSync(binding.databasePath).isFile() || !fs.statSync(binding.artifactRoot).isDirectory() || (!allowMissingLedger && !fs.statSync(binding.ledgerPath).isFile())) throw new Error("phase_script_storage_type_invalid");
    const statKey = (file: string) => { const st = fs.statSync(file); return `${st.dev}:${st.ino}`; };
    const dbIdentity = statKey(binding.databasePath);
    const ledgerIdentity = fs.existsSync(binding.ledgerPath) ? statKey(binding.ledgerPath) : null;
    const protectedDatabase = path.resolve(repoRoot, "data", "harness.db");
    const researchLedger = path.resolve(repoRoot, "data", "phase-ledgers", "phase-4c4h.sqlite");
    if (fs.existsSync(protectedDatabase) && dbIdentity === statKey(protectedDatabase)) throw new Error("phase_script_production_database_hardlink_rejected");
    if (fs.existsSync(researchLedger) && ledgerIdentity !== null && ledgerIdentity === statKey(researchLedger)) throw new Error("phase_script_research_ledger_hardlink_rejected");
    if (ledgerIdentity !== null && ledgerIdentity === dbIdentity) throw new Error("phase_script_database_ledger_identity_collision");
}

export function parsePhaseScriptLedgerInitArguments(args: string[], repoRoot = SCRIPT_GENERATION_REPO_ROOT): PhaseScriptBinding {
    if (args[0] === "--") args = args.slice(1);
    const flags: Record<string, keyof PhaseScriptBinding> = {
        "--phase-id": "phaseId", "--attempt-id": "attemptId", "--job-id": "jobId", "--stage-run-id": "stageRunId",
        "--database-path": "databasePath", "--artifact-root": "artifactRoot", "--script-ledger-path": "ledgerPath",
    };
    const values: Partial<PhaseScriptBinding> = {};
    let confirmed = false;
    for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;
        if (arg === "--confirm-create-script-ledger") { if (confirmed) throw new Error("phase_script_ledger_confirmation_duplicate"); confirmed = true; continue; }
        const [flag, inline] = arg.split("=", 2); const key = flags[flag!];
        if (!key) throw new Error(`phase_script_unknown_argument:${flag}`);
        const value = inline ?? args[++i];
        if (!value || value.startsWith("--") || values[key] !== undefined) throw new Error("phase_script_arguments_invalid");
        (values as Record<string, string>)[key] = value;
    }
    if (Object.keys(values).length !== Object.keys(flags).length || !confirmed) throw new Error("phase_script_ledger_init_arguments_incomplete");
    const binding = values as PhaseScriptBinding;
    const identity = scriptIdentityForStageRun(binding.stageRunId);
    if (binding.phaseId !== identity.phaseId || binding.attemptId !== identity.attemptId || binding.jobId !== identity.jobId) throw new Error("phase_script_identity_mismatch");
    validatePhaseScriptPaths(binding, repoRoot, undefined, true);
    return binding;
}

export function parsePhaseScriptArguments(args: string[], repoRoot = SCRIPT_GENERATION_REPO_ROOT): PhaseScriptBinding {
    if (args[0] === "--") args = args.slice(1);
    const flags: Record<string, keyof PhaseScriptBinding> = {
        "--phase-id": "phaseId", "--attempt-id": "attemptId", "--job-id": "jobId", "--stage-run-id": "stageRunId",
        "--database-path": "databasePath", "--artifact-root": "artifactRoot", "--script-ledger-path": "ledgerPath",
    };
    const values: Partial<PhaseScriptBinding> = {};
    let confirmed = false;
    for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;
        if (arg === "--confirm-live-script-generation") { if (confirmed) throw new Error("phase_script_confirmation_duplicate"); confirmed = true; continue; }
        const [flag, inline] = arg.split("=", 2);
        const key = flags[flag!];
        if (!key) throw new Error(`phase_script_unknown_argument:${flag}`);
        const value = inline ?? args[++i];
        if (!value || value.startsWith("--") || values[key] !== undefined) throw new Error("phase_script_arguments_invalid");
        (values as Record<string, string>)[key] = value;
    }
    if (Object.keys(values).length !== Object.keys(flags).length) throw new Error("phase_script_arguments_incomplete");
    if (!confirmed) throw new Error("phase_script_live_confirmation_required");
    const binding = values as PhaseScriptBinding;
    const identity = scriptIdentityForStageRun(binding.stageRunId);
    if (binding.phaseId !== identity.phaseId || binding.attemptId !== identity.attemptId || binding.jobId !== identity.jobId) throw new Error("phase_script_identity_mismatch");
    validatePhaseScriptPaths(binding, repoRoot);
    return binding;
}

function assertRecoveredScriptCheckpoint(db:Database.Database,binding:PhaseScriptBinding):void {
    if(db.pragma("user_version",{simple:true})!==SCHEMA_VERSION)throw new Error("phase_script_database_schema_mismatch");
    const integrity=db.pragma("integrity_check") as Array<{integrity_check:string}>;if(integrity.length!==1||integrity[0]?.integrity_check!=="ok")throw new Error("phase_script_database_integrity_failed");
    const job=db.prepare("SELECT status,current_stage,topic,content_type FROM jobs WHERE id=?").get(binding.jobId) as any;
    if(!job||job.status!=="running"||job.current_stage!=="script_generation"||job.topic!=="Why QR codes can still work when part of the code is damaged"||job.content_type!=="short")throw new Error("phase_script_job_checkpoint_mismatch");
    const runs=db.prepare("SELECT id,attempt,status,error,output_json,input_json FROM stage_runs WHERE job_id=? AND stage='script_generation' ORDER BY attempt").all(binding.jobId) as any[];
    if(runs.length<3||runs.some((run:any,index:number)=>run.attempt!==index+1)||runs.at(-1)?.id!==binding.stageRunId||runs.at(-1)?.status!=="running"||runs.at(-1)?.output_json!==null||
        runs.filter((run:any)=>run.status==="running").length!==1)throw new Error("phase_script_stage_run_checkpoint_mismatch");
    if(runs[0]?.id!==SCRIPT_GENERATION_ATTEMPT_1_STAGE_RUN_ID||runs[0]?.status!=="blocked"||runs[1]?.id!==SCRIPT_GENERATION_ATTEMPT_2_STAGE_RUN_ID||runs[1]?.status!=="failed"||
        runs.slice(0,-1).some((run:any)=>!(["failed","blocked"].includes(run.status))||run.output_json!==null))throw new Error("phase_script_historical_stage_lineage_mismatch");
    const attempt=runs.length;
    let input:any;try{input=JSON.parse(runs.at(-1).input_json??"{}")}catch{throw new Error("phase_script_stage_input_invalid")}
    const validationStageRunId=input.parentResearchValidationStageRunId;
    if(typeof validationStageRunId!=="string"||!validationStageRunId)throw new Error("phase_script_validation_parent_mismatch");
    const expandedValidationAttempt = attempt >= 8;
    if(!expandedValidationAttempt&&validationStageRunId!==PHASE_SCRIPT_ATTEMPT_3_VALIDATION_ID)throw new Error("phase_script_validation_parent_mismatch");
    if(attempt===3){
        if(validationStageRunId!==PHASE_SCRIPT_ATTEMPT_3_VALIDATION_ID)throw new Error("phase_script_validation_parent_mismatch");
        if(input.recoveryReason!=="re_adopt_prior_validation_after_optional_research_failure")throw new Error("phase_script_recovery_reason_mismatch");
        const events=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_validation_re_adopted_for_generation'").all(binding.jobId) as {payload_json:string}[];
        const recovery=events.some(row=>{try{const p=JSON.parse(row.payload_json);return p.scriptStageRunId===binding.stageRunId&&p.validationStageRunId===PHASE_SCRIPT_ATTEMPT_3_VALIDATION_ID&&p.attempt===3&&p.recoveryReason==="optional_evidence_expansion_failed_without_invalidating_prior_passing_validation"}catch{return false}});
        if(!recovery)throw new Error("phase_script_recovery_event_missing");
    } else if(expandedValidationAttempt){
        const expectedOperationId=`script-generation-from-validation:4a42dbdb-121f-4944-8208-86f58c7ba2df:${validationStageRunId}`;
        const authorizationRun = attempt===8 ? runs.at(-1) : runs[7];
        if(input.scriptStageAuthorizationOperationId!==expectedOperationId||typeof input.parentResearchValidationOutputSha256!=="string"||
            !authorizationRun||authorizationRun.attempt!==8||authorizationRun.status!==(attempt===8?"running":"failed"))throw new Error("phase_script_checkpoint_authorization_binding_missing");
        const events=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_generation_authorized_from_validation_checkpoint'").all(binding.jobId) as {payload_json:string}[];
        const authorized=events.some(row=>{try{const p=JSON.parse(row.payload_json);return p.operationId===expectedOperationId&&p.scriptGenerationStageRunId===authorizationRun.id&&p.validationStageRunId===validationStageRunId&&p.validationOutputSha256===input.parentResearchValidationOutputSha256&&p.scriptAttempt===8&&p.laterStagesCreated===false}catch{return false}});
        if(!authorized)throw new Error("phase_script_checkpoint_authorization_event_missing");
        if(attempt>8){
            const previous=runs.at(-2)!;
            const retries=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='pipeline_stage_retried'").all(binding.jobId) as {payload_json:string}[];
            const retry=retries.some(row=>{try{const p=JSON.parse(row.payload_json);return p.stage==="script_generation"&&p.previousStageRunId===previous.id&&p.previousAttempt===attempt-1&&p.newStageRunId===binding.stageRunId&&p.newAttempt===attempt}catch{return false}});
            if(!retry)throw new Error("phase_script_guarded_retry_event_missing");
        }
    } else {
        const previous=runs.at(-2)!;
        const retries=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='pipeline_stage_retried'").all(binding.jobId) as {payload_json:string}[];
        const retry=retries.some(row=>{try{const p=JSON.parse(row.payload_json);return p.stage==="script_generation"&&p.previousStageRunId===previous.id&&p.previousAttempt===attempt-1&&p.newStageRunId===binding.stageRunId&&p.newAttempt===attempt}catch{return false}});
        if(!retry)throw new Error("phase_script_guarded_retry_event_missing");
    }
    if(db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND stage='script_generation' AND status IN ('pending','queued')").get(binding.jobId))throw new Error("phase_script_duplicate_active_stage");
    const validation=db.prepare("SELECT status,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research_validation'").get(validationStageRunId,binding.jobId) as any;
    if(!validation||validation.status!=="completed"||!validation.output_json)throw new Error("phase_script_validation_missing");
    let output:any;try{output=assertResearchValidationOutput(db,binding.jobId,validation.output_json,validationStageRunId)}catch{throw new Error("phase_script_validation_output_invalid")}
    if(expandedValidationAttempt&&createHash("sha256").update(validation.output_json,"utf8").digest("hex")!==input.parentResearchValidationOutputSha256)throw new Error("phase_script_validation_output_hash_mismatch");
    if(expandedValidationAttempt&&(output.researchStageRunId!=="9f463fab-e663-4439-b222-cb26af0a45dd"||output.verificationRunId!=="c6127096-93ca-4a83-ae72-b139206dc5c8"))throw new Error("phase_script_expanded_validation_lineage_mismatch");
    if(expandedValidationAttempt){
        const expectedClaimGroups:Record<string,string>={
            "68fec69a-c1cb-4e42-b62b-82eee35461c7":"claim-group:da63f5ab495903b1f4f0ce18578c6623cfa59a0a813188418e63250dfff469c8",
            "1d4b2f90-b1b8-4c75-87fb-c91e6657a417":"claim-group:fbb72bf35afa82daf7690e9307b569704bfbe1cb5d282cc5c09eb9bee6db789f",
            "715d3df8-19c0-4aa1-8350-8fd0b6d8df06":"claim-group:da632ddbfe6b2cd0b680a6aec2fe4df4829141bf14820e8ca7753ae2f421986a",
            "fd21cec5-44a1-4fa3-90a1-d3b7139a2307":"claim-group:44749ae3f2d649568178889f4e11d072259fb7ff69af8febb5ee39f6c40f31d4",
            "c7fcb030-ee88-48a8-b3d0-21def2cd79b3":"claim-group:4c860337e7df3fd93364fe57fb82aee5f56d71344c39414338b847f771a7bd26",
        };
        const expectedClaimIds=Object.keys(expectedClaimGroups).sort();
        const actualClaimIds=output.scriptEvidence.claims.map((claim:any)=>claim.claimId).sort();
        if(JSON.stringify(actualClaimIds)!==JSON.stringify(expectedClaimIds)||new Set(actualClaimIds).size!==actualClaimIds.length||output.scriptEvidence.claims.some((claim:any)=>claim.sourceId!=="422a2a0b-5167-4217-9d4a-acb157c7d204"||claim.groupId!==expectedClaimGroups[claim.claimId])||
            JSON.stringify([...output.scriptEvidence.verifiedGroupIds].sort())!==JSON.stringify(Object.values(expectedClaimGroups).sort()))throw new Error("phase_script_expanded_validation_claim_set_mismatch");
    }
    const expected=[
        {id:"68fec69a-c1cb-4e42-b62b-82eee35461c7",group:"claim-group:da63f5ab495903b1f4f0ce18578c6623cfa59a0a813188418e63250dfff469c8",text:"QR Code has error correction capability to restore data if the code is dirty or damaged."},
        {id:"1d4b2f90-b1b8-4c75-87fb-c91e6657a417",group:"claim-group:fbb72bf35afa82daf7690e9307b569704bfbe1cb5d282cc5c09eb9bee6db789f",text:"The error correction capability depends on the amount of data to be corrected."},
    ];
    if(!expandedValidationAttempt&&(output.scriptEvidence.claims.length!==2||output.scriptEvidence.claims.some((claim:any)=>!expected.some(item=>claim.claimId===item.id&&claim.groupId===item.group&&claim.sourceId==="422a2a0b-5167-4217-9d4a-acb157c7d204"&&claim.verificationStatus==="verified"&&claim.evidence?.text===item.text))||
        output.scriptEvidence.claims.some((claim:any)=>claim.groupId==="claim-group:80f5cdffb439b3be0aa7d1e1e4a6a704d9fe56d983150f0707477ef599070163")))throw new Error("phase_script_evidence_checkpoint_mismatch");
    const rejected=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='research_claim_group_human_adjudicated'").all(binding.jobId) as {payload_json:string}[];
    if(!rejected.some(row=>{try{const p=JSON.parse(row.payload_json);return p.reviewId==="e041e29a-52ed-4b27-bbe4-6e45b4e75d02"&&p.groupId==="claim-group:80f5cdffb439b3be0aa7d1e1e4a6a704d9fe56d983150f0707477ef599070163"&&p.decision==="reject_ambiguous"}catch{return false}}))throw new Error("phase_script_human_rejection_missing");
    try{assertResearchValidationEvidenceNotContradicted(db,binding.jobId,output)}catch{throw new Error("phase_script_validation_evidence_contradicted")}
    const approval=db.prepare("SELECT job_id,stage_run_id,status FROM approvals WHERE id=? AND stage='topic_approval'").get(PHASE_SCRIPT_IDENTITY.approvalId) as any;
    if(!approval||approval.job_id!==binding.jobId||approval.stage_run_id!=="e047d8cb-2164-4462-848e-c43106c30f33"||approval.status!=="approved")throw new Error("phase_script_topic_approval_mismatch");
    const seeds=db.prepare("SELECT id FROM research_reviewed_source_seeds WHERE job_id=? AND research_stage_run_id=? AND id IN (?,?) ORDER BY id").all(binding.jobId,PHASE_SCRIPT_IDENTITY.researchStageRunId,PHASE_SCRIPT_IDENTITY.keyenceSeedId,PHASE_SCRIPT_IDENTITY.densoSeedId) as {id:string}[];
    if(seeds.length!==2)throw new Error("phase_script_source_seed_mismatch");
    if(db.prepare("SELECT 1 FROM approvals WHERE job_id=? AND stage='script_approval'").get(binding.jobId))throw new Error("phase_script_approval_already_exists");
    if(db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND stage IN ('voice_generation','voice_qa','asset_planning','asset_acquisition','render','render_qa','final_approval')").get(binding.jobId))throw new Error("phase_script_downstream_stage_exists");
}

export function assertScriptCheckpoint(db: Database.Database, binding: PhaseScriptBinding): void {
    const identity = scriptIdentityForStageRun(binding.stageRunId);
    if (binding.phaseId !== identity.phaseId || binding.attemptId !== identity.attemptId || binding.jobId !== identity.jobId) throw new Error("phase_script_identity_mismatch");
    if (identity.stageAttempt === 0) return assertRecoveredScriptCheckpoint(db,binding);
    if (db.pragma("user_version", { simple: true }) !== SCHEMA_VERSION) throw new Error("phase_script_database_schema_mismatch");
    const integrity = db.pragma("integrity_check") as Array<{ integrity_check: string }>;
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok") throw new Error("phase_script_database_integrity_failed");
    const job = db.prepare("SELECT status,current_stage,topic FROM jobs WHERE id=?").get(binding.jobId) as { status: string; current_stage: string | null; topic: string } | undefined;
    if (!job || job.status !== "running" || job.current_stage !== "script_generation" || job.topic !== "Why QR codes can still work when part of the code is damaged") throw new Error("phase_script_job_checkpoint_mismatch");
    const active = db.prepare("SELECT id,attempt,input_json,output_json FROM stage_runs WHERE job_id=? AND stage='script_generation' AND status='running'").all(binding.jobId) as Array<{id:string;attempt:number;input_json:string|null;output_json:string|null}>;
    if (active.length !== 1 || active[0]?.id !== binding.stageRunId || active[0]?.attempt !== identity.stageAttempt || active[0]?.output_json !== null) throw new Error("phase_script_stage_run_checkpoint_mismatch");
    let input: {parentResearchValidationStageRunId?: string} = {};
    try { input = JSON.parse(active[0]!.input_json ?? "{}"); } catch { throw new Error("phase_script_stage_input_invalid"); }
    if (input.parentResearchValidationStageRunId !== identity.validationStageRunId) throw new Error("phase_script_validation_parent_mismatch");
    const validation = db.prepare("SELECT status,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research_validation'").get(identity.validationStageRunId, binding.jobId) as {status:string;output_json:string|null}|undefined;
    if (!validation || validation.status !== "completed" || !validation.output_json) throw new Error("phase_script_validation_missing");
    let output: any;
    try { output = JSON.parse(validation.output_json); } catch { throw new Error("phase_script_validation_output_invalid"); }
    const claims = output?.scriptEvidence?.claims;
    const groups = output?.scriptEvidence?.verifiedGroupIds;
    const research = db.prepare("SELECT status,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research'").get(identity.researchStageRunId, binding.jobId) as {status:string;output_json:string|null}|undefined;
    let researchOutput: any;
    try { researchOutput = JSON.parse(research?.output_json ?? "{}"); } catch { throw new Error("phase_script_research_output_invalid"); }
    const expectedClaims = identity.stageAttempt === 1 ? [
        {claimId:"68fec69a-c1cb-4e42-b62b-82eee35461c7",groupId:"claim-group:da63f5ab495903b1f4f0ce18578c6623cfa59a0a813188418e63250dfff469c8",text:"QR Code has error correction capability to restore data if the code is dirty or damaged."},
    ] : [
        {claimId:"68fec69a-c1cb-4e42-b62b-82eee35461c7",groupId:"claim-group:da63f5ab495903b1f4f0ce18578c6623cfa59a0a813188418e63250dfff469c8",text:"QR Code has error correction capability to restore data if the code is dirty or damaged."},
        {claimId:"1d4b2f90-b1b8-4c75-87fb-c91e6657a417",groupId:"claim-group:fbb72bf35afa82daf7690e9307b569704bfbe1cb5d282cc5c09eb9bee6db789f",text:"The error correction capability depends on the amount of data to be corrected."},
    ];
    const expectedGroups = expectedClaims.map(claim=>claim.groupId).sort();
    if (!research || research.status !== "completed" || output?.researchStageRunId !== identity.researchStageRunId || output?.researchRunId !== identity.researchRunId || output?.verificationRunId !== identity.verificationRunId || output?.researchRunId !== researchOutput?.researchRunId || output?.verificationRunId !== researchOutput?.verificationRunId ||
        output?.validation?.passed !== true || output?.validation?.enoughEvidenceForScript !== true || output?.validation?.blockers?.length !== 0 ||
        output?.provenance?.researchPolicyVersion !== "1.0" || output?.provenance?.verificationRulesVersion !== "research-verification-rules-v5-technical-quantities" ||
        !Array.isArray(claims) || claims.length !== expectedClaims.length || claims.some((claim:any,index:number)=>claim.claimId!==expectedClaims[index]?.claimId||claim.groupId!==expectedClaims[index]?.groupId||claim.sourceId!=="422a2a0b-5167-4217-9d4a-acb157c7d204"||claim.verificationStatus!=="verified"||claim.evidence?.text!==expectedClaims[index]?.text) ||
        !Array.isArray(groups) || groups.length !== expectedGroups.length || JSON.stringify([...groups].sort())!==JSON.stringify(expectedGroups)) throw new Error("phase_script_evidence_checkpoint_mismatch");
    const approval = db.prepare("SELECT job_id,stage_run_id,status FROM approvals WHERE id=? AND stage='topic_approval'").get(PHASE_SCRIPT_IDENTITY.approvalId) as {job_id:string;stage_run_id:string;status:string}|undefined;
    if (!approval || approval.job_id !== binding.jobId || approval.stage_run_id !== "e047d8cb-2164-4462-848e-c43106c30f33" || approval.status !== "approved") throw new Error("phase_script_topic_approval_mismatch");
    const seedIds = db.prepare("SELECT id FROM research_reviewed_source_seeds WHERE job_id=? AND research_stage_run_id=? AND id IN (?,?) ORDER BY id").all(binding.jobId, PHASE_SCRIPT_IDENTITY.researchStageRunId, PHASE_SCRIPT_IDENTITY.keyenceSeedId, PHASE_SCRIPT_IDENTITY.densoSeedId) as Array<{id:string}>;
    if (seedIds.length !== 2 || seedIds[0]?.id !== [PHASE_SCRIPT_IDENTITY.densoSeedId, PHASE_SCRIPT_IDENTITY.keyenceSeedId].sort()[0] || seedIds[1]?.id !== [PHASE_SCRIPT_IDENTITY.densoSeedId, PHASE_SCRIPT_IDENTITY.keyenceSeedId].sort()[1]) throw new Error("phase_script_source_seed_mismatch");
    if (db.prepare("SELECT 1 FROM approvals WHERE job_id=? AND stage='script_approval'").get(binding.jobId)) throw new Error("phase_script_approval_already_exists");
}

export interface PhaseScriptRunnerDependencies {
    openReadOnly?: (file: string) => Database.Database;
    openWritable?: (file: string) => Database.Database;
    openLedger?: (file: string, binding: ScriptLedgerBinding) => ScriptGenerationLedger;
    runStage?: typeof runScriptGenerationStage;
    checkReadiness?: typeof checkLlmReadinessOnly;
    recordReadiness?: (db: Database.Database, jobId: string, stageRunId: string, validationStageRunId: string, readiness: Awaited<ReturnType<typeof checkLlmReadinessOnly>>) => void;
    validatePaths?: (binding: PhaseScriptBinding) => void;
    checkpoint?: (db: Database.Database, binding: PhaseScriptBinding) => void;
    repoRoot?: string;
}

function validationParentForScriptStage(db: Database.Database, jobId: string, stageRunId: string): string {
    const row = db.prepare("SELECT input_json FROM stage_runs WHERE id=? AND job_id=? AND stage='script_generation'").get(stageRunId, jobId) as {input_json:string}|undefined;
    if (!row) throw new Error("phase_script_stage_run_missing");
    let input: unknown;
    try { input = JSON.parse(row.input_json ?? "{}"); } catch { throw new Error("phase_script_stage_input_invalid"); }
    const validationStageRunId = (input as {parentResearchValidationStageRunId?:unknown})?.parentResearchValidationStageRunId;
    if (typeof validationStageRunId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(validationStageRunId)) throw new Error("phase_script_validation_parent_mismatch");
    return validationStageRunId;
}

/** Runs only the existing script stage. A claimed ledger invocation is never automatically replayed. */
export async function runAuthorizedPhaseScript(binding: PhaseScriptBinding, deps: PhaseScriptRunnerDependencies = {}) {
    (deps.validatePaths ?? ((value) => validatePhaseScriptPaths(value, deps.repoRoot ?? SCRIPT_GENERATION_REPO_ROOT)))(binding);
    const ledgerBinding: ScriptLedgerBinding = { phaseId: binding.phaseId, attemptId: binding.attemptId, jobId: binding.jobId, stageRunId: binding.stageRunId, ledgerPath: binding.ledgerPath };
    const readDb = (deps.openReadOnly ?? ((file) => new Database(file, { readonly: true, fileMustExist: true })))(binding.databasePath);
    try { (deps.checkpoint ?? assertScriptCheckpoint)(readDb, binding); } finally { readDb.close(); }
    const baseLedger = (deps.openLedger ?? ScriptGenerationLedger.openExisting)(binding.ledgerPath, ledgerBinding);
    if (baseLedger.invocationLimit !== scriptInvocationLimitForBinding(binding)) { baseLedger.close(); throw new Error("phase_script_invocation_limit_mismatch"); }
    let claimed: ReturnType<ScriptGenerationLedger["claim"]>;
    try { claimed = baseLedger.claim(); }
    catch (error) { baseLedger.close(); throw error; }
    const { ledger, ownerId } = claimed;
    let db: Database.Database | undefined;
    let readinessResult: Awaited<ReturnType<typeof checkLlmReadinessOnly>> | null = null;
    let failureFinalizationAttempted = false;
    try {
        db = (deps.openWritable ?? ((file) => new Database(file, { fileMustExist: true })))(binding.databasePath);
        (deps.checkpoint ?? assertScriptCheckpoint)(db, binding);
        const execution = await withScriptGenerationExecution({ binding: ledgerBinding, ledger, ownerId }, async () => {
            assertProtectedScriptServiceContext(binding.jobId, binding.stageRunId);
            let readiness: Awaited<ReturnType<typeof checkLlmReadinessOnly>>;
            try {
                readiness = await (deps.checkReadiness ?? checkLlmReadinessOnly)();
                readinessResult = readiness;
            } catch (error) {
                const detail = error instanceof Error ? error.message : String(error);
                const message = `Script provider readiness failed before hook generation: ${detail.slice(0, 500)}`;
                failureFinalizationAttempted = true;
                failCurrentStage(db!, binding.jobId, message);
                return { result: { status: "failed" as const, error: message }, readiness: null };
            }
            (deps.recordReadiness ?? ((target, jobId, stageRunId, validationStageRunId, result) => appendResearchEvent(target, jobId, "script_generation_provider_readiness_verified", {
                scriptGenerationStageRunId: stageRunId,
                researchValidationStageRunId: validationStageRunId,
                expectedModel: result.expectedModel,
                loadedModels: result.loadedModels,
                inferenceTested: result.inferenceTested,
            })))(db!, binding.jobId, binding.stageRunId, validationParentForScriptStage(db!, binding.jobId, binding.stageRunId), readiness);
            const result = await (deps.runStage ?? runScriptGenerationStage)(db!, binding.jobId);
            if (result.status === "failed") {
                const current = db!.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(binding.jobId) as {status:string;current_stage:string|null}|undefined;
                if (current?.status === "running" && current.current_stage === "script_generation") {
                    const detail = typeof result.error === "string" && result.error.trim() ? result.error.trim().slice(0, 500) : "Script generation returned a failed result";
                    failureFinalizationAttempted = true;
                    const failedJob = failCurrentStage(db!, binding.jobId, `Script generation failed: ${detail}`);
                    return { result: { ...result, job: failedJob }, readiness };
                }
            }
            return { result, readiness };
        });
        const { result, readiness } = execution;
        ledger.finishInvocation(result.status === "completed" ? "completed" : "failed", result.status === "failed" ? "stage_failed" : undefined);
        return { result, readiness, ledger: ledger.snapshot() };
    } catch (error) {
        const diagnostic = serializeScriptGenerationError(error);
        let diagnosticPersistence: "persisted" | "failed" = "failed";
        let diagnosticPersistenceError: string | null = null;
        let terminalJob: unknown = null;
        let terminalStage = false;
        try {
            if (db) {
                const input = db.prepare("SELECT input_json,status FROM stage_runs WHERE id=? AND job_id=? AND stage='script_generation'").get(binding.stageRunId, binding.jobId) as {input_json:string|null;status:string}|undefined;
                let validationStageRunId: string | null = null;
                if (input?.input_json) {
                    try {
                        const parsedInput = JSON.parse(input.input_json);
                        validationStageRunId = typeof parsedInput?.parentResearchValidationStageRunId === "string" ? parsedInput.parentResearchValidationStageRunId : null;
                    } catch { /* Preserve unknown lineage as null. */ }
                }
                appendResearchEvent(db, binding.jobId, "script_generation_runner_exception_diagnostics", {
                    diagnosticVersion: diagnostic.version,
                    phaseAttemptId: binding.attemptId,
                    scriptGenerationStageRunId: binding.stageRunId,
                    researchValidationStageRunId: validationStageRunId,
                    pipelineSubstage: "script_generation_runner",
                    failureCategory: diagnostic.category,
                    errorName: diagnostic.errorName,
                    errorCode: diagnostic.errorCode,
                    safeErrorMessage: diagnostic.safeMessage,
                    callSite: diagnostic.callSite,
                    stackFrames: diagnostic.stackFrames,
                    causeChain: diagnostic.causeChain,
                    serializationFallback: diagnostic.serializationFallback,
                    providerRequestAccounting: ledger.accountingSnapshot(),
                    diagnosticPersistenceAttemptedAt: new Date().toISOString(),
                });
                diagnosticPersistence = "persisted";
                const job = db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(binding.jobId) as {status:string;current_stage:string|null}|undefined;
                const stage = db.prepare("SELECT status FROM stage_runs WHERE id=? AND job_id=? AND stage='script_generation'").get(binding.stageRunId,binding.jobId) as {status:string}|undefined;
                if (job?.status === "running" && job.current_stage === "script_generation" && stage?.status === "running" && !failureFinalizationAttempted) {
                    failureFinalizationAttempted = true;
                    terminalJob = failCurrentStage(db,binding.jobId,`Script generation runner failed: ${diagnostic.safeMessage.slice(0,400)}`);
                    terminalStage = true;
                } else if (job?.status === "failed" && stage?.status === "failed") {
                    terminalJob = job;
                    terminalStage = true;
                }
            }
        } catch (diagnosticOrFinalizationError) {
            diagnosticPersistence = "failed";
            diagnosticPersistenceError = diagnosticOrFinalizationError instanceof Error ? diagnosticOrFinalizationError.name : "runner_diagnostic_or_finalization_error";
        }
        // Diagnostic serialization or insertion is best-effort. A failed write
        // must not suppress the one guarded terminal transition.
        if (db && !failureFinalizationAttempted) {
            try {
                const job = db.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(binding.jobId) as {status:string;current_stage:string|null}|undefined;
                const stage = db.prepare("SELECT status FROM stage_runs WHERE id=? AND job_id=? AND stage='script_generation'").get(binding.stageRunId,binding.jobId) as {status:string}|undefined;
                if (job?.status === "running" && job.current_stage === "script_generation" && stage?.status === "running") {
                    failureFinalizationAttempted = true;
                    terminalJob = failCurrentStage(db,binding.jobId,`Script generation runner failed: ${diagnostic.safeMessage.slice(0,400)}`);
                    terminalStage = true;
                } else if (job?.status === "failed" && stage?.status === "failed") {
                    terminalJob = job;
                    terminalStage = true;
                }
            } catch (finalizationError) {
                if (!diagnosticPersistenceError) diagnosticPersistenceError = finalizationError instanceof Error ? finalizationError.name : "stage_finalization_error";
            }
        }
        try { ledger.finishInvocation(terminalStage ? "failed" : "recovery_required", terminalStage ? "runner_exception" : "runner_interrupted_or_failed"); } catch { /* Preserve the original exception and durable ledger state. */ }
        if (terminalStage) {
            return {
                result: { status:"failed" as const, error:diagnostic.safeMessage, job:terminalJob, diagnostics:{diagnosticPersistence,...(diagnosticPersistenceError?{diagnosticPersistenceError}:{}),failureFinalizationAttempted} },
                readiness: readinessResult,
                ledger: ledger.snapshot(),
            };
        }
        throw error;
    } finally { db?.close(); ledger.close(); }
}

export function assertProtectedScriptServiceContext(jobId: string, stageRunId: string): void {
    if (jobId === PHASE_SCRIPT_IDENTITY.jobId) {
        const active = currentScriptGenerationExecution();
        if (!active) throw new Error("phase_script_execution_context_required");
        const { binding } = active;
        let identity: {phaseId:string;attemptId:string;jobId:string;stageRunId:string};
        try { identity = scriptIdentityForStageRun(stageRunId); } catch { throw new Error("phase_script_execution_binding_mismatch"); }
        if (binding.phaseId !== identity.phaseId || binding.attemptId !== identity.attemptId || binding.jobId !== jobId || binding.stageRunId !== stageRunId) throw new Error("phase_script_execution_binding_mismatch");
    }
}

export function assertOrdinaryScriptCliTarget(jobId: string): void {
    if (jobId === PHASE_SCRIPT_IDENTITY.jobId) throw new Error("phase_script_job_requires_phase_bound_runner");
}

export const PHASE_SCRIPT_MAX_HTTP_ATTEMPTS = SCRIPT_GENERATION_LEDGER_LIMIT;
