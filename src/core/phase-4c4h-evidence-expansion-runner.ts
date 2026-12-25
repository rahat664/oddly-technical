import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { appendResearchEvent } from "../db/research-audit.js";
import { retryTargetedEvidenceExpansionAfterPreflightFailure, failCurrentStage } from "../db/stages.js";
import { getJobById } from "../db/jobs.js";
import { extractClaimsFromSource, normalizeResearchExtractionFocus } from "./extract-research-claims.js";
import { runResearchStage, type ResearchStageRunResult } from "./run-research-stage.js";
import { runResearchValidationStage } from "./run-research-validation-stage.js";
import { loadDiscoveryConfig } from "./research-discovery-config.js";
import { withPhaseLauncherBudget } from "../providers/llm/launcher-context.js";
import { PHASE_4C4H_LEDGER_PATH, ResearchPhaseLedger } from "./research-phase-ledger.js";
import { AUTHORIZED_ISOLATED_ARTIFACT_ROOT, AUTHORIZED_ISOLATED_DATABASE, PHASE_4C4H_AUTHORIZED_BINDING, assertAuthorizedPhaseStorage, equivalentAbsolutePaths, withResearchInvocationLock, type AuthorizedPhaseBinding } from "./phase-4c4h-bound-execution.js";

export const TARGETED_EVIDENCE_EXPANSION_SCRIPT_RUN="d737da6e-3775-4944-8a77-b518f61f379a" as const;
export const TARGETED_EVIDENCE_EXPANSION_VALIDATION="97d4332d-83bd-470e-b0d9-cfbf6a2a79a5" as const;
export const TARGETED_EVIDENCE_EXPANSION_PREFLIGHT_FAILURE_RUN="e2b3225e-81f7-4201-a3c7-b97380bea6fc" as const;
export const TARGETED_EVIDENCE_EXPANSION_HTTP_LIMIT=24 as const;
export const TARGETED_EVIDENCE_EXPANSION_DENSO_SOURCE="422a2a0b-5167-4217-9d4a-acb157c7d204" as const;
export const TARGETED_EVIDENCE_EXPANSION_EXTRACTION_FOCUS="Extract distinct atomic source-stated facts: four correction levels; environment-based level choice; correction capability versus QR size; Reed-Solomon's stated role; explicit limits. Quote exact excerpts. Do not infer physical-damage tolerance, scan success, or guaranteed recovery.";

export interface EvidenceExpansionBinding extends AuthorizedPhaseBinding {}
export interface EvidenceExpansionDependencies {
    openReadOnly?:(file:string)=>Database.Database;
    openWritable?:(file:string)=>Database.Database;
    lock?:typeof withResearchInvocationLock;
    withBudget?:typeof withPhaseLauncherBudget;
    begin?:(db:Database.Database,jobId:string,failedResearchRunId:string,scriptId:string,validationId:string)=>ReturnType<typeof retryTargetedEvidenceExpansionAfterPreflightFailure>;
    focus?:string;
    extract?:typeof extractClaimsFromSource;
    runResearch?:(db:Database.Database,jobId:string,deps:Parameters<typeof runResearchStage>[2])=>Promise<ResearchStageRunResult>;
    validate?:typeof runResearchValidationStage;
}

function exactBinding(binding:EvidenceExpansionBinding):void {
    const expected={phaseId:"4C.4H",attemptId:PHASE_4C4H_AUTHORIZED_BINDING.attemptId,jobId:PHASE_4C4H_AUTHORIZED_BINDING.jobId,
        stageRunId:PHASE_4C4H_AUTHORIZED_BINDING.stageRunId,databasePath:AUTHORIZED_ISOLATED_DATABASE,
        artifactRoot:AUTHORIZED_ISOLATED_ARTIFACT_ROOT,ledgerPath:PHASE_4C4H_LEDGER_PATH};
    for(const key of Object.keys(expected) as Array<keyof typeof expected>){
        const value=binding[key],target=expected[key];
        if(key.endsWith("Path")||key==="artifactRoot"){
            if(!path.isAbsolute(value)||!equivalentAbsolutePaths(value,target))throw new Error(`evidence_expansion_binding_mismatch:${key}`);
            if(!fs.existsSync(value)||!equivalentAbsolutePaths(fs.realpathSync.native(value),target))throw new Error(`evidence_expansion_realpath_mismatch:${key}`);
        }else if(value!==target)throw new Error(`evidence_expansion_binding_mismatch:${key}`);
    }
    assertAuthorizedPhaseStorage(binding);
}

