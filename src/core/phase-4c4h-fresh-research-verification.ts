import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { appendResearchEvent } from "../db/research-audit.js";
import { failCurrentStage, finalizeResearchValidationCheckpoint, retryCurrentStage } from "../db/stages.js";
import { getJobById } from "../db/jobs.js";
import { verifyJobResearch } from "./verify-research.js";
import { completeResearchStageFromVerification } from "./run-research-stage.js";
import { runResearchValidationStage } from "./run-research-validation-stage.js";
import { runWithoutPipelineAdvance } from "./stage-execution-context.js";
import { withPhaseLauncherBudget, type PhaseLauncherBinding } from "../providers/llm/launcher-context.js";
import { PHASE_4C4H_ID, PHASE_4C4H_LEDGER_PATH, ResearchPhaseLedger } from "./research-phase-ledger.js";
import { assertIsolatedPhasePaths } from "./research-phase-ledger.js";
import { equivalentAbsolutePaths, withResearchInvocationLock } from "./phase-4c4h-bound-execution.js";

export const FRESH_RESEARCH_VERIFICATION_JOB="2f41f11c-bb62-479e-8d82-6f587ce18c94" as const;
export const FRESH_RESEARCH_VERIFICATION_ATTEMPT="4a42dbdb-121f-4944-8208-86f58c7ba2df" as const;
export const FRESH_RESEARCH_VERIFICATION_FAILED_STAGE="55a18791-02fe-4977-85de-0cd795db4cf0" as const;
export const FRESH_RESEARCH_VERIFICATION_PRIOR_RUN="8d962341-8111-4f6a-bb4e-0bf5925722ea" as const;
export const FRESH_RESEARCH_VERIFICATION_SOURCE_VALIDATION="97d4332d-83bd-470e-b0d9-cfbf6a2a79a5" as const;
export const FRESH_RESEARCH_VERIFICATION_DENSO_SOURCE="422a2a0b-5167-4217-9d4a-acb157c7d204" as const;
export const FRESH_RESEARCH_VERIFICATION_SOURCE_SHA256="51ac961a6399af34ecdd33876066f4b9198b1de8003d4dc49d912c98879d0b36" as const;
export const FRESH_RESEARCH_VERIFICATION_HTTP_LIMIT=18 as const;
const TARGET_CLAIMS=["715d3df8-19c0-4aa1-8350-8fd0b6d8df06","fd21cec5-44a1-4fa3-90a1-d3b7139a2307","c7fcb030-ee88-48a8-b3d0-21def2cd79b3"] as const;

export interface FreshResearchVerificationBinding extends Omit<PhaseLauncherBinding,"phaseId"|"attemptId"|"jobId"|"ledgerPath"> {
    phaseId:string;attemptId:string;jobId:string;ledgerPath:string;
}
export interface FreshResearchVerificationDependencies {
    openReadOnly?:(file:string)=>Database.Database;
    openWritable?:(file:string)=>Database.Database;
    lock?:typeof withResearchInvocationLock;
    withBudget?:typeof withPhaseLauncherBudget;
    verify?:typeof verifyJobResearch;
    complete?:typeof completeResearchStageFromVerification;
    validate?:typeof runResearchValidationStage;
    recover?:(db:Database.Database)=>{stageRunId:string;attempt:number;researchRunId:string};
    validateStorage?:(binding:FreshResearchVerificationBinding)=>void;
    assertBudget?:(binding:FreshResearchVerificationBinding)=>void;
}

