import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { assertAuthorizedPhaseBinding, assertAuthorizedPhaseStorage, withResearchInvocationLock, type AuthorizedPhaseBinding } from "./phase-4c4h-bound-execution.js";
import { reworkScriptGenerationToResearch, failCurrentStage } from "../db/stages.js";
import { getJobById } from "../db/jobs.js";
import { extractClaimsFromSource } from "./extract-research-claims.js";
import { runResearchStage, type ResearchStageRunResult } from "./run-research-stage.js";
import { runResearchValidationStage, type ResearchValidationStageResult } from "./run-research-validation-stage.js";
import { loadDiscoveryConfig } from "./research-discovery-config.js";
import { withPhaseLauncherBudget } from "../providers/llm/launcher-context.js";
import { PHASE_4C4H_LEDGER_PATH, ResearchPhaseLedger } from "./research-phase-ledger.js";
import { SCRIPT_GENERATION_REPO_ROOT } from "./script-generation-ledger.js";

export const SCRIPT_RECOVERY_MAX_RESEARCH_HTTP_ATTEMPTS=32 as const;
export const SCRIPT_RECOVERY_ORIGINAL_RUN="7fb54fdf-38ae-4ff9-8719-46a48ff69879" as const;
export const SCRIPT_RECOVERY_ORIGINAL_VALIDATION="e5325a38-d1b2-4a7d-9199-ca831764fbb2" as const;
export const SCRIPT_RECOVERY_DENSO_SOURCE="422a2a0b-5167-4217-9d4a-acb157c7d204" as const;
export const SCRIPT_RECOVERY_ORIGINAL_LEDGER=path.resolve(SCRIPT_GENERATION_REPO_ROOT,"data","phase-ledgers","phase-4c4h-script.sqlite");

export interface ScriptEvidenceRecoveryDependencies {
    openReadOnly?:(file:string)=>Database.Database;
    openWritable?:(file:string)=>Database.Database;
    lock?:typeof withResearchInvocationLock;
    withBudget?:typeof withPhaseLauncherBudget;
    runResearch?:(db:Database.Database,jobId:string,deps:Parameters<typeof runResearchStage>[2])=>Promise<ResearchStageRunResult>;
    runValidation?:typeof runResearchValidationStage;
    extract?:typeof extractClaimsFromSource;
}