function assertDurableResearchBudgetAvailable(db:Database.Database):void {
    const ledger=ResearchPhaseLedger.openExistingDurable();
    try {
        if(ledger.snapshot().remaining<1)throw new Error("phase_4c4h_llm_budget_exhausted");
    } finally { ledger.close(); }
    const failed=db.prepare("SELECT started_at FROM stage_runs WHERE id=? AND job_id=? AND stage='research'")
        .get(TARGETED_EVIDENCE_EXPANSION_PREFLIGHT_FAILURE_RUN,PHASE_4C4H_AUTHORIZED_BINDING.jobId) as {started_at:string}|undefined;
    if(!failed)throw new Error("evidence_expansion_preflight_failure_missing");
    const ledgerDb=new Database(PHASE_4C4H_LEDGER_PATH,{readonly:true,fileMustExist:true});
    try {
        if(ledgerDb.prepare("SELECT 1 FROM research_phase_llm_calls WHERE admitted_at>=? LIMIT 1").get(failed.started_at))
            throw new Error("evidence_expansion_prior_preflight_has_provider_admissions");
    } finally { ledgerDb.close(); }
}

export function assertTargetedEvidenceExpansionCheckpoint(db:Database.Database,binding:EvidenceExpansionBinding):void {
    exactBinding(binding);
    if(db.pragma("user_version",{simple:true})!==14||db.pragma("integrity_check",{simple:true})!=="ok")throw new Error("evidence_expansion_database_integrity_invalid");
    const job=db.prepare("SELECT status,current_stage,topic FROM jobs WHERE id=?").get(binding.jobId) as any;
    if(!job||job.status!=="failed"||job.current_stage!=="research"||job.topic!==PHASE_4C4H_AUTHORIZED_BINDING.topic)throw new Error("evidence_expansion_job_checkpoint_mismatch");
    const runs=db.prepare("SELECT id,attempt,status,error,output_json,input_json FROM stage_runs WHERE job_id=? AND stage='script_generation' ORDER BY attempt").all(binding.jobId) as any[];
    if(runs.length!==2||runs[0].id!=="7fb54fdf-38ae-4ff9-8719-46a48ff69879"||runs[0].attempt!==1||runs[0].status!=="blocked"||
        runs[1].id!==TARGETED_EVIDENCE_EXPANSION_SCRIPT_RUN||runs[1].attempt!==2||runs[1].status!=="failed"||runs[1].output_json!==null||
        JSON.parse(runs[1].input_json??"{}").parentResearchValidationStageRunId!==TARGETED_EVIDENCE_EXPANSION_VALIDATION)throw new Error("evidence_expansion_script_history_mismatch");
    if(db.prepare("SELECT 1 FROM stage_runs WHERE job_id=? AND status='running'").get(binding.jobId))throw new Error("evidence_expansion_active_stage_run_exists");
    const failedResearch=db.prepare("SELECT id,attempt,status,error FROM stage_runs WHERE id=? AND job_id=? AND stage='research'").get(TARGETED_EVIDENCE_EXPANSION_PREFLIGHT_FAILURE_RUN,binding.jobId) as any;
    if(!failedResearch||failedResearch.attempt!==3||failedResearch.status!=="failed"||failedResearch.error!=="Extraction focus must be at most 300 characters")throw new Error("evidence_expansion_preflight_failure_mismatch");
    const validation=db.prepare("SELECT status,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research_validation'").get(TARGETED_EVIDENCE_EXPANSION_VALIDATION,binding.jobId) as any;
    if(!validation||validation.status!=="completed"||!validation.output_json)throw new Error("evidence_expansion_validation_missing");
    const output=JSON.parse(validation.output_json);
    const claimIds=(output.scriptEvidence?.claims??[]).map((claim:any)=>claim.claimId).sort();
    if(output.validation?.passed!==true||output.validation?.enoughEvidenceForScript!==true||output.validation?.blockers?.length!==0||
        JSON.stringify(claimIds)!==JSON.stringify(["1d4b2f90-b1b8-4c75-87fb-c91e6657a417","68fec69a-c1cb-4e42-b62b-82eee35461c7"].sort()))throw new Error("evidence_expansion_validation_not_eligible");
    const source=db.prepare("SELECT status,content_text,content_sha256 FROM research_sources WHERE id=? AND job_id=?").get(TARGETED_EVIDENCE_EXPANSION_DENSO_SOURCE,binding.jobId) as any;
    if(!source||source.status!=="fetched"||!source.content_text||!source.content_sha256||createHash("sha256").update(source.content_text,"utf8").digest("hex")!==source.content_sha256)throw new Error("evidence_expansion_denso_source_missing_or_hash_mismatch");
    const review=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='research_claim_group_human_adjudicated'").all(binding.jobId) as {payload_json:string}[];
    if(!review.some(row=>{try{const p=JSON.parse(row.payload_json);return p.reviewId==="e041e29a-52ed-4b27-bbe4-6e45b4e75d02"&&p.decision==="reject_ambiguous"}catch{return false}}))throw new Error("evidence_expansion_claim_rejection_missing");
    const priorStart=db.prepare("SELECT id,payload_json FROM events WHERE job_id=? AND type='targeted_script_evidence_expansion_started'").all(binding.jobId).find((row:any)=>{try{return JSON.parse(row.payload_json).researchStageRunId===TARGETED_EVIDENCE_EXPANSION_PREFLIGHT_FAILURE_RUN}catch{return false}}) as any;
    if(!priorStart)throw new Error("evidence_expansion_preflight_start_missing");
    if(db.prepare("SELECT 1 FROM events WHERE job_id=? AND type='targeted_evidence_expansion_preflight_retry_started'").get(binding.jobId))throw new Error("evidence_expansion_preflight_retry_already_used");
}