export function assertFreshResearchVerificationStorage(binding:FreshResearchVerificationBinding,root=process.cwd()):void {
    const phaseAttempt=FRESH_RESEARCH_VERIFICATION_ATTEMPT;
    const expected={phaseId:PHASE_4C4H_ID,attemptId:phaseAttempt,jobId:FRESH_RESEARCH_VERIFICATION_JOB,
        databasePath:path.resolve(root,"data","phase-runs",`phase-4c4h-${phaseAttempt}`,"harness.sqlite"),
        artifactRoot:path.resolve(root,"data","phase-runs",`phase-4c4h-${phaseAttempt}`,"artifacts"),
        ledgerPath:path.resolve(root,"data","phase-ledgers","phase-4c4h.sqlite")};
    for(const key of Object.keys(expected) as Array<keyof typeof expected>){
        if(key==="phaseId"||key==="attemptId"||key==="jobId"){
            if(binding[key]!==expected[key])throw new Error(`fresh_verification_binding_mismatch:${key}`);
        }else if(!path.isAbsolute(binding[key])||!equivalentAbsolutePaths(binding[key],expected[key])||!fs.existsSync(binding[key])||
            !equivalentAbsolutePaths(fs.realpathSync.native(binding[key]),expected[key]))throw new Error(`fresh_verification_path_mismatch:${key}`);
    }
    if(!fs.statSync(binding.databasePath).isFile()||!fs.statSync(binding.artifactRoot).isDirectory()||!fs.statSync(binding.ledgerPath).isFile())
        throw new Error("fresh_verification_storage_type_invalid");
    assertIsolatedPhasePaths({databasePath:binding.databasePath,artifactRoot:binding.artifactRoot,ledgerPath:binding.ledgerPath,
        productionDatabasePath:path.resolve(root,"data","harness.db"),sharedArtifactRoot:path.resolve(root,"data","artifacts")});
}

function parseJson<T>(value:string|null,label:string):T {
    try{return JSON.parse(value??"") as T;}catch{throw new Error(`fresh_verification_${label}_invalid`);}
}