/** Read-only guard over the exact failed script invocation and its append-only recovery eligibility. */
export function assertScriptEvidenceRecoveryCheckpoint(db:Database.Database,binding:AuthorizedPhaseBinding):void {
    assertAuthorizedPhaseBinding(binding);
    if(db.pragma("user_version",{simple:true})!==14)throw new Error("script_recovery_database_schema_mismatch");
    const job=db.prepare("SELECT status,current_stage,topic FROM jobs WHERE id=?").get(binding.jobId) as {status:string;current_stage:string|null;topic:string}|undefined;
    if(!job||job.status!=="running"||job.current_stage!=="script_generation"||job.topic!=="Why QR codes can still work when part of the code is damaged")throw new Error("script_recovery_job_checkpoint_mismatch");
    const script=db.prepare("SELECT attempt,status,output_json,error FROM stage_runs WHERE id=? AND job_id=? AND stage='script_generation'").get(SCRIPT_RECOVERY_ORIGINAL_RUN,binding.jobId) as {attempt:number;status:string;output_json:string|null;error:string|null}|undefined;
    if(!script||script.attempt!==1||script.status!=="running"||script.output_json!==null||script.error!==null)throw new Error("script_recovery_original_run_checkpoint_mismatch");
    const validation=db.prepare("SELECT status,output_json FROM stage_runs WHERE id=? AND job_id=? AND stage='research_validation'").get(SCRIPT_RECOVERY_ORIGINAL_VALIDATION,binding.jobId) as {status:string;output_json:string|null}|undefined;
    if(!validation||validation.status!=="completed"||!validation.output_json)throw new Error("script_recovery_validation_checkpoint_mismatch");
    const output=JSON.parse(validation.output_json) as any;
    if(output.validation?.passed!==true||output.validation?.enoughEvidenceForScript!==true||output.scriptEvidence?.claims?.length!==1||output.scriptEvidence.claims[0]?.claimId!=="68fec69a-c1cb-4e42-b62b-82eee35461c7")throw new Error("script_recovery_validated_evidence_checkpoint_mismatch");
    const diagnostics=db.prepare("SELECT payload_json FROM events WHERE job_id=? AND type='script_generation_rework_eligible' ORDER BY id DESC").all(binding.jobId) as {payload_json:string}[];
    const eligible=diagnostics.map(row=>{try{return JSON.parse(row.payload_json)}catch{return null}}).find(p=>p?.scriptGenerationStageRunId===SCRIPT_RECOVERY_ORIGINAL_RUN);
    if(!eligible||eligible.failureClass!=="insufficient_script_evidence_for_duration"||eligible.researchValidationStageRunId!==SCRIPT_RECOVERY_ORIGINAL_VALIDATION||eligible.eligibilityContractVersion!==2||eligible.factualReserveExhausted!==true||eligible.unattemptedDistinctFactualClaimCount!==0)throw new Error("script_recovery_eligibility_checkpoint_mismatch");
    if(db.prepare("SELECT 1 FROM events WHERE job_id=? AND type='script_generation_rework_started'").all(binding.jobId).some(row=>{try{return JSON.parse((row as {payload_json:string}).payload_json).sourceScriptGenerationStageRunId===SCRIPT_RECOVERY_ORIGINAL_RUN}catch{return false}}))throw new Error("script_recovery_already_started");
    if(db.prepare("SELECT 1 FROM approvals WHERE job_id=? AND stage='script_approval'").get(binding.jobId))throw new Error("script_recovery_script_approval_exists");
    const seeds=db.prepare("SELECT id,job_id,research_stage_run_id,url,permission_status FROM research_reviewed_source_seeds WHERE id IN (?,?) ORDER BY id").all("6ce732a7-44d2-410e-81eb-5d0da8e3adda","d97369ed-1f69-4d75-a4d7-a921151b5681") as Array<{id:string;job_id:string;research_stage_run_id:string;url:string;permission_status:string}>;
    if(seeds.length!==2||seeds.some(seed=>seed.job_id!==binding.jobId||seed.research_stage_run_id!==binding.stageRunId||seed.permission_status!=="allowed"))throw new Error("script_recovery_source_seed_checkpoint_mismatch");
    const discoveries=db.prepare("SELECT 1 FROM research_discovery_runs WHERE job_id=? AND status='running'").get(binding.jobId);
    if(discoveries)throw new Error("script_recovery_discovery_already_active");
}

function assertOriginalLedgerFailed():void {
    if(!fs.existsSync(SCRIPT_RECOVERY_ORIGINAL_LEDGER))throw new Error("script_recovery_original_ledger_missing");
    const ledger=new Database(SCRIPT_RECOVERY_ORIGINAL_LEDGER,{readonly:true,fileMustExist:true});
    try {
        if(ledger.pragma("integrity_check",{simple:true})!=="ok")throw new Error("script_recovery_original_ledger_corrupt");
        const row=ledger.prepare("SELECT l.ledger_id,l.phase_id,l.attempt_id,l.job_id,l.stage_run_id,l.allowance,i.state FROM script_generation_ledger l JOIN script_generation_invocations i ON i.ledger_id=l.ledger_id").get() as any;
        const attempts=ledger.prepare("SELECT COUNT(*) n,COALESCE(SUM(status='succeeded'),0) succeeded,COALESCE(SUM(status='failed'),0) failed,COALESCE(SUM(status='interrupted'),0) interrupted,COALESCE(SUM(status='admitted'),0) unresolved FROM script_generation_attempts").get() as any;
        if(!row||row.ledger_id!=="oddly-technical:4C.4H:script:v2"||row.phase_id!=="4C.4H"||row.attempt_id!=="4a42dbdb-121f-4944-8208-86f58c7ba2df"||row.job_id!=="2f41f11c-bb62-479e-8d82-6f587ce18c94"||row.stage_run_id!==SCRIPT_RECOVERY_ORIGINAL_RUN||row.allowance!==128||row.state!=="failed"||attempts.n!==61||attempts.succeeded!==61||attempts.failed!==0||attempts.interrupted!==0||attempts.unresolved!==0)throw new Error("script_recovery_original_ledger_checkpoint_mismatch");
    } finally {ledger.close();}
}