/** One bounded, DENSO-first evidence recovery; all provider calls share a 24-attempt durable phase budget. */
export async function runAuthorizedTargetedEvidenceExpansion(binding:EvidenceExpansionBinding,deps:EvidenceExpansionDependencies={}) {
    const focus=normalizeResearchExtractionFocus(deps.focus??TARGETED_EVIDENCE_EXPANSION_EXTRACTION_FOCUS);
    if(focus!==TARGETED_EVIDENCE_EXPANSION_EXTRACTION_FOCUS)
        throw new Error("evidence_expansion_focus_normalization_mismatch");
    exactBinding(binding);
    const read=(deps.openReadOnly??(file=>new Database(file,{readonly:true,fileMustExist:true})))(binding.databasePath);
    try{assertTargetedEvidenceExpansionCheckpoint(read,binding);assertDurableResearchBudgetAvailable(read);}finally{read.close();}
    return await (deps.lock??withResearchInvocationLock)(binding.artifactRoot,async()=>{
        const db=(deps.openWritable??(file=>new Database(file,{fileMustExist:true})))(binding.databasePath);
        try{
            assertTargetedEvidenceExpansionCheckpoint(db,binding);
            assertDurableResearchBudgetAvailable(db);
            const started=(deps.begin??retryTargetedEvidenceExpansionAfterPreflightFailure)(db,binding.jobId,TARGETED_EVIDENCE_EXPANSION_PREFLIGHT_FAILURE_RUN,TARGETED_EVIDENCE_EXPANSION_SCRIPT_RUN,TARGETED_EVIDENCE_EXPANSION_VALIDATION);
            const researchStageRunId=started.researchStageRunId;
            db.transaction(()=>appendResearchEvent(db,binding.jobId,"targeted_script_evidence_expansion_started",{
                researchStageRunId,sourceScriptGenerationStageRunId:TARGETED_EVIDENCE_EXPANSION_SCRIPT_RUN,
                sourceResearchValidationStageRunId:TARGETED_EVIDENCE_EXPANSION_VALIDATION,
                sourceId:TARGETED_EVIDENCE_EXPANSION_DENSO_SOURCE,sourceFetch:false,discoveryRounds:1,httpAttemptLimit:TARGETED_EVIDENCE_EXPANSION_HTTP_LIMIT,
            }))();
            try {
                const outcome=await (deps.withBudget??withPhaseLauncherBudget)(binding,async(ledger:ResearchPhaseLedger)=>{
                    const phaseLlm={ledger,attemptId:binding.attemptId,artifactRoot:binding.artifactRoot};
                    const before=(db.prepare("SELECT COUNT(*) n FROM research_claims WHERE job_id=?").get(binding.jobId) as {n:number}).n;
                    const extracted=await (deps.extract??extractClaimsFromSource)(db,binding.jobId,TARGETED_EVIDENCE_EXPANSION_DENSO_SOURCE,focus);
                    const after=(db.prepare("SELECT COUNT(*) n FROM research_claims WHERE job_id=?").get(binding.jobId) as {n:number}).n;
                    const loaded=loadDiscoveryConfig();
                    const config={...loaded,max_rounds:1,max_sources_per_round:2,max_total_sources:Math.max(loaded.max_total_sources,10),max_llm_calls:TARGETED_EVIDENCE_EXPANSION_HTTP_LIMIT,max_network_requests:2};
                    const research=await (deps.runResearch??runResearchStage)(db,binding.jobId,{config,phaseLlm,
                        densoHostRequestGuard:{enabled:true}});
                    const addedClaims=after-before;
                    return {research,addedClaims,extractedClaimCount:extracted.claims.length};
                },{maxLlmCalls:TARGETED_EVIDENCE_EXPANSION_HTTP_LIMIT});
                if(outcome.research.status!=="completed"){
                    const current=getJobById(db,binding.jobId);
                    if(current?.status==="running"&&current.current_stage==="research")failCurrentStage(db,binding.jobId,
                        `Targeted evidence expansion did not pass: ${outcome.research.status}`);
                    return {...outcome,validation:null,researchStageRunId};
                }
                const validation=await (deps.validate??runResearchValidationStage)(db,binding.jobId);
                return {...outcome,validation,researchStageRunId};
            }catch(error){
                const current=getJobById(db,binding.jobId);
                if(current?.status==="running"&&current.current_stage==="research")try{failCurrentStage(db,binding.jobId,(error instanceof Error?error.message:"Targeted evidence expansion failed").slice(0,500));}catch{/* preserve uncertain recovery state */}
                throw error;
            }
        }finally{db.close();}
    });
}