/** Exact, append-only recovery from the current failed research attempt; the service assigns the new stage-run ID. */
export function beginFreshResearchVerification(db:Database.Database):{stageRunId:string;attempt:number;researchRunId:string} {
    return db.transaction(()=>{
        const job=db.prepare("SELECT status,current_stage,topic FROM jobs WHERE id=?").get(FRESH_RESEARCH_VERIFICATION_JOB) as any;
        if(!job||job.status!=="failed"||job.current_stage!=="research"||job.topic!=="Why QR codes can still work when part of the code is damaged")
            throw new Error("fresh_verification_job_checkpoint_mismatch");
        if(db.pragma("integrity_check",{simple:true})!=="ok")throw new Error("fresh_verification_database_integrity_invalid");
        if(db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND status='running'").get(FRESH_RESEARCH_VERIFICATION_JOB))throw new Error("fresh_verification_active_stage_run");
        const latestResearch=db.prepare("SELECT id,attempt,status,error,input_json,output_json,rowid FROM stage_runs WHERE job_id=? AND stage='research' ORDER BY attempt DESC LIMIT 1")
            .get(FRESH_RESEARCH_VERIFICATION_JOB) as any;
        if(!latestResearch||latestResearch.id!==FRESH_RESEARCH_VERIFICATION_FAILED_STAGE||latestResearch.attempt!==7||latestResearch.status!=="failed"||latestResearch.output_json!==null)
            throw new Error("fresh_verification_failed_research_lineage_mismatch");
        if(db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND stage='research' AND rowid>? ").get(FRESH_RESEARCH_VERIFICATION_JOB,latestResearch.rowid))
            throw new Error("fresh_verification_newer_research_attempt_exists");
        const inheritedContext=parseJson<any>(latestResearch.input_json,"rework_context").reworkContext;
        if(inheritedContext?.sourceScriptGenerationStageRunId!=="997192f2-21d1-441f-843d-5648cb7eb056"||
            inheritedContext?.sourceResearchValidationStageRunId!==FRESH_RESEARCH_VERIFICATION_SOURCE_VALIDATION)
            throw new Error("fresh_verification_rework_script_lineage_mismatch");
        const scripts=db.prepare("SELECT attempt,status,output_json FROM stage_runs WHERE job_id=? AND stage='script_generation' ORDER BY attempt").all(FRESH_RESEARCH_VERIFICATION_JOB) as any[];
        if(scripts.length!==7||scripts.some((r,i)=>r.attempt!==i+1||!["failed","blocked"].includes(r.status))||
            db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND stage='script_generation' AND attempt>7").get(FRESH_RESEARCH_VERIFICATION_JOB))
            throw new Error("fresh_verification_script_history_mismatch");
        if(db.prepare("SELECT 1 FROM approvals WHERE job_id=? AND stage='script_approval'").get(FRESH_RESEARCH_VERIFICATION_JOB))throw new Error("fresh_verification_script_approval_exists");
        if(db.prepare("SELECT 1 FROM research_discovery_runs WHERE job_id=? AND status='running'").get(FRESH_RESEARCH_VERIFICATION_JOB))throw new Error("fresh_verification_discovery_active");
        if(db.prepare("SELECT 1 FROM research_verification_runs WHERE job_id=? AND status='running'").get(FRESH_RESEARCH_VERIFICATION_JOB))throw new Error("fresh_verification_verification_active");
        const prior=db.prepare("SELECT id,status,rules_version FROM research_verification_runs WHERE job_id=? AND status='completed' ORDER BY rowid DESC LIMIT 1").get(FRESH_RESEARCH_VERIFICATION_JOB) as any;
        if(!prior||prior.id!==FRESH_RESEARCH_VERIFICATION_PRIOR_RUN||prior.status!=="completed"||prior.rules_version!=="research-verification-rules-v6-denominator-scope")throw new Error("fresh_verification_prior_run_changed");
        const originalValidation=db.prepare("SELECT status,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research_validation'")
            .get(FRESH_RESEARCH_VERIFICATION_SOURCE_VALIDATION,FRESH_RESEARCH_VERIFICATION_JOB) as any;
        if(!originalValidation||originalValidation.status!=="completed"||!originalValidation.output_json)throw new Error("fresh_verification_source_validation_missing");
        const scriptParent=db.prepare("SELECT input_json,status,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='script_generation'")
            .get("997192f2-21d1-441f-843d-5648cb7eb056",FRESH_RESEARCH_VERIFICATION_JOB) as any;
        if(!scriptParent||scriptParent.status!=="failed"||scriptParent.output_json!==null||
            parseJson<any>(scriptParent.input_json,"script_parent").parentResearchValidationStageRunId!==FRESH_RESEARCH_VERIFICATION_SOURCE_VALIDATION)
            throw new Error("fresh_verification_script_parent_missing_or_unbound");
        const approval=db.prepare("SELECT 1 FROM approvals a JOIN stage_runs s ON s.id=a.stage_run_id AND s.job_id=a.job_id WHERE a.job_id=? AND a.stage='topic_approval' AND a.status='approved' AND s.status='completed'")
            .get(FRESH_RESEARCH_VERIFICATION_JOB);
        if(!approval)throw new Error("fresh_verification_topic_approval_missing");
        const source=db.prepare("SELECT status,content_text,content_sha256 FROM research_sources WHERE id=? AND job_id=?")
            .get(FRESH_RESEARCH_VERIFICATION_DENSO_SOURCE,FRESH_RESEARCH_VERIFICATION_JOB) as any;
        if(!source||source.status!=="fetched"||!source.content_text||source.content_sha256!==FRESH_RESEARCH_VERIFICATION_SOURCE_SHA256||
            createHash("sha256").update(source.content_text,"utf8").digest("hex")!==FRESH_RESEARCH_VERIFICATION_SOURCE_SHA256)
            throw new Error("fresh_verification_source_hash_mismatch");
        const candidates=db.prepare(`SELECT c.id,c.source_id,c.evidence_text,c.evidence_verified,e.status extraction_status,e.source_sha256
            FROM research_claims c JOIN research_claim_extractions e ON e.id=c.extraction_id
            WHERE c.job_id=? AND c.id IN (?,?,?) ORDER BY c.id`).all(FRESH_RESEARCH_VERIFICATION_JOB,...TARGET_CLAIMS) as any[];
        if(candidates.length!==TARGET_CLAIMS.length||candidates.some(c=>c.source_id!==FRESH_RESEARCH_VERIFICATION_DENSO_SOURCE||
            c.evidence_verified!==1||c.extraction_status!=="completed"||c.source_sha256!==FRESH_RESEARCH_VERIFICATION_SOURCE_SHA256||
            typeof c.evidence_text!=="string"||!source.content_text.includes(c.evidence_text)))throw new Error("fresh_verification_existing_extraction_mismatch");
        const rejection=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='research_claim_group_human_adjudicated'").all(FRESH_RESEARCH_VERIFICATION_JOB) as {payload_json:string}[];
        if(!rejection.some(row=>{try{const p=JSON.parse(row.payload_json);return p.reviewId==="e041e29a-52ed-4b27-bbe4-6e45b4e75d02"&&p.decision==="reject_ambiguous";}catch{return false;}}))
            throw new Error("fresh_verification_human_rejection_missing");
        if(db.prepare("SELECT 1 FROM events WHERE job_id=? AND type='phase_4c4h_fresh_verification_started' AND json_extract(payload_json,'$.failedParentStageRunId')=?")
            .get(FRESH_RESEARCH_VERIFICATION_JOB,FRESH_RESEARCH_VERIFICATION_FAILED_STAGE))throw new Error("fresh_verification_recovery_already_used");
        const carriedEvidence=parseJson<any>(latestResearch.input_json,"carried_evidence").evidenceReuse;
        if(typeof carriedEvidence?.sourceResearchStageRunId!=="string"||!carriedEvidence?.sourceDiscoveryRunId)
            throw new Error("fresh_verification_persisted_evidence_binding_missing");
        const evidenceParent=db.prepare("SELECT id,status,job_id,stage FROM stage_runs WHERE id=?")
            .get(carriedEvidence.sourceResearchStageRunId) as any;
        if(!evidenceParent||evidenceParent.job_id!==FRESH_RESEARCH_VERIFICATION_JOB||evidenceParent.stage!=="research"||evidenceParent.status!=="failed")
            throw new Error("fresh_verification_persisted_evidence_parent_invalid");
        const discovery=db.prepare("SELECT id,status,result_json,research_stage_run_id FROM research_discovery_runs WHERE id=? AND job_id=? AND status='completed'")
            .get(carriedEvidence.sourceDiscoveryRunId,FRESH_RESEARCH_VERIFICATION_JOB) as any;
        if(!discovery||!discovery.result_json||discovery.research_stage_run_id!==carriedEvidence.sourceResearchStageRunId||
            parseJson<any>(discovery.result_json,"evidence_run").runId!==discovery.id)throw new Error("fresh_verification_persisted_evidence_missing");
        const stale=db.prepare("SELECT status,result_json FROM research_discovery_runs WHERE id=? AND job_id=?").get("57e13d99-7fa3-4763-a17a-a3be0a0e3d35",FRESH_RESEARCH_VERIFICATION_JOB) as any;
        if(!stale||stale.status!=="failed"||parseJson<any>(stale.result_json,"stale_discovery").maintenanceDisposition!=="abandoned")
            throw new Error("fresh_verification_stale_discovery_not_terminal");
        const newJob=retryCurrentStage(db,FRESH_RESEARCH_VERIFICATION_JOB,"research",FRESH_RESEARCH_VERIFICATION_FAILED_STAGE);
        const active=db.prepare("SELECT id,attempt,input_json FROM stage_runs WHERE job_id=? AND stage='research' AND status='running'").all(FRESH_RESEARCH_VERIFICATION_JOB) as any[];
        if(newJob.status!=="running"||newJob.current_stage!=="research"||active.length!==1||active[0].attempt!==8)throw new Error("fresh_verification_recovery_transition_invalid");
        const input=parseJson<any>(active[0].input_json,"new_stage_input");
        input.reworkContext={...input.reworkContext,sourceScriptGenerationStageRunId:"997192f2-21d1-441f-843d-5648cb7eb056",
            sourceResearchValidationStageRunId:FRESH_RESEARCH_VERIFICATION_SOURCE_VALIDATION};
        input.evidenceReuse={sourceResearchStageRunId:discovery.research_stage_run_id,sourceDiscoveryRunId:discovery.id,
            reason:"fresh_verification_over_persisted_evidence"};
        const updated=db.prepare("UPDATE stage_runs SET input_json=? WHERE id=? AND status='running' AND output_json IS NULL").run(JSON.stringify(input),active[0].id);
        if(updated.changes!==1)throw new Error("fresh_verification_recovery_binding_write_failed");
        appendResearchEvent(db,FRESH_RESEARCH_VERIFICATION_JOB,"phase_4c4h_fresh_verification_started",{
            stageRunId:active[0].id,attempt:active[0].attempt,failedParentStageRunId:FRESH_RESEARCH_VERIFICATION_FAILED_STAGE,
            priorVerificationRunId:FRESH_RESEARCH_VERIFICATION_PRIOR_RUN,reusedDiscoveryRunId:discovery.id,
            sourceResearchValidationStageRunId:FRESH_RESEARCH_VERIFICATION_SOURCE_VALIDATION,sourceFetch:false,discovery:false,extraction:false,
            validatedSourceResearchValidationStageRunId:FRESH_RESEARCH_VERIFICATION_SOURCE_VALIDATION,
            maxProviderHttpAttempts:FRESH_RESEARCH_VERIFICATION_HTTP_LIMIT,
        });
        return {stageRunId:active[0].id,attempt:active[0].attempt,researchRunId:discovery.id};
    }).immediate();
}

function assertResearchBudgetReady(binding:FreshResearchVerificationBinding):void {
    const ledger=ResearchPhaseLedger.openExistingDurable();
    const database=new Database(binding.databasePath,{readonly:true,fileMustExist:true});
    try {
        ledger.assertAttemptBindings({attemptId:binding.attemptId,jobId:binding.jobId,
            database,artifactRoot:binding.artifactRoot});
        const snapshot=ledger.snapshot();
        if(snapshot.effectiveConsumed!==93||snapshot.remaining< FRESH_RESEARCH_VERIFICATION_HTTP_LIMIT)throw new Error("fresh_verification_budget_checkpoint_mismatch");
        if(ledger.activeInvocationCount()!==0)throw new Error("fresh_verification_invocation_already_running");
        const previous=ledger.invocationForStageRun(FRESH_RESEARCH_VERIFICATION_FAILED_STAGE);
        if(!previous||previous.maxAttempts!==20||!(["completed","failed"] as string[]).includes(previous.status)||previous.admitted!==13)
            throw new Error("fresh_verification_prior_invocation_budget_history_mismatch");
    } finally {database.close();ledger.close();}
}

/** Fresh verification only: no discovery, fetch, extraction, script generation, or downstream stage. */
export async function runAuthorizedFreshResearchVerification(binding:FreshResearchVerificationBinding,deps:FreshResearchVerificationDependencies={}) {
    (deps.validateStorage??assertFreshResearchVerificationStorage)(binding);
    const openReadOnly=deps.openReadOnly??(file=>new Database(file,{readonly:true,fileMustExist:true}));
    const pre=openReadOnly(binding.databasePath);
    try {
        if(pre.pragma("integrity_check",{simple:true})!=="ok")throw new Error("fresh_verification_database_integrity_invalid");
        (deps.assertBudget??assertResearchBudgetReady)(binding);
        if(pre.prepare("SELECT 1 FROM research_discovery_runs WHERE job_id=? AND status='running'").get(binding.jobId))throw new Error("fresh_verification_discovery_active");
        if(pre.prepare("SELECT 1 FROM research_verification_runs WHERE job_id=? AND status='running'").get(binding.jobId))throw new Error("fresh_verification_verification_active");
        const j=pre.prepare("SELECT status,current_stage FROM jobs WHERE id=?").get(binding.jobId) as any;
        if(j?.status!=="failed"||j.current_stage!=="research")throw new Error("fresh_verification_preflight_checkpoint_mismatch");
    } finally {pre.close();}
    return await (deps.lock??withResearchInvocationLock)(binding.artifactRoot,async()=>{
        const db=(deps.openWritable??(file=>new Database(file,{fileMustExist:true})))(binding.databasePath);
        let recovered:{stageRunId:string;attempt:number;researchRunId:string}|undefined;
        try {
            (deps.assertBudget??assertResearchBudgetReady)(binding);
            recovered=(deps.recover??beginFreshResearchVerification)(db);
            const invocationId=randomUUID();
            try {
                const verification=await (deps.withBudget??withPhaseLauncherBudget)(binding,async()=>
                    (deps.verify??verifyJobResearch)(db,binding.jobId,{limits:{max_total_llm_calls:FRESH_RESEARCH_VERIFICATION_HTTP_LIMIT}}),
                    {maxLlmCalls:FRESH_RESEARCH_VERIFICATION_HTTP_LIMIT,invocationId,stageRunId:recovered.stageRunId});
                const summary=verification.gate;
                appendResearchEvent(db,binding.jobId,"phase_4c4h_fresh_verification_evaluated",{
                    stageRunId:recovered.stageRunId,researchRunId:recovered.researchRunId,verificationRunId:verification.runId,
                    rulesVersion:(db.prepare("SELECT rules_version FROM research_verification_runs WHERE id=?").get(verification.runId) as any)?.rules_version,
                    gatePassed:summary.enoughEvidenceForScript,gateBlockers:summary.gateBlockers,groupCount:summary.groupCount,
                    coreGroupIds:summary.coreGroupIds,providerCalls:verification.metrics.total_llm_calls,
                });
                if(!summary.enoughEvidenceForScript||summary.gateBlockers.length){
                    const message=`Fresh research verification gate blocked: ${summary.gateBlockers.join(", ")}`.slice(0,500);
                    failCurrentStage(db,binding.jobId,message);
                    return {status:"blocked" as const,recovered,verification,validation:null};
                }
                const research=(deps.complete??completeResearchStageFromVerification)(db,binding.jobId,recovered.stageRunId,recovered.researchRunId,verification.runId);
                if(research.status!=="completed")throw new Error("fresh_verification_research_handoff_failed");
                const validation=await runWithoutPipelineAdvance(()=>
                    (deps.validate??runResearchValidationStage)(db,binding.jobId));
                if(validation.status!=="completed"){
                    const state=getJobById(db,binding.jobId);
                    if(state?.status==="running"&&state.current_stage==="research_validation")failCurrentStage(db,binding.jobId,`Fresh research validation failed: ${validation.error}`.slice(0,500));
                    appendResearchEvent(db,binding.jobId,"phase_4c4h_fresh_validation_failed",{researchStageRunId:recovered!.stageRunId,verificationRunId:verification.runId,error:validation.error});
                    return {status:"validation_failed" as const,recovered,verification,research,validation};
                }
                const validationAuditEventId=appendResearchEvent(db,binding.jobId,"phase_4c4h_fresh_validation_completed",{
                    researchStageRunId:recovered.stageRunId,validationStageRunId:validation.stageRunId,
                    verificationRunId:verification.runId,validationPassed:validation.output.validation.passed,
                    scriptClaimIds:validation.output.scriptEvidence.claims.map(claim=>claim.claimId),
                    pipelineAdvanceSuppressed:true,scriptStageCreated:false,
                });
                finalizeResearchValidationCheckpoint(db,{jobId:binding.jobId,researchStageRunId:recovered.stageRunId,
                    validationStageRunId:validation.stageRunId,verificationRunId:verification.runId,completionAuditEventId:validationAuditEventId});
                return {status:"completed" as const,recovered,verification,research,validation};
            } catch(error) {
                const state=getJobById(db,binding.jobId);
                if(state?.status==="running"&&["research","research_validation"].includes(state.current_stage??"")){
                    const persistedOutput=state.current_stage==="research_validation"
                        ? db.prepare("SELECT output_json FROM stage_runs WHERE job_id=? AND stage='research_validation' AND status='running' ORDER BY rowid DESC LIMIT 1").get(binding.jobId) as {output_json:string|null}|undefined
                        : undefined;
                    if(state.current_stage!=="research_validation"||!persistedOutput?.output_json)
                        try{failCurrentStage(db,binding.jobId,(error instanceof Error?error.message:"Fresh verification failed").slice(0,500));}catch{/* preserve primary error */}
                }
                appendResearchEvent(db,binding.jobId,"phase_4c4h_fresh_verification_failed",{
                    stageRunId:recovered!.stageRunId,researchRunId:recovered!.researchRunId,
                    error:error instanceof Error?error.message:"Fresh verification failed",
                });
                throw error;
            }
        } finally {db.close();}
    });
}