/** Re-extracts already fetched DENSO evidence and runs the ordinary research and validation services once. */
export async function runAuthorizedScriptEvidenceRecovery(binding:AuthorizedPhaseBinding,deps:ScriptEvidenceRecoveryDependencies={}):Promise<{research:ResearchStageRunResult;validation?:ResearchValidationStageResult;researchStageRunId:string;addedClaims:number}> {
    assertAuthorizedPhaseStorage(binding);assertOriginalLedgerFailed();
    const read=(deps.openReadOnly??(file=>new Database(file,{readonly:true,fileMustExist:true})))(binding.databasePath);
    try{assertScriptEvidenceRecoveryCheckpoint(read,binding);}finally{read.close();}
    return await (deps.lock??withResearchInvocationLock)(binding.artifactRoot,async()=>{
        const db=(deps.openWritable??(file=>new Database(file,{fileMustExist:true})))(binding.databasePath);
        try {
            assertScriptEvidenceRecoveryCheckpoint(db,binding);assertOriginalLedgerFailed();
            reworkScriptGenerationToResearch(db,binding.jobId,"insufficient_script_evidence_for_duration");
            const stage=db.prepare("SELECT id FROM stage_runs WHERE job_id=? AND stage='research' AND status='running'").get(binding.jobId) as {id:string}|undefined;
            if(!stage)throw new Error("script_recovery_research_stage_missing");
            const runResearch=deps.runResearch??runResearchStage;
            let research:ResearchStageRunResult;
            let addedClaims=0;
            try{research=await (deps.withBudget??withPhaseLauncherBudget)(binding,async(ledger:ResearchPhaseLedger)=>{
                const phaseLlm={ledger,attemptId:binding.attemptId,artifactRoot:binding.artifactRoot};
                const before=(db.prepare("SELECT COUNT(*) n FROM research_claims WHERE job_id=?").get(binding.jobId) as {n:number}).n;
                await (deps.extract??extractClaimsFromSource)(db,binding.jobId,SCRIPT_RECOVERY_DENSO_SOURCE,"Extract only additional verbatim-supported QR error-correction propositions that could explain conditional recovery, level tradeoffs, or codeword limits. Do not infer physical-area damage tolerance.");
                const loaded=loadDiscoveryConfig();
                const config={...loaded,max_rounds:1,max_sources_per_round:3,max_total_sources:Math.max(3,loaded.max_total_sources),max_llm_calls:SCRIPT_RECOVERY_MAX_RESEARCH_HTTP_ATTEMPTS};
                const result=await runResearch(db,binding.jobId,{config,phaseLlm,densoHostRequestGuard:{enabled:true}});
                const after=(db.prepare("SELECT COUNT(*) n FROM research_claims WHERE job_id=?").get(binding.jobId) as {n:number}).n;
                addedClaims=after-before;
                return result;
            },{maxLlmCalls:SCRIPT_RECOVERY_MAX_RESEARCH_HTTP_ATTEMPTS});}catch(error){
                const current=getJobById(db,binding.jobId);
                if(current?.status==="running"&&current.current_stage==="research")failCurrentStage(db,binding.jobId,(error instanceof Error?error.message:"Script evidence recovery failed").slice(0,500));
                throw error;
            }
            if(research.status!=="completed")return {research,researchStageRunId:stage.id,addedClaims};
            const validation=await (deps.runValidation??runResearchValidationStage)(db,binding.jobId);
            return {research,validation,researchStageRunId:stage.id,addedClaims};
        } finally {db.close();}
    });
}
